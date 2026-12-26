'use strict'
/**
 * Getting blocks out of the world: find, reach (walk / shaft down / tunnel), dig with the right tool, pick the drops
 * up. Shared by the `gather` (surface) and `mine` (underground) skills and by obtain's mine / gather steps.
 *
 * Reaching a block:
 * - within ~12 blocks of height: mineflayer-pathfinder `GoalLookAtBlock` (it digs / towers its way there);
 * - deeper: a **shaft** — walk to a column next to the block, check the whole column for liquids (and the cells
 *   around it), then dig straight down one block at a time (never into a cave drop deeper than 3, never next to
 *   lava or water); a staircase step sideways when the cell below is unsafe; pathfinder as the fallback.
 * Every dig is checked first: no liquid may flow into the opened cell, nothing protected is dug.
 */
const { Vec3 } = require('vec3')
const { SkillError, checkAbort, isAbort } = require('./errors')
const { log, progress, sleep, waitTicks, agentOf, getAutoLight } = require('./skill')
const world = require('./world')
const inventory = require('./inventory')
const data = require('./data')
const navigate = require('./skills/navigate')
const explore = require('./skills/explore')

const goals = () => require('mineflayer-pathfinder').goals
const key = (p) => `${p.x},${p.y},${p.z}`

const isProtected = world.isProtected

/**
 * Candidate positions of `blocks`, cheapest first (walking distance, digging down, towering up; logs reachable from
 * the ground first).
 */
function isExposed (bot, p) {
  for (const d of [...world.HORIZONTAL, new Vec3(0, 1, 0), new Vec3(0, -1, 0)]) {
    const b = bot.blockAt(p.plus(d))
    if (b && world.isPassable(b) && !world.isLiquid(b)) return true
  }
  return false
}

function waterAroundBase (bot, p, baseY) {
  let wet = 0
  for (const d of world.HORIZONTAL) {
    const c0 = bot.blockAt(new Vec3(p.x + d.x, baseY, p.z + d.z))
    const c1 = bot.blockAt(new Vec3(p.x + d.x, baseY + 1, p.z + d.z))
    if (world.isWater(c0) || world.isWater(c1)) wet++
  }
  return wet
}

const LEAF_BLOCK_RE = /leaves|_wart_block$/

/**
 * True when a log/stem belongs to a natural tree (connected trunk/canopy touches leaves and isn't embedded in
 * player-built structure blocks like planks/stairs/glass/doors).
 */
function hasTreeLeaves (bot, pos, canopyMemo = null) {
  if (!bot?.blockAt || !pos) return false
  let adjStruct = 0
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (!dx && !dy && !dz) continue
        const nb = bot.blockAt(pos.offset(dx, dy, dz))
        if (nb && navigate.isStructureBlock(nb.name) && ++adjStruct >= 2) return false
      }
    }
  }
  const colKey = canopyMemo ? `${pos.x},${pos.z}` : null
  if (colKey && canopyMemo.has(colKey)) return canopyMemo.get(colKey)

  let hasLeaves = false
  let topY = pos.y
  for (let dy = 1; dy <= 18; dy++) {
    const b = bot.blockAt(pos.offset(0, dy, 0))
    if (b && /_log$|_stem$/.test(b.name || '') && !/^stripped_/.test(b.name || '')) {
      topY = pos.y + dy
    } else if (b && LEAF_BLOCK_RE.test(b.name || '')) {
      hasLeaves = true
      break
    } else if (dy > 2) {
      break
    }
  }
  if (!hasLeaves) {
    const checkYs = new Set([pos.y, pos.y + 1, pos.y + 2, topY - 1, topY, topY + 1, topY + 2])
    outer: for (const y of checkYs) {
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          if (Math.abs(dx) === 2 && Math.abs(dz) === 2) continue
          const b = bot.blockAt(new Vec3(pos.x + dx, y, pos.z + dz))
          if (b && LEAF_BLOCK_RE.test(b.name || '')) {
            hasLeaves = true
            break outer
          }
        }
      }
    }
  }
  if (colKey) canopyMemo.set(colKey, hasLeaves)
  return hasLeaves
}

function candidates (bot, blocks, { maxDistance = 64, exclude = new Set(), point } = {}) {
  const here = point ?? bot.entity.position
  const leafMemo = new Map()
  const usable = (p) => {
    if (exclude.has(key(p)) || isProtected(bot, p) || world.inTrap(bot, p) || !world.safeToDig(bot, p)) return false
    const name = bot.blockAt?.(p)?.name
    if (navigate.isStructureBlock(name)) return false
    if (name && /_log$|_stem$/.test(name) && !hasTreeLeaves(bot, p, leafMemo)) return false
    return true
  }
  const found = world.findBlocks(bot, blocks, { maxDistance, count: 48, point: here, filter: usable })
  const out = []
  for (const p of found) {
    const b = bot.blockAt(p)
    let cost = world.distXZ(p, here) + Math.max(0, here.y - p.y) * 1.2 + Math.max(0, p.y - here.y - 3) * 2
    if (!isExposed(bot, p)) cost += 25 // prefer ores exposed in caves / hillsides over buried ones
    const isLog = /_log$|_stem$/.test(b?.name ?? '')
    if (isLog) {
      const ground = groundBelow(bot, p)
      const activeTrunk = world.distXZ(p, here) <= 2.8 && p.y >= Math.floor(here.y) - 1 && p.y <= Math.floor(here.y) + 9
      if (!activeTrunk && (ground === null || p.y - ground > 6)) cost += 30 // up in the canopy of an unstarted tree
      if (waterAroundBase(bot, p, ground ?? p.y - 1) >= 3) cost += 90 // surrounded by river/lake water: avoid drowning under trees
      if (activeTrunk) {
        cost -= 20 - Math.max(0, p.y - Math.floor(here.y)) * 0.4 // finish every log of the current tree bottom-up before moving on
      }
    } else if (waterAroundBase(bot, p, p.y - 1) >= 3) {
      cost += 60
    }
    out.push({ pos: p, cost })
  }
  out.sort((a, b) => a.cost - b.cost)
  return out.map((c) => c.pos)
}

/** y of the ground block under a tree trunk (first non-log solid block below), or null */
function groundBelow (bot, p) {
  let airGap = 0
  for (let y = p.y - 1; y > p.y - 12; y--) {
    const b = bot.blockAt(new Vec3(p.x, y, p.z))
    if (!b) return null
    if (/_log$|_stem$/.test(b.name)) continue
    if (world.isPassable(b) && !world.isLiquid(b)) {
      if (++airGap <= 5) continue
      return null
    }
    return world.isSolid(b) ? y : null
  }
  return null
}

