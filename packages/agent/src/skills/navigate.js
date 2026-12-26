'use strict'
/**
 * Navigation: mineflayer-pathfinder with Bedrock-tuned Movements, time limits, re-planning and getting unstuck.
 *
 * Skill `navigate` — args: { position: {x,y,z} | spawn: true, range?: 1, goal?: 'near'|'xz'|'block'|'y'|'lookAt'|'get',
 *                            timeout?: ms }
 *                    result: { reached: true, position, ms }
 *
 * Helpers for other skills: `goto(bot, goal, opts)`, `movements(bot, overrides)`, `ensurePathfinder(bot)`,
 * `unstick(bot)`, `goalFor(spec)`.
 */
const { Vec3 } = require('vec3')
const { SkillError, checkAbort, isAbort } = require('../errors')
const { defineSkill, log, progress, sleep, waitTicks, agentOf } = require('../skill')
const world = require('../world')
const inventory = require('../inventory')

let pathfinderModule = null
function pf () {
  pathfinderModule ??= require('mineflayer-pathfinder')
  return pathfinderModule
}

/** load mineflayer-pathfinder on the bot if nothing did yet */
function ensurePathfinder (bot) {
  if (!bot.pathfinder) bot.loadPlugin(pf().pathfinder)
  optimizePathfinder(bot)
  return bot.pathfinder
}

const TOOL_ITEM_RE = /_(?:pickaxe|axe|shovel|hoe|sword)$|^shears$/

/**
 * Tune A* tick/think budgets for smooth Bedrock TPS and cache bestHarvestTool over actual tools instead of scanning all 36 slots.
 */
function optimizePathfinder (bot) {
  const pathfinder = bot?.pathfinder
  if (!pathfinder || pathfinder._optimized) return
  pathfinder._optimized = true
  pathfinder.tickTimeout = 25
  pathfinder.thinkTimeout = Math.max(Number(pathfinder.thinkTimeout) || 0, 4500)
  pathfinder.searchRadius = 64

  if (typeof pathfinder.bestHarvestTool !== 'function') return
  const cache = new Map()
  const hasInvEvents = typeof bot.inventory?.on === 'function'
  let invVersion = 0
  let cachedVersion = -1
  let cachedTools = []
  let lastSig = ''
  if (hasInvEvents) {
    const bump = () => { invVersion++ }
    bot.inventory.on('updateSlot', bump)
    bot.on?.('entityEffect', (e) => { if (e === bot.entity) invVersion++ })
    bot.on?.('entityEffectEnd', (e) => { if (e === bot.entity) invVersion++ })
  }
  const digFn = bot._bedrock?.digging?.blockDigTime
  pathfinder.bestHarvestTool = (block) => {
    if (hasInvEvents) {
      if (cachedVersion !== invVersion) {
        cache.clear()
        cachedTools = (bot.inventory?.items?.() || []).filter((item) => item && TOOL_ITEM_RE.test(item.name || ''))
        cachedVersion = invVersion
      }
    } else {
      const items = bot.inventory?.items?.() || []
      const tools = []
      let sig = ''
      for (const item of items) {
        if (item && TOOL_ITEM_RE.test(item.name || '')) {
          tools.push(item)
          sig += `${item.type}:${item.slot}:${item.enchants?.length || 0};`
        }
      }
      if (sig !== lastSig) {
        cache.clear()
        lastSig = sig
      }
      cachedTools = tools
    }
    if (cache.has(block.type)) return cache.get(block.type)

    let bestTool = null
    let fastest = Number.MAX_VALUE
    const effects = bot.entity?.effects || {}
    for (const tool of [null, ...cachedTools]) {
      let digTime = Number.MAX_VALUE
      try {
        digTime = typeof digFn === 'function'
          ? digFn(block, tool ? tool.type : null, false, false, false, tool?.enchants || [], effects)
          : block.digTime(tool ? tool.type : null, false, false, false, tool?.enchants || [], effects)
      } catch {}
      if (digTime < fastest) {
        fastest = digTime
        bestTool = tool
      }
    }
    if (cache.size > 256) cache.clear()
    cache.set(block.type, bestTool)
    return bestTool
  }
}

const baseMovements = new WeakMap()

const STRUCTURE_BLOCKS = new Set([
  'crafting_table', 'furnace', 'lit_furnace', 'smoker', 'lit_smoker',
  'blast_furnace', 'lit_blast_furnace', 'chest', 'trapped_chest', 'ender_chest',
  'barrel', 'bed', 'straw_bed', 'composter', 'anvil', 'enchanting_table',
  'brewing_stand', 'stonecutter_block', 'grindstone', 'loom', 'cartography_table',
  'smithing_table', 'lectern', 'jukebox', 'noteblock', 'bell', 'ladder',
  'iron_bars', 'chain', 'flower_pot', 'campfire', 'soul_campfire', 'farmland',
  'brick_block', 'bookshelf', 'chiseled_bookshelf', 'lantern', 'soul_lantern',
  'frame', 'glow_frame', 'painting', 'fence_gate', 'trapdoor',
  'grass_path', 'dirt_path', 'coarse_dirt', 'smooth_stone', 'mossy_cobblestone',
  'quartz_block', 'glass', 'tinted_glass', 'rail', 'golden_rail', 'detector_rail', 'activator_rail',
  'cauldron', 'lava_cauldron', 'water_cauldron', 'powder_snow_cauldron',
  'hopper', 'piston', 'sticky_piston', 'observer', 'dispenser', 'dropper',
  'redstone_wire', 'unpowered_repeater', 'powered_repeater', 'unpowered_comparator',
  'powered_comparator', 'redstone_torch', 'redstone_block', 'lever', 'slime', 'honey_block', 'crafter'
])