/**
 * Mine / gather until the bot gained `count` × `item` (or dug `count` blocks when `item` is null).
 * @param {object} bot
 * @param {object} opts
 * @param {string|null} opts.item item to gain (drops are counted in the inventory)
 * @param {number} [opts.count=1]
 * @param {string[]} opts.blocks block names to dig
 * @param {number} [opts.maxDistance=64] search radius (findBlocks) before exploring
 * @param {number} [opts.exploreDistance=256] farthest spiral waypoint when none is loaded (0: never explore)
 * @param {string[]} [opts.biomes] biomes where the blocks generate (exploration heads there)
 * @param {number} [opts.timeout=480000]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ mined: Record<string, number>, collected: Record<string, number>, ms: number }>}
 */
async function collectBlocks (bot, { item = null, itemMatch = null, count = 1, blocks, maxDistance = 64, exploreDistance = 256, biomes, timeout = 480000, signal } = {}) {
  if (!blocks?.length) throw new SkillError('collectBlocks needs block names', { code: 'FAILED' })
  const started = Date.now()
  const before = inventory.counts(bot)
  const countMatching = () => {
    if (item) return inventory.count(bot, item)
    if (typeof itemMatch === 'function') {
      return (bot.inventory?.items?.() || []).reduce((s, it) => s + (it && itemMatch(it.name) ? (it.count || 0) : 0), 0)
    }
    return 0
  }
  const trackInventory = Boolean(item || typeof itemMatch === 'function')
  const startCount = trackInventory ? countMatching() : 0
  const mined = {}
  let dug = 0
  const tried = new Set()
  let failures = 0
  let structureFails = 0
  let interruptions = 0
  let fruitless = 0 // blocks dug that gave nothing (the drops fell into water / out of reach)
  const treePillars = []
  const treeStumps = []
  const cleanupTreePillars = async () => {
    while (treePillars.length) {
      const p = treePillars.pop()
      const blk = bot.blockAt?.(p)
      if (!blk || world.isPassable(blk) || world.isLiquid(blk) || navigate.isStructureBlock(blk.name)) continue
      await navigate.digSafe(bot, blk, signal).catch(() => {})
      await waitTicks(bot, 2, signal).catch(() => {})
    }
  }
  const progressDone = () => trackInventory ? countMatching() - startCount >= count : dug >= count
  if (!biomes) {
    const hints = blocks.map((b) => data.NATURAL[b]?.biomes).filter(Boolean)
    if (hints.length === blocks.length) biomes = [...new Set(hints.flat())]
  }
  try {
  while (!progressDone()) {
    checkAbort(signal)
    if (Date.now() - started > timeout) throw new SkillError(`collecting ${item ?? blocks.join('/')}: timed out after ${timeout} ms (${JSON.stringify(mined)})`, { code: 'TIMEOUT' })
    await agentOf(bot)?.safety?.idle(signal)
    // a full inventory picks nothing up: the ore would be dug for nothing, again and again
    const tossed = await inventory.makeRoom(bot, { min: 3, target: 5, keep: item })
    if (Object.keys(tossed).length) log(bot, `inventory full: tossed ${JSON.stringify(tossed)}`)
    let list = candidates(bot, blocks, { maxDistance, exclude: tried })
    if (treePillars.length && (!list.length || world.distXZ(list[0], bot.entity.position) > 2.8)) {
      await cleanupTreePillars()
      list = candidates(bot, blocks, { maxDistance, exclude: tried })
    }
    if (!list.length) {
      if (!exploreDistance) throw new SkillError(`no ${blocks.join('/')} within ${maxDistance} blocks`, { code: 'NOT_FOUND' })
      log(bot, `no ${blocks.join('/')} loaded within ${maxDistance}: exploring${biomes ? ` (towards ${biomes.slice(0, 3).join('/')}…)` : ''}`)
      const r = await explore.explore(bot, {
        until: () => candidates(bot, blocks, { maxDistance: Math.min(maxDistance, 48), exclude: tried })[0],
        biomes,
        maxDistance: exploreDistance,
        signal,
        timeout: Math.max(30000, timeout - (Date.now() - started))
      })
      list = candidates(bot, blocks, { maxDistance, exclude: tried })
      if (!list.length) throw new SkillError(`found no ${blocks.join('/')} (explored ${r.waypoints} waypoints, ${r.distance} blocks out)`, { code: 'NOT_FOUND' })
    }
    const pos = list[0]
    const name = bot.blockAt(pos)?.name
    const had = trackInventory ? countMatching() : 0
    try {
      if (await mineAt(bot, pos, { signal, item: item || (typeof itemMatch === 'function' && name && itemMatch(name) ? name : null), treePillars })) {
        mined[name] = (mined[name] ?? 0) + 1
        if (name && /_log$/.test(name) && !/^stripped_/.test(name)) {
          const soil = bot.blockAt(pos.offset(0, -1, 0))?.name || ''
          if (/^(?:dirt|grass_block|podzol|coarse_dirt|mud|moss_block|farmland)$/.test(soil)) {
            treeStumps.push({ pos: pos.clone(), logName: name })
          }
        }
        dug++
        failures = 0
        interruptions = 0
        const autoLight = getAutoLight(bot)
        if (autoLight) {
          await autoLight(signal).catch(() => {})
        }
        const expectedDrop = item
          ? sureDrop(bot, name, item)
          : (typeof itemMatch === 'function' && Boolean(name && itemMatch(name)))
        if (trackInventory && countMatching() <= had && expectedDrop) {
          // dug, nothing picked up: three in a row → this spot loses its drops (water under the ore, a ledge):
          // leave it for ten minutes and look elsewhere
          if (++fruitless >= 3) {
            log(bot, `${fruitless} ${name} dug around ${navigate.fmt(pos)} without a single ${item ?? 'matching drop'}: leaving the spot`)
            for (let dx = -5; dx <= 5; dx++) for (let dy = -5; dy <= 5; dy++) for (let dz = -5; dz <= 5; dz++) tried.add(key(pos.offset(dx, dy, dz)))
            agentOf(bot)?.state?.traps?.push({ x: pos.x, y: pos.y, z: pos.z, until: Date.now() + 10 * 60 * 1000 })
            fruitless = 0
          }
        } else fruitless = 0
      } else {
        tried.add(key(pos)) // gone before the bot got there (or a liquid now)
        await sleep(50, signal)
      }
    } catch (err) {
      if (isAbort(err) || err.code === 'DIED' || err.code === 'MISSING') throw err
      const safety = agentOf(bot)?.safety
      const lastInt = safety?.interventions?.at?.(-1)
      const drowned = lastInt?.type === 'drowning' && Date.now() - Date.parse(lastInt.startedAt) < 8000
      if (!drowned && err.code !== 'UNSAFE' && (safety?.recentlyIntervened?.(3000) ?? (safety?.busy || safety?.recentlyBusy?.(3000))) && interruptions++ < 8) {
        // a fight / flight took the controls mid-way (pathfinder stopped, "Digging aborted"): try the same block again
        // (drowning means the stand spot is underwater: never loop 8x drowning under the same block)
        log(bot, `mining ${name} interrupted (${err.message}); resuming`)
        await safety.idle(signal)
        continue
      }
      // the same pocket of ore / submerged tree trunk is just as unreachable: skip its neighbours (and full trunk height on drowning)
      const dySpan = drowned || err.code === 'UNSAFE' ? 6 : 2
      for (let dx = -2; dx <= 2; dx++) for (let dy = -dySpan; dy <= dySpan; dy++) for (let dz = -2; dz <= 2; dz++) tried.add(key(pos.offset(dx, dy, dz)))
      failures++
      log(bot, `could not mine ${name} at ${navigate.fmt(pos)}: ${err.message}`)
      if (err.code === 'UNSAFE' && /inside a structure/i.test(err.message) && ++structureFails >= 2) {
        throw new SkillError(`collecting ${item ?? blocks.join('/')}: ${err.message}`, { code: 'UNSAFE', cause: err })
      }
      if (failures >= 6) throw new SkillError(`collecting ${item ?? blocks.join('/')}: ${failures} failures in a row, last: ${err.message}`, { code: err.code ?? 'FAILED', cause: err })
    }
  }
  // Finish remaining logs on the same trunk even after hitting count so no floating treetop is left behind
  if (blocks.some((n) => /_log$|_stem$/.test(n))) {
    for (let extra = 0; extra < 8; extra++) {
      checkAbort(signal)
      const rem = candidates(bot, blocks, { maxDistance: 6, exclude: tried })
        .filter((p) => world.distXZ(p, bot.entity.position) <= 2.4 && p.y >= Math.floor(bot.entity.position.y) - 1 && p.y <= Math.floor(bot.entity.position.y) + 8)
      if (!rem.length) break
      const nextLog = rem[0]
      const logName = bot.blockAt(nextLog)?.name
      const ok = await mineAt(bot, nextLog, { signal, item, treePillars }).catch((err) => {
        if (isAbort(err)) throw err
        tried.add(key(nextLog))
        return false
      })
      if (ok && logName) mined[logName] = (mined[logName] ?? 0) + 1
    }
  }
  } finally {
    await cleanupTreePillars().catch(() => {})
    if (treeStumps.length && !signal?.aborted) {
      await replantTreeStumps(bot, treeStumps, signal).catch(() => {})
    }
  }
  const after = inventory.counts(bot)
  const collected = {}
  for (const [n, c] of Object.entries(after)) if (c > (before[n] ?? 0)) collected[n] = c - (before[n] ?? 0)
  return { mined, collected, ms: Date.now() - started }
}