const STRUCTURE_BLOCK_RE = /(?:^|_)(?:planks|glass|glass_pane|stairs|slab|double_slab|fence|fence_gate|wall|trapdoor|door|bricks|concrete|wool|carpet|banner|sign|copper_chest|shulker_box|tiles|pillar|glazed_terracotta|button|pressure_plate)$|^(?:stripped_.*(?:_log|_wood|_stem|_hyphae)|(?:polished|chiseled|cut|mossy)_.*)$/

/**
 * True for player-built home, station, and architectural blocks that pathfinding/unstick should not smash through.
 * Deliberately excludes natural terrain/cave blocks (stone, deepslate, cobblestone, dirt, sand, logs, ores).
 */
function isStructureBlock (name) {
  if (!name) return false
  return STRUCTURE_BLOCKS.has(name) || STRUCTURE_BLOCK_RE.test(name)
}

/**
 * Movements tuned for a survival agent on Bedrock (https://levimc.org/bedboo/guide/plugins#pathfinder): doors opened, no long drops, our stations and
 * containers never dug, every filler block usable for towers / bridges.
 * @param {object} bot
 * @param {object} [overrides] Movements fields to set (a fresh instance is returned when given)
 */
function movements (bot, overrides) {
  ensurePathfinder(bot)
  const { Movements } = pf()
  let base = baseMovements.get(bot)
  if (!base) {
    base = new Movements(bot)
    base.canOpenDoors = true
    base.allowParkour = false // a missed jump in survival costs health; the gaps it saves are small
    base.allowSprinting = true
    base.allow1by1towers = false // avoid casually covering paths with dirt towers during normal navigation
    base.placeCost = 8 // strongly prefer walking existing terrain over placing blocks across paths
    base.maxDropDown = 3 // fall damage starts above 3 blocks
    base.digCost = 3 // keeps doors cheaper than breaking walls without causing A* cutoffs on natural terrain
    base.liquidCost = 10 // swimming is slow and long underwater stretches drown the bot
    base.allowFreeMotion = false
    for (const b of Object.values(bot.registry.blocksByName || {})) {
      if (!b) continue
      if (isStructureBlock(b.name)) base.blocksCantBreak.add(b.id)
      if (isDoorName(b.name)) {
        base.openable?.add(b.id)
        base.interactableBlocks?.add?.(b.name)
      }
    }
    const scaffold = []
    for (const name of inventory.FILLER) {
      const item = bot.registry.itemsByName[name]
      if (item) scaffold.push(item.id)
    }
    base.scafoldingBlocks = scaffold
    // never dig through or place blocks inside protected zones (builds, paths, farms)
    base.exclusionAreasBreak.push((block) => world.isProtected(bot, block.position) ? 1000 : 0)
    base.exclusionAreasPlace.push((block) => world.isProtected(bot, block.position) ? 1000 : 0)
    baseMovements.set(bot, base)
  }
  if (!overrides) return base
  const clone = Object.assign(Object.create(Object.getPrototypeOf(base)), base)
  clone.exclusionAreasBreak = (base.exclusionAreasBreak || []).slice()
  clone.exclusionAreasPlace = (base.exclusionAreasPlace || []).slice()
  clone.exclusionAreasStep = (base.exclusionAreasStep || []).slice()
  clone.blocksCantBreak = new Set(base.blocksCantBreak || [])
  clone.scafoldingBlocks = (base.scafoldingBlocks || []).slice()
  const rest = { ...overrides }
  for (const k of ['exclusionAreasBreak', 'exclusionAreasPlace', 'exclusionAreasStep']) {
    if (rest[k]) { clone[k].push(...rest[k]); delete rest[k] }
  }
  Object.assign(clone, rest)
  return clone
}

/** a pathfinder goal from a plain spec */
function goalFor ({ position, range = 1, goal = 'near' }, bot) {
  const { goals } = pf()
  const p = new Vec3(position.x, position.y ?? 0, position.z)
  switch (goal) {
    case 'xz': return range > 0 ? new goals.GoalNearXZ(p.x, p.z, range) : new goals.GoalXZ(p.x, p.z)
    case 'y': return new goals.GoalY(p.y)
    case 'block': return new goals.GoalBlock(p.x, p.y, p.z)
    case 'get': return new goals.GoalGetToBlock(p.x, p.y, p.z)
    case 'lookAt': return new goals.GoalLookAtBlock(p.floored(), bot.world, { reach: range > 1 ? range : 4.5 })
    default: return new goals.GoalNear(p.x, p.y, p.z, range)
  }
}

const isEnd = (goal, bot) => goal.isEnd(bot.entity.position.floored()) || goal.isEnd(bot.entity.position.offset(0, 0.5, 0).floored())

/**
 * Walk to `goal` with pathfinder: per-attempt time limit, re-plan on a reset / no path, unstick when the bot stops
 * making progress, wait while the Agent's safety behaviours (fighting, fleeing) have the controls.
 *
 * @param {object} bot
 * @param {object} goal a mineflayer-pathfinder goal
 * @param {object} [opts]
 * @param {number} [opts.timeout=90000] overall ms
 * @param {number} [opts.attempts=4] re-plans after a failure
 * @param {AbortSignal} [opts.signal]
 * @param {object} [opts.movements] Movements to use (default: movements(bot))
 * @param {number} [opts.stuckMs=8000] no progress for this long → unstick
 * @param {boolean} [opts.escape=false] after two failures with a goal more than 24 blocks away while in the water or
 *   under a roof: survive.escape (out of the water, up to the sky) once, then plan again — for long walks only (a
 *   miner's goal underground must not send it to the surface)
 * @param {boolean} [opts.safety=true] wait while the Agent's safety behaviours have the controls (false: called by
 *   one of them)
 * @returns {Promise<{ reached: true, ms: number, attempts: number }>}
 */
async function goto (bot, goal, { timeout = 90000, attempts = 4, signal, movements: moves, stuckMs = 8000, legs = true, safety: waitSafety = true, escape = false, allowUnstick = true, onLeg = null } = {}) {
  ensurePathfinder(bot)
  const started = Date.now()
  // `safety: false`: called by a safety behaviour itself (it has the controls; waiting for it would deadlock)
  const safety = waitSafety ? agentOf(bot)?.safety : null
  // far away: walk there in legs (one A* search over 100+ blocks of hills runs out of think time), on the surface
  // (from deep underground pathfinder tunnels or swims through flooded caves)
  const center = goalCenter(goal)
  if (legs && center && distXZ(center, bot.entity.position) > LEG * 1.5) {
    const survive = require('./survive')
    const noDig = moves?.canDig === false
    const undergroundNow = !survive.underOpenSky(bot)
    // Underground with canDig:false (e.g. walking back through 1x2 mine corridors): straight-line 32m overland
    // legs land inside solid rock walls and spam NoPath. Skip blind travel() legs and let direct A* (or caller
    // waypoint hops) trace the open tunnel instead.
    if (!(noDig && undergroundNow)) {
      // (an x / z goal has no height: GoalNearXZ / GoalXZ — the surface it is; any multi-leg trip > 48m surfaces first)
      const goalY = goal.pos?.y ?? goal.y
      const dist = distXZ(center, bot.entity.position)
      const sameDeepLayer = goalY !== undefined && bot.entity.position.y < 40 && goalY < 40 && Math.abs(goalY - bot.entity.position.y) <= 28 && dist <= 128
      const targetBelowUnderground = goalY !== undefined && goalY < 40 && goalY <= bot.entity.position.y - 6 && dist <= 96
      const longDistance = dist > LEG * 1.5 && (goalY === undefined || goalY >= 40 || dist > 128)
      if (!sameDeepLayer && !targetBelowUnderground && undergroundNow && (longDistance || goalY === undefined || goalY > bot.entity.position.y + 8)) {
        let openWayOut = false
        if (!noDig && typeof bot.pathfinder?.getPathFromTo === 'function') {
          try {
            const here = bot.entity.position
            const xz = distXZ(center, here) || 1
            const step = Math.min(20, xz)
            const wp = { x: here.x + ((center.x - here.x) / xz) * step, z: here.z + ((center.z - here.z) / xz) * step }
            const { goals } = pf()
            const walkMoves = movements(bot, { canDig: false, allow1by1towers: false, scafoldingBlocks: [] })
            const res = bot.pathfinder.getPathFromTo(walkMoves, here, new goals.GoalNearXZ(wp.x, wp.z, 4), { timeout: 1000, searchRadius: 32 }).next()
            openWayOut = res?.value?.result?.status === 'success'
          } catch {}
        }
        if (!noDig && !openWayOut) {
          await survive.surface(bot, { signal, timeout: Math.min(180000, timeout / 2) }).catch((err) => { if (isAbort(err)) throw err; log(bot, `goto: could not surface first: ${err.message}`) })
        }
      }
      await travel(bot, center, { signal, timeout: timeout * 0.8, movements: moves, escape, allowUnstick, onLeg })
    }
  }
  let failures = 0
  let shortOfGoal = 0
  let lastError = null
  let escaped = false
  for (let attempt = 0; ; attempt++) {
    checkAbort(signal)
    await safety?.idle(signal)
    if (isEnd(goal, bot)) return { reached: true, ms: Date.now() - started, attempts: attempt }
    const left = timeout - (Date.now() - started)
    if (left <= 0) throw new SkillError(`navigation timed out after ${timeout} ms at ${fmt(bot.entity.position)}${lastError ? ` (${lastError.message})` : ''}`, { code: 'TIMEOUT', cause: lastError })
    if (failures > attempts) throw new SkillError(`no path to the goal from ${fmt(bot.entity.position)}: ${lastError?.message}`, { code: 'NO_PATH', cause: lastError })
    const activeMoves = moves ?? movements(bot)
    const allowDig = activeMoves.canDig !== false
    bot.pathfinder.setMovements(activeMoves)
    try {
      await runOnce(bot, goal, { ms: left, signal, stuckMs })
      // pathfinder resolved: at the goal by its own node test (which may differ from ours by a partial block), or
      // at the end of a partial path — go on from here, but trust pathfinder when it keeps saying "reached"
      if (isEnd(goal, bot) || ++shortOfGoal >= 3) return { reached: true, ms: Date.now() - started, attempts: attempt + 1 }
    } catch (err) {
      stopPathfinder(bot)
      if (isAbort(err)) throw err
      if (safety?.busy) continue // interrupted by a fight / flight: not a navigation failure
      lastError = err
      failures++
      const diag = err.name === 'NoPath' ? ` [${describeBlocksAround(bot)}]` : ''
      log(bot, `goto: ${err.name ?? 'Error'} ${err.message} (failure ${failures})${diag}`)
      if (err.name === 'GotoTimeout') continue // out of time: the loop head reports it
      if (err.name === 'Timeout' && center && distXZ(center, bot.entity.position) > LEG / 2) {
        // pathfinder's A* ran out of think time: get closer in legs, then search again
        await travel(bot, center, { signal, timeout: Math.max(10000, timeout - (Date.now() - started)) * 0.8, movements: moves, leg: LEG / 2, escape, allowUnstick, onLeg })
          .catch((e) => { if (isAbort(e)) throw e })
        continue
      }
      if (err.code === 'STUCK' || err.name === 'NoPath') {
        // stuck twice in a pit / a flooded cave / the water with the goal far away: the last resort first — out of
        // the water, up to the sky (pillar / staircase), then plan again from the surface
        const far = center && distXZ(center, bot.entity.position) > 24
        if (escape && allowDig && !escaped && failures >= 2 && far && waitSafety && needsEscape(bot)) {
          escaped = true
          log(bot, `goto: stuck at ${fmt(bot.entity.position)} (${err.message}); escaping (out of the water / the pit)`)
          await require('./survive').escape(bot, { signal, timeout: Math.min(150000, Math.max(30000, timeout - (Date.now() - started))) })
            .catch((e) => { if (isAbort(e)) throw e; log(bot, `goto: escape: ${e.message}`) })
          continue
        }
        if (allowUnstick) {
          await unstick(bot, { signal, toward: goalCenter(goal), canDig: allowDig }).catch((e) => { if (isAbort(e)) throw e })
        }
      }
      await sleep(200, signal)
    }
  }
}