async function replantTreeStumps (bot, stumps, signal) {
  if (!Array.isArray(stumps) || !stumps.length || typeof bot?.placeBlock !== 'function') return 0
  const seen = new Set()
  let planted = 0
  for (const { pos, logName } of stumps) {
    checkAbort(signal)
    const k = `${pos.x},${pos.y},${pos.z}`
    if (seen.has(k)) continue
    seen.add(k)
    if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 5) continue
    if (bot.entity.position.floored().equals(pos)) continue
    const cell = bot.blockAt(pos)
    const soil = bot.blockAt(pos.offset(0, -1, 0))
    if (!cell || !world.isPassable(cell) || world.isLiquid(cell) || !soil) continue
    if (!/^(?:dirt|grass_block|podzol|coarse_dirt|mud|moss_block)$/.test(soil.name || '')) continue
    const preferred = String(logName || '').replace(/_log$/, '_sapling')
    let sapling = inventory.find(bot, preferred) || bot.inventory?.items?.()?.find((i) => i && /_sapling$/.test(i.name || ''))
    if (!sapling) {
      await pickupNear(bot, pos.offset(0.5, 0.5, 0.5), { signal, radius: 6, wait: 300, timeout: 2500, item: preferred }).catch(() => {})
      sapling = inventory.find(bot, preferred) || bot.inventory?.items?.()?.find((i) => i && /_sapling$/.test(i.name || ''))
    }
    if (!sapling) break
    try {
      await inventory.equip(bot, sapling)
      await bot.placeBlock(soil, new Vec3(0, 1, 0))
      planted++
    } catch {}
  }
  return planted
}

/**
 * Reach the block at `pos`, dig it with the best tool and pick up its drops.
 * @param {object} bot
 * @param {Vec3} pos
 * @param {{ signal?: AbortSignal, item?: string, pickup?: boolean }} [opts]
 */
async function mineAt (bot, pos, { signal, item, pickup = true, treePillars = null } = {}) {
  let block = bot.blockAt(pos)
  if (!block || world.isAir(block) || world.isLiquid(block)) return false
  const harvest = inventory.harvestToolNames(bot.registry, block)
  if (harvest && !harvest.some((t) => inventory.count(bot, t) > 0)) {
    throw new SkillError(`${block.name} needs one of ${harvest.join(', ')}`, { code: 'MISSING' })
  }
  const isLog = /_log$|_stem$/.test(block.name || '')
  if (isLog && Array.isArray(treePillars) && pos.y - bot.entity.position.y >= 4 && pos.y - bot.entity.position.y <= 9) {
    if (world.distXZ(pos, bot.entity.position) > 2.2) {
      await navigate.goto(bot, new (goals().GoalNearXZ)(pos.x, pos.z, 1), { signal, timeout: 15000, attempts: 1, legs: false, escape: false }).catch((err) => {
        if (isAbort(err)) throw err
      })
    }
    const survive = require('./skills/survive')
    for (let step = 0; step < 4 && pos.y - bot.entity.position.y > 3.8 && !(typeof bot.canDigBlock === 'function' && bot.canDigBlock(bot.blockAt(pos))); step++) {
      const feetBefore = bot.entity.position.floored()
      try {
        await survive.pillarStep(bot, signal)
        treePillars.push(feetBefore)
      } catch (err) {
        if (isAbort(err)) throw err
        break
      }
    }
  }
  await reach(bot, pos, { signal })
  block = bot.blockAt(pos)
  if (!block || world.isAir(block) || world.isLiquid(block)) return false
  if (!world.safeToDig(bot, pos)) throw new SkillError(`${block.name} at ${navigate.fmt(pos)} is next to a liquid`, { code: 'UNSAFE' })
  const name = block.name
  const aboveFalling = world.isFalling(block) && world.isFalling(bot.blockAt(pos.offset(0, 1, 0)))
  if (!(await digBlock(bot, block, signal))) return false
  // only a block that is gone counts as mined (falling gravel/sand can refill the exact cell with the same block name)
  for (let i = 0; i < 10 && bot.blockAt(pos)?.name === name; i++) await waitTicks(bot, 1, signal)
  if (bot.blockAt(pos)?.name === name && !aboveFalling) return false
  progress(bot, 'mine', { block: name, at: { x: pos.x, y: pos.y, z: pos.z } })
  if (pickup) await pickupNear(bot, pos.offset(0.5, 0.5, 0.5), { signal, item })
  return true
}

/**
 * Equip the best tool and dig (rejects when the block cannot be reached / is refused).
 * @returns {Promise<boolean>} false when there was nothing (left) to dig
 */
async function digBlock (bot, block, signal, { allowProtected = false } = {}) {
  checkAbort(signal)
  if (!block || world.isAir(block)) return false
  if (world.isProtectedBlock(block.name) || (!allowProtected && world.isProtected(bot, block.position))) return false
  if (bot.entity?.position && typeof bot.blockAt === 'function') {
    const headBlock = bot.blockAt(bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0).floored())
    if (world.isWater(headBlock)) {
      await navigate.unstick(bot, { signal, toward: block.position, canDig: false }).catch((err) => { if (isAbort(err)) throw err })
      const stillHeadWet = world.isWater(bot.blockAt(bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0).floored()))
      if (stillHeadWet) throw new SkillError(`submerged underwater while mining ${block.name}`, { code: 'UNSAFE' })
      block = bot.blockAt(block.position)
      if (!block || world.isAir(block) || world.isLiquid(block)) return false
    }
  }
  const tool = inventory.bestToolFor(bot, block)
  if (tool) {
    await inventory.equip(bot, tool)
  } else if (bot.heldItem?.name?.endsWith('_sword') && !/web|bamboo/.test(block.name || '')) {
    const nonWeapon = bot.inventory?.items?.()?.find((i) => i && !/_(sword|pickaxe|axe|shovel|hoe)$|^bow$|^shears$/.test(i.name || ''))
    if (nonWeapon) await inventory.equip(bot, nonWeapon).catch(() => {})
    else if (typeof bot.unequip === 'function') await bot.unequip('hand').catch(() => {})
  }
  if (!bot.canDigBlock(block)) {
    // out of reach / not visible: get adjacent or in line of sight
    const reachGoal = isExposed(bot, block.position)
      ? new (goals().GoalLookAtBlock)(block.position, bot.world, { reach: 4 })
      : new (goals().GoalGetToBlock)(block.position.x, block.position.y, block.position.z)
    await navigate.goto(bot, reachGoal, { signal, timeout: 20000, attempts: 1 })
    block = bot.blockAt(block.position)
    if (!block || world.isAir(block) || world.isLiquid(block)) return false
  }
  await bot.dig(block, true)
  return true
}

/**
 * Fast read-only check whether an existing walkable route/stairs reaches `goal` without digging.
 * @returns {object|null} no-dig Movements if reachable, else null
 */
function hasOpenRoute (bot, goal, { timeout = 1500, searchRadius = 48 } = {}) {
  try {
    navigate.ensurePathfinder(bot)
    if (typeof bot.pathfinder?.getPathFromTo !== 'function') return null
    const noDig = navigate.movements(bot, { canDig: false })
    const step = bot.pathfinder.getPathFromTo(noDig, bot.entity.position, goal, { timeout, searchRadius }).next()
    return step?.value?.result?.status === 'success' ? noDig : null
  } catch {
    return null
  }
}

const HIGH_SIGNAL_STRUCTURE_SET = new Set([
  'grass_path', 'dirt_path', 'cauldron', 'lava_cauldron', 'water_cauldron',
  'hopper', 'piston', 'sticky_piston', 'observer', 'dispenser', 'dropper',
  'chest', 'trapped_chest', 'barrel', 'bed', 'straw_bed',
  'crafting_table', 'furnace', 'lit_furnace'
])
const MINE_CAMP_UTILITY_SET = new Set([
  'chest', 'trapped_chest', 'barrel', 'crafting_table', 'furnace', 'lit_furnace'
])
const CAULDRON_RE = /^(?:cauldron|lava_cauldron|water_cauldron|powder_snow_cauldron)$/
const structIdCache = new WeakMap()
const nearStructureCache = new WeakMap()

function structureIdsFor (bot) {
  const reg = bot?.registry
  if (!reg?.blocksByName) return null
  let entry = structIdCache.get(reg)
  if (!entry) {
    const highSignalIds = new Set()
    const campUtilityIds = new Set()
    const structIds = new Set()
    for (const b of Object.values(reg.blocksByName)) {
      if (!b || b.id === undefined) continue
      if (MINE_CAMP_UTILITY_SET.has(b.name)) campUtilityIds.add(b.id)
      else if (HIGH_SIGNAL_STRUCTURE_SET.has(b.name)) highSignalIds.add(b.id)
      else if (navigate.isStructureBlock(b.name)) structIds.add(b.id)
    }
    entry = { highSignalIds, campUtilityIds, structIds }
    structIdCache.set(reg, entry)
  }
  return entry
}

/**
 * Fast bounded scan checking whether `origin` is inside a protected zone or beside player-built structures, paths, or farm contraptions.
 * Deep underground (y < 40), a lone mine supply chest / crafting table / furnace surrounded by natural rock is treated as a mine camp
 * rather than a player house unless architectural structure blocks (walls, planks, bricks, doors, beds, redstone) are also present.
 */
function nearStructure (bot, origin = bot.entity?.position?.floored?.(), { radius = 5, threshold = 4, cacheMs } = {}) {
  if (!origin || typeof bot.blockAt !== 'function') return false
  if (isProtected(bot, origin)) return true
  const ttl = cacheMs ?? (typeof bot.on === 'function' ? 1500 : 0)
  const ox = Math.floor(origin.x)
  const oy = Math.floor(origin.y)
  const oz = Math.floor(origin.z)
  const cacheKey = `${ox},${oy},${oz},${radius},${threshold}`
  let botCache = null
  if (ttl > 0) {
    botCache = nearStructureCache.get(bot)
    if (!botCache) {
      botCache = new Map()
      nearStructureCache.set(bot, botCache)
      if (typeof bot.on === 'function') {
        bot.on('blockUpdate', () => botCache.clear())
      }
    }
    const hit = botCache.get(cacheKey)
    if (hit && Date.now() - hit.at < ttl) return hit.value
  }
  const idSets = structureIdsFor(bot)
  const useIds = Boolean(idSets && (idSets.highSignalIds.size > 0 || idSets.campUtilityIds.size > 0 || idSets.structIds.size > 0))
  const deepUnderground = oy < 40
  let count = 0
  let archCount = 0
  let result = false
  outer: for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -2; dy <= 4; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const b = bot.blockAt(new Vec3(ox + dx, oy + dy, oz + dz))
        if (!b) continue
        if (useIds && typeof b.type === 'number') {
          if (idSets.campUtilityIds.has(b.type)) {
            count += 2
          } else if (idSets.highSignalIds.has(b.type)) {
            count += 2
            archCount += 2
          } else if (idSets.structIds.has(b.type)) {
            count += 1
            archCount += 1
          }
        } else if (MINE_CAMP_UTILITY_SET.has(b.name || '')) {
          count += 2
        } else if (HIGH_SIGNAL_STRUCTURE_SET.has(b.name || '')) {
          count += 2
          archCount += 2
        } else if (navigate.isStructureBlock(b.name)) {
          count += 1
          archCount += 1
        }
        if (count >= threshold && (!deepUnderground || archCount >= 2)) {
          result = true
          break outer
        }
      }
    }
  }
  if (botCache) {
    if (botCache.size >= 64) botCache.clear()
    botCache.set(cacheKey, { at: Date.now(), value: result })
  }
  return result
}