/** in the water, or under a roof (a pit, a cave, a flooded tunnel) */
function needsEscape (bot) {
  const survive = require('./survive')
  return survive.inWater(bot) || !survive.underOpenSky(bot)
}

function goalCenter (goal) {
  if (goal.pos) return goal.pos
  if (goal.x !== undefined && goal.z !== undefined) return new Vec3(goal.x, goal.y ?? 0, goal.z)
  if (Array.isArray(goal.goals)) {
    for (const g of goal.goals) {
      const c = goalCenter(g)
      if (c) return c
    }
  }
  return null
}

const LEG = 32
const distXZ = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)

/**
 * If an intermediate overland waypoint falls inside a protected zone that does NOT contain `target`,
 * nudge it just outside the zone's perimeter (closest along/around the boundary toward `target`).
 */
function detourAroundProtectedZone (bot, wp, target, here) {
  if (!bot || !wp || typeof world.containingProtectedZone !== 'function') return wp
  const baseY = Math.floor(here?.y ?? bot.entity?.position?.y ?? 64)
  const zone = world.containingProtectedZone(bot, new Vec3(Math.floor(wp.x), baseY, Math.floor(wp.z)))
  if (!zone) return wp
  if (target) {
    const destY = Math.floor(target.y ?? baseY)
    const destZone = world.containingProtectedZone(bot, new Vec3(Math.floor(target.x), destY, Math.floor(target.z)))
    if (destZone && destZone.name === zone.name) return wp
  }
  const pad = 3
  const clampedX = Math.max(zone.min.x - pad, Math.min(zone.max.x + pad, wp.x))
  const clampedZ = Math.max(zone.min.z - pad, Math.min(zone.max.z + pad, wp.z))
  const candidates = [
    { x: zone.min.x - pad, z: clampedZ },
    { x: zone.max.x + pad, z: clampedZ },
    { x: clampedX, z: zone.min.z - pad },
    { x: clampedX, z: zone.max.z + pad }
  ]
  const refFrom = here || wp
  const refTo = target || wp
  let best = null
  let bestScore = Infinity
  for (const c of candidates) {
    if (world.containingProtectedZone(bot, new Vec3(Math.floor(c.x), baseY, Math.floor(c.z)))) continue
    const score = distXZ(refFrom, c) + distXZ(c, refTo)
    if (score < bestScore) {
      bestScore = score
      best = c
    }
  }
  return best || wp
}

/**
 * Walk towards `target` (x, z) in legs of `leg` blocks (GoalNearXZ: pathfinder picks the height), until within
 * `leg` of it. A leg that fails is retried sideways (around a lake / a cliff / a protected compound).
 */
async function travel (bot, target, { signal, timeout = 120000, movements: moves, leg = LEG, escape = true, allowUnstick = true, onLeg = null } = {}) {
  const { goals } = pf()
  const started = Date.now()
  let sideways = 0
  while (distXZ(target, bot.entity.position) > leg) {
    checkAbort(signal)
    if (Date.now() - started > timeout) return false
    const here = bot.entity.position
    const d = distXZ(target, here)
    const dir = { x: (target.x - here.x) / d, z: (target.z - here.z) / d }
    const offset = sideways <= 2 ? 16 : 32
    const side = sideways ? (sideways % 2 ? 1 : -1) * offset : 0
    const rawWp = { x: here.x + dir.x * leg - dir.z * side, z: here.z + dir.z * leg + dir.x * side }
    const detoured = detourAroundProtectedZone(bot, rawWp, target, here)
    // the leg's end on dry land (a waypoint in a lake leaves the bot swimming at a shore it may not climb)
    const wp = dryNear(bot, detoured) ?? detoured
    try {
      await goto(bot, new goals.GoalNearXZ(wp.x, wp.z, 4), { signal, timeout: Math.min(60000, timeout - (Date.now() - started)), attempts: 1, movements: moves, legs: false, escape, allowUnstick })
      sideways = 0
      try { onLeg?.(bot.entity.position, here) } catch {}
    } catch (err) {
      if (isAbort(err)) throw err
      if (++sideways > 4) return false
      log(bot, `travel: leg to ${fmt(new Vec3(wp.x, here.y, wp.z))} failed (${err.message}); trying aside`)
    }
  }
  return true
}