const EXIT_DIRS = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707]
]

/**
 * Walk out of a player-built structure via doors/open paths before mining or staircasing down.
 * If trapped inside a pit below ground level, allows no-dig 1x1 pillaring out without breaking structure blocks.
 */
async function exitStructure (bot, { signal, toward } = {}) {
  const origin = bot.entity.position.floored()
  const walledIn = world.HORIZONTAL.every((d) => {
    const f = bot.blockAt(origin.plus(d))
    const h = bot.blockAt(origin.plus(d).offset(0, 1, 0))
    return (f && !world.isPassable(f)) || (h && !world.isPassable(h))
  })
  const walkMoves = navigate.movements(bot, { canDig: false, allow1by1towers: walledIn, allowSprinting: true })
  const top = Math.min(319, Math.floor(origin.y) + 16)
  const bottom = Math.max(-64, Math.floor(origin.y) - 16)

  const zone = world.containingProtectedZone?.(bot, origin)
  if (zone) {
    const exits = [
      { x: zone.min.x - 6, z: origin.z },
      { x: zone.max.x + 6, z: origin.z },
      { x: origin.x, z: zone.min.z - 6 },
      { x: origin.x, z: zone.max.z + 6 }
    ]
    exits.sort((a, b) => {
      const da = Math.hypot(a.x - origin.x, a.z - origin.z) + (toward ? Math.hypot(a.x - toward.x, a.z - toward.z) : 0)
      const db = Math.hypot(b.x - origin.x, b.z - origin.z) + (toward ? Math.hypot(b.x - toward.x, b.z - toward.z) : 0)
      return da - db
    })
    for (const ex of exits) {
      checkAbort(signal)
      const ey = world.surfaceY(bot, ex.x, ex.z, { top, bottom })
      const destY = ey ?? origin.y
      const cand = new Vec3(ex.x, destY, ex.z)
      if (isProtected(bot, cand)) continue
      try {
        await navigate.goto(bot, new (goals().GoalNearXZ)(cand.x, cand.z, 3), {
          signal,
          movements: walkMoves,
          timeout: 45000,
          attempts: 1,
          legs: true,
          escape: false,
          allowUnstick: false
        })
        const cur = bot.entity.position.floored()
        if (!isProtected(bot, cur) && !nearStructure(bot, cur, { radius: 5, threshold: 4 })) return true
      } catch (err) {
        if (isAbort(err)) throw err
      }
    }
  }

  const dirs = EXIT_DIRS.slice()
  if (toward) {
    const dx = toward.x - origin.x
    const dz = toward.z - origin.z
    dirs.sort((a, b) => (b[0] * dx + b[1] * dz) - (a[0] * dx + a[1] * dz))
  }
  let consecutiveNoPath = 0
  for (const dist of [14, 18, 22]) {
    for (const [ux, uz] of dirs) {
      checkAbort(signal)
      const tx = Math.round(origin.x + ux * dist)
      const tz = Math.round(origin.z + uz * dist)
      const ty = world.surfaceY(bot, tx, tz, { top, bottom })
      if (ty === null) continue
      const cand = new Vec3(tx, ty, tz)
      if (!world.standable(bot, cand) || isProtected(bot, cand) || nearStructure(bot, cand, { radius: 6, threshold: 4 })) continue
      const beforePos = bot.entity.position.clone()
      try {
        await navigate.goto(bot, new (goals().GoalNear)(cand.x, cand.y, cand.z, 2), {
          signal,
          movements: walkMoves,
          timeout: 10000,
          attempts: 0,
          legs: false,
          escape: false,
          allowUnstick: false
        })
        const cur = bot.entity.position.floored()
        if (!isProtected(bot, cur) && !nearStructure(bot, cur, { radius: 5, threshold: 4 })) return true
        consecutiveNoPath = 0
      } catch (err) {
        if (isAbort(err)) throw err
        if (bot.entity.position.distanceTo(beforePos) < 1.5 && ++consecutiveNoPath >= 4) {
          break
        }
      }
    }
    if (consecutiveNoPath >= 4) break
  }
  const curFinal = bot.entity.position.floored()
  if (!isProtected(bot, curFinal) && !nearStructure(bot, curFinal, { radius: 5, threshold: 4 })) return true
  throw new SkillError('inside a structure; refusing to dig here', { code: 'UNSAFE' })
}