/**
 * What the top of column x, z is: 'water' / 'lava' / 'dry' (solid ground under open air), or null when the column is
 * not loaded. Scans down from `top` (leaves and logs are skipped: a tree stands on the ground).
 */
function columnTop (bot, x, z, top) {
  for (let y = top; y > top - 96; y--) {
    const b = bot.blockAt(new Vec3(Math.floor(x), y, Math.floor(z)))
    if (!b) return null
    if (world.isWater(b)) return 'water'
    if (world.isLava(b)) return 'lava'
    if (world.isPassable(b) || /leaves|_log$/.test(b.name)) continue
    return 'dry'
  }
  return null
}

/**
 * `wp` itself when its column's top is dry land (or not loaded), else the nearest dry column within 12 blocks of it
 * (null when there is none).
 */
function dryNear (bot, wp) {
  const top = Math.min(319, Math.floor(bot.entity.position.y) + 40)
  const first = columnTop(bot, wp.x, wp.z, top)
  if (first === null || first === 'dry') return wp
  let best = null
  for (let r = 2; r <= 12 && !best; r += 2) {
    for (let dx = -r; dx <= r; dx += 2) {
      for (let dz = -r; dz <= r; dz += 2) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
        const p = { x: wp.x + dx, z: wp.z + dz }
        if (columnTop(bot, p.x, p.z, top) !== 'dry') continue
        const d = Math.hypot(dx, dz)
        if (!best || d < best.d) best = { ...p, d }
      }
    }
  }
  return best ? { x: best.x, z: best.z } : null
}

function stopPathfinder (bot) {
  try { bot.pathfinder.setGoal(null) } catch {}
  try { bot.clearControlStates() } catch {}
}