/** get within digging reach of `pos` (existing open route/stairs first; staircase down or surface up cleanly) */
async function reach (bot, pos, { signal } = {}) {
  const targetBlock = bot.blockAt?.(pos)
  if (targetBlock && typeof bot.canDigBlock === 'function' && bot.canDigBlock(targetBlock)) return
  const goal = new (goals().GoalLookAtBlock)(pos, bot.world, { reach: 4.2 })
  if (goal.isEnd(bot.entity.position.floored())) return
  const noDig = hasOpenRoute(bot, goal)
  if (noDig) {
    try {
      await navigate.goto(bot, goal, { signal, movements: noDig, timeout: 90000, attempts: 1 })
      return
    } catch (err) {
      if (isAbort(err)) throw err
    }
  }
  let exitedStructure = false
  if (nearStructure(bot, bot.entity.position.floored(), { radius: 6, threshold: 4 })) {
    log(bot, 'inside/near a structure; walking outside before digging')
    await exitStructure(bot, { signal, toward: pos })
    exitedStructure = true
  }
  const here = bot.entity.position
  const above = pos.y - here.y
  const isSurfaceTarget = /(?:_log|_stem|_leaves|_wood|_sapling)$|^(?:grass_block|dirt|sand|red_sand|clay|short_grass|tall_grass|fern|large_fern|sugar_cane|pumpkin|melon_block|cactus)$/.test(targetBlock?.name || '')
  if (above >= 8 && (isSurfaceTarget || (pos.y >= 55 && above >= 14))) {
    const survive = require('./skills/survive')
    if (!survive.underOpenSky(bot)) {
      log(bot, `target ${navigate.fmt(pos)} is ${Math.round(above)} blocks above while underground; surfacing first`)
      await survive.surface(bot, { signal, timeout: 120000 }).catch((err) => {
        if (isAbort(err)) throw err
        log(bot, `surface before reach failed: ${err.message}`)
      })
    }
  }
  const below = bot.entity.position.y - pos.y
  if (below > 8) {
    const standOff = Math.max(4, Math.min(20, Math.round(below)))
    if (!exitedStructure && world.distXZ(bot.entity.position, pos) > standOff + 4) {
      await navigate.goto(bot, new (goals().GoalNearXZ)(pos.x, pos.z, standOff), { signal, timeout: 60000, attempts: 2 }).catch((err) => {
        if (isAbort(err)) throw err
      })
    }
    await staircaseTo(bot, pos.y + 2, { signal, toward: pos })
  }
  if (goal.isEnd(bot.entity.position.floored())) return
  const adjGoal = new (goals().GoalGetToBlock)(pos.x, pos.y, pos.z)
  if (adjGoal.isEnd(bot.entity.position.floored())) return
  if (isExposed(bot, pos)) {
    try {
      await navigate.goto(bot, goal, { signal, timeout: 90000, attempts: 2 })
      return
    } catch (err) {
      if (isAbort(err) || err.code !== 'NO_PATH') throw err
    }
  }
  await navigate.goto(bot, adjGoal, { signal, timeout: 120000, attempts: 3 })
}

/**
 * Dig a vertical shaft down to the level of `target` (feet at target.y), in a safe column next to it.
 * The walk to the column top happens on whatever level the bot is (pathfinder).
 */
async function shaftTo (bot, target, { signal } = {}) {
  const column = chooseColumn(bot, target)
  if (!column) {
    log(bot, `no safe shaft column next to ${navigate.fmt(target)}; pathfinder digs the way`)
    return
  }
  progress(bot, 'shaft', { column: { x: column.x, z: column.z }, to: target.y })
  if (world.distXZ(bot.entity.position.floored(), column) > 0) {
    await navigate.goto(bot, new (goals().GoalXZ)(column.x, column.z), { signal, timeout: 120000, attempts: 3 })
  }
  await digDown(bot, target.y, { signal })
}

/**
 * The best column (x, z) next to `target` to sink a shaft in: every cell from the bot's level down to target.y,
 * and the cells around them, free of liquids; few long air drops.
 */
function chooseColumn (bot, target) {
  const top = Math.floor(bot.entity.position.y)
  const options = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
    const x = target.x + dx
    const z = target.z + dz
    const score = columnScore(bot, x, z, top, target.y)
    if (score !== null) options.push({ x, z, score: score + world.distXZ({ x, z }, bot.entity.position) * 0.1 + (Math.abs(dx) + Math.abs(dz) > 1 ? 2 : 0) })
  }
  options.sort((a, b) => a.score - b.score)
  return options[0] ? new Vec3(options[0].x, target.y, options[0].z) : null
}

/** null when the column (feet cells from `top` down to `bottom`, the floor under `bottom`) is unsafe, else a cost */
function columnScore (bot, x, z, top, bottom) {
  let cost = 0
  let air = 0
  // find where the column's surface is (the first solid block at or below `top + 1`)
  for (let y = top + 1; y >= bottom - 1; y--) {
    const p = new Vec3(x, y, z)
    const b = bot.blockAt(p)
    if (!b) return null
    if (world.isLiquid(b)) return null
    if (y >= bottom) {
      if (isProtected(bot, p) || world.PROTECTED.has(b.name) || navigate.isStructureBlock(b.name) || (!world.isPassable(b) && !b.diggable)) return null
      for (const f of world.HORIZONTAL) if (world.isLiquid(bot.blockAt(p.plus(f)))) return null
      if (world.isPassable(b)) { air++; if (air > 3 && y < top - 1) cost += 4 } else { air = 0; cost += 1 }
    } else if (!world.isSolid(b) || world.isLava(b)) return null // the floor of the shaft bottom
  }
  return cost
}

/**
 * Dig straight down until the feet are at `targetY`. Before each block: the cell below it must be solid ground (a
 * cave under it → step sideways into a staircase instead), and no liquid may touch the opened cell.
 */
async function digDown (bot, targetY, { signal, maxSteps = 400 } = {}) {
  for (let i = 0; i < maxSteps; i++) {
    checkAbort(signal)
    await agentOf(bot)?.safety?.idle(signal)
    await waitGround(bot, signal)
    const feet = bot.entity.position.floored()
    if (feet.y <= targetY) return
    const below = feet.offset(0, -1, 0)
    const blockBelow = bot.blockAt(below)
    if (world.isPassable(blockBelow)) {
      // air under the feet (we are standing on a partial block / falling): wait for gravity
      await waitTicks(bot, 4, signal)
      if (bot.entity.position.floored().y === feet.y) {
        if (!(await staircaseStep(bot, signal))) throw new SkillError(`cannot go down from ${navigate.fmt(feet)}`, { code: 'UNSAFE' })
      }
      continue
    }
    const floor = bot.blockAt(below.offset(0, -1, 0))
    const dropOk = floor && (world.isSolid(floor) || (world.isPassable(floor) && shortDrop(bot, below.offset(0, -1, 0))))
    if (!dropOk || world.isLava(floor) || navigate.isStructureBlock(blockBelow?.name) || !world.safeToDig(bot, below) || world.exposesLiquid(bot, below)) {
      if (!(await staircaseStep(bot, signal))) throw new SkillError(`unsafe to dig below ${navigate.fmt(feet)} and no safe step aside`, { code: 'UNSAFE' })
      continue
    }
    const below0 = blockBelow.name
    if (await digBlock(bot, blockBelow, signal)) oreDug(bot, below0, below)
    await waitTicks(bot, 2, signal)
  }
  throw new SkillError(`digDown: too many steps (at ${navigate.fmt(bot.entity.position)})`, { code: 'FAILED' })
}

/**
 * `block` always drops `item` (a yield of 1 or more; not filler, which the walk to the block uses up as scaffolding):
 * a dig that gave none lost its drop
 */
function sureDrop (bot, block, item) {
  if (inventory.FILLER.includes(item)) return false
  return require('./knowledge').blocksDropping(bot.registry, item).some((s) => s.block === block && s.yield >= 1)
}