/** one pathfinder.goto bounded by `ms`, the signal and a no-progress watchdog */
function runOnce (bot, goal, { ms, signal, stuckMs, noProgressMs = 30000 }) {
  return new Promise((resolve, reject) => {
    let done = false
    let lastPos = bot.entity.position.clone()
    let lastMove = Date.now()
    // progress towards the goal: moving around (swimming in place, a path that keeps resetting) is not progress
    const center = goalCenter(goal)
    const xzOnlyGoal = goal.y === undefined && goal.pos === undefined
    const distance = () => center
      ? (xzOnlyGoal ? distXZ(bot.entity.position, center) : bot.entity.position.distanceTo(center))
      : 0
    let best = distance()
    let bestDy = center && !xzOnlyGoal ? Math.abs(bot.entity.position.y - center.y) : Infinity
    let lastProgress = Date.now()
    const visitedCells = new Set()
    let freshCellCount = 0
    let lastFreshAt = Date.now()
    const finish = (err) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearInterval(watch)
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve()
    }
    const onAbort = () => { stopPathfinder(bot); finish(new SkillError('aborted', { code: 'ABORTED' })) }
    const timer = setTimeout(() => { stopPathfinder(bot); finish(Object.assign(new Error(`pathfinder did not finish within ${ms} ms`), { name: 'GotoTimeout' })) }, ms)
    const watch = setInterval(() => {
      if (!bot.entity?.position) return
      const pos = bot.entity.position
      const now = Date.now()
      const cellKey = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`
      if (!visitedCells.has(cellKey)) {
        if (visitedCells.size > 256) visitedCells.clear()
        visitedCells.add(cellKey)
        freshCellCount++
        lastFreshAt = now
      }
      const busy = bot.pathfinder.isMining?.() || bot.pathfinder.isBuilding?.()
      if (pos.distanceTo(lastPos) > 0.5) {
        lastPos = pos.clone()
        lastMove = now
      } else if (now - lastMove > (busy ? Math.max(stuckMs, 25000) : stuckMs)) {
        stopPathfinder(bot)
        finish(Object.assign(new SkillError(`stuck at ${fmt(pos)}`, { code: 'STUCK' }), { name: 'Stuck' }))
        return
      }
      if (center) {
        const d = distance()
        const curDy = !xzOnlyGoal ? Math.abs(pos.y - center.y) : Infinity
        if (d < best - 1) {
          best = d
          bestDy = Math.min(bestDy, curDy)
          lastProgress = now
          freshCellCount = 0
        } else if (!xzOnlyGoal && curDy < bestDy - 1) {
          bestDy = curDy
          lastProgress = now
          freshCellCount = 0
        } else if (!busy && now - lastProgress > noProgressMs) {
          const switchbackActive = Boolean(bot.pathfinder.isMoving?.()) && freshCellCount >= 6 && now - lastFreshAt < 4000
          if (!(switchbackActive && now - lastProgress < noProgressMs * 2.5)) {
            stopPathfinder(bot)
            finish(Object.assign(new SkillError(`no progress towards ${fmt(center)} for ${noProgressMs / 1000} s (at ${fmt(pos)})`, { code: 'STUCK' }), { name: 'Stuck' }))
          }
        }
      }
    }, 500)
    signal?.addEventListener('abort', onAbort, { once: true })
    bot.pathfinder.goto(goal).then(() => finish(), (err) => finish(err))
  })
}

/** Compact block snapshot around the bot for diagnosing unexpected NoPath failures. */
function describeBlocksAround (bot) {
  const p = bot?.entity?.position
  if (!p || typeof bot?.blockAt !== 'function') return 'unknown'
  const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  const fmtBlk = (dx, dy, dz) => {
    const b = bot.blockAt(f.offset(dx, dy, dz))
    if (!b) return 'null'
    return `${b.name}(${b.boundingBox?.[0] ?? '?'})`
  }
  return `at=${f.x},${f.y},${f.z} feet=${fmtBlk(0, 0, 0)} below=${fmtBlk(0, -1, 0)} N=${fmtBlk(0, 0, -1)} S=${fmtBlk(0, 0, 1)} E=${fmtBlk(1, 0, 0)} W=${fmtBlk(-1, 0, 0)}`
}

/** Direct-control sprint+jump push across passable surface foliage when pathfinder hits NoPath. Never walks into unloaded chunks. */
async function directPushToward (bot, toward, signal, { ticks = 18 } = {}) {
  if (!bot?.entity?.position || !toward) return false
  const start = bot.entity.position.clone()
  const dx = toward.x - start.x
  const dz = toward.z - start.z
  const dist = Math.hypot(dx, dz)
  if (dist < 0.5) return false
  const stepX = start.x + (dx / dist) * 2
  const stepZ = start.z + (dz / dist) * 2
  const aheadCell = new Vec3(Math.floor(stepX), Math.floor(start.y), Math.floor(stepZ))
  const aheadFeet = bot.blockAt?.(aheadCell)
  const aheadHead = bot.blockAt?.(aheadCell.offset(0, 1, 0))
  const aheadFloor1 = bot.blockAt?.(aheadCell.offset(0, -1, 0))
  const aheadFloor2 = bot.blockAt?.(aheadCell.offset(0, -2, 0))
  const aheadFloor3 = bot.blockAt?.(aheadCell.offset(0, -3, 0))
  // Never push into an unloaded chunk (physics disables & waitForTicks stalls when columnLoaded is false);
  // instead ask blocks.js to recover/commit the missing column and wait briefly for it to arrive.
  if (!aheadFeet || !aheadFloor1) {
    const recovered = bot._bedrock?.world?.ensureColumn?.(aheadCell)
    log(bot, `directPush: skipped unloaded chunk at (${aheadCell.x}, ${aheadCell.y}, ${aheadCell.z}), ensureColumn=${Boolean(recovered)}`)
    await sleep(600, signal).catch(() => {})
    return false
  }
  if (world.isLava(aheadFeet) || world.isLava(aheadHead) || world.isLava(aheadFloor1) || world.isLava(aheadFloor2)) return false
  const safeGround = world.isSolid(aheadFloor1) || world.isSolid(aheadFloor2) || world.isSolid(aheadFloor3) || world.isSolid(aheadFeet)
  if (!safeGround) return false
  try {
    await bot.lookAt?.(new Vec3(toward.x, start.y + (bot.entity.eyeHeight ?? 1.62), toward.z), true).catch(() => {})
    bot.setControlState('forward', true)
    bot.setControlState('sprint', true)
    for (let i = 0; i < ticks; i++) {
      checkAbort(signal)
      bot.setControlState('jump', i % 6 < 2)
      await sleep(50, signal)
      if (bot.entity.position.distanceTo(start) >= 1.6) break
    }
  } finally {
    bot.setControlState('forward', false)
    bot.setControlState('sprint', false)
    bot.setControlState('jump', false)
  }
  const moved = bot.entity.position.distanceTo(start)
  const ok = moved >= 0.8
  log(bot, `directPush: ${ok ? 'ok' : 'blocked'} moved=${moved.toFixed(1)}m toward=(${Math.round(toward.x)},${Math.round(toward.z)})`)
  return ok
}

/**
 * Get out of a spot pathfinder cannot leave: jump out of liquids, dig out of a 1×1 hole / a block at the head, else
 * direct-walk push on open terrain or step sideways. Best effort; never throws except on abort.
 */
async function unstick (bot, { signal, toward, canDig = true } = {}) {
  progress(bot, 'unstick', { at: fmt(bot.entity.position) })
  const pos = bot.entity.position.floored()
  // a closed door right next to the bot (its own house): open it and walk through (when that leads towards the goal)
  if (await throughDoor(bot, pos, signal, toward)) return
  const head = bot.blockAt(pos.offset(0, 1, 0))
  // something solid in the head cell (a placed block, gravel): dig it unless digging is disabled or it is part of a structure
  if (canDig && head && !world.isPassable(head) && !isStructureBlock(head.name) && world.safeToDig(bot, head.position) && bot.canDigBlock(head)) {
    await digSafe(bot, head, signal)
    return
  }
  const dirs = world.HORIZONTAL.slice()
  if (toward) {
    const d = world.cardinalTowards(pos, toward)
    dirs.sort((a, b) => (b.equals(d) ? 1 : 0) - (a.equals(d) ? 1 : 0))
  }
  // in water at a shore (land one block up): swim-jump onto it, towards the goal first — pathfinder's move out of the
  // water stalls there at times (the bot stays put, the search keeps restarting)
  const survive = require('./survive')
  if (survive.inWater(bot)) {
    for (const d of dirs) {
      // the nearest dry cell 1–3 blocks along d, up to two above the feet (swimming up a submerged bank on the way)
      let landing = null
      for (let k = 1; k <= 3 && !landing; k++) {
        const c = pos.plus(d.scaled(k))
        landing = [c, c.offset(0, 1, 0), c.offset(0, 2, 0)].find((p) => world.standable(bot, p) && !world.isWater(bot.blockAt(p))) ?? null
      }
      if (landing && await climbOnto(bot, landing, signal)) return
    }
    const bank = survive.nearestBank(bot, 16)
    if (bank && await survive.swimToBank(bot, bank, signal, { timeout: 12000 }).catch((err) => { if (isAbort(err)) throw err; return false })) {
      log(bot, `unstick: swam out of the water onto ${fmt(bank)}`)
      return
    }
  }
  // on open surface with NoPath (unloaded chunk border or unfamiliar foliage): direct sprint+jump push toward goal first
  if (toward && survive.underOpenSky(bot)) {
    if (await directPushToward(bot, toward, signal)) return
  }
  // walled in: open the side towards the goal (or any safe side) at feet + head height (never break structure walls or when canDig is false)
  if (canDig) {
    for (const d of dirs) {
      const feet = pos.plus(d)
      const cells = [feet.offset(0, 1, 0), feet]
      if (!cells.every((c) => world.safeToDig(bot, c) && !isStructureBlock(bot.blockAt(c)?.name))) continue
      if (!world.isSolid(bot.blockAt(feet.offset(0, -1, 0))) && !world.isSolid(bot.blockAt(feet.offset(0, -2, 0)))) continue
      for (const c of cells) {
        const b = bot.blockAt(c)
        if (b && !world.isPassable(b)) await digSafe(bot, b, signal)
      }
      await stepTo(bot, feet, signal)
      return
    }
  }
  // last resort: jump in place a few ticks
  bot.setControlState('jump', true)
  await waitTicks(bot, 10, signal).finally(() => bot.setControlState('jump', false))
}

/** out of the water onto the land cell `landing` (feet) close by: forward + jump (3 s at most); whether it worked */
async function climbOnto (bot, landing, signal) {
  const target = landing.offset(0.5, 0, 0.5)
  try {
    for (let i = 0; i < 60; i++) {
      checkAbort(signal)
      const here = bot.entity.position
      if (here.y >= landing.y - 0.01 && Math.hypot(here.x - target.x, here.z - target.z) < 0.5 && bot.entity.onGround) break
      await bot.lookAt(target.offset(0, bot.entity.eyeHeight ?? 1.62, 0), true)
      bot.setControlState('forward', true)
      bot.setControlState('jump', true)
      await waitTicks(bot, 1, signal)
    }
  } finally {
    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
  }
  const ok = bot.entity.position.floored().equals(landing)
  log(bot, ok ? `unstick: climbed out of the water onto ${fmt(landing)}` : `unstick: could not climb out of the water onto ${fmt(landing)}`)
  return ok
}

/** true when block properties indicate an open door/gate (covers vanilla `open_bit`/`open` and custom add-on keys) */
function isDoorOpenProp (props) {
  if (!props || typeof props !== 'object') return null
  if (props.open_bit !== undefined) return Boolean(props.open_bit)
  if (props.open !== undefined) return Boolean(props.open)
  for (const [k, v] of Object.entries(props)) {
    if (/open/i.test(k)) return Boolean(v)
  }
  return null
}

/** a wooden door / fence gate at or beside the feet: open it if closed, step into it and out the other side */
async function throughDoor (bot, pos, signal, toward) {
  // First check if the bot is already standing inside a door/gate cell (e.g. closed custom add-on door at feet)
  const selfFeet = bot.blockAt(pos)
  const selfHead = bot.blockAt(pos.offset(0, 1, 0))
  const selfDoor = [selfFeet, selfHead].find((b) => b && isDoorName(b.name))
  if (selfDoor) {
    const exits = []
    for (const d of world.HORIZONTAL) {
      const beyond = pos.plus(d)
      const landing = [beyond, beyond.offset(0, -1, 0)].find((c) => world.standable(bot, c))
      if (landing) exits.push(landing)
    }
    if (toward && exits.length > 1) {
      exits.sort((a, b) => world.distXZ(a, toward) - world.distXZ(b, toward))
    }
    if (exits.length > 0) {
      try {
        const props = selfDoor.getProperties?.() || {}
        const isUpper = selfDoor === selfHead || props.upper_block_bit === 1 || props.upper_block_bit === true
        const stateDoor = isUpper ? (bot.blockAt(selfDoor.position.offset(0, -1, 0)) || selfDoor) : selfDoor
        const openState = isDoorOpenProp(stateDoor.getProperties?.())
        if (openState !== true) await bot.activateBlock(stateDoor)
        await waitTicks(bot, 5, signal)
        for (const landing of exits) {
          const exited = (await stepTo(bot, landing, signal, { ticks: 25 })) || !bot.entity.position.floored().equals(pos)
          if (exited) {
            log(bot, `unstick: exited ${selfDoor.name} at ${fmt(pos)} to ${fmt(landing)}`)
            return true
          }
        }
        // Custom add-on doors (e.g. poplar_door) may omit or invert open_bit: toggle once and retry exits
        await bot.activateBlock(stateDoor)
        await waitTicks(bot, 5, signal)
        for (const landing of exits) {
          const exited = (await stepTo(bot, landing, signal, { ticks: 25 })) || !bot.entity.position.floored().equals(pos)
          if (exited) {
            log(bot, `unstick: exited ${selfDoor.name} at ${fmt(pos)} to ${fmt(landing)}`)
            return true
          }
        }
        log(bot, `unstick: could not exit ${selfDoor.name} at ${fmt(pos)}`)
      } catch (err) {
        if (isAbort(err)) throw err
        log(bot, `unstick: door at ${fmt(pos)}: ${err.message}`)
      }
    }
  }

  for (const d of world.HORIZONTAL) {
    const cell = pos.plus(d)
    const door = bot.blockAt(cell)
    if (!door || !isDoorName(door.name)) continue
    const beyond = cell.plus(d)
    const landing = [beyond, beyond.offset(0, -1, 0)].find((c) => world.standable(bot, c))
    if (!landing) continue
    if (toward && world.distXZ(landing, toward) >= world.distXZ(pos, toward)) continue // leads away from the goal
    try {
      const props = door.getProperties?.() || {}
      const isUpper = props.upper_block_bit === 1 || props.upper_block_bit === true
      const stateDoor = isUpper ? (bot.blockAt(cell.offset(0, -1, 0)) || door) : door
      const openState = isDoorOpenProp(stateDoor.getProperties?.())
      if (openState !== true) await bot.activateBlock(stateDoor)
      await waitTicks(bot, 5, signal)
      let passed = (await stepTo(bot, cell, signal, { ticks: 25 })) && (await stepTo(bot, landing, signal, { ticks: 25 }))
      if (!passed) {
        // Custom add-on doors (e.g. poplar_door) may omit or invert open_bit: toggle once and retry
        await bot.activateBlock(stateDoor)
        await waitTicks(bot, 5, signal)
        passed = (await stepTo(bot, cell, signal, { ticks: 25 })) && (await stepTo(bot, landing, signal, { ticks: 25 }))
      }
      if (!passed) {
        log(bot, `unstick: could not get through the ${door.name} at ${fmt(cell)}`)
        continue
      }
      log(bot, `unstick: went through the ${door.name} at ${fmt(cell)}`)
      return true
    } catch (err) {
      if (isAbort(err)) throw err
      log(bot, `unstick: door at ${fmt(cell)}: ${err.message}`)
    }
  }
  return false
}

/** hand-openable doors and fence gates (never iron ones) */
function isDoorName (name) {
  return !name.includes('iron') && !name.endsWith('trapdoor') && (name.endsWith('_door') || name.endsWith('fence_gate'))
}

/** dig `block` with the best tool (no-op when it is gone) */
async function digSafe (bot, block, signal, { passable = false, allowProtected = false } = {}) {
  checkAbort(signal)
  const current = bot.blockAt(block.position)
  // passable blocks (plants, torches) are walked through: dug only with `passable` (never air or a liquid)
  if (!current || world.isAir(current) || world.isLiquid(current) || (world.isPassable(current) && !passable)) return
  if (world.isProtectedBlock(current.name) || (!allowProtected && world.isProtected(bot, current.position))) {
    throw new SkillError(`refusing to dig protected block ${current.name} at ${fmt(current.position)}`, { code: 'UNSAFE' })
  }
  const tool = inventory.bestToolFor(bot, current)
  if (tool) await inventory.equip(bot, tool)
  await bot.dig(current, true)
}

/** walk onto the centre of the cell `pos` (feet) with plain controls (for one-block moves) */
async function stepTo (bot, pos, signal, { ticks = 30, tolerance = 0.25, sneak = false } = {}) {
  const target = pos.offset(0.5, 0, 0.5)
  try {
    if (sneak) bot.setControlState('sneak', true)
    for (let i = 0; i < ticks; i++) {
      checkAbort(signal)
      const here = bot.entity.position
      if (here.floored().equals(pos) && Math.hypot(here.x - target.x, here.z - target.z) < tolerance) break
      await bot.lookAt(target.offset(0, bot.entity.eyeHeight ?? 1.62, 0), true)
      bot.setControlState('forward', true)
      bot.setControlState('jump', pos.y > here.y + 0.5 && bot.entity.onGround)
      await waitTicks(bot, 1, signal)
      // close to the centre: let go for a tick so the momentum does not carry the bot past it
      if (Math.hypot(bot.entity.position.x - target.x, bot.entity.position.z - target.z) < tolerance * 2) {
        bot.setControlState('forward', false)
        await waitTicks(bot, 2, signal)
      }
    }
  } finally {
    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
    if (sneak) bot.setControlState('sneak', false)
  }
  await waitTicks(bot, 4, signal)
  return bot.entity.position.floored().equals(pos)
}

function fmt (p) {
  return p ? `(${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)})` : '?'
}

/**
 * The goal spec of the navigate skill's args. `spawn: true` is the world spawn (bot.spawnPoint): a column (the bot
 * spawns on its top), so x / z only unless a goal kind is asked for; a height outside the world (BDS's spawn search
 * height y 32767 before the column was loaded) means nothing either: a GoalNear at y 32767 makes pathfinder pillar up
 * with every block the bot carries.
 * @returns {{ position: object, goal: string|undefined, range: number|undefined }}
 */
function targetSpec (bot, args) {
  const position = args.spawn ? bot.spawnPoint : args.position
  if (!position) throw new SkillError('navigate needs args.position (or spawn: true)', { code: 'FAILED' })
  const minY = bot.game?.minY ?? -64
  const maxY = minY + (bot.game?.height ?? 384)
  const xzOnly = (args.spawn && !args.goal) || !(position.y >= minY && position.y < maxY)
  return { position, goal: xzOnly ? 'xz' : args.goal, range: xzOnly ? Math.max(args.range ?? 1, 2) : args.range }
}

const navigate = defineSkill('navigate', async (bot, args) => {
  const goal = goalFor({ ...args, ...targetSpec(bot, args) }, bot)
  // a walk somewhere far (back to the spawn): a pit / a lake shore on the way is escaped from as a last resort
  const r = await goto(bot, goal, { timeout: args.timeout ?? 120000, signal: args.signal, escape: args.escape ?? true, onLeg: args.onLeg ?? null })
  const p = bot.entity.position
  return { reached: true, position: { x: p.x, y: p.y, z: p.z }, ms: r.ms }
}, { description: 'walk to a position with mineflayer-pathfinder (re-plans, unsticks)' })

module.exports = Object.assign(navigate, { goto, runOnce, travel, detourAroundProtectedZone, throughDoor, isDoorName, isStructureBlock, movements, goalFor, ensurePathfinder, unstick, digSafe, stepTo, stopPathfinder, fmt, dryNear, columnTop, targetSpec, describeBlocksAround, directPushToward })