/** an ore dug on the way down (a shaft through a vein): mined like any other — the milestones count these events */
function oreDug (bot, name, pos) {
  if (!/_ore$/.test(name) || bot.blockAt(pos)?.name === name) return
  progress(bot, 'mine', { block: name, at: { x: pos.x, y: pos.y, z: pos.z }, shaft: true })
}

/** from an air cell `p`: the first solid block below within 3 cells, and no liquid on the way */
function shortDrop (bot, p) {
  for (let d = 0; d < 4; d++) {
    const b = bot.blockAt(p.offset(0, -d, 0))
    if (!b || world.isLiquid(b)) return false
    if (world.isSolid(b)) return d >= 1
  }
  return false
}

async function waitGround (bot, signal) {
  for (let i = 0; i < 40 && !bot.entity.onGround; i++) await waitTicks(bot, 1, signal)
}

const PICKAXE_ROCK_RE = /(?:^|_)(?:stone|cobblestone|deepslate|andesite|diorite|granite|tuff|netherrack|blackstone|basalt|obsidian|ore)$/

function hasAnyPickaxe (bot) {
  return (bot.inventory?.items?.() || []).some((i) => i && /_pickaxe$/.test(i.name || '') && (i.count ?? 1) > 0)
}

/**
 * Descend via a walkable 3-high staircase instead of digging a 1×1 hole straight down.
 * When `spiral` is true (used by deep strip mines), turns 90 degrees every `turnEvery` steps to stay in a compact column.
 */
async function staircaseTo (bot, targetY, { signal, toward, maxSteps = 160, spiral = false, turnEvery = 12, onStepCheck } = {}) {
  const SPIRAL_DIRS = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)]
  let lastDir = null
  let spiralIdx = 0
  let legSteps = 0
  for (let i = 0; i < maxSteps; i++) {
    checkAbort(signal)
    await agentOf(bot)?.safety?.idle(signal)
    await waitGround(bot, signal)
    const feet = bot.entity.position.floored()
    if (feet.y <= targetY) return
    if (typeof onStepCheck === 'function') {
      await onStepCheck(bot, signal)
    }
    let dirs = world.HORIZONTAL.slice()
    if (spiral && !toward) {
      if (legSteps >= turnEvery) {
        spiralIdx = (spiralIdx + 1) % 4
        legSteps = 0
      }
      dirs = [
        SPIRAL_DIRS[spiralIdx],
        SPIRAL_DIRS[(spiralIdx + 1) % 4],
        SPIRAL_DIRS[(spiralIdx + 3) % 4],
        SPIRAL_DIRS[(spiralIdx + 2) % 4]
      ]
    } else if (toward) {
      const dx = toward.x - feet.x
      const dz = toward.z - feet.z
      dirs.sort((a, b) => (b.x * dx + b.z * dz) - (a.x * dx + a.z * dz))
      if (lastDir) {
        const idx = dirs.findIndex(d => d.x === lastDir.x && d.z === lastDir.z)
        if (idx > 0 && idx <= 1) {
          dirs.splice(idx, 1)
          dirs.unshift(lastDir)
        }
      }
    } else if (lastDir) {
      const idx = dirs.findIndex(d => d.x === lastDir.x && d.z === lastDir.z)
      if (idx > 0 && idx <= 1) {
        dirs.splice(idx, 1)
        dirs.unshift(lastDir)
      }
    }
    const stepped = await staircaseStep(bot, signal, { directions: dirs })
    if (!stepped) return
    const moved = bot.entity.position.floored().minus(feet)
    if (moved.x !== 0 || moved.z !== 0) {
      lastDir = new Vec3(Math.sign(moved.x), 0, Math.sign(moved.z))
      legSteps++
    }
    const autoLight = getAutoLight(bot)
    if (autoLight) {
      await autoLight(signal).catch(() => {})
    }
  }
}

/**
 * One staircase step down: to the side cell one lower (digging its 3 cells), into a safe direction.
 * @returns {Promise<boolean>} whether a step was made
 */
async function staircaseStep (bot, signal, { directions = world.HORIZONTAL } = {}) {
  const feet = bot.entity.position.floored()
  for (const d of directions) {
    const dest = feet.plus(d).offset(0, -1, 0)
    const cells = [dest.offset(0, 2, 0), dest.offset(0, 1, 0), dest]
    const ignore = [feet, feet.offset(0, 1, 0), ...cells]
    const hasCauldronAdj = (c) => world.HORIZONTAL.some(h => CAULDRON_RE.test(bot.blockAt(c.plus(h))?.name || ''))
    if (!cells.every((c) => !navigate.isStructureBlock(bot.blockAt(c)?.name) && world.safeToDig(bot, c) && !world.exposesLiquid(bot, c, { ignore }) && !hasCauldronAdj(c))) continue
    if (isProtected(bot, dest.offset(0, 3, 0)) || navigate.isStructureBlock(bot.blockAt(dest.offset(0, 3, 0))?.name)) continue
    const floor = bot.blockAt(dest.offset(0, -1, 0))
    if (!world.isSolid(floor) || world.isLava(floor) || navigate.isStructureBlock(floor?.name)) continue
    for (const c of cells) {
      for (let k = 0; k < 8; k++) { // gravel / sand keeps falling into the cell
        const b = bot.blockAt(c)
        if (!b || world.isPassable(b)) break
        const needsPick = Boolean(inventory.harvestToolNames(bot.registry, b)?.some((t) => t.endsWith('_pickaxe'))) || PICKAXE_ROCK_RE.test(b.name || '')
        if (needsPick && !hasAnyPickaxe(bot)) {
          throw new SkillError(`pickaxe broke during staircase descent at ${navigate.fmt(c)}`, { code: 'MISSING' })
        }
        if (await digBlock(bot, b, signal)) oreDug(bot, b.name, c)
        await waitTicks(bot, 3, signal)
      }
    }
    if (await navigate.stepTo(bot, dest, signal)) return true
  }
  return false
}

/**
 * Pick up item entities around `center` (drops of a block just dug). Walks onto each and waits for the pickup.
 * @param {object} bot
 * @param {Vec3} center
 * @param {{ signal?: AbortSignal, radius?: number, wait?: number, timeout?: number, item?: string }} [opts]
 */
async function pickupNear (bot, center, { signal, radius = 3, wait = 900, timeout = 9000, item } = {}) {
  const started = Date.now()
  const before = item ? inventory.count(bot, item) : 0
  const skip = new Set()
  await sleep(150, signal)
  while (Date.now() - started < timeout) {
    checkAbort(signal)
    if (item && inventory.count(bot, item) > before && !nearbyDrops(bot, center, radius, skip, item).length) return true
    const drops = nearbyDrops(bot, center, radius, skip, item)
    if (!drops.length) {
      if (Date.now() - started > wait) return item ? inventory.count(bot, item) > before : true
      await sleep(100, signal)
      continue
    }
    const drop = drops[0]
    try {
      await walkOnto(bot, drop, signal)
    } catch (err) {
      if (isAbort(err)) throw err
      skip.add(drop.id)
    }
    if (bot.entities[drop.id]) skip.add(drop.id) // still there: unreachable (or not ours to take)
  }
  return item ? inventory.count(bot, item) > before : true
}

function nearbyDrops (bot, center, radius, skip, want) {
  // junk and surplus (cobblestone beyond what the agent keeps, saplings, tossed stuff) stay where they are
  const unwanted = (e) => {
    let name = null
    try { name = e.getDroppedItem?.()?.name ?? null } catch {}
    return name !== want && inventory.unwanted(bot, name)
  }
  return Object.values(bot.entities)
    .filter((e) => (e.name === 'item' || e.name === 'item_entity') && !skip.has(e.id) && e.position.distanceTo(center) <= radius && !unwanted(e))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
}

/** walk to an item entity until it is collected / gone (<= 6 s) */
async function walkOnto (bot, entity, signal) {
  const deadline = Date.now() + 6000
  const pickupMoves = navigate.movements(bot, { canDig: false, allow1by1towers: false, scafoldingBlocks: [] })
  let clearedLeaves = false
  let clearedNiche = false
  let clearedLedge = false
  while (bot.entities[entity.id] && Date.now() < deadline) {
    checkAbort(signal)
    const p = entity.position
    const horizDist = Math.hypot(p.x - bot.entity.position.x, p.z - bot.entity.position.z)
    if (bot.entity.position.distanceTo(p) < 1.55 || (horizDist < 1.45 && Math.abs(p.y - bot.entity.position.y) <= 1.25)) {
      await waitTicks(bot, 3, signal)
      continue
    }
    const cell = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
    // Drop stranded on an overhead ceiling ledge (>=1.75m above feet): dig the single non-structure support block beneath it once so it falls to tunnel floor
    if (p.y - bot.entity.position.y > 1.75 && horizDist < 3.2) {
      if (!clearedLedge && typeof bot.blockAt === 'function') {
        clearedLedge = true
        const support = bot.blockAt(cell.offset(0, -1, 0))
        if (support && !world.isPassable(support) && !world.isLiquid(support) && !isProtected(bot, support.position) && !navigate.isStructureBlock(support.name) && world.safeToDig(bot, support.position) && bot.canDigBlock?.(support)) {
          await navigate.digSafe(bot, support, signal).catch((err) => { if (isAbort(err)) throw err })
          await waitTicks(bot, 6, signal)
          continue
        }
      }
      break
    }
    const goal = new (goals().GoalNear)(p.x, p.y, p.z, 1.4)
    let unreachable = false
    await navigate.goto(bot, goal, {
      signal,
      movements: pickupMoves,
      timeout: Math.max(1000, Math.min(2500, deadline - Date.now())),
      attempts: 0,
      legs: false,
      escape: false,
      allowUnstick: false
    }).catch((err) => {
      if (isAbort(err)) throw err
      if (err?.code === 'NO_PATH' || err?.name === 'NoPath' || err?.code === 'TIMEOUT') unreachable = true
    })
    if (unreachable) {
      const distToDrop = bot.entity.position.distanceTo(p)
      // Low tree foliage blocking walk-only pickup: clear up to 3 non-protected leaf blocks between bot and drop
      if (!clearedLeaves && bot.entities[entity.id] && distToDrop <= 5.5 && typeof bot.blockAt === 'function') {
        clearedLeaves = true
        const from = bot.entity.position
        const steps = Math.max(1, Math.min(5, Math.ceil(distToDrop)))
        const seenLeaves = new Set()
        const leafTargets = []
        for (let s = 1; s <= steps; s++) {
          const frac = s / steps
          const sx = Math.floor(from.x + (p.x - from.x) * frac)
          const sy = Math.floor(from.y + (p.y - from.y) * frac)
          const sz = Math.floor(from.z + (p.z - from.z) * frac)
          for (const dy of [0, 1]) {
            const lp = new Vec3(sx, sy + dy, sz)
            const lk = key(lp)
            if (seenLeaves.has(lk)) continue
            seenLeaves.add(lk)
            const lb = bot.blockAt(lp)
            if (lb && LEAF_BLOCK_RE.test(lb.name || '') && !isProtected(bot, lp) && !navigate.isStructureBlock(lb.name) && world.safeToDig(bot, lp) && bot.canDigBlock?.(lb)) {
              leafTargets.push(lb)
            }
          }
        }
        if (leafTargets.length) {
          for (const lb of leafTargets.slice(0, 3)) {
            await navigate.digSafe(bot, lb, signal).catch((err) => { if (isAbort(err)) throw err })
          }
          await navigate.stepTo(bot, cell, signal, { ticks: 20 }).catch((err) => { if (isAbort(err)) throw err })
          continue
        }
      }
      // Drop sitting inside a 1-block-tall rock pocket or floor niche right next to us: dig the overhanging non-structure lip once
      if (!clearedNiche && bot.entities[entity.id] && distToDrop <= 4.2 && typeof bot.blockAt === 'function') {
        clearedNiche = true
        const myFeetY = Math.floor(bot.entity.position.y)
        const nicheTargets = []
        const over1 = bot.blockAt(cell.offset(0, 1, 0))
        if (over1 && !world.isPassable(over1) && !isProtected(bot, over1.position) && !navigate.isStructureBlock(over1.name) && world.safeToDig(bot, over1.position) && bot.canDigBlock?.(over1)) {
          nicheTargets.push(over1)
        }
        if (cell.y < myFeetY) {
          const over2 = bot.blockAt(cell.offset(0, 2, 0))
          if (over2 && !world.isPassable(over2) && !isProtected(bot, over2.position) && !navigate.isStructureBlock(over2.name) && world.safeToDig(bot, over2.position) && bot.canDigBlock?.(over2)) {
            nicheTargets.push(over2)
          }
        }
        if (nicheTargets.length) {
          for (const nb of nicheTargets) {
            await navigate.digSafe(bot, nb, signal).catch((err) => { if (isAbort(err)) throw err })
          }
          await navigate.stepTo(bot, cell, signal, { ticks: 20 }).catch((err) => { if (isAbort(err)) throw err })
          continue
        }
      }
      break
    }
    await waitTicks(bot, 2, signal)
  }
}

module.exports = { collectBlocks, mineAt, digBlock, reach, hasOpenRoute, nearStructure, exitStructure, shaftTo, chooseColumn, digDown, staircaseTo, staircaseStep, pickupNear, candidates, isProtected, isExposed, hasTreeLeaves, hasAnyPickaxe }
