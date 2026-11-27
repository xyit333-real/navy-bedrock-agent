'use strict'
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const dig = require('@bedboo/agent/src/dig')
const combat = require('@bedboo/agent/src/skills/combat')
const survive = require('@bedboo/agent/src/skills/survive')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const stations = require('@bedboo/agent/src/stations')
const agentData = require('@bedboo/agent/src/data')
const restSkill = require('@bedboo/agent/src/skills/rest')
const { isNight } = restSkill
const { classifyPhobia } = require('./quirks')
const { parseSignLabel, itemMatchesChestRule } = require('./item_catalog')

function sleep (ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort () {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function findPlayer (bot, username) {
  if (!username) return null
  const lower = username.toLowerCase()
  const exact = Object.values(bot.players || {}).find(p => p?.username?.toLowerCase() === lower)
  if (exact) return exact
  const partial = Object.values(bot.players || {}).find(p => p?.username?.toLowerCase().includes(lower))
  if (partial) return partial
  for (const e of Object.values(bot.entities || {})) {
    if (!e || e === bot.entity || e.type !== 'player' || !e.username) continue
    const u = e.username.toLowerCase()
    if (u === lower || u.includes(lower)) return { username: e.username, entity: e }
  }
  return null
}

function carriedEdibleFoodPoints (bot) {
  if (!bot?.inventory || typeof bot.inventory.items !== 'function') return 20
  if (bot.registry?.foodsByName) return survive.foodPoints(bot)
  let pts = 0
  for (const item of bot.inventory.items()) {
    if (!item || item.count <= 0) continue
    if (!agentData.FOODS.includes(item.name) || item.name === 'chicken') continue
    pts += 2 * item.count
  }
  return pts
}

function hasCarriedBedItem (bot) {
  if (!bot?.inventory || typeof bot.inventory.items !== 'function') return false
  return bot.inventory.items().some(i => i && i.count > 0 && (i.name === 'bed' || /_bed$/.test(i.name)))
}

async function runCombatUnderSafety (agent, fn) {
  if (typeof agent?.safety?.runExclusive === 'function') {
    return agent.safety.runExclusive('fight', fn)
  }
  return fn()
}

function findThreatNearEscort (bot, playerEntity, { centerPos = null, protectRadius = 12, selfRadius = 8 } = {}) {
  const pos = bot?.entity?.position
  if (!pos || !bot?.entities) return null
  const dead = typeof bot.on === 'function' && typeof combat.deadEntities === 'function' ? combat.deadEntities(bot) : new Set()
  const countItem = (name) => Array.isArray(bot.inventory?.slots)
    ? inventory.count(bot, name)
    : (bot.inventory?.items?.() || []).reduce((s, i) => s + (i?.name === name ? (i.count || 0) : 0), 0)
  const hasBow = countItem('bow') > 0 && countItem('arrow') > 0
  let nearBuild = null
  const refPos = centerPos || playerEntity?.position || null
  let best = null
  let bestScore = Infinity
  for (const e of Object.values(bot.entities)) {
    if (!e || e === bot.entity || !e.position || dead.has(e)) continue
    if (e.health !== undefined && e.health <= 0) continue
    if (e.name === 'warden' || classifyPhobia(e)) continue
    if (!combat.isHostile(e)) continue
    if (e.name === 'creeper' && !hasBow) {
      if (nearBuild === null) {
        nearBuild = typeof bot.blockAt === 'function' ? dig.nearStructure(bot) : false
      }
      if (nearBuild) continue
    }
    const botDist = e.position.distanceTo(pos)
    const refDist = refPos ? e.position.distanceTo(refPos) : Infinity
    if (refDist > protectRadius && botDist > selfRadius) continue
    if (playerEntity?.position && !centerPos && pos.distanceTo(playerEntity.position) > 22 && refDist > 6) continue
    const score = Math.min(refDist, botDist)
    if (score < bestScore) {
      bestScore = score
      best = e
    }
  }
  return best
}

/**
 * Physically interact with a nearby bed to set the bot's vanilla server respawn point and persist lastBed in memory.
 */
async function claimNearbyBed (agent, { x, y, z, radius = 16, memory = null, stayAsleepAtNight = false, signal } = {}) {
  const bot = agent?.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  const curDim = bot.game?.dimension || 'overworld'
  if (curDim !== 'overworld') {
    return { ok: false, error: `Cannot claim or use a bed in ${curDim} (beds explode outside the Overworld).` }
  }
  const isBed = (b) => Boolean(b && (bot.isABed?.(b) || b.name === 'bed' || /_bed$/.test(b.name || '')))
  const isOccupied = (b) => Boolean(bot.parseBedMetadata?.(b)?.occupied)

  let bedBlock = null
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && typeof bot.blockAt === 'function') {
    const base = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
    for (let dy = -1; dy <= 1 && !bedBlock; dy++) {
      for (let dx = -2; dx <= 2 && !bedBlock; dx++) {
        for (let dz = -2; dz <= 2 && !bedBlock; dz++) {
          const b = bot.blockAt(base.offset(dx, dy, dz))
          if (isBed(b) && !isOccupied(b)) bedBlock = b
        }
      }
    }
  }
  if (!bedBlock) {
    const candidate = restSkill.bedNear(bot, radius)
    if (candidate && !isOccupied(candidate)) bedBlock = candidate
  }

  if (!bedBlock) {
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      memory?.setLastBed?.({ x, y, z, dimension: bot.game?.dimension || 'overworld' })
      return { ok: true, spawnSet: false, recordedOnly: true, position: { x: Math.round(x), y: Math.round(y), z: Math.round(z) } }
    }
    return { ok: false, error: `No unoccupied bed found within ${radius} blocks.` }
  }

  const center = bedBlock.position.offset(0.5, 0.5, 0.5)
  if (bot.entity.position.distanceTo(center) > 3.5) {
    await walkToPosition(agent, bedBlock.position, {
      range: 2,
      timeout: 15000,
      signal,
      allowDigFallback: false
    }).catch(() => {})
  }
  if (bot.entity.position.distanceTo(center) > 5.0) {
    memory?.setLastBed?.({ x: bedBlock.position.x, y: bedBlock.position.y, z: bedBlock.position.z, dimension: bot.game?.dimension || 'overworld' })
    return { ok: false, recordedOnly: true, error: 'Could not reach bed within interaction range.' }
  }

  let activated = false
  if (typeof bot.activateBlock === 'function') {
    await bot.activateBlock(bedBlock)
    activated = true
    await sleep(350, signal)
    if (bot.isSleeping && !(stayAsleepAtNight && isNight(bot))) {
      await bot.wake?.().catch(() => {})
    }
  }
  const pos = { x: bedBlock.position.x, y: bedBlock.position.y, z: bedBlock.position.z }
  memory?.setLastBed?.({ ...pos, dimension: bot.game?.dimension || 'overworld' })
  return { ok: true, spawnSet: activated, position: pos }
}

/**
 * Run a skill via Agent#run while linking an external AbortSignal (so chat commands can preempt immediately).
 */
async function runAgentSkill (agent, skill, args, { signal, timeout = 300000, retries = 1 } = {}) {
  if (signal?.aborted) throw new Error('aborted')
  const onAbort = () => {
    try { agent._abortTask?.(new Error('preempted by new command')) } catch {}
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await agent.run(skill, args, { timeout, retries })
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

const walkMovementsCache = new WeakMap()

function createWalkMovements (bot, extra = {}) {
  navigate.ensurePathfinder(bot)
  const hasExtra = extra && Object.keys(extra).length > 0
  if (!hasExtra && walkMovementsCache.has(bot)) return walkMovementsCache.get(bot)
  const moves = navigate.movements(bot, {
    canDig: false,
    allow1by1towers: false,
    allowSprinting: true,
    scafoldingBlocks: [],
    liquidCost: 4,
    ...extra
  })
  if (!hasExtra && Array.isArray(moves?.exclusionAreasBreak)) {
    walkMovementsCache.set(bot, moves)
  }
  return moves
}

/**
 * Walk to a position without breaking blocks first (using doors/stairs), falling back to default navigate only if unreachable.
 */
async function walkToPosition (agent, position, { range = 2, goal = 'near', timeout = 90000, signal, allowDigFallback = true } = {}) {
  const bot = agent.bot
  const here = bot.entity?.position
  const destVec = new Vec3(Math.floor(position.x), Math.floor(position.y ?? here?.y ?? 64), Math.floor(position.z))
  const inProtectedBase = Boolean(
    (here && world.isProtected(bot, here.floored())) ||
    world.isProtected(bot, destVec)
  )
  const effectiveDigFallback = allowDigFallback && !inProtectedBase
  const distXZ = here ? Math.hypot(position.x - here.x, position.z - here.z) : 0
  if (distXZ > 48) {
    if (effectiveDigFallback) {
      if (dig.nearStructure(bot) || world.isProtected(bot, here?.floored?.())) {
        await dig.exitStructure(bot, { signal, toward: new Vec3(position.x, position.y ?? here.y, position.z) }).catch((err) => {
          if (signal?.aborted || err?.code === 'ABORTED') throw err
        })
      }
      return runAgentSkill(agent, 'navigate', { position, range, goal, timeout }, { signal, timeout })
    }
    const walkMovesLong = createWalkMovements(bot)
    const r = await navigate.goto(bot, navigate.goalFor({ position, range, goal }, bot), {
      signal,
      movements: walkMovesLong,
      timeout,
      attempts: 2,
      legs: true,
      escape: false
    })
    const p = bot.entity.position
    return { reached: true, position: { x: p.x, y: p.y, z: p.z }, ms: r.ms }
  }

  const walkMoves = createWalkMovements(bot)
  try {
    const r = await navigate.goto(bot, navigate.goalFor({ position, range, goal }, bot), {
      signal,
      movements: walkMoves,
      timeout: Math.min(timeout, 12000),
      attempts: 1,
      legs: false,
      escape: false
    })
    const p = bot.entity.position
    return { reached: true, position: { x: p.x, y: p.y, z: p.z }, ms: r.ms }
  } catch (err) {
    if (signal?.aborted || err?.code === 'ABORTED' || /preempted|aborted/i.test(err?.message || '')) throw err
    if (!effectiveDigFallback) throw err
    return runAgentSkill(agent, 'navigate', { position, range, goal, timeout }, { signal, timeout })
  }
}

/**
 * Continuously follow and protect a player until aborted or the player leaves.
 */
async function followPlayer (agent, {
  username,
  range = 3,
  protect = true,
  protectRadius = 12,
  autoSleep = false,
  memory = null,
  onRequestFood = null,
  onFoodReceived = null,
  exitOnDisconnectMs = 0,
  signal
}) {
  const bot = agent.bot
  navigate.ensurePathfinder(bot)
  const walkMoves = createWalkMovements(bot)
  const terrainMoves = navigate.movements(bot, { allowSprinting: true, allow1by1towers: false, scafoldingBlocks: [] })
  let lastNotice = 0
  let activeEntity = null
  let goalActive = false
  let lastPathStatus = null
  let lastPos = bot.entity?.position?.clone() || null
  let lastMovedAt = Date.now()
  let terrainUntil = 0
  let usingTerrain = false
  let activeMode = null
  let lastLegAt = 0
  let lastKnownPos = null
  let lastSeenOnlineAt = Date.now()
  let lastFoodAskAt = 0
  let waitingForFoodAck = false
  let foodPickupUntil = 0
  let sleepRetryAfter = 0

  const onPathUpdate = (r) => {
    if (r?.status === 'noPath' || r?.status === 'timeout') lastPathStatus = r.status
  }
  bot.on?.('path_update', onPathUpdate)

  try {
    while (!signal?.aborted) {
      if (agent.safety?.busy) {
        goalActive = false
        lastPathStatus = null
        await agent.safety.idle(signal).catch(() => {})
        lastMovedAt = Date.now()
        continue
      }
      const player = findPlayer(bot, username)
      const entity = player?.entity
      const pos = bot.entity.position
      const now = Date.now()

      if (player || entity) lastSeenOnlineAt = now

      if (entity?.position) {
        lastKnownPos = entity.position.clone()
      }

      // Check food reserve status & thank player when rations arrive
      const foodPts = carriedEdibleFoodPoints(bot)
      if (waitingForFoodAck && foodPts > 0) {
        waitingForFoodAck = false
        foodPickupUntil = 0
        try { onFoodReceived?.({ username: player?.username || username, foodPoints: foodPts }) } catch {}
      }

      // If seated in a boat, stay seated near player or dismount when player moves far away
      if (bot.vehicle) {
        const riderDist = entity?.position ? pos.distanceTo(entity.position) : Infinity
        if (entity?.position && riderDist <= 8) {
          goalActive = false
          await sleep(600, signal)
          continue
        }
        try { bot.moveVehicle?.(0, 0) } catch {}
        try { bot.dismount?.() } catch {}
        goalActive = false
        await sleep(300, signal)
        continue
      }

      // Active bodyguard instinct: intercept hostiles threatening the followed player or bot
      if (protect && !bot.vehicle) {
        const threat = findThreatNearEscort(bot, entity, { protectRadius, selfRadius: 8 })
        if (threat) {
          if (goalActive) {
            try { bot.pathfinder.setGoal(null) } catch {}
            goalActive = false
          }
          activeEntity = null
          activeMode = null
          await runCombatUnderSafety(agent, async () => {
            await combat.equipForCombat(bot, { armor: true, shield: true }).catch(() => {})
            await combat.fight(bot, threat, {
              safe: true,
              eat: true,
              maxChase: Math.max(10, protectRadius + 2),
              timeout: 15000,
              signal
            }).catch(() => {})
          })
          lastMovedAt = Date.now()
          continue
        }
      }

      // Nighttime companion sleep instinct when near player & a bed (wakes if player walks away)
      if (autoSleep && !bot.vehicle && isNight(bot) && now >= sleepRetryAfter && entity?.position && pos.distanceTo(entity.position) <= 18) {
        const nearBed = hasCarriedBedItem(bot) || restSkill.bedNear(bot, 28)
        if (nearBed) {
          if (goalActive) {
            try { bot.pathfinder.setGoal(null) } catch {}
            goalActive = false
          }
          activeEntity = null
          activeMode = null
          sleepRetryAfter = Date.now() + 90000
          const restRes = await runAgentSkill(agent, 'rest', { shelter: false }, { signal, timeout: 18000 }).catch(() => null)
          if (restRes?.rested === 'slept' && bot.entity?.position) {
            const b = restSkill.bedNear(bot, 8)
            if (b?.position) memory?.setLastBed?.({ x: b.position.x, y: b.position.y, z: b.position.z, dimension: bot.game?.dimension || 'overworld' })
          } else if (bot.isSleeping) {
            await bot.wake?.().catch(() => {})
          }
          lastMovedAt = Date.now()
          continue
        } else {
          sleepRetryAfter = now + 15000
        }
      }

      // Out-of-rations polite food request + picking up tossed food near player
      if (!bot.vehicle && entity?.position) {
        const playerDist = pos.distanceTo(entity.position)
        const hungry = (bot.food ?? 20) <= 12 || ((bot.health ?? 20) < 15 && (bot.food ?? 20) < 18)
        if (foodPts <= 0 && hungry && playerDist <= 14 && onRequestFood && (lastFoodAskAt === 0 || now - lastFoodAskAt >= 180000)) {
          lastFoodAskAt = now
          waitingForFoodAck = true
          foodPickupUntil = now + 25000
          if (goalActive) {
            try { bot.pathfinder.setGoal(null) } catch {}
            goalActive = false
          }
          try { await bot.lookAt?.(entity.position.offset(0, 1.5, 0), false) } catch {}
          try {
            onRequestFood({
              username: player?.username || username,
              food: Math.round(bot.food ?? 0),
              health: Math.round(bot.health ?? 20)
            })
          } catch {}
          await sleep(1200, signal)
        }
        if ((now < foodPickupUntil || (foodPts <= 0 && hungry)) && playerDist <= 10) {
          const hasDroppedNear = Object.values(bot.entities || {}).some(e =>
            e && e !== bot.entity && e.position &&
            (e.name === 'item' || e.name === 'item_entity') &&
            e.position.distanceTo(pos) <= 6
          )
          if (hasDroppedNear) {
            if (goalActive) {
              try { bot.pathfinder.setGoal(null) } catch {}
              goalActive = false
            }
            await dig.pickupNear(bot, pos.clone(), { signal, radius: 6, wait: 150, timeout: 2500 }).catch(() => {})
            lastMovedAt = Date.now()
          }
        }
      }

      let targetPos = entity?.position || null
      if (!targetPos) {
        if (lastKnownPos && pos.distanceTo(lastKnownPos) > 6) {
          targetPos = lastKnownPos
        } else {
          lastKnownPos = null
          const loc = bot._playerLocator?.getLocation?.(username, { maxAgeMs: 10 * 60 * 1000 })
          const sameDim = !loc?.dimension || !bot.game?.dimension || loc.dimension === bot.game.dimension
          if (loc && sameDim && Math.hypot(loc.x - pos.x, loc.z - pos.z) > 8) {
            targetPos = new Vec3(loc.x, loc.y ?? pos.y, loc.z)
            lastSeenOnlineAt = now
          } else {
            if (goalActive) {
              bot.pathfinder.setGoal(null)
              goalActive = false
            }
            activeEntity = null
            activeMode = null
            if (!player && exitOnDisconnectMs > 0 && now - lastSeenOnlineAt >= exitOnDisconnectMs) {
              return { ok: true, status: 'player_left', following: username }
            }
            if (now - lastNotice > 15000) {
              lastNotice = now
              agent.event?.('log', { msg: `follow: waiting for ${username} to come within render distance` })
            }
            await sleep(1000, signal)
            continue
          }
        }
      }

      if (!lastPos || pos.distanceTo(lastPos) > 0.6) {
        lastPos = pos.clone()
        lastMovedAt = now
      }
      const dist = pos.distanceTo(targetPos)
      const trackingEntity = entity && targetPos === entity.position
      if (dist <= range + 1.5) {
        lastMovedAt = now
        lastPathStatus = null
      } else if (lastPathStatus === 'noPath' || lastPathStatus === 'timeout' || now - lastMovedAt > 4500) {
        lastPathStatus = null
        lastMovedAt = now
        if (dig.nearStructure(bot)) {
          await navigate.throughDoor(bot, pos.floored(), signal, targetPos).catch(() => {})
        } else {
          if (usingTerrain) {
            try { bot.pathfinder.setGoal(null) } catch {}
            await navigate.unstick(bot, { signal, toward: targetPos, canDig: true }).catch(() => {})
          }
          terrainUntil = Date.now() + 10000
        }
        goalActive = false
      }

      const wantTerrain = Date.now() < terrainUntil && !dig.nearStructure(bot)
      const wantMode = !trackingEntity || dist > 24 ? 'leg' : 'follow'
      if (
        !goalActive ||
        (trackingEntity ? entity : null) !== activeEntity ||
        wantTerrain !== usingTerrain ||
        wantMode !== activeMode ||
        (wantMode === 'leg' && now - lastLegAt > 4000)
      ) {
        bot.pathfinder.setMovements(wantTerrain ? terrainMoves : walkMoves)
        if (wantMode === 'leg') {
          const dx = targetPos.x - pos.x
          const dz = targetPos.z - pos.z
          const xz = Math.hypot(dx, dz) || 1
          const step = Math.min(20, xz)
          const wx = pos.x + (dx / xz) * step
          const wz = pos.z + (dz / xz) * step
          bot.pathfinder.setGoal(new goals.GoalNearXZ(wx, wz, 3), false)
          lastLegAt = now
        } else {
          bot.pathfinder.setGoal(new goals.GoalFollow(entity, range), true)
        }
        activeEntity = trackingEntity ? entity : null
        usingTerrain = wantTerrain
        activeMode = wantMode
        goalActive = true
      }
      await sleep(600, signal)
      if (bot._autoLight && !agent.safety?.busy && !bot.vehicle) {
        await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
      }
    }
  } finally {
    bot.removeListener?.('path_update', onPathUpdate)
    try { bot.pathfinder?.setGoal(null) } catch {}
    try { bot.clearControlStates() } catch {}
  }
  return { ok: true, status: 'stopped', following: username }
}

/**
 * Guard a player (or current location if no username) by fighting off nearby hostiles.
 */
async function guardArea (agent, { username, radius = 14, signal }) {
  const bot = agent.bot
  if (!bot?.entity?.position) return { ok: false, error: 'Bot is not spawned.' }
  navigate.ensurePathfinder(bot)
  const moves = createWalkMovements(bot)
  const anchor = bot.entity.position.clone()
  let lastKnownCenter = anchor.clone()
  await combat.equipForCombat(bot, { armor: true, shield: true }).catch(() => {})
  let lastGoalPos = null

  try {
    while (!signal?.aborted) {
      if (!bot.entity?.position) {
        await sleep(500, signal)
        continue
      }
      if (agent.safety?.busy) {
        lastGoalPos = null
        await agent.safety.idle(signal).catch(() => {})
        continue
      }
      if (bot.vehicle) {
        lastGoalPos = null
        await sleep(600, signal)
        continue
      }
      const targetPlayer = username ? findPlayer(bot, username)?.entity : null
      if (targetPlayer?.position) {
        lastKnownCenter = targetPlayer.position.clone()
      }
      const center = username ? lastKnownCenter : anchor
      const hostile = findThreatNearEscort(bot, targetPlayer, {
        centerPos: center,
        protectRadius: radius + 2,
        selfRadius: Math.min(radius, 10)
      })
      if (hostile) {
        lastGoalPos = null
        try { bot.pathfinder.setGoal(null) } catch {}
        await runCombatUnderSafety(agent, async () => {
          await combat.equipForCombat(bot, { armor: true, shield: true }).catch(() => {})
          await combat.fight(bot, hostile, { safe: true, eat: true, maxChase: radius + 8, timeout: 20000, signal }).catch(() => {})
        })
        continue
      }
      if (bot.entity.position.distanceTo(center) > 4) {
        if (!lastGoalPos || lastGoalPos.distanceTo(center) > 2) {
          bot.pathfinder.setMovements(moves)
          bot.pathfinder.setGoal(new goals.GoalNear(center.x, center.y, center.z, 3), false)
          lastGoalPos = center.clone()
        }
      } else if (lastGoalPos !== null) {
        lastGoalPos = null
        try { bot.pathfinder.setGoal(null) } catch {}
      }
      await sleep(600, signal)
      if (bot._autoLight && !agent.safety?.busy && !bot.vehicle) {
        await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
      }
    }
  } finally {
    try { bot.pathfinder?.setGoal(null) } catch {}
    try { bot.clearControlStates() } catch {}
  }
  return { status: 'stopped', guarding: username || 'area' }
}

async function surfaceIfNeededFor (agent, targetPos, signal) {
  const bot = agent.bot
  if (!bot?.entity || !targetPos) return
  const distXZ = Math.hypot((targetPos.x ?? 0) - bot.entity.position.x, (targetPos.z ?? 0) - bot.entity.position.z)
  if ((targetPos.y - bot.entity.position.y > 10 || distXZ > 48) && !survive.underOpenSky(bot)) {
    await runAgentSkill(agent, 'surface', {}, { signal, timeout: 120000 }).catch(() => {})
  }
}

async function goToPlayer (agent, { username, range = 2, signal }) {
  const bot = agent.bot
  let player = findPlayer(bot, username)
  if (!player?.entity) {
    const loc = bot._playerLocator?.getLocation?.(username)
    if (!loc) {
      return { ok: false, needsCoordinates: true, error: `Player "${username}" is not currently visible or tracked. Please share your coordinates (X, Y, Z) so I can head there.` }
    }
    const myDim = bot.game?.dimension || 'overworld'
    if (loc.dimension && loc.dimension !== myDim) {
      return { ok: false, error: `Player "${username}" is in ${loc.dimension} (I am in ${myDim}).` }
    }
    await surfaceIfNeededFor(agent, loc, signal)
    const dist = bot.entity?.position ? Math.hypot(loc.x - bot.entity.position.x, loc.z - bot.entity.position.z) : 0
    const navTimeout = Math.min(480000, Math.max(120000, Math.round(dist * 550)))
    await walkToPosition(agent, { x: loc.x, y: loc.y, z: loc.z }, { range: Math.max(range, 3), goal: 'near', timeout: navTimeout, signal })
    player = findPlayer(bot, username)
    if (!player?.entity) {
      const p = bot.entity.position
      return { reached: true, via: loc.source, note: `Reached ${loc.source} coordinates for ${username}.`, position: { x: p.x, y: p.y, z: p.z } }
    }
    if (player.entity.position.distanceTo(bot.entity.position) <= range + 1.5) {
      const p = bot.entity.position
      return { reached: true, via: loc.source, position: { x: p.x, y: p.y, z: p.z } }
    }
  }
  await surfaceIfNeededFor(agent, player.entity.position, signal)
  const fresh = findPlayer(bot, username)
  const p = fresh?.entity?.position || player.entity.position
  return walkToPosition(agent, { x: p.x, y: p.y, z: p.z }, { range, goal: 'near', timeout: 120000, signal })
}

async function dropItems (agent, { item, items, count = 1, toPlayer, signal }) {
  const bot = agent.bot
  const specs = []
  if (Array.isArray(items) && items.length) {
    const defaultBatchCount = count === 'all' ? 0 : (Number.isFinite(Number(count)) && arguments[1]?.count !== undefined ? Number(count) : 0)
    for (const entry of items) {
      if (typeof entry === 'string') {
        specs.push({ item: entry, count: defaultBatchCount })
      } else if (entry && typeof entry === 'object' && entry.item) {
        specs.push({ item: entry.item, count: entry.count === 'all' ? 0 : (entry.count ?? defaultBatchCount) })
      }
    }
  } else if (item) {
    specs.push({ item, count: count === 'all' ? 0 : Number(count) })
  }

  if (!specs.length) {
    return { ok: false, error: 'Specify an item or items list to drop.' }
  }

  const backpack = (bot.inventory?.items?.() || []).filter(i => i && (i.slot === undefined || (i.slot >= 9 && i.slot <= 44)))
  const resolved = []
  const missing = []
  for (const spec of specs) {
    const queryLower = String(spec.item || '').toLowerCase()
    const matches = backpack.filter(i => i.name.toLowerCase() === queryLower)
    if (!matches.length) {
      missing.push(spec.item)
      continue
    }
    const found = matches[0]
    const total = matches.reduce((s, it) => s + (it.count || 1), 0)
    const rawCount = Number(spec.count)
    const amount = !Number.isFinite(rawCount) || rawCount <= 0 ? total : Math.min(rawCount, total)
    if (amount > 0 && !resolved.some(r => r.name === found.name)) {
      resolved.push({ type: found.type, name: found.name, amount })
    }
  }

  if (!resolved.length) {
    return { ok: false, error: `I don't have any ${missing.join(', ')}.` }
  }

  if (toPlayer) {
    let player = findPlayer(bot, toPlayer)
    if (!player?.entity) {
      const loc = bot._playerLocator?.getLocation?.(toPlayer)
      if (loc && (!loc.dimension || loc.dimension === (bot.game?.dimension || 'overworld'))) {
        await walkToPosition(agent, { x: loc.x, y: loc.y, z: loc.z }, { range: 3, goal: 'near', timeout: 120000, signal }).catch(() => {})
        player = findPlayer(bot, toPlayer)
      }
    }
    if (!player?.entity) {
      return { ok: false, error: `Player "${toPlayer}" is not visible nearby or tracked closely enough; kept items safely in inventory.` }
    }
    await surfaceIfNeededFor(agent, player.entity.position, signal)
    const fresh = findPlayer(bot, toPlayer)
    if (!fresh?.entity) {
      return { ok: false, error: `Lost sight of "${toPlayer}"; kept items safely in inventory.` }
    }
    const p = fresh.entity.position
    try {
      await walkToPosition(agent, { x: p.x, y: p.y, z: p.z }, { range: 2.5, goal: 'near', timeout: 90000, signal })
    } catch (err) {
      return { ok: false, error: `Could not reach "${toPlayer}" (${err.message}); kept items safely in inventory.` }
    }
    const after = findPlayer(bot, toPlayer)
    if (!after?.entity || after.entity.position.distanceTo(bot.entity.position) > 8) {
      return { ok: false, error: `Too far from "${toPlayer}" to toss items safely; kept items in inventory.` }
    }
    await bot.lookAt(after.entity.position.offset(0, 1.85, 0), true).catch(() => {})
  }

  const dropped = {}
  for (const entry of resolved) {
    if (signal?.aborted) break
    await bot.toss(entry.type, null, entry.amount)
    dropped[entry.name] = entry.amount
  }
  if (toPlayer && !signal?.aborted) await sleep(250, signal)

  return {
    ok: true,
    dropped,
    ...(resolved.length === 1 ? { item: resolved[0].name, count: resolved[0].amount } : {}),
    ...(missing.length ? { missing } : {})
  }
}

const CROP_SPECS = {
  wheat: { block: 'wheat', seed: 'wheat_seeds' },
  carrots: { block: 'carrots', seed: 'carrot' },
  carrot: { block: 'carrots', seed: 'carrot' },
  potatoes: { block: 'potatoes', seed: 'potato' },
  potato: { block: 'potatoes', seed: 'potato' },
  beetroot: { block: 'beetroot', seed: 'beetroot_seeds' },
  beetroots: { block: 'beetroot', seed: 'beetroot_seeds' }
}

const HOE_NAMES = ['netherite_hoe', 'diamond_hoe', 'iron_hoe', 'copper_hoe', 'stone_hoe', 'golden_hoe', 'wooden_hoe']
const SEED_PRIORITY = ['wheat_seeds', 'carrot', 'potato', 'beetroot_seeds']
const COMPOSTABLE_ITEMS = ['leaf_litter', 'wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'poppy', 'dandelion', 'oak_sapling', 'dark_oak_sapling', 'birch_sapling', 'spruce_sapling', 'wheat', 'carrot', 'potato', 'apple', 'bread', 'sugar_cane', 'kelp']

function isMatureCrop (block) {
  if (!block || !['wheat', 'carrots', 'potatoes', 'beetroot'].includes(block.name)) return false
  const props = block.getProperties?.()
  if (props && typeof props.growth === 'number') return props.growth >= 7
  return Number(block.metadata) >= 7
}

function findBestSeed (bot, crop) {
  const key = String(crop || 'any').toLowerCase()
  if (CROP_SPECS[key]) {
    const specific = inventory.find(bot, CROP_SPECS[key].seed)
    if (specific) return specific
  }
  for (const name of SEED_PRIORITY) {
    const item = inventory.find(bot, name)
    if (item) return item
  }
  return null
}

function findHoe (bot) {
  for (const name of HOE_NAMES) {
    const item = inventory.find(bot, name)
    if (item) return item
  }
  return null
}

function createFarmMovements (bot) {
  navigate.ensurePathfinder(bot)
  return navigate.movements(bot, { canDig: false, allowParkour: false, liquidCost: 20 })
}

/**
 * Harvest mature crops, plant seeds on empty farmland, and optionally till soil with a hoe.
 */
async function farmCrops (agent, { crop = 'any', count = 16, radius = 32, replant = true, mode = 'both', till = false, signal } = {}) {
  const bot = agent.bot
  const key = String(crop || 'any').toLowerCase()
  const targetBlocks = key === 'any' || key === 'all'
    ? ['wheat', 'carrots', 'potatoes', 'beetroot']
    : [CROP_SPECS[key]?.block || key]

  const matchingIds = targetBlocks
    .map(name => bot.registry.blocksByName?.[name]?.id)
    .filter(Boolean)
  if (!matchingIds.length) return { ok: false, error: `Unknown crop "${crop}".` }

  const farmMoves = createFarmMovements(bot)
  const skipped = new Set()
  let harvested = 0
  let replanted = 0
  let planted = 0
  let tilled = 0
  let harvestSincePickup = 0

  if (mode === 'both' || mode === 'harvest') {
    while (!signal?.aborted && harvested < count) {
      if (agent.safety?.busy) {
        await agent.safety.idle(signal).catch(() => {})
        continue
      }
      const candidates = bot.findBlocks({
        matching: (b) => matchingIds.includes(b.type) && isMatureCrop(b) && !skipped.has(`${b.position.x},${b.position.y},${b.position.z}`),
        maxDistance: radius,
        count: 24
      })
      if (!candidates.length) break

      const pos = candidates[0]
      const k = `${pos.x},${pos.y},${pos.z}`
      try {
        await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
          signal,
          movements: farmMoves,
          timeout: 20000,
          attempts: 2,
          legs: false
        })
        const block = bot.blockAt(pos)
        if (!block || !isMatureCrop(block)) {
          skipped.add(k)
          continue
        }
        const cropName = block.name
        await bot.dig(block, true)
        harvested++
        harvestSincePickup++
        await sleep(300, signal)

        if (replant) {
          const spec = CROP_SPECS[cropName]
          const seedItem = spec ? inventory.find(bot, spec.seed) : null
          const below = bot.blockAt(pos.offset(0, -1, 0))
          const nowAt = bot.blockAt(pos)
          if (seedItem && below?.name === 'farmland' && (!nowAt || nowAt.name === 'air')) {
            await bot.equip(seedItem, 'hand').catch(() => {})
            await bot.placeBlock(below, new Vec3(0, 1, 0)).then(() => { replanted++ }).catch(() => {})
          }
        }
        if (harvestSincePickup >= 3) {
          harvestSincePickup = 0
          await dig.pickupNear(bot, pos.offset(0.5, 0.5, 0.5), { signal, radius: 4, wait: 120, timeout: 1500 }).catch(() => {})
        }
      } catch {
        skipped.add(k)
      }
    }
    if (harvestSincePickup > 0 && !signal?.aborted && bot.entity?.position) {
      await dig.pickupNear(bot, bot.entity.position.clone(), { signal, radius: 5, wait: 150, timeout: 1500 }).catch(() => {})
    }
  }

  // Optionally till nearby dirt/grass_block near water when asked to create farmland
  const farmlandId = bot.registry.blocksByName?.farmland?.id
  if (till && !signal?.aborted) {
    const hoe = findHoe(bot)
    const dirtId = bot.registry.blocksByName?.dirt?.id
    const grassId = bot.registry.blocksByName?.grass_block?.id
    const soilIds = [dirtId, grassId].filter(Boolean)
    if (hoe && soilIds.length) {
      const tillTarget = Math.min(count, 12)
      const tillSkipped = new Set()
      while (!signal?.aborted && tilled < tillTarget) {
        const activeHoe = findHoe(bot)
        if (!activeHoe) break
        if (agent.safety?.busy) {
          await agent.safety.idle(signal).catch(() => {})
          continue
        }
        const candidates = bot.findBlocks({
          matching: (b) => {
            if (!soilIds.includes(b.type)) return false
            if (world.isProtected(bot, b.position)) return false
            const k = `${b.position.x},${b.position.y},${b.position.z}`
            if (tillSkipped.has(k)) return false
            const above = bot.blockAt(b.position.offset(0, 1, 0))
            if (!above || above.name !== 'air') return false
            return true
          },
          maxDistance: Math.min(radius, 16),
          count: 16
        })
        if (!candidates.length) break
        // Prefer soil within 4 blocks of water
        const waterId = bot.registry.blocksByName?.water?.id
        const waters = waterId ? bot.findBlocks({ matching: waterId, maxDistance: Math.min(radius, 20), count: 8 }) : []
        if (waters.length) {
          candidates.sort((a, b) => {
            const da = Math.min(...waters.map(w => Math.max(Math.abs(a.x - w.x), Math.abs(a.z - w.z)) + Math.abs(a.y - w.y) * 3))
            const db = Math.min(...waters.map(w => Math.max(Math.abs(b.x - w.x), Math.abs(b.z - w.z)) + Math.abs(b.y - w.y) * 3))
            return da - db
          })
        }
        const pos = candidates[0]
        const k = `${pos.x},${pos.y},${pos.z}`
        try {
          await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
            signal,
            movements: farmMoves,
            timeout: 15000,
            attempts: 2,
            legs: false
          })
          const soil = bot.blockAt(pos)
          const above = bot.blockAt(pos.offset(0, 1, 0))
          if (!soil || !soilIds.includes(soil.type) || world.isProtected(bot, pos) || above?.name !== 'air') {
            tillSkipped.add(k)
            continue
          }
          const freshHoe = findHoe(bot)
          if (!freshHoe) break
          await bot.equip(freshHoe, 'hand')
          await bot.activateBlock(soil, new Vec3(0, 1, 0))
          await sleep(200, signal)
          const after = bot.blockAt(pos)
          if (after?.name === 'farmland') {
            tilled++
          } else {
            tillSkipped.add(k)
          }
        } catch {
          tillSkipped.add(k)
        }
      }
    }
  }

  // Plant carried seeds on any empty farmland blocks nearby
  if ((mode === 'both' || mode === 'plant' || till) && farmlandId && !signal?.aborted) {
    const plantSkipped = new Set()
    while (!signal?.aborted && planted < count) {
      const seedItem = findBestSeed(bot, crop)
      if (!seedItem) break
      if (agent.safety?.busy) {
        await agent.safety.idle(signal).catch(() => {})
        continue
      }
      const empties = bot.findBlocks({
        matching: (b) => {
          if (b.type !== farmlandId) return false
          const k = `${b.position.x},${b.position.y},${b.position.z}`
          if (plantSkipped.has(k)) return false
          const above = bot.blockAt(b.position.offset(0, 1, 0))
          return above?.name === 'air'
        },
        maxDistance: radius,
        count: 24
      })
      if (!empties.length) break
      const pos = empties[0]
      const k = `${pos.x},${pos.y},${pos.z}`
      try {
        await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
          signal,
          movements: farmMoves,
          timeout: 15000,
          attempts: 2,
          legs: false
        })
        const farm = bot.blockAt(pos)
        const above = bot.blockAt(pos.offset(0, 1, 0))
        if (!farm || farm.type !== farmlandId || above?.name !== 'air') {
          plantSkipped.add(k)
          continue
        }
        const activeSeed = findBestSeed(bot, crop)
        if (!activeSeed) break
        await bot.equip(activeSeed, 'hand')
        await bot.placeBlock(farm, new Vec3(0, 1, 0))
        planted++
        await sleep(150, signal)
      } catch {
        plantSkipped.add(k)
      }
    }
  }

  if ((harvested > 0 || planted > 0) && !signal?.aborted) {
    await sleep(300, signal)
  }
  return { ok: true, crop, harvested, replanted, planted, tilled }
}

/**
 * Compost carried organic items (prioritizing leaf_litter or a requested item) into a nearby composter.
 */
async function compostItems (agent, { item = 'leaf_litter', count = 16, radius = 32, signal } = {}) {
  const bot = agent.bot
  const composterId = bot.registry.blocksByName?.composter?.id
  if (!composterId) return { ok: false, error: 'Composter block is unavailable in this registry.' }

  const pos = bot.findBlocks({ matching: composterId, maxDistance: radius, count: 1 })[0]
  if (!pos) {
    return { ok: false, error: 'No composter found within 32 blocks.' }
  }

  const farmMoves = createFarmMovements(bot)
  await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
    signal,
    movements: farmMoves,
    timeout: 30000,
    attempts: 2,
    legs: false
  })

  const priority = [item, ...COMPOSTABLE_ITEMS.filter(n => n !== item)]
  const pickCompostable = () => {
    for (const name of priority) {
      const found = inventory.find(bot, name)
      if (found) return found
    }
    return null
  }

  let deposited = 0
  let bonemealCollected = 0
  for (let i = 0; i < count + 4 && !signal?.aborted && deposited < count; i++) {
    const composter = bot.blockAt(pos)
    if (!composter || composter.type !== composterId) break
    const fill = composter.getProperties?.()?.composter_fill_level ?? composter.metadata ?? 0
    if (fill >= 8) {
      await bot.activateBlock(composter)
      bonemealCollected++
      await sleep(350, signal)
      continue
    }
    const stack = pickCompostable()
    if (!stack) break
    await bot.equip(stack, 'hand')
    await bot.activateBlock(composter)
    deposited++
    await sleep(250, signal)
  }

  const finalBlock = bot.blockAt(pos)
  const finalFill = finalBlock?.getProperties?.()?.composter_fill_level ?? finalBlock?.metadata ?? 0
  if (finalFill >= 8 && !signal?.aborted) {
    await bot.activateBlock(finalBlock).then(() => { bonemealCollected++ }).catch(() => {})
  }

  return { ok: deposited > 0 || bonemealCollected > 0, deposited, bonemealCollected, fillLevel: finalFill }
}

const CONTAINER_BLOCKS = [
  'chest', 'trapped_chest', 'barrel', 'ender_chest', 'shulker_box', 'undyed_shulker_box',
  'white_shulker_box', 'orange_shulker_box', 'magenta_shulker_box', 'light_blue_shulker_box',
  'yellow_shulker_box', 'lime_shulker_box', 'pink_shulker_box', 'gray_shulker_box',
  'light_gray_shulker_box', 'cyan_shulker_box', 'purple_shulker_box', 'blue_shulker_box',
  'brown_shulker_box', 'green_shulker_box', 'red_shulker_box', 'black_shulker_box',
  'copper_chest', 'exposed_copper_chest', 'weathered_copper_chest', 'oxidized_copper_chest',
  'waxed_copper_chest', 'waxed_exposed_copper_chest', 'waxed_weathered_copper_chest', 'waxed_oxidized_copper_chest'
]

function summarizeContainerItems (items) {
  const counts = {}
  for (const it of items || []) {
    if (!it?.name) continue
    counts[it.name] = (counts[it.name] || 0) + (it.count || 1)
  }
  return counts
}

/**
 * Inspect, withdraw from, or deposit items into the nearest (or targeted) chest/barrel/container.
 */
async function containerAction (agent, { action = 'inspect', item = 'all', count, x, y, z, radius = 32, signal } = {}) {
  const bot = agent.bot
  let pos = null
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
  } else {
    const ids = CONTAINER_BLOCKS.map(n => bot.registry.blocksByName?.[n]?.id).filter(Boolean)
    if (!ids.length) return { ok: false, error: 'No container blocks found in registry.' }
    pos = bot.findBlocks({ matching: ids, maxDistance: radius, count: 1 })[0] || null
  }
  if (!pos) return { ok: false, error: `No chest or container found within ${radius} blocks.` }

  const farmMoves = createFarmMovements(bot)
  await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
    signal,
    movements: farmMoves,
    timeout: 30000,
    attempts: 2,
    legs: false
  })

  const block = bot.blockAt(pos)
  if (!block || !CONTAINER_BLOCKS.includes(block.name)) {
    return { ok: false, error: `Block at (${pos.x}, ${pos.y}, ${pos.z}) is not an openable container.` }
  }

  let win = null
  try {
    win = await bot.openContainer(block)
    const contents = win.containerItems()
    const act = String(action || 'inspect').toLowerCase()

    if (act === 'inspect') {
      return {
        ok: true,
        action: 'inspect',
        container: block.name,
        at: { x: pos.x, y: pos.y, z: pos.z },
        items: summarizeContainerItems(contents)
      }
    }

    if (act === 'withdraw') {
      const withdrew = {}
      const targetName = item && item !== 'all' ? String(item).toLowerCase().trim() : null

      if (targetName && ['food', 'rations', 'eat', 'meal', 'snacks'].includes(targetName)) {
        const withdrewFood = {}
        const readyRe = /^(?:cooked_.*|bread|baked_potato|golden_carrot|apple|sweet_berries|melon_slice|pumpkin_pie|mushroom_stew|rabbit_stew|beetroot_soup|golden_apple)$/
        const rawRe = /^(?:beef|porkchop|mutton|chicken|rabbit|cod|salmon|potato|kelp)$/
        let remainingFood = count ? Math.max(1, Number(count)) : 16
        let tookReady = 0
        for (const st of contents.filter(it => it && readyRe.test(it.name))) {
          if (signal?.aborted || remainingFood <= 0 || bot.inventory.emptySlotCount() === 0) break
          const take = Math.min(st.count, remainingFood)
          const stName = st.name
          if (take <= 0) continue
          try {
            await win.withdraw(st.type, st.metadata ?? null, take, st.nbt)
            withdrewFood[stName] = (withdrewFood[stName] || 0) + take
            remainingFood -= take
            tookReady += take
          } catch {}
        }
        let tookRaw = 0
        for (const st of contents.filter(it => it && rawRe.test(it.name))) {
          if (signal?.aborted || remainingFood <= 0 || bot.inventory.emptySlotCount() === 0) break
          const take = Math.min(st.count, remainingFood)
          const stName = st.name
          if (take <= 0) continue
          try {
            await win.withdraw(st.type, st.metadata ?? null, take, st.nbt)
            withdrewFood[stName] = (withdrewFood[stName] || 0) + take
            remainingFood -= take
            tookRaw += take
          } catch {}
        }
        if (tookRaw > 0 && inventory.count(bot, 'coal') + inventory.count(bot, 'charcoal') < 4) {
          for (const st of contents.filter(it => it && (it.name === 'coal' || it.name === 'charcoal'))) {
            if (signal?.aborted || bot.inventory.emptySlotCount() === 0) break
            const take = Math.min(st.count, 8)
            const stName = st.name
            if (take <= 0) continue
            try {
              await win.withdraw(st.type, st.metadata ?? null, take, st.nbt)
              withdrewFood[stName] = (withdrewFood[stName] || 0) + take
              break
            } catch {}
          }
        }
        return {
          ok: Object.keys(withdrewFood).length > 0,
          action: 'withdraw',
          mode: 'food',
          container: block.name,
          withdrew: withdrewFood,
          needsCooking: tookRaw > 0 && tookReady === 0,
          ...(Object.keys(withdrewFood).length === 0 ? { error: `No edible or cookable food found in ${block.name}.` } : {})
        }
      }

      if (targetName && ['essentials', 'essential', 'basic', 'basics', 'kit', 'gear', 'tools', 'supplies'].includes(targetName)) {
        const tierOrder = ['netherite', 'diamond', 'iron', 'copper', 'stone', 'golden', 'wooden']
        const tierRank = (n) => {
          const m = String(n || '').match(/^([a-z]+)_/)
          const idx = m ? tierOrder.indexOf(m[1]) : -1
          return idx === -1 ? 99 : idx
        }
        const carriedCounts = inventory.counts(bot)
        const slots = bot.inventory?.slots || []
        const wornArmor = [5, 6, 7, 8].map(idx => slots[idx]).filter(Boolean)
        const offhandItem = slots[45] || null
        const desiredList = []
        for (const suffix of ['pickaxe', 'sword', 'axe', 'shovel', 'hoe', 'helmet', 'chestplate', 'leggings', 'boots']) {
          let bestCarriedRank = Infinity
          for (const [k, v] of Object.entries(carriedCounts)) {
            if (v > 0 && k.endsWith(`_${suffix}`)) {
              bestCarriedRank = Math.min(bestCarriedRank, tierRank(k))
            }
          }
          for (const w of wornArmor) {
            if (w?.name?.endsWith(`_${suffix}`)) {
              bestCarriedRank = Math.min(bestCarriedRank, tierRank(w.name))
            }
          }
          if (offhandItem?.name?.endsWith(`_${suffix}`)) {
            bestCarriedRank = Math.min(bestCarriedRank, tierRank(offhandItem.name))
          }
          const bestInChest = contents
            .filter(it => it?.name?.endsWith(`_${suffix}`))
            .sort((a, b) => tierRank(a.name) - tierRank(b.name))[0]
          if (bestInChest && tierRank(bestInChest.name) < bestCarriedRank) {
            desiredList.push({ stack: bestInChest, want: 1 })
          }
        }
        if (!(carriedCounts.shield > 0) && offhandItem?.name !== 'shield') {
          const sh = contents.find(it => it?.name === 'shield')
          if (sh) desiredList.push({ stack: sh, want: 1 })
        }
        const supplyQuotas = [
          { re: /^torch$/, max: 32 },
          { re: /^(?:cooked_.*|bread|baked_potato|golden_carrot|apple)$/, max: 16 },
          { re: /^(?:coal|charcoal)$/, max: 16 },
          { re: /^(?!stripped_).*_log$/, max: 16 },
          { re: /^crafting_table$/, max: 1 },
          { re: /^furnace$/, max: 1 },
          { re: /^(?:dirt|cobblestone)$/, max: 64 }
        ]
        for (const sq of supplyQuotas) {
          let have = Object.entries(carriedCounts).filter(([k]) => sq.re.test(k)).reduce((s, [, v]) => s + v, 0)
          for (const stItem of contents) {
            if (have >= sq.max) break
            if (!stItem || !sq.re.test(stItem.name)) continue
            const take = Math.min(stItem.count, sq.max - have)
            if (take > 0) {
              desiredList.push({ stack: stItem, want: take })
              have += take
            }
          }
        }
        for (const { stack, want } of desiredList) {
          if (signal?.aborted || bot.inventory.emptySlotCount() === 0) break
          const take = Math.min(stack.count, want)
          if (take <= 0) continue
          const stackName = stack.name
          try {
            await win.withdraw(stack.type, stack.metadata ?? null, take, stack.nbt)
            withdrew[stackName] = (withdrew[stackName] || 0) + take
          } catch {}
        }
        await combat.equipForCombat(bot, { armor: true, shield: true }).catch(() => {})
        return {
          ok: Object.keys(withdrew).length > 0,
          action: 'withdraw',
          mode: 'essentials',
          container: block.name,
          withdrew,
          ...(Object.keys(withdrew).length === 0 ? { error: 'No needed tools or basic supplies found in container.' } : {})
        }
      }

      let remainingBudget = count ? Math.max(1, Number(count)) : Infinity

      // Aggregate matching item stacks to avoid mutating slots mid-iteration
      const matches = contents.filter(it => it && (!targetName || it.name.toLowerCase() === targetName))
      if (!matches.length) {
        return {
          ok: false,
          error: targetName ? `No ${targetName} found in ${block.name}.` : `The ${block.name} is empty.`,
          items: summarizeContainerItems(contents)
        }
      }

      for (const stack of matches) {
        if (signal?.aborted || remainingBudget <= 0) break
        if (bot.inventory.emptySlotCount() === 0) break
        const take = Math.min(stack.count, remainingBudget)
        try {
          await win.withdraw(stack.type, stack.metadata ?? null, take, stack.nbt)
          withdrew[stack.name] = (withdrew[stack.name] || 0) + take
          remainingBudget -= take
        } catch (err) {
          if (Object.keys(withdrew).length === 0) {
            return { ok: false, error: err.message }
          }
          break
        }
      }

      return {
        ok: Object.keys(withdrew).length > 0,
        action: 'withdraw',
        container: block.name,
        withdrew,
        remainingInContainer: summarizeContainerItems(win.containerItems())
      }
    }

    if (act === 'deposit') {
      const deposited = {}
      const targetName = item && item !== 'all' && item !== 'surplus' ? String(item).toLowerCase() : null
      const keepRegex = /(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots|shield|bow|arrow|torch|bread|apple|bed)$|^cooked_/
      const allCarried = bot.inventory.items().filter(Boolean)
      let depositPlan = []
      if (targetName) {
        let matches = allCarried.filter(it => it.name.toLowerCase() === targetName)
        if (!matches.length) {
          const cleanedTerm = targetName.replace(/[_-]+/g, ' ').replace(/\b(?:materials?|items?|stuff)\b/g, '').trim()
          const parsedRule = cleanedTerm ? parseSignLabel(cleanedTerm) : null
          if (parsedRule && (parsedRule.role === 'category' || parsedRule.role === 'group')) {
            matches = allCarried.filter(it => itemMatchesChestRule(it.name, parsedRule) && !keepRegex.test(it.name))
          }
        }
        depositPlan = matches.map(st => ({ stack: st, maxPut: st.count }))
      } else if (item === 'surplus') {
        const tierOrder = ['netherite', 'diamond', 'iron', 'copper', 'stone', 'golden', 'wooden']
        const gearRank = (n) => {
          const m = String(n || '').match(/^([a-z]+)_/)
          const idx = m ? tierOrder.indexOf(m[1]) : -1
          return idx === -1 ? 99 : idx
        }
        const slots = bot.inventory?.slots || []
        const wornArmor = [5, 6, 7, 8].map(idx => slots[idx]).filter(Boolean)
        const offhandItem = slots[45] || null
        // Keep the single best carried item in each gear slot (unless equal/better is already worn); deposit extras & lower-tier spares
        const keepBestGear = new Set()
        for (const suffix of ['pickaxe', 'sword', 'axe', 'shovel', 'hoe', 'helmet', 'chestplate', 'leggings', 'boots']) {
          const bestWornRank = wornArmor
            .filter(w => w?.name?.endsWith(`_${suffix}`))
            .reduce((m, w) => Math.min(m, gearRank(w.name)), Infinity)
          const best = allCarried
            .filter(it => it.name.endsWith(`_${suffix}`))
            .sort((a, b) => gearRank(a.name) - gearRank(b.name))[0]
          if (best && gearRank(best.name) < bestWornRank) keepBestGear.add(best)
        }
        const keepBudget = {
          log: 8,
          planks: 64,
          stick: 8,
          coal: 8,
          crafting_table: 1,
          furnace: 1,
          shield: offhandItem?.name === 'shield' ? 0 : 1,
          bow: 1,
          bed: 1
        }
        const alwaysKeepRe = /(?:^arrow$|^torch$|^soul_torch$|^copper_torch$|^cooked_|^bread$|^apple$|^baked_potato$|^golden_carrot$)/
        const isGear = (n) => /_(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots)$/.test(n)
        for (const st of allCarried) {
          const n = st.name
          if (isGear(n)) {
            if (!keepBestGear.has(st)) depositPlan.push({ stack: st, maxPut: 1 })
            continue
          }
          if (alwaysKeepRe.test(n)) continue
          let keepKey = null
          if (/_log$/.test(n) && !/^stripped_/.test(n)) keepKey = 'log'
          else if (/_planks$/.test(n)) keepKey = 'planks'
          else if (n === 'stick') keepKey = 'stick'
          else if (n === 'coal' || n === 'charcoal') keepKey = 'coal'
          else if (n === 'crafting_table') keepKey = 'crafting_table'
          else if (n === 'furnace') keepKey = 'furnace'
          else if (n === 'shield') keepKey = 'shield'
          else if (n === 'bow') keepKey = 'bow'
          else if (n === 'bed' || /_bed$/.test(n)) keepKey = 'bed'

          if (keepKey) {
            const keepN = Math.min(st.count, keepBudget[keepKey])
            keepBudget[keepKey] -= keepN
            const extra = st.count - keepN
            if (extra > 0) depositPlan.push({ stack: st, maxPut: extra })
          } else {
            depositPlan.push({ stack: st, maxPut: st.count })
          }
        }
      } else {
        depositPlan = allCarried.map(st => ({ stack: st, maxPut: st.count }))
      }
      if (!depositPlan.length) {
        return { ok: false, error: targetName ? `No ${targetName} carried to deposit.` : 'No items to deposit.' }
      }
      let remainingBudget = count ? Math.max(1, Number(count)) : Infinity
      for (const { stack, maxPut } of depositPlan) {
        if (signal?.aborted || remainingBudget <= 0) break
        const put = Math.min(stack.count, maxPut, remainingBudget)
        if (put <= 0) continue
        const stackName = stack.name
        try {
          await win.deposit(stack.type, stack.metadata ?? null, put, stack.nbt)
          deposited[stackName] = (deposited[stackName] || 0) + put
          remainingBudget -= put
        } catch {
          break
        }
      }
      return {
        ok: Object.keys(deposited).length > 0,
        action: 'deposit',
        container: block.name,
        deposited
      }
    }

    return { ok: false, error: `Unsupported container action "${action}". Use inspect, withdraw, or deposit.` }
  } finally {
    if (win) {
      await Promise.resolve(win.close?.()).catch(() => {})
      await sleep(80, signal)
    }
  }
}

function isBoatEntity (entity) {
  return Boolean(entity?.name && /boat/i.test(entity.name))
}

function findNearestBoat (bot, { maxDistance = 24, nearPos = null } = {}) {
  const pos = bot?.entity?.position
  if (!pos) return null
  const ref = nearPos || pos
  let best = null
  let bestScore = Infinity
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || e === bot.entity || !e.position || !isBoatEntity(e)) continue
    if (e.position.distanceTo(pos) > maxDistance) continue
    const score = e.position.distanceTo(ref)
    if (score < bestScore) {
      bestScore = score
      best = e
    }
  }
  return best
}

function wrapAngleRad (a) {
  while (a > Math.PI) a -= 2 * Math.PI
  while (a < -Math.PI) a += 2 * Math.PI
  return a
}

/**
 * Board, dismount, place, or row a Bedrock boat.
 */
async function boatAction (agent, { action = 'board', username, x, y, z, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  const act = String(action || 'board').trim().toLowerCase()

  if (act === 'dismount' || act === 'exit' || act === 'leave') {
    if (!bot.vehicle) return { ok: true, status: 'not_in_boat' }
    try { bot.moveVehicle?.(0, 0) } catch {}
    try { bot.dismount?.() } catch {}
    for (let i = 0; i < 15 && bot.vehicle && !signal?.aborted; i++) {
      await sleep(100, signal)
    }
    return { ok: !bot.vehicle, status: bot.vehicle ? 'dismount_pending' : 'dismounted' }
  }

  let placedBoat = null
  let placedAt = null
  if (act === 'place' || act === 'place_and_board') {
    const boatItem = (bot.inventory?.items?.() || []).find(i => /_boat$|_raft$|^boat$/i.test(i.name || ''))
    if (!boatItem) return { ok: false, error: 'No boat item in inventory. Craft one first (e.g. oak_boat).' }

    let refBlock = null
    const waterIds = ['water', 'flowing_water'].map(n => bot.registry?.blocksByName?.[n]?.id).filter(Boolean)
    if (waterIds.length && typeof bot.findBlocks === 'function') {
      const waters = bot.findBlocks({ matching: waterIds, maxDistance: 10, count: 6 })
      for (const wp of waters) {
        const above = bot.blockAt?.(wp.offset(0, 1, 0))
        if (!above || above.name === 'air') {
          refBlock = bot.blockAt(wp)
          break
        }
      }
    }
    if (!refBlock && typeof bot.blockAt === 'function') {
      const yaw = bot.entity.yaw ?? 0
      const ahead = bot.entity.position.offset(-Math.sin(yaw) * 2, 0, -Math.cos(yaw) * 2).floored()
      for (const dy of [0, -1, 1]) {
        const cand = bot.blockAt(ahead.offset(0, dy, 0))
        const above = bot.blockAt(ahead.offset(0, dy + 1, 0))
        if (cand && cand.name !== 'air' && (!above || above.name === 'air')) {
          refBlock = cand
          break
        }
      }
    }
    if (!refBlock) return { ok: false, error: 'Could not find clear water or flat ground nearby to place a boat.' }

    placedAt = refBlock.position
    if (refBlock.position.distanceTo(bot.entity.position) > 4) {
      await walkToPosition(agent, refBlock.position, { range: 2.5, goal: 'near', timeout: 15000, signal, allowDigFallback: false }).catch(() => {})
    }
    await bot.equip?.(boatItem, 'hand').catch(() => {})
    const up = new Vec3(0, 1, 0)
    if (typeof bot.placeEntity === 'function') {
      placedBoat = await bot.placeEntity(refBlock, up)
    } else if (typeof bot.activateBlock === 'function') {
      await bot.activateBlock(refBlock, up)
    }
    if (act === 'place') return { ok: true, status: 'placed', item: boatItem.name }
    await sleep(300, signal)
  }

  if (act === 'board' || act === 'mount' || act === 'place_and_board') {
    if (bot.vehicle) return { ok: true, status: 'already_in_boat', vehicle: bot.vehicle.name || 'boat' }
    const nearPos = placedAt || (username ? findPlayer(bot, username)?.entity?.position : null)
    const boat = (placedBoat && isBoatEntity(placedBoat))
      ? placedBoat
      : findNearestBoat(bot, { maxDistance: 24, nearPos })
    if (!boat) return { ok: false, error: 'No boat found within 24 blocks.' }

    if (boat.position.distanceTo(bot.entity.position) > 3.2) {
      await walkToPosition(agent, { x: boat.position.x, y: boat.position.y, z: boat.position.z }, {
        range: 2,
        goal: 'near',
        timeout: 25000,
        signal,
        allowDigFallback: false
      }).catch(() => {})
    }
    await bot.lookAt?.(boat.position.offset(0, 0.3, 0), true).catch(() => {})
    try { bot.mount?.(boat) } catch {}
    for (let i = 0; i < 25 && !bot.vehicle && !signal?.aborted; i++) {
      if (i === 9) {
        try { bot.mount?.(boat) } catch {}
      }
      await sleep(100, signal)
    }
    if (!bot.vehicle) {
      return { ok: false, error: 'Could not board the boat (it may be full or out of reach).' }
    }
    return { ok: true, status: 'boarded', vehicle: bot.vehicle.name || 'boat' }
  }

  if (act === 'row' || act === 'steer') {
    if (!bot.vehicle) {
      const boarded = await boatAction(agent, { action: 'board', username, signal })
      if (!boarded.ok) return boarded
    }
    const resolveTarget = () => {
      if (x !== undefined && z !== undefined) return new Vec3(x, y ?? bot.entity.position.y, z)
      return username ? findPlayer(bot, username)?.entity?.position || null : null
    }
    if (!resolveTarget()) return { ok: false, error: 'Specify destination x,z or player username to row toward.' }

    const deadline = Date.now() + 60000
    let lastDist = Infinity
    let bestDist = Infinity
    let lastProgressAt = Date.now()
    let stuck = false
    try {
      while (!signal?.aborted && bot.vehicle && Date.now() < deadline) {
        const target = resolveTarget()
        if (!target) break
        const pos = bot.vehicle.position || bot.entity.position
        lastDist = Math.hypot(target.x - pos.x, target.z - pos.z)
        if (lastDist <= 4) break
        if (lastDist < bestDist - 0.35) {
          bestDist = lastDist
          lastProgressAt = Date.now()
        } else if (Date.now() - lastProgressAt >= 5000) {
          stuck = true
          break
        }
        const desiredYaw = Math.atan2(-(target.x - pos.x), -(target.z - pos.z))
        const currentYaw = bot.vehicle.yaw ?? bot.entity.yaw ?? 0
        const diff = wrapAngleRad(desiredYaw - currentYaw)
        const left = diff > 0.25 ? 1 : (diff < -0.25 ? -1 : 0)
        const forward = Math.abs(diff) < 1.2 ? 1 : 0
        bot.moveVehicle?.(left, forward)
        await sleep(100, signal)
      }
    } finally {
      try { bot.moveVehicle?.(0, 0) } catch {}
    }
    return { ok: true, status: 'rowed', arrived: lastDist <= 4, ...(stuck ? { stuck: true } : {}) }
  }

  return { ok: false, error: `Unsupported boat action "${action}". Use board, dismount, place, place_and_board, or row.` }
}

const LIGHT_SOURCE_BLOCKS = [
  'torch', 'soul_torch', 'copper_torch', 'redstone_torch', 'lantern', 'soul_lantern', 'copper_lantern', 'glowstone',
  'sea_lantern', 'shroomlight', 'jack_o_lantern', 'lit_pumpkin', 'campfire', 'soul_campfire',
  'lava', 'flowing_lava', 'lit_furnace', 'lit_smoker', 'lit_blast_furnace', 'end_rod',
  'beacon', 'ochre_froglight', 'verdant_froglight', 'pearlescent_froglight', 'copper_bulb', 'magma'
]
const LIGHT_SOURCE_SET = new Set(LIGHT_SOURCE_BLOCKS)
const _autoTorchState = new WeakMap()

/**
 * Check whether a light-emitting block exists within `radius` of `origin`.
 */
function hasNearbyLight (bot, origin = bot?.entity?.position?.floored?.(), radius = 8) {
  if (!bot || !origin) return false
  if (typeof bot.findBlocks === 'function') {
    const ids = LIGHT_SOURCE_BLOCKS.map(n => bot.registry?.blocksByName?.[n]?.id).filter(Boolean)
    if (ids.length) {
      const found = bot.findBlocks({ matching: ids, point: origin, maxDistance: radius, count: 1 })
      return Boolean(found && found.length > 0)
    }
  }
  if (typeof bot.blockAt !== 'function') return false
  const rXZ = Math.min(Math.max(1, Math.floor(radius)), 8)
  for (let dx = -rXZ; dx <= rXZ; dx++) {
    for (let dy = -3; dy <= 4; dy++) {
      for (let dz = -rXZ; dz <= rXZ; dz++) {
        const b = bot.blockAt(origin.offset(dx, dy, dz))
        if (b && LIGHT_SOURCE_SET.has(b.name)) return true
      }
    }
  }
  return false
}

const TREE_BLOCK_RE = /(?:leaves|_log$|_stem$|mangrove_roots|bamboo)/

function underOpenSkyIgnoringTrees (bot, floored = null) {
  if (typeof bot?.blockAt !== 'function') return true
  if (!floored) {
    const p = bot?.entity?.position
    if (!p) return true
    floored = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  }
  const roof = (b) => world.isSolid(b) && !TREE_BLOCK_RE.test(b.name)
  const checkCol = (x, z) => {
    for (let y = floored.y; y <= 319; y++) {
      const b = bot.blockAt(new Vec3(x, y, z))
      if (!b) break
      if (roof(b)) return false
    }
    return true
  }
  if (checkCol(floored.x, floored.z)) return true
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => checkCol(floored.x + dx, floored.z + dz))
}

/**
 * Determine whether the bot is currently in an unlit dark underground/enclosed area (or unlit surface at night if requested).
 */
function isVeryDark (bot, { lightRadius = 8, includeNightSurface = false } = {}) {
  const pos = bot?.entity?.position
  if (!pos) return false
  const floored = pos.floored ? pos.floored() : new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  let openSky = true
  if (typeof bot.blockAt === 'function') {
    try { openSky = underOpenSkyIgnoringTrees(bot, floored) } catch { openSky = true }
  }
  if (openSky) {
    if (!includeNightSurface || !isNight(bot)) return false
    return !hasNearbyLight(bot, floored, Math.max(lightRadius, 10))
  }
  return !hasNearbyLight(bot, floored, lightRadius)
}

function isTorchSupportBlock (bot, block) {
  if (!block || !world.isSolid(block) || world.isLiquid(block)) return false
  if (/(?:slab|stairs|fence|wall|door|gate|glass|leaves|chest|barrel|bed|carpet|torch|lantern|farmland|grass_path|dirt_path|copper_grate|rail|button|pressure_plate|snow|ice|water|lava|cactus|scaffolding|composter|anvil|enchanting_table|crafting_table|furnace|smoker|blast_furnace|hopper|dispenser|dropper|spawner)$/.test(block.name)) {
    return false
  }
  try {
    if (stations.isInteractive(bot, block)) return false
  } catch {}
  return true
}

function findTorchSpotNear (bot, origin) {
  if (!origin || typeof bot.blockAt !== 'function') return null
  const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [0, 0], [1, 1], [-1, 1], [1, -1], [-1, -1]]
  for (const dy of [0, -1, 1]) {
    for (const [dx, dz] of offsets) {
      const p = origin.offset(dx, dy, dz)
      if (p.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position) > 3.5) continue
      const at = bot.blockAt(p)
      if (!at || (at.name !== 'air' && at.name !== 'cave_air')) continue
      const below = bot.blockAt(p.offset(0, -1, 0))
      if (!isTorchSupportBlock(bot, below)) continue
      return { pos: p, floor: below }
    }
  }
  return null
}

/**
 * Automatically place a torch if the bot is in a very dark area and carrying torches.
 */
async function maybeAutoPlaceTorch (agent, { signal, lightRadius = 8, includeNightSurface = false, force = false } = {}) {
  const bot = agent?.bot
  if (signal?.aborted || !bot?.entity || bot.health <= 0 || bot.vehicle || bot.targetDigBlock || agent?.safety?.busy) {
    return { ok: false, placed: false, reason: 'busy_or_unavailable' }
  }
  if (typeof bot.placeBlock !== 'function') return { ok: false, placed: false, reason: 'no_place_api' }

  const now = Date.now()
  const pos = bot.entity.position
  const feet = pos.floored ? pos.floored() : new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  const st = _autoTorchState.get(bot) || { lastPlacedAt: 0, lastPos: null }
  if (!force && now - st.lastPlacedAt < 2500) return { ok: false, placed: false, reason: 'cooldown' }
  if (!force && st.lastPos && st.lastPos.distanceTo(feet) < 6) return { ok: false, placed: false, reason: 'too_close' }

  const torchItem = inventory.find(bot, 'torch') || inventory.find(bot, 'soul_torch') || inventory.find(bot, 'copper_torch')
  if (!torchItem) return { ok: false, placed: false, reason: 'no_torches' }

  if (!isVeryDark(bot, { lightRadius, includeNightSurface })) {
    return { ok: true, placed: false, reason: 'already_lit' }
  }

  const spot = findTorchSpotNear(bot, feet)
  if (!spot) return { ok: false, placed: false, reason: 'no_spot' }

  await bot.equip(torchItem, 'hand')
  await bot.placeBlock(spot.floor, new Vec3(0, 1, 0))
  _autoTorchState.set(bot, { lastPlacedAt: Date.now(), lastPos: spot.pos.clone() })
  agent.event?.('log', { msg: `auto-light: placed ${torchItem.name} at (${spot.pos.x}, ${spot.pos.y}, ${spot.pos.z})` })
  return { ok: true, placed: true, item: torchItem.name, at: { x: spot.pos.x, y: spot.pos.y, z: spot.pos.z } }
}

function clampInt (val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/**
 * Explicitly light up a cave, tunnel, or base area by placing torches at regular spacing.
 */
async function placeTorches (agent, { count = 6, spacing = 7, radius = 18, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const targetCount = clampInt(count, 1, 24, 6)
  const sp = clampInt(spacing, 4, 12, 7)
  const rad = clampInt(radius, 4, 24, 18)

  const getTorch = () => inventory.find(bot, 'torch') || inventory.find(bot, 'soul_torch') || inventory.find(bot, 'copper_torch')
  if (!getTorch()) {
    return { ok: false, error: 'No torches in inventory. Craft torches first with obtain_item.' }
  }

  const origin = bot.entity.position.floored()
  const walkMoves = createWalkMovements(bot)
  let placed = 0

  const firstItem = getTorch()
  if (firstItem && isVeryDark(bot, { lightRadius: sp, includeNightSurface: true })) {
    const spot = findTorchSpotNear(bot, origin)
    if (spot) {
      await bot.equip(firstItem, 'hand').catch(() => {})
      await bot.placeBlock(spot.floor, new Vec3(0, 1, 0)).then(() => { placed++ }).catch(() => {})
    }
  }

  const grid = []
  for (let gx = -rad; gx <= rad; gx += sp) {
    for (let gz = -rad; gz <= rad; gz += sp) {
      const dist = Math.hypot(gx, gz)
      if (dist < sp * 0.6 || dist > rad) continue
      grid.push({ pos: origin.offset(gx, 0, gz), dist })
    }
  }
  grid.sort((a, b) => a.dist - b.dist)

  for (const cell of grid) {
    if (signal?.aborted || placed >= targetCount) break
    const torchItem = getTorch()
    if (!torchItem) break
    if (agent.safety?.busy) {
      await agent.safety.idle(signal).catch(() => {})
    }
    if (hasNearbyLight(bot, cell.pos, sp)) continue
    try {
      await navigate.goto(bot, new goals.GoalNearXZ(cell.pos.x, cell.pos.z, 2), {
        signal,
        movements: walkMoves,
        timeout: 12000,
        attempts: 0,
        legs: false,
        escape: false,
        allowUnstick: false
      })
    } catch (err) {
      if (signal?.aborted) break
      continue
    }
    const feet = bot.entity.position.floored()
    if (hasNearbyLight(bot, feet, Math.max(4, sp - 1))) continue
    const spot = findTorchSpotNear(bot, feet)
    if (!spot) continue
    try {
      await bot.equip(torchItem, 'hand')
      await bot.placeBlock(spot.floor, new Vec3(0, 1, 0))
      placed++
      await sleep(150, signal)
    } catch {}
  }

  const remainingTorches = inventory.count(bot, 'torch') + inventory.count(bot, 'soul_torch') + inventory.count(bot, 'copper_torch')
  return {
    ok: placed > 0,
    placed,
    remainingTorches,
    ...(placed === 0 ? { error: 'Area is already lit or no valid torch spots found.' } : {})
  }
}

function yawToCardinal (yaw = 0) {
  const dx = -Math.sin(yaw)
  const dz = -Math.cos(yaw)
  if (Math.abs(dx) >= Math.abs(dz)) return new Vec3(dx >= 0 ? 1 : -1, 0, 0)
  return new Vec3(0, 0, dz >= 0 ? 1 : -1)
}

function directionVector (bot, direction = 'forward') {
  const d = String(direction || 'forward').trim().toLowerCase()
  if (d === 'north' || d === 'n') return new Vec3(0, 0, -1)
  if (d === 'south' || d === 's') return new Vec3(0, 0, 1)
  if (d === 'east' || d === 'e') return new Vec3(1, 0, 0)
  if (d === 'west' || d === 'w') return new Vec3(-1, 0, 0)
  return yawToCardinal(bot?.entity?.yaw ?? 0)
}

function countDiggableAhead (bot, origin, dir, w, h, canDigFn, depth = 3) {
  const right = new Vec3(-dir.z, 0, dir.x)
  const latMin = -Math.floor((w - 1) / 2)
  const latMax = Math.floor(w / 2)
  let count = 0
  for (let step = 1; step <= depth; step++) {
    const center = origin.plus(dir.scaled(step))
    for (let lat = latMin; lat <= latMax; lat++) {
      for (let dy = 0; dy < h; dy++) {
        if (canDigFn(center.plus(right.scaled(lat)).offset(0, dy, 0))) count++
      }
    }
  }
  return count
}

const TOOL_TIER_ORDER = ['netherite', 'diamond', 'iron', 'copper', 'stone', 'golden', 'wooden']
const SCAFFOLD_BLOCKS = [
  'dirt', 'cobblestone', 'cobbled_deepslate', 'coarse_dirt', 'stone',
  'tuff', 'netherrack', 'andesite', 'diorite', 'granite', 'sandstone', 'mud'
]

function pickFillerItem (bot, preferred) {
  const order = [preferred, ...SCAFFOLD_BLOCKS].filter(Boolean)
  for (const name of order) {
    const found = inventory.find(bot, name)
    if (found) return found
  }
  return null
}

function findPlacementRef (bot, pos) {
  const dirs = [
    new Vec3(0, -1, 0),
    new Vec3(1, 0, 0), new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1), new Vec3(0, 0, -1),
    new Vec3(0, 1, 0)
  ]
  for (const d of dirs) {
    const r = bot.blockAt(pos.plus(d))
    if (!r || !world.isSolid(r) || world.isLiquid(r)) continue
    try {
      if (stations.isInteractive(bot, r)) continue
    } catch {}
    return { ref: r, face: d.scaled(-1) }
  }
  return null
}

function hasToolOfKind (bot, kind) {
  return (bot?.inventory?.items?.() || []).some(it => it && it.count > 0 && String(it.name || '').endsWith(`_${kind}`))
}

function countScaffoldBlocks (bot) {
  const set = new Set(SCAFFOLD_BLOCKS)
  let total = 0
  for (const it of (bot?.inventory?.items?.() || [])) {
    if (it && it.count > 0 && set.has(it.name)) total += it.count
  }
  return total
}

function toolTierRank (name) {
  const m = String(name || '').match(/^([a-z]+)_/)
  const idx = m ? TOOL_TIER_ORDER.indexOf(m[1]) : -1
  return idx === -1 ? 99 : idx
}

/**
 * A priori self-provisioning before a task starts: acquire missing tools or scaffolding blocks
 * from remembered nearby storage, nearby home chest, autonomous crafting, or safe natural dirt gathering.
 */
async function ensureTaskSupplies (agent, { needTools = [], needScaffold = 0, memory = null, homeChest = null, signal } = {}) {
  const bot = agent?.bot
  if (!bot?.entity || signal?.aborted) {
    return { ok: true, obtainedTools: [], obtainedScaffold: 0 }
  }

  const { findInStorage, fetchFromStorage } = require('./storage')
  const pos = bot.entity.position
  const dimension = bot.game?.dimension || 'overworld'
  const obtainedTools = []
  const initialScaffold = countScaffoldBlocks(bot)
  let checkedHomeChest = false

  // A. Self-provision missing tools (storage room -> home chest -> autonomous craft)
  for (const kind of needTools) {
    if (signal?.aborted || hasToolOfKind(bot, kind)) continue

    if (memory) {
      const lookup = findInStorage(memory, { item: `_${kind}`, dimension })
      const nearbyLocs = (lookup.locations || []).filter(loc =>
        loc?.at && Number.isFinite(loc.at.x) && Number.isFinite(loc.at.z) &&
        Math.hypot(loc.at.x - pos.x, loc.at.z - pos.z) <= 32
      )
      const candidates = []
      for (const loc of nearbyLocs) {
        for (const [name, cnt] of Object.entries(loc.items || {})) {
          if (cnt > 0 && name.endsWith(`_${kind}`)) candidates.push(name)
        }
      }
      candidates.sort((a, b) => toolTierRank(a) - toolTierRank(b))
      const bestTool = candidates[0]
      if (bestTool) {
        await fetchFromStorage(agent, { memory, item: bestTool, count: 1, radius: 16, maxDistance: 36, rescanOnMiss: false, signal }).catch(() => null)
        if (hasToolOfKind(bot, kind)) {
          obtainedTools.push(bestTool)
          continue
        }
      }
    }

    if (
      !checkedHomeChest &&
      homeChest &&
      Number.isFinite(homeChest.x) &&
      Number.isFinite(homeChest.z) &&
      Math.hypot(homeChest.x - pos.x, homeChest.z - pos.z) <= 28
    ) {
      checkedHomeChest = true
      await containerAction(agent, {
        action: 'withdraw',
        item: 'essentials',
        x: homeChest.x,
        y: homeChest.y,
        z: homeChest.z,
        signal
      }).catch(() => null)
      if (hasToolOfKind(bot, kind)) {
        obtainedTools.push(`home_chest:${kind}`)
        continue
      }
    }

    if (typeof agent.run === 'function' && !signal?.aborted) {
      const needIngots = kind === 'shovel' ? 1 : (kind === 'hoe' || kind === 'sword') ? 2 : 3
      const targetTool = inventory.count(bot, 'iron_ingot') >= needIngots ? `iron_${kind}` : `stone_${kind}`
      await runAgentSkill(agent, 'obtain', { item: targetTool, count: 1 }, { signal, timeout: 60000 }).catch(() => null)
      if (hasToolOfKind(bot, kind)) {
        obtainedTools.push(targetTool)
        continue
      }
      const woodTool = `wooden_${kind}`
      if (!signal?.aborted && targetTool !== woodTool) {
        await runAgentSkill(agent, 'obtain', { item: woodTool, count: 1 }, { signal, timeout: 45000 }).catch(() => null)
        if (hasToolOfKind(bot, kind)) obtainedTools.push(woodTool)
      }
    }
  }

  // B. Self-provision scaffolding / filler blocks (storage room -> natural dirt outside protected zones)
  if (needScaffold > 0 && !signal?.aborted) {
    let have = countScaffoldBlocks(bot)
    if (have < needScaffold && memory) {
      for (const candidate of ['dirt', 'cobblestone']) {
        if (signal?.aborted || have >= needScaffold) break
        const lookup = findInStorage(memory, { item: candidate, dimension })
        const hasNearby = (lookup.locations || []).some(loc =>
          loc?.at && Number.isFinite(loc.at.x) && Number.isFinite(loc.at.z) &&
          Math.hypot(loc.at.x - pos.x, loc.at.z - pos.z) <= 32
        )
        if (!hasNearby) continue
        await fetchFromStorage(agent, { memory, item: candidate, count: needScaffold - have, radius: 16, maxDistance: 36, rescanOnMiss: false, signal }).catch(() => null)
        have = countScaffoldBlocks(bot)
      }
    }

    if (have < needScaffold && !signal?.aborted && typeof agent.run === 'function') {
      const feet = bot.entity.position.floored
        ? bot.entity.position.floored()
        : new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
      if (!world.isProtected(bot, feet) && !dig.nearStructure(bot)) {
        const need = Math.min(24, needScaffold - have)
        await runAgentSkill(
          agent,
          'gather',
          { blocks: ['dirt', 'grass_block'], item: 'dirt', count: need, maxDistance: 24, exploreDistance: 32, obtainTool: false },
          { signal, timeout: 30000 }
        ).catch(() => null)
      }
    }
  }

  const obtainedScaffold = Math.max(0, countScaffoldBlocks(bot) - initialScaffold)
  return { ok: true, obtainedTools, obtainedScaffold }
}

/**
 * Dig, clear, flatten, tunnel, or fill an area while respecting structure protection and liquid safety.
 */
async function terraformArea (agent, { mode = 'flatten', width, length, height, direction = 'forward', x, y, z, block, sender, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const act = String(mode || 'flatten').trim().toLowerCase()
  if (!['clear', 'excavate', 'flatten', 'level', 'tunnel', 'fill'].includes(act)) {
    return { ok: false, error: `Unsupported terraform mode "${mode}". Use clear, flatten, tunnel, or fill.` }
  }

  const origin = (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))
    ? new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
    : bot.entity.position.floored()

  const walkMoves = createWalkMovements(bot)
  let pillarMoves = null
  const getPillarMoves = () => {
    if (!pillarMoves) {
      navigate.ensurePathfinder(bot)
      pillarMoves = navigate.movements(bot, { canDig: false, allow1by1towers: true, allowSprinting: true, liquidCost: 4 })
    }
    return pillarMoves
  }
  const deadline = Date.now() + 240000
  const maxOps = 250
  let dug = 0
  let placed = 0
  let ops = 0
  let skippedStructure = 0
  let skippedUnsafe = 0
  let skippedUnreachable = 0
  let outOfFiller = false

  const canTerraformDig = (pos, { countSkips = true } = {}) => {
    const b = bot.blockAt(pos)
    if (!b || world.isPassable(b) || world.isLiquid(b) || b.diggable === false) return false
    if (world.isProtected(bot, pos) || navigate.isStructureBlock(b.name) || world.PROTECTED.has(b.name)) {
      if (countSkips) skippedStructure++
      return false
    }
    if (!world.safeToDig(bot, pos) || world.lavaAround(bot, pos)) {
      if (countSkips) skippedUnsafe++
      return false
    }
    return true
  }

  const moveNearCell = async (pos, maxRange = 3.8, { allowPillar = false } = {}) => {
    if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= maxRange) return true
    try {
      await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
        signal,
        movements: allowPillar ? getPillarMoves() : walkMoves,
        timeout: 5000,
        attempts: 0,
        legs: false,
        escape: false,
        allowUnstick: false
      })
      return true
    } catch {
      if (signal?.aborted) return false
      return bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= 4.5
    }
  }

  if (act === 'tunnel') {
    const w = clampInt(width, 1, 5, 2)
    const h = clampInt(height, 2, 5, 3)
    const len = clampInt(length, 1, 24, 8)
    let fwd = directionVector(bot, direction)
    const probeDiggable = (pos) => canTerraformDig(pos, { countSkips: false })
    if (String(direction || 'forward').trim().toLowerCase() === 'forward') {
      if (countDiggableAhead(bot, origin, fwd, w, h, probeDiggable, 12) < 2) {
        const player = sender ? findPlayer(bot, sender) : null
        let picked = null
        if (player?.entity?.yaw !== undefined) {
          const pDir = yawToCardinal(player.entity.yaw)
          if (countDiggableAhead(bot, origin, pDir, w, h, probeDiggable, 12) >= 2) {
            picked = pDir
          }
        }
        if (!picked) {
          let bestCount = 1
          for (const cand of [new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(1, 0, 0), new Vec3(-1, 0, 0)]) {
            const c = countDiggableAhead(bot, origin, cand, w, h, probeDiggable, 12)
            if (c > bestCount) {
              bestCount = c
              picked = cand
            }
          }
        }
        if (picked) fwd = picked
      }
    }
    const right = new Vec3(-fwd.z, 0, fwd.x)
    const latMin = -Math.floor((w - 1) / 2)
    const latMax = Math.floor(w / 2)

    // If standing inside an already-cleared section of the tunnel, advance to the rock face first
    let tunnelBase = origin
    for (let adv = 1; adv <= 16 && !signal?.aborted; adv++) {
      const sliceCenter = origin.plus(fwd.scaled(adv))
      let sliceBlocks = 0
      for (let lat = latMin; lat <= latMax; lat++) {
        for (let dy = 0; dy < h; dy++) {
          if (probeDiggable(sliceCenter.plus(right.scaled(lat)).offset(0, dy, 0))) sliceBlocks++
        }
      }
      if (sliceBlocks > 0) break
      const floorBeneath = bot.blockAt(sliceCenter.offset(0, -1, 0))
      if (!floorBeneath || world.isPassable(floorBeneath) || world.isLiquid(floorBeneath)) break
      tunnelBase = sliceCenter
    }
    if (!tunnelBase.equals(origin)) {
      await navigate.goto(bot, new goals.GoalNear(tunnelBase.x, tunnelBase.y, tunnelBase.z, 1), {
        signal,
        movements: walkMoves,
        timeout: 12000,
        attempts: 1,
        legs: false,
        escape: false
      }).catch(() => {})
    }

    for (let step = 1; step <= len && !signal?.aborted && Date.now() < deadline && ops < maxOps; step++) {
      if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
      await inventory.makeRoom(bot, { min: 2, target: 4 }).catch(() => {})

      const centerFeet = tunnelBase.plus(fwd.scaled(step))
      for (let lat = latMin; lat <= latMax; lat++) {
        for (let dy = h - 1; dy >= 0; dy--) {
          if (signal?.aborted || ops >= maxOps || Date.now() >= deadline) break
          const target = centerFeet.plus(right.scaled(lat)).offset(0, dy, 0)
          for (let settle = 0; settle < 4; settle++) {
            if (!canTerraformDig(target)) break
            const blk = bot.blockAt(target)
            if (!blk) break
            const reached = await moveNearCell(target, 4.2)
            if (!reached) {
              skippedUnreachable++
              break
            }
            try {
              if (await dig.digBlock(bot, blk, signal)) {
                dug++
                ops++
                await sleep(120, signal)
              } else {
                break
              }
            } catch {
              break
            }
          }
        }
      }

      for (let lat = latMin; lat <= latMax; lat++) {
        if (signal?.aborted || ops >= maxOps || Date.now() >= deadline) break
        const floorPos = centerFeet.plus(right.scaled(lat)).offset(0, -1, 0)
        const floorBlk = bot.blockAt(floorPos)
        if (!floorBlk || (world.isPassable(floorBlk) && !world.isLiquid(floorBlk))) {
          const filler = pickFillerItem(bot, block)
          const pr = filler ? findPlacementRef(bot, floorPos) : null
          if (filler && pr) {
            await bot.equip(filler, 'hand').catch(() => {})
            await bot.placeBlock(pr.ref, pr.face).then(() => { placed++; ops++ }).catch(() => {})
          }
        }
      }

      await navigate.goto(bot, new goals.GoalNear(centerFeet.x, centerFeet.y, centerFeet.z, 1), {
        signal,
        movements: walkMoves,
        timeout: 8000,
        attempts: 1,
        legs: false,
        escape: false
      }).catch(() => {})

      await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
    }

    return {
      ok: dug > 0 || placed > 0,
      mode: 'tunnel',
      dug,
      placed,
      skippedStructure,
      skippedUnsafe
    }
  }

  const w = clampInt(width, 1, 15, 5)
  const len = clampInt(length, 1, 15, w)
  const maxH = (act === 'clear' || act === 'excavate') ? 14 : 8
  const h = clampInt(height, 1, maxH, 3)
  const minX = origin.x - Math.floor((w - 1) / 2)
  const maxX = origin.x + Math.floor(w / 2)
  const minZ = origin.z - Math.floor((len - 1) / 2)
  const maxZ = origin.z + Math.floor(len / 2)
  const baseY = origin.y

  if (act !== 'fill') {
    const yOrder = []
    if ((act === 'clear' || act === 'excavate') && h > 4) {
      for (let yPos = Math.min(baseY + 3, baseY + h - 1); yPos >= baseY; yPos--) yOrder.push(yPos)
      for (let yPos = baseY + 4; yPos <= baseY + h - 1; yPos++) yOrder.push(yPos)
    } else {
      for (let yPos = baseY + h - 1; yPos >= baseY; yPos--) yOrder.push(yPos)
    }

    let totalConsecutiveUnreachable = 0
    const placedPillars = new Map()
    for (const yPos of yOrder) {
      if (signal?.aborted || Date.now() >= deadline || ops >= maxOps || totalConsecutiveUnreachable >= 12) break
      const layer = []
      for (let px = minX; px <= maxX; px++) {
        for (let pz = minZ; pz <= maxZ; pz++) {
          const p = new Vec3(px, yPos, pz)
          if (canTerraformDig(p)) layer.push(p)
        }
      }
      layer.sort((a, b) => {
        const bp = bot.entity.position
        return Math.hypot(a.x - bp.x, a.z - bp.z) - Math.hypot(b.x - bp.x, b.z - bp.z)
      })
      let layerUnreachable = 0
      for (const p of layer) {
        if (signal?.aborted || Date.now() >= deadline || ops >= maxOps) break
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
        if (ops % 12 === 0) await inventory.makeRoom(bot, { min: 2, target: 4 }).catch(() => {})
        const blk = bot.blockAt(p)
        if (!blk || world.isPassable(blk) || world.isLiquid(blk) || blk.diggable === false) continue
        if (navigate.isStructureBlock(blk.name) || world.PROTECTED.has(blk.name)) continue
        if (!world.safeToDig(bot, p) || world.lavaAround(bot, p)) continue
        const allowPillar = (act === 'clear' || act === 'excavate') &&
          p.y > bot.entity.position.y + 3.5 &&
          !world.isProtected(bot, p) &&
          !dig.nearStructure(bot) &&
          Boolean(pickFillerItem(bot, block))
        const beforeFeet = allowPillar ? bot.entity.position.floored() : null
        const reached = await moveNearCell(p, 4.2, { allowPillar })
        if (allowPillar && beforeFeet) {
          const afterFeet = bot.entity.position.floored()
          if (afterFeet.y > beforeFeet.y) {
            for (let py = beforeFeet.y; py < afterFeet.y; py++) {
              const pp = new Vec3(afterFeet.x, py, afterFeet.z)
              const pb = bot.blockAt(pp)
              if (pb && !world.isPassable(pb) && canTerraformDig(pp, { countSkips: false })) {
                placedPillars.set(`${pp.x},${pp.y},${pp.z}`, pp)
              }
            }
          }
        }
        if (!reached) {
          skippedUnreachable++
          layerUnreachable++
          totalConsecutiveUnreachable++
          if (layerUnreachable >= 6 || totalConsecutiveUnreachable >= 12) break
          continue
        }
        for (let settle = 0; settle < 6 && !signal?.aborted; settle++) {
          try {
            const fresh = bot.blockAt(p)
            if (!fresh || world.isPassable(fresh)) break
            if (!canTerraformDig(p, { countSkips: false })) break
            const aboveBefore = bot.blockAt(p.offset(0, 1, 0))
            const mightRefill = world.isFalling(fresh) || world.isFalling(aboveBefore)
            if (await dig.digBlock(bot, fresh, signal)) {
              dug++
              ops++
              layerUnreachable = 0
              totalConsecutiveUnreachable = 0
              if (!mightRefill) break
              await sleep(140, signal)
            } else {
              break
            }
          } catch {
            break
          }
        }
      }
    }

    if (placedPillars.size > 0 && !signal?.aborted) {
      const cleanupList = [...placedPillars.values()].sort((a, b) => b.y - a.y)
      for (const pp of cleanupList) {
        if (signal?.aborted || Date.now() >= deadline) break
        if (!canTerraformDig(pp, { countSkips: false })) continue
        const fresh = bot.blockAt(pp)
        if (!fresh || world.isPassable(fresh)) continue
        await moveNearCell(pp, 4.2).catch(() => false)
        await dig.digBlock(bot, fresh, signal).then((ok) => { if (ok) { dug++; ops++ } }).catch(() => {})
      }
    }
  }

  if (act === 'flatten' || act === 'level' || act === 'fill') {
    const fillY = act === 'fill' ? baseY : baseY - 1
    for (let pass = 0; pass < 2 && !signal?.aborted && Date.now() < deadline && ops < maxOps && !outOfFiller; pass++) {
      let passPlaced = 0
      for (let px = minX; px <= maxX && !signal?.aborted && Date.now() < deadline && ops < maxOps; px++) {
        for (let pz = minZ; pz <= maxZ && !signal?.aborted && Date.now() < deadline && ops < maxOps; pz++) {
          const p = new Vec3(px, fillY, pz)
          if (world.isProtected(bot, p)) continue
          const cur = bot.blockAt(p)
          if (!cur || !world.isPassable(cur) || world.isLiquid(cur)) continue
          const filler = pickFillerItem(bot, block)
          if (!filler) {
            outOfFiller = true
            break
          }
          const pr = findPlacementRef(bot, p)
          if (!pr) continue
          if (bot.entity.position.floored().equals(p)) {
            await navigate.goto(bot, new goals.GoalNear(p.x + 1, p.y + 1, p.z, 1), {
              signal,
              movements: walkMoves,
              timeout: 6000,
              attempts: 1,
              legs: false,
              escape: false
            }).catch(() => {})
          }
          if (!(await moveNearCell(p, 3.5))) {
            skippedUnreachable++
            continue
          }
          try {
            await bot.equip(filler, 'hand')
            await bot.placeBlock(pr.ref, pr.face)
            placed++
            passPlaced++
            ops++
          } catch {}
        }
        if (outOfFiller) break
      }
      if (passPlaced === 0) break
    }
  }

  return {
    ok: dug > 0 || placed > 0,
    mode: act,
    dug,
    placed,
    skippedStructure,
    skippedUnsafe,
    skippedUnreachable,
    ...(outOfFiller ? { note: 'ran out of filler blocks' } : {}),
    ...(dug === 0 && placed === 0 && skippedUnreachable > 0 ? { error: 'Target blocks were out of reach (floating or blocked).' } : {})
  }
}

const BREED_FOODS = {
  cow: ['wheat'],
  mooshroom: ['wheat'],
  sheep: ['wheat'],
  goat: ['wheat'],
  pig: ['carrot', 'potato', 'beetroot'],
  chicken: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'torchflower_seeds', 'pitcher_pod'],
  rabbit: ['carrot', 'golden_carrot', 'dandelion'],
  horse: ['golden_apple', 'golden_carrot'],
  donkey: ['golden_apple', 'golden_carrot'],
  llama: ['hay_block']
}

function normalizeAnimalTarget (animal) {
  const raw = String(animal || 'any').trim().toLowerCase()
  if (raw === 'wolves') return 'wolf'
  if (raw === 'sheep') return 'sheep'
  return raw.replace(/s$/, '')
}

/**
 * Care for nearby farm animals: breed/feed, shear sheep, or milk cows/goats (strictly refuses cats/dogs).
 */
async function tendAnimals (agent, { action = 'breed', animal = 'any', count = 10, radius = 32, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const act = String(action || 'breed').trim().toLowerCase()
  if (!['breed', 'feed', 'shear', 'milk', 'all'].includes(act)) {
    return { ok: false, error: `Unsupported tend_animals action "${action}". Use breed, feed, shear, milk, or all.` }
  }

  const targetAnimal = normalizeAnimalTarget(animal)
  if (['cat', 'ocelot', 'wolf', 'dog'].includes(targetAnimal)) {
    return { ok: false, error: 'Refused: feline and canine entities violate my phobia safety directives.' }
  }

  const maxOps = clampInt(count, 1, 24, 10)
  const rad = clampInt(radius, 4, 48, 32)
  const walkMoves = createWalkMovements(bot)
  const fed = {}
  let sheared = 0
  let milked = 0

  const findFarmAnimals = (filterFn) => {
    const pos = bot.entity.position
    const list = []
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === bot.entity || !e.position) continue
      if (e.health !== undefined && e.health <= 0) continue
      if (classifyPhobia(e)) continue
      const d = e.position.distanceTo(pos)
      if (d > rad) continue
      if (filterFn(e)) list.push({ entity: e, dist: d })
    }
    list.sort((a, b) => a.dist - b.dist)
    return list.map(x => x.entity)
  }

  const interactAnimal = async (entity, itemToEquip) => {
    if (entity.position.distanceTo(bot.entity.position) > 3.0) {
      await navigate.goto(bot, new goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, 2), {
        signal,
        movements: walkMoves,
        timeout: 12000,
        attempts: 1,
        legs: false,
        escape: false
      }).catch(() => {})
    }
    if (!entity.position || entity.position.distanceTo(bot.entity.position) > 4.2) return false
    await bot.equip?.(itemToEquip, 'hand')
    if (typeof bot.activateEntity === 'function') {
      await bot.activateEntity(entity)
    } else if (typeof bot.useOn === 'function') {
      await bot.useOn(entity)
    } else {
      return false
    }
    await sleep(350, signal)
    return true
  }

  if (act === 'breed' || act === 'feed' || act === 'all') {
    if (targetAnimal !== 'any' && !BREED_FOODS[targetAnimal]) {
      return { ok: false, error: `Unknown or unbreedable farm animal "${animal}".` }
    }
    const species = targetAnimal === 'any' ? Object.keys(BREED_FOODS) : [targetAnimal]
    const findFoodFor = (name) => {
      for (const foodName of (BREED_FOODS[name] || [])) {
        const it = inventory.find(bot, foodName)
        if (it) return it
      }
      return null
    }

    if (targetAnimal !== 'any' && !findFoodFor(targetAnimal) && act !== 'all') {
      return { ok: false, error: `No breeding food (${BREED_FOODS[targetAnimal].join('/')}) in inventory for ${targetAnimal}.` }
    }

    const handled = new Set()
    let fedCount = 0
    while (!signal?.aborted && fedCount < maxOps) {
      if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
      const candidates = findFarmAnimals(e => !handled.has(e.id) && species.includes(e.name) && Boolean(findFoodFor(e.name)))
      if (!candidates.length) break
      const target = candidates[0]
      handled.add(target.id)
      const foodItem = findFoodFor(target.name)
      if (!foodItem) continue
      try {
        if (await interactAnimal(target, foodItem)) {
          fed[target.name] = (fed[target.name] || 0) + 1
          fedCount++
        }
      } catch {}
    }
  }

  if ((act === 'shear' || act === 'all') && !signal?.aborted) {
    const shears = inventory.find(bot, 'shears')
    if (!shears) {
      if (act === 'shear') return { ok: false, error: 'No shears in inventory. Craft shears first with obtain_item.' }
    } else {
      const handledShear = new Set()
      while (!signal?.aborted && sheared < maxOps) {
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
        const candidates = findFarmAnimals(e => !handledShear.has(e.id) && (e.name === 'sheep' || (targetAnimal === 'mooshroom' && e.name === 'mooshroom')))
        if (!candidates.length) break
        const target = candidates[0]
        handledShear.add(target.id)
        try {
          if (await interactAnimal(target, shears)) sheared++
        } catch {}
      }
    }
  }

  if ((act === 'milk' || act === 'all') && !signal?.aborted) {
    const bucket = inventory.find(bot, 'bucket')
    if (!bucket) {
      if (act === 'milk') return { ok: false, error: 'No empty bucket in inventory. Craft a bucket first with obtain_item.' }
    } else {
      const handledMilk = new Set()
      const milkCap = Math.min(maxOps, inventory.count(bot, 'bucket'))
      while (!signal?.aborted && milked < milkCap) {
        const curBucket = inventory.find(bot, 'bucket')
        if (!curBucket) break
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
        const candidates = findFarmAnimals(e => {
          if (handledMilk.has(e.id)) return false
          if (targetAnimal !== 'any') return e.name === targetAnimal && ['cow', 'mooshroom', 'goat'].includes(e.name)
          return ['cow', 'mooshroom', 'goat'].includes(e.name)
        })
        if (!candidates.length) break
        const target = candidates[0]
        handledMilk.add(target.id)
        try {
          if (await interactAnimal(target, curBucket)) milked++
        } catch {}
      }
    }
  }

  const total = Object.values(fed).reduce((a, b) => a + b, 0) + sheared + milked
  let zeroReason = ''
  if (total === 0) {
    const knownSpecies = new Set([...Object.keys(BREED_FOODS), 'goat'])
    const seen = {}
    for (const e of findFarmAnimals(x => targetAnimal === 'any' ? knownSpecies.has(x.name) : x.name === targetAnimal)) {
      seen[e.name] = (seen[e.name] || 0) + 1
    }
    const seenList = Object.entries(seen).map(([k, v]) => `${v} ${k}`).join(', ')
    zeroReason = seenList
      ? `Found ${seenList} within ${rad} blocks, but carrying no matching breeding food, shears, or empty bucket.`
      : `No ${targetAnimal === 'any' ? 'farm animals' : targetAnimal} found within ${rad} blocks.`
  }
  return {
    ok: total > 0,
    action: act,
    fed,
    sheared,
    milked,
    ...(total === 0 ? { error: zeroReason } : {})
  }
}

/**
 * Equip best carried armor/shield and declutter excess junk/filler when backpack slots run low.
 */
async function tidyInventory (agent, { minFree = 6, signal } = {}) {
  const bot = agent?.bot
  if (signal?.aborted || !bot?.entity || bot.health <= 0 || bot.vehicle || agent?.safety?.busy) {
    return { ok: false, skipped: true }
  }
  const freeNow = () => (typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot))
  const before = freeNow()
  if (typeof bot.equip === 'function') {
    await combat.equipForCombat(bot, { armor: true, shield: true }).catch(() => {})
  }
  const afterEquip = freeNow()
  let tossed = {}
  if (afterEquip <= 3 && typeof bot.toss === 'function') {
    let cubbyMouth = null
    const aim = inventory.findDumpDirection?.(bot) || null
    if (aim && (aim.kind === 'stair_up' || aim.clear >= 3) && typeof bot.look === 'function') {
      await bot.look(aim.yaw, aim.pitch, true).catch(() => {})
    } else if (typeof bot.blockAt === 'function' && typeof bot.dig === 'function' && typeof bot.look === 'function' && !dig.nearStructure(bot) && dig.hasAnyPickaxe(bot)) {
      // Boxed-in space (clear < 3): carve a 3-block-deep 1x1 wall alcove (outside 2m pickup radius), toss into it, and plug the mouth
      const feet = bot.entity.position.floored ? bot.entity.position.floored() : new Vec3(Math.floor(bot.entity.position.x), Math.floor(bot.entity.position.y), Math.floor(bot.entity.position.z))
      for (const [dx, dz] of [[0, -1], [0, 1], [1, 0], [-1, 0]]) {
        const p1 = feet.offset(dx, 1, dz)
        const p2 = feet.offset(dx * 2, 1, dz * 2)
        const p3 = feet.offset(dx * 3, 1, dz * 3)
        const b1 = bot.blockAt(p1)
        const b2 = bot.blockAt(p2)
        const b3 = bot.blockAt(p3)
        const safeCell = (p, b) => b && !world.isLiquid(b) && !navigate.isStructureBlock(b.name) && !world.PROTECTED.has(b.name) && world.safeToDig(bot, p) && !world.lavaAround(bot, p)
        if (safeCell(p1, b1) && safeCell(p2, b2) && (world.isSolid(b1) || world.isSolid(b2))) {
          if (world.isSolid(b1)) await dig.digBlock(bot, b1, signal).catch(() => {})
          const freshB2 = bot.blockAt(p2)
          if (freshB2 && world.isSolid(freshB2)) await dig.digBlock(bot, freshB2, signal).catch(() => {})
          if (safeCell(p3, b3)) {
            const freshB3 = bot.blockAt(p3)
            if (freshB3 && world.isSolid(freshB3)) await dig.digBlock(bot, freshB3, signal).catch(() => {})
          }
          await bot.look(Math.atan2(-dx, -dz), 0.05, true).catch(() => {})
          cubbyMouth = p1
          break
        }
      }
      if (!cubbyMouth && aim) {
        await bot.look(aim.yaw, aim.pitch, true).catch(() => {})
      }
    } else if (aim && typeof bot.look === 'function') {
      await bot.look(aim.yaw, aim.pitch, true).catch(() => {})
    }
    const keepList = [
      'oak_sapling', 'birch_sapling', 'spruce_sapling', 'jungle_sapling',
      'acacia_sapling', 'dark_oak_sapling', 'cherry_sapling', 'mangrove_sapling',
      'pale_oak_sapling', 'poplar_sapling'
    ]
    if (inventory.count(bot, 'iron_pickaxe') === 1 && !inventory.count(bot, 'diamond_pickaxe') && !inventory.count(bot, 'netherite_pickaxe')) {
      keepList.push('stone_pickaxe', 'copper_pickaxe')
    }
    tossed = await inventory.declutter(bot, {
      minFree,
      turnBehind: false,
      keep: keepList
    }).catch(() => ({}))
    // Seal the 1-block trash alcove mouth so tossed blocks can never be re-absorbed
    if (cubbyMouth && Object.keys(tossed).length > 0 && typeof bot.placeBlock === 'function') {
      const plug = pickFillerItem(bot)
      const pr = plug ? findPlacementRef(bot, cubbyMouth) : null
      if (plug && pr) {
        await bot.equip(plug, 'hand').catch(() => {})
        await bot.placeBlock(pr.ref, pr.face).catch(() => {})
      }
    }
  }
  return { ok: true, before, after: freeNow(), tossed }
}

const ORE_STRIP_SPECS = {
  coal: {
    key: 'coal',
    item: 'coal',
    blocks: ['coal_ore', 'deepslate_coal_ore'],
    targetY: 48,
    minY: 0,
    maxY: 320,
    dimension: 'overworld',
    minPickTier: 'wooden',
    aliases: ['coal', 'coal_ore']
  },
  copper: {
    key: 'copper',
    item: 'raw_copper',
    blocks: ['copper_ore', 'deepslate_copper_ore'],
    targetY: 48,
    minY: -16,
    maxY: 112,
    dimension: 'overworld',
    minPickTier: 'stone',
    aliases: ['copper', 'raw_copper', 'copper_ore']
  },
  iron: {
    key: 'iron',
    item: 'raw_iron',
    blocks: ['iron_ore', 'deepslate_iron_ore'],
    targetY: 16,
    minY: -64,
    maxY: 320,
    dimension: 'overworld',
    minPickTier: 'stone',
    aliases: ['iron', 'raw_iron', 'iron_ore', 'iron_ingot']
  },
  lapis: {
    key: 'lapis',
    item: 'lapis_lazuli',
    blocks: ['lapis_ore', 'deepslate_lapis_ore'],
    targetY: 0,
    minY: -64,
    maxY: 64,
    dimension: 'overworld',
    minPickTier: 'stone',
    aliases: ['lapis', 'lapis_lazuli', 'lapis_ore']
  },
  gold: {
    key: 'gold',
    item: 'raw_gold',
    blocks: ['gold_ore', 'deepslate_gold_ore'],
    targetY: -16,
    minY: -64,
    maxY: 32,
    dimension: 'overworld',
    minPickTier: 'iron',
    aliases: ['gold', 'raw_gold', 'gold_ore', 'gold_ingot']
  },
  redstone: {
    key: 'redstone',
    item: 'redstone',
    blocks: ['redstone_ore', 'deepslate_redstone_ore', 'lit_redstone_ore', 'lit_deepslate_redstone_ore'],
    targetY: -58,
    minY: -64,
    maxY: 16,
    dimension: 'overworld',
    minPickTier: 'iron',
    aliases: ['redstone', 'redstone_ore', 'redstone_dust']
  },
  diamond: {
    key: 'diamond',
    item: 'diamond',
    blocks: ['diamond_ore', 'deepslate_diamond_ore'],
    targetY: -58,
    minY: -64,
    maxY: 16,
    dimension: 'overworld',
    minPickTier: 'iron',
    aliases: ['diamond', 'diamonds', 'diamond_ore']
  },
  emerald: {
    key: 'emerald',
    item: 'emerald',
    blocks: ['emerald_ore', 'deepslate_emerald_ore'],
    targetY: 96,
    minY: -16,
    maxY: 320,
    dimension: 'overworld',
    minPickTier: 'iron',
    aliases: ['emerald', 'emeralds', 'emerald_ore']
  },
  quartz: {
    key: 'quartz',
    item: 'quartz',
    blocks: ['quartz_ore'],
    targetY: 64,
    minY: 10,
    maxY: 117,
    dimension: 'the_nether',
    minPickTier: 'wooden',
    aliases: ['quartz', 'nether_quartz', 'quartz_ore']
  },
  nether_gold: {
    key: 'nether_gold',
    item: 'gold_nugget',
    blocks: ['nether_gold_ore'],
    targetY: 64,
    minY: 10,
    maxY: 117,
    dimension: 'the_nether',
    minPickTier: 'wooden',
    aliases: ['nether_gold', 'nether_gold_ore', 'gold_nugget']
  },
  ancient_debris: {
    key: 'ancient_debris',
    item: 'ancient_debris',
    blocks: ['ancient_debris'],
    targetY: 15,
    minY: 8,
    maxY: 119,
    dimension: 'the_nether',
    minPickTier: 'diamond',
    aliases: ['ancient_debris', 'netherite', 'debris', 'netherite_scrap']
  }
}

const PICKAXE_TIER_RANK = { wooden: 1, golden: 1, stone: 2, copper: 2, iron: 3, diamond: 4, netherite: 5 }

function resolveOreStripSpec (ore) {
  const clean = String(ore || '').trim().toLowerCase().replace(/\s+/g, '_')
  if (!clean) return null
  if (ORE_STRIP_SPECS[clean]) return ORE_STRIP_SPECS[clean]
  for (const spec of Object.values(ORE_STRIP_SPECS)) {
    if (spec.aliases.includes(clean)) return spec
  }
  return null
}

function bestPickaxeTierRank (bot) {
  const counts = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
  let best = 0
  for (const [name, count] of Object.entries(counts)) {
    if (count <= 0) continue
    const m = name.match(/^([a-z]+)_pickaxe$/)
    if (m && PICKAXE_TIER_RANK[m[1]]) best = Math.max(best, PICKAXE_TIER_RANK[m[1]])
  }
  return best
}

const STRIP_CARDINALS = [
  new Vec3(1, 0, 0),
  new Vec3(0, 0, 1),
  new Vec3(-1, 0, 0),
  new Vec3(0, 0, -1)
]

/**
 * Field-craft replacement stone/iron pickaxes and torches mid-staircase or mid-tunnel from carried materials
 * so deep strip mines never run dark or punch deepslate bare-handed.
 */
async function maintainStripMineKit (bot, { needRank = 1, preserveIronForOre = false, keepItem = null, signal } = {}) {
  if (signal?.aborted || !bot?.inventory) return
  const freeNow = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
  if (freeNow <= 2 && typeof bot.toss === 'function') {
    await inventory.makeRoom(bot, { min: 4, target: 6, keep: keepItem ? [keepItem, 'stone_pickaxe', 'copper_pickaxe'] : ['stone_pickaxe', 'copper_pickaxe'] }).catch(() => {})
  }
  if (typeof bot.recipesFor !== 'function') return
  const craftMod = require('@bedboo/agent/src/skills/craft')
  const stations = require('@bedboo/agent/src/stations')
  const counts = inventory.counts(bot)
  const totalPlanks = Object.entries(counts)
    .filter(([k]) => /_planks$/.test(k))
    .reduce((s, [, v]) => s + v, 0)
  const anyLogName = Object.keys(counts).find((k) => counts[k] > 0 && /_(?:log|stem)$/.test(k) && !/^stripped_/.test(k)) || null

  const ensureSticks = async (minSticks = 2) => {
    const cur = inventory.counts(bot)
    if ((cur.stick || 0) >= minSticks) return true
    const curPlanks = Object.entries(cur).filter(([k]) => /_planks$/.test(k)).reduce((s, [, v]) => s + v, 0)
    if (curPlanks < 2) {
      const logKey = Object.keys(cur).find((k) => cur[k] > 0 && /_(?:log|stem)$/.test(k) && !/^stripped_/.test(k))
      if (!logKey) return false
      const plankName = logKey.replace(/_(?:log|stem)$/, '_planks')
      await craftMod.craftItem(bot, plankName, 4, { signal }).catch(() => {})
    }
    await craftMod.craftItem(bot, 'stick', 4, { signal }).catch(() => {})
    return inventory.count(bot, 'stick') >= minSticks
  }

  const ensureTableAvailable = async () => {
    if (inventory.count(bot, 'crafting_table') > 0 || stations.stationNear(bot, 'crafting_table')) return true
    const cur = inventory.counts(bot)
    let curPlanks = Object.entries(cur).filter(([k]) => /_planks$/.test(k)).reduce((s, [, v]) => s + v, 0)
    if (curPlanks < 4) {
      const logKey = Object.keys(cur).find((k) => cur[k] > 0 && /_(?:log|stem)$/.test(k) && !/^stripped_/.test(k))
      if (!logKey) return false
      await craftMod.craftItem(bot, logKey.replace(/_(?:log|stem)$/, '_planks'), 4, { signal }).catch(() => {})
      curPlanks = Object.entries(inventory.counts(bot)).filter(([k]) => /_planks$/.test(k)).reduce((s, [, v]) => s + v, 0)
    }
    if (curPlanks < 4) return false
    await craftMod.craftItem(bot, 'crafting_table', 1, { signal }).catch(() => {})
    return inventory.count(bot, 'crafting_table') > 0
  }

  // 1. Restock torches in 2x2 inventory grid whenever running out
  const curTorches = (counts.torch || 0) + (counts.soul_torch || 0) + (counts.copper_torch || 0)
  const curCoal = (counts.coal || 0) + (counts.charcoal || 0)
  if (curTorches <= 2 && curCoal >= 1 && ((counts.stick || 0) >= 1 || totalPlanks >= 2 || anyLogName)) {
    if (await ensureSticks(Math.min(4, curCoal))) {
      const makeTorches = Math.min(16, curCoal * 4)
      await craftMod.craftItem(bot, 'torch', makeTorches, { signal }).catch(() => {})
    }
  }

  // 2. Replace broken pickaxe (or craft a workhorse stone_pickaxe so lone iron_pickaxe stays fresh for ores)
  const latest = inventory.counts(bot)
  const curRank = bestPickaxeTierRank(bot)
  const hasHighPick = (latest.diamond_pickaxe || 0) + (latest.netherite_pickaxe || 0) > 0
  const hasWorkhorseStone = (latest.stone_pickaxe || 0) + (latest.copper_pickaxe || 0) > 0
  const stoneMat = (latest.cobblestone || 0) + (latest.cobbled_deepslate || 0) + (latest.blackstone || 0)

  if (curRank < needRank && needRank >= 4 && (latest.diamond || 0) >= 3) {
    if ((await ensureSticks(2)) && (await ensureTableAvailable())) {
      await craftMod.craftItem(bot, 'diamond_pickaxe', 1, { signal }).catch(() => {})
    }
  } else if (curRank < needRank && needRank >= 3 && (latest.iron_ingot || 0) >= 3) {
    if ((await ensureSticks(2)) && (await ensureTableAvailable())) {
      await craftMod.craftItem(bot, 'iron_pickaxe', 1, { signal }).catch(() => {})
    }
  } else if ((curRank === 0 || (preserveIronForOre && !hasHighPick && (latest.iron_pickaxe || 0) === 1 && !hasWorkhorseStone)) && stoneMat >= 3) {
    if ((await ensureSticks(2)) && (await ensureTableAvailable())) {
      await craftMod.craftItem(bot, 'stone_pickaxe', 1, { signal }).catch(() => {})
    }
  }
}

/**
 * Simple straight-line 1x2 strip-mining skill at the optimal Bedrock Y-level for any ore.
 */
async function stripMine (agent, { ore = 'iron', count = 8, maxLength = 48, direction = 'forward', targetY, mineEntrance = null, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const spec = resolveOreStripSpec(ore)
  if (!spec) {
    return { ok: false, error: `Unknown ore "${ore}". Supported: ${Object.keys(ORE_STRIP_SPECS).join(', ')}.` }
  }

  const curDim = bot.game?.dimension || 'overworld'
  if (spec.dimension && curDim !== spec.dimension) {
    return { ok: false, error: `${spec.key} spawns in ${spec.dimension} (currently in ${curDim}).` }
  }

  const needRank = PICKAXE_TIER_RANK[spec.minPickTier] || 1
  const preserveIronForOre = needRank >= 3
  await maintainStripMineKit(bot, { needRank, preserveIronForOre, keepItem: spec.item, signal }).catch(() => {})
  if (bestPickaxeTierRank(bot) < needRank) {
    return { ok: false, error: `Mining ${spec.key} requires at least a ${spec.minPickTier}_pickaxe.` }
  }

  const goalY = Number.isFinite(Number(targetY)) ? Math.round(Number(targetY)) : spec.targetY
  const want = clampInt(count, 1, 128, 8)
  const limit = clampInt(maxLength, 4, 128, 48)
  const startHave = inventory.count(bot, spec.item)
  const gainedNow = () => Math.max(0, inventory.count(bot, spec.item) - startHave)

  bot._preserveOrePickaxe = preserveIronForOre
  try {
  if (
    mineEntrance &&
    Number.isFinite(mineEntrance.x) &&
    Number.isFinite(mineEntrance.z) &&
    (mineEntrance.dimension || 'overworld') === curDim &&
    bot.entity.position.y > goalY + 4 &&
    Math.hypot(mineEntrance.x - bot.entity.position.x, mineEntrance.z - bot.entity.position.z) > 10
  ) {
    agent.event?.('log', { msg: `strip_mine: walking to designated mine entrance at (${Math.round(mineEntrance.x)}, ${Math.round(mineEntrance.y ?? 64)}, ${Math.round(mineEntrance.z)})` })
    await walkToPosition(agent, mineEntrance, {
      range: 3,
      timeout: 90000,
      signal,
      allowDigFallback: false
    }).catch((err) => {
      if (signal?.aborted || err?.code === 'ABORTED') throw err
    })
  }
  const curFeetNow = bot.entity.position.floored()
  if (dig.nearStructure(bot) || world.isProtected(bot, curFeetNow)) {
    await dig.exitStructure(bot, { signal }).catch((err) => {
      if (signal?.aborted || err?.code === 'ABORTED') throw err
    })
  }

  // Descend cleanly via compact spiral staircase if above the target ore layer
  if (bot.entity.position.y > goalY + 2) {
    let descentMissingPick = false
    await dig.staircaseTo(bot, goalY, {
      signal,
      spiral: true,
      onStepCheck: () => maintainStripMineKit(bot, { needRank, preserveIronForOre, keepItem: spec.item, signal })
    }).catch((err) => {
      if (signal?.aborted || err?.code === 'ABORTED') throw err
      if (err?.code === 'MISSING') descentMissingPick = true
    })
    if (descentMissingPick && bestPickaxeTierRank(bot) < needRank) {
      return {
        ok: false,
        ore: spec.key,
        item: spec.item,
        gained: gainedNow(),
        totalCarried: inventory.count(bot, spec.item),
        oresMined: 0,
        steps: 0,
        turns: 0,
        stoppedReason: 'pickaxe_depleted',
        error: `Pickaxe broke during descent to Y=${goalY} and no replacement materials remained.`
      }
    }
    if (bot.entity.position.y > spec.maxY) {
      return {
        ok: false,
        ore: spec.key,
        item: spec.item,
        targetY: goalY,
        gained: gainedNow(),
        steps: 0,
        oresMined: 0,
        turns: 0,
        stoppedReason: 'descent_blocked',
        error: `Could not descend into ${spec.key} Y-range (${spec.minY}..${spec.maxY}); stopped at Y=${Math.round(bot.entity.position.y)}.`
      }
    }
  }

  const oreBlockSet = new Set(spec.blocks)
  const isSafeTunnelCell = (p) => {
    if (world.isProtected(bot, p)) return false
    const b = bot.blockAt(p)
    if (!b) return false
    if (world.isLiquid(b) || world.lavaAround(bot, p)) return false
    if (world.isPassable(b)) return true
    if (b.diggable === false || navigate.isStructureBlock(b.name) || world.PROTECTED.has(b.name)) return false
    return world.safeToDig(bot, p)
  }

  let dirIdx = 0
  const dirStr = String(direction || 'forward').toLowerCase()
  if (dirStr === 'east') dirIdx = 0
  else if (dirStr === 'south') dirIdx = 1
  else if (dirStr === 'west') dirIdx = 2
  else if (dirStr === 'north') dirIdx = 3
  else {
    const yaw = bot.entity.yaw ?? 0
    const fx = -Math.sin(yaw)
    const fz = -Math.cos(yaw)
    let bestDot = -Infinity
    for (let i = 0; i < STRIP_CARDINALS.length; i++) {
      const dot = STRIP_CARDINALS[i].x * fx + STRIP_CARDINALS[i].z * fz
      if (dot > bestDot) { bestDot = dot; dirIdx = i }
    }
    // Avoid walking back down an already-mined air tunnel: prefer a cardinal facing fresh mineable rock
    const startFeet = bot.entity.position.floored()
    const scoreCardinal = (idx) => {
      const d = STRIP_CARDINALS[idx]
      let solid = 0
      let nearHazard = 0
      for (let k = 1; k <= 6; k++) {
        const pf = startFeet.plus(d.scaled(k))
        const ph = pf.offset(0, 1, 0)
        for (const p of [pf, ph]) {
          if (!isSafeTunnelCell(p)) {
            if (k <= 2) nearHazard++
            continue
          }
          const b = bot.blockAt(p)
          if (b && !world.isPassable(b)) solid++
        }
      }
      return { solid, nearHazard }
    }
    const facingScore = scoreCardinal(dirIdx)
    if (facingScore.nearHazard > 0 || facingScore.solid < 6) {
      let bestIdx = dirIdx
      let bestSolid = facingScore.nearHazard === 0 ? facingScore.solid : -1
      for (let i = 0; i < STRIP_CARDINALS.length; i++) {
        if (i === dirIdx) continue
        const sc = scoreCardinal(i)
        if (sc.nearHazard === 0 && sc.solid > bestSolid) {
          bestSolid = sc.solid
          bestIdx = i
        }
      }
      if (bestSolid >= 4) dirIdx = bestIdx
    }
  }

  let steps = 0
  let oresMined = 0
  let turns = 0
  let consecutiveStepFails = 0
  let stoppedReason = 'completed'
  const deadline = Date.now() + 240000

  const mineAdjacentVein = async (centerFeet) => {
    const queue = []
    const seen = new Set()
    const underFeet = centerFeet.offset(0, -1, 0)
    const enqueueNeighbors = (origin) => {
      for (const off of [
        new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1),
        new Vec3(0, 1, 0), new Vec3(0, -1, 0)
      ]) {
        const p = origin.plus(off)
        if (p.equals(underFeet)) continue
        const k = `${p.x},${p.y},${p.z}`
        if (seen.has(k)) continue
        seen.add(k)
        const b = bot.blockAt(p)
        if (b && oreBlockSet.has(b.name) && world.safeToDig(bot, p) && !world.lavaAround(bot, p)) {
          queue.push(p)
        }
      }
    }
    enqueueNeighbors(centerFeet)
    enqueueNeighbors(centerFeet.offset(0, 1, 0))
    let veinCount = 0
    while (queue.length && veinCount < 12 && !signal?.aborted && Date.now() < deadline && gainedNow() < want) {
      const p = queue.shift()
      const b = bot.blockAt(p)
      if (!b || !oreBlockSet.has(b.name)) continue
      if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.2) continue
      try {
        if (await dig.digBlock(bot, b, signal)) {
          oresMined++
          veinCount++
          enqueueNeighbors(p)
        }
      } catch (err) {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
      }
    }
    if (veinCount > 0) {
      await dig.pickupNear(bot, centerFeet.offset(0.5, 0.5, 0.5), { signal, radius: 4, wait: 400, timeout: 2500, item: spec.item }).catch(() => {})
    }
  }

  for (let i = 0; i < limit && !signal?.aborted && Date.now() < deadline; i++) {
    if (bot.health <= 0 || !bot.entity) {
      stoppedReason = 'died'
      break
    }
    if (gainedNow() >= want) break
    if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
    if (bot.health <= 0 || !bot.entity) {
      stoppedReason = 'died'
      break
    }
    if (bot.entity.isInWater) {
      stoppedReason = 'water_hazard'
      break
    }
    await maintainStripMineKit(bot, { needRank, preserveIronForOre, keepItem: spec.item, signal }).catch(() => {})
    if (bestPickaxeTierRank(bot) < needRank || !dig.hasAnyPickaxe(bot)) {
      stoppedReason = 'pickaxe_depleted'
      break
    }
    if (i === 0 || i % 8 === 0) {
      await inventory.makeRoom(bot, { min: 4, target: 6, keep: [spec.item, 'stone_pickaxe', 'copper_pickaxe'] }).catch(() => {})
    }
    const freeSlots = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
    if (freeSlots <= 1) {
      stoppedReason = 'inventory_full'
      break
    }

    const curFeet = bot.entity.position.floored()
    let dir = STRIP_CARDINALS[dirIdx]
    let nextFeet = curFeet.plus(dir)
    let nextHead = nextFeet.offset(0, 1, 0)

    if (!isSafeTunnelCell(nextFeet) || !isSafeTunnelCell(nextHead)) {
      let rotated = false
      for (const offset of [1, 3, 2]) {
        const tryIdx = (dirIdx + offset) % 4
        const tryDir = STRIP_CARDINALS[tryIdx]
        const tf = curFeet.plus(tryDir)
        const th = tf.offset(0, 1, 0)
        if (isSafeTunnelCell(tf) && isSafeTunnelCell(th)) {
          dirIdx = tryIdx
          dir = tryDir
          nextFeet = tf
          nextHead = th
          turns++
          rotated = true
          break
        }
      }
      if (!rotated) {
        stoppedReason = 'blocked_by_hazard'
        break
      }
    }

    // Clear head then feet (handles falling gravel/sand up to 6 passes)
    for (const cell of [nextHead, nextFeet]) {
      for (let g = 0; g < 6 && !signal?.aborted; g++) {
        const blk = bot.blockAt(cell)
        if (!blk || world.isPassable(blk)) break
        if (!isSafeTunnelCell(cell)) break
        const wasTarget = oreBlockSet.has(blk.name)
        const dugOk = await dig.digBlock(bot, blk, signal).catch((err) => {
          if (signal?.aborted || err?.code === 'ABORTED') throw err
          return false
        })
        if (dugOk && wasTarget) oresMined++
        if (!dugOk) break
      }
    }

    // Bridge floor gap if tunneling into a cave/drop so we never fall
    const floorPos = nextFeet.offset(0, -1, 0)
    const floorBlk = bot.blockAt(floorPos)
    if (!floorBlk || (world.isPassable(floorBlk) && !world.isLiquid(floorBlk))) {
      const filler = pickFillerItem(bot)
      const pr = filler ? findPlacementRef(bot, floorPos) : null
      if (filler && pr) {
        await bot.equip(filler, 'hand').catch(() => {})
        await bot.placeBlock(pr.ref, pr.face).catch(() => {})
      } else {
        // Unbridgeable drop: turn next step instead of walking off
        dirIdx = (dirIdx + 1) % 4
        turns++
        continue
      }
    }

    const stepped = await navigate.stepTo(bot, nextFeet, signal, { ticks: 25 }).catch((err) => {
      if (signal?.aborted || err?.code === 'ABORTED') throw err
      return false
    })
    if (stepped) {
      steps++
      consecutiveStepFails = 0
    } else {
      consecutiveStepFails++
      if (consecutiveStepFails >= 4) {
        stoppedReason = 'blocked'
        break
      }
      if (consecutiveStepFails === 2) {
        dirIdx = (dirIdx + 1) % 4
        turns++
      }
    }

    await mineAdjacentVein(bot.entity.position.floored())

    if (steps > 0 && steps % 8 === 0) {
      await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
    }
  }

  if (bot.health <= 0) {
    stoppedReason = 'died'
  }
  return {
    ok: gainedNow() > 0 || (stoppedReason !== 'pickaxe_depleted' && stoppedReason !== 'died'),
    ore: spec.key,
    item: spec.item,
    targetY: goalY,
    gained: gainedNow(),
    steps,
    oresMined,
    turns,
    stoppedReason,
    ...(stoppedReason === 'died'
      ? { error: `Died while mining ${spec.key}.` }
      : stoppedReason === 'pickaxe_depleted' && gainedNow() === 0
        ? { error: `Pickaxe depleted while mining ${spec.key}.` }
        : {})
  }
  } finally {
    bot._preserveOrePickaxe = false
  }
}

const TOOL_DEFINITIONS = [
  {
    name: 'say',
    description: 'Send a short message in Realm chat (<120 chars).',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Chat text' }
      },
      required: ['message']
    }
  },
  {
    name: 'obtain_item',
    description: 'Obtain items (tools, blocks, food, etc.) via gathering, mining, crafting, smelting, or hunting prerequisites.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Minecraft item ID' },
        count: { type: 'integer', description: 'Amount (default 1)' }
      },
      required: ['item']
    }
  },
  {
    name: 'mine_blocks',
    description: 'Mine ores or stone (coal, raw_iron, diamond, cobblestone, etc.).',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Item/ore to mine' },
        count: { type: 'integer', description: 'Amount (default 4)' }
      },
      required: ['item']
    }
  },
  {
    name: 'gather_blocks',
    description: 'Gather surface blocks (e.g. "log", sand, gravel, dirt, leaf_litter).',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Block/item name' },
        count: { type: 'integer', description: 'Amount (default 6)' }
      },
      required: ['item']
    }
  },
  {
    name: 'craft_item',
    description: 'Craft an item from carried ingredients.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Item ID' },
        count: { type: 'integer', description: 'Amount (default 1)' }
      },
      required: ['item']
    }
  },
  {
    name: 'smelt_item',
    description: 'Smelt items in a furnace (e.g. iron_ingot, cooked_beef, glass, charcoal).',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Smelted output item ID' },
        count: { type: 'integer', description: 'Amount (default 1)' }
      },
      required: ['item']
    }
  },
  {
    name: 'build_structure',
    description: 'Build a survival blueprint (e.g. "house5x5"), gathering missing materials.',
    parameters: {
      type: 'object',
      properties: {
        blueprint: { type: 'string', description: 'Blueprint name (e.g. house5x5)' }
      },
      required: ['blueprint']
    }
  },
  {
    name: 'go_to_player',
    description: 'Walk/pathfind to a player.',
    parameters: {
      type: 'object',
      properties: {
        username: { type: 'string', description: 'Player gamertag' },
        range: { type: 'integer', description: 'Stop radius (default 2)' }
      },
      required: ['username']
    }
  },
  {
    name: 'go_to_position',
    description: 'Walk/pathfind to coordinates (x, y, z).',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
        range: { type: 'integer', description: 'Stop radius (default 2)' }
      },
      required: ['x', 'y', 'z']
    }
  },
  {
    name: 'follow_player',
    description: 'Continuously follow and protect a player until stopped.',
    parameters: {
      type: 'object',
      properties: {
        username: { type: 'string', description: 'Player gamertag' },
        range: { type: 'integer', description: 'Follow distance (default 3)' }
      },
      required: ['username']
    }
  },
  {
    name: 'guard',
    description: 'Continuously defend a player or current area against hostile mobs.',
    parameters: {
      type: 'object',
      properties: {
        username: { type: 'string', description: 'Optional player gamertag' },
        radius: { type: 'integer', description: 'Engage radius (default 14)' }
      }
    }
  },
  {
    name: 'get_food',
    description: 'Hunt animals and cook meat for rations.',
    parameters: {
      type: 'object',
      properties: {
        min: { type: 'integer', description: 'Min food points (default 12)' }
      }
    }
  },
  {
    name: 'hunt_mobs',
    description: 'Hunt passive mobs for drops (wool, leather, beef, feather).',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Drop item name' },
        count: { type: 'integer', description: 'Target count (default 3)' }
      },
      required: ['item']
    }
  },
  {
    name: 'fish',
    description: 'Go to nearby water and catch fish.',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'integer', description: 'Target fish (default 2)' }
      }
    }
  },
  {
    name: 'explore',
    description: 'Explore outward in a spiral.',
    parameters: {
      type: 'object',
      properties: {
        maxDistance: { type: 'integer', description: 'Max distance (default 96)' }
      }
    }
  },
  {
    name: 'sleep_or_shelter',
    description: 'Sleep at night, build shelter, or click a nearby bed to claim respawn (claimSpawn:true).',
    parameters: {
      type: 'object',
      properties: {
        shelter: { type: 'boolean', description: 'Allow temporary shelter (default true)' },
        claimSpawn: { type: 'boolean', description: 'True to set spawn at nearby bed' }
      }
    }
  },
  {
    name: 'surface',
    description: 'Climb or pillar out of a cave back to open sky.',
    parameters: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'drop_items',
    description: 'Walk to a player and drop one or more carried items.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Single item name' },
        items: { type: 'array', items: { type: 'string' }, description: 'Multiple item names to drop' },
        count: { type: 'integer', description: 'Count (0/-1 = all; default 1 for item, 0 for items)' },
        toPlayer: { type: 'string', description: 'Target player gamertag' }
      }
    }
  },
  {
    name: 'farm_crops',
    description: 'Harvest mature crops, plant seeds, and/or till dirt/grass with a hoe.',
    parameters: {
      type: 'object',
      properties: {
        crop: { type: 'string', description: 'wheat, carrots, potatoes, beetroot, or any (default any)' },
        mode: { type: 'string', description: '"both", "harvest", or "plant" (default both)' },
        till: { type: 'boolean', description: 'Till nearby dirt/grass first (default false)' },
        count: { type: 'integer', description: 'Max crops (default 16)' },
        replant: { type: 'boolean', description: 'Replant after harvest (default true)' }
      }
    }
  },
  {
    name: 'compost_items',
    description: 'Deposit compostable items (leaf_litter, seeds, etc.) into a nearby composter.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Preferred item (default leaf_litter)' },
        count: { type: 'integer', description: 'Count (default 16)' }
      }
    }
  },
  {
    name: 'remember',
    description: 'Save a player nickname, note/coordinate, or behavior rule.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: '"nickname", "note", or "rule"' },
        key: { type: 'string', description: 'Gamertag, note key, or rule (stayNearPlayers/maxWanderRadius)' },
        value: { type: 'string', description: 'Stored value' }
      },
      required: ['kind', 'key', 'value']
    }
  },
  {
    name: 'chest_interact',
    description: 'Inspect, withdraw ("essentials", "food", "all", or item), or deposit (item, category, "all", "surplus") on nearest/targeted container.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"inspect", "withdraw", or "deposit"' },
        item: { type: 'string', description: 'Item name, "essentials", "food", category, "all", or "surplus"' },
        count: { type: 'integer', description: 'Optional max count' },
        x: { type: 'number', description: 'Optional chest X' },
        y: { type: 'number', description: 'Optional chest Y' },
        z: { type: 'number', description: 'Optional chest Z' }
      },
      required: ['action']
    }
  },
  {
    name: 'use_boat',
    description: 'Board, dismount, place, place_and_board, or row a boat.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"board", "dismount", "place", "place_and_board", or "row"' },
        username: { type: 'string', description: 'Optional player gamertag' },
        x: { type: 'number', description: 'Optional row target X' },
        y: { type: 'number', description: 'Optional row target Y' },
        z: { type: 'number', description: 'Optional row target Z' }
      },
      required: ['action']
    }
  },
  {
    name: 'terraform_area',
    description: 'Flatten, clear, dig a tunnel, or fill terrain while skipping protected/structure blocks.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', description: '"flatten", "clear", "tunnel", or "fill" (default flatten)' },
        width: { type: 'integer', description: 'Width (1-15 clear/flatten/fill, 1-5 tunnel)' },
        length: { type: 'integer', description: 'Length (1-15 clear/flatten/fill, 1-24 tunnel)' },
        height: { type: 'integer', description: 'Height (default 3)' },
        direction: { type: 'string', description: '"forward", "north", "south", "east", or "west"' },
        x: { type: 'number', description: 'Optional anchor X' },
        y: { type: 'number', description: 'Optional anchor Y' },
        z: { type: 'number', description: 'Optional anchor Z' },
        block: { type: 'string', description: 'Optional filler block' }
      }
    }
  },
  {
    name: 'tend_animals',
    description: 'Breed/feed farm animals, shear sheep, or milk cows/goats.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"breed", "feed", "shear", "milk", or "all" (default breed)' },
        animal: { type: 'string', description: '"any", "cow", "sheep", "pig", "chicken", "rabbit", "goat", "horse", "mooshroom"' },
        count: { type: 'integer', description: 'Max animals (default 10)' },
        radius: { type: 'integer', description: 'Search radius (default 24)' }
      }
    }
  },
  {
    name: 'storage_manage',
    description: 'Manage storage room: unload, sort, file_dump, scan, find, fetch, set_dump, set_category, or label_signs (read-only unless explicitly asked).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"unload", "sort", "file_dump", "scan", "find", "fetch", "set_dump", "set_category", or "label_signs"' },
        item: { type: 'string', description: 'Item query for find/fetch/set_category' },
        category: { type: 'string', description: 'tools, ores, stone, wood, food, redstone, mobs, potions, nether_end, decor, misc' },
        count: { type: 'integer', description: 'Fetch count (default 1; 0 for stack)' },
        deliverTo: { type: 'string', description: 'Optional player to deliver fetched items to' },
        radius: { type: 'integer', description: 'Room radius (default 12)' },
        labelSigns: { type: 'boolean', description: 'True ONLY if explicitly asked to write signs (default false)' },
        overwriteSigns: { type: 'boolean', description: 'Overwrite non-empty signs (default false)' },
        x: { type: 'number', description: 'Optional chest X' },
        y: { type: 'number', description: 'Optional chest Y' },
        z: { type: 'number', description: 'Optional chest Z' }
      },
      required: ['action']
    }
  },
  {
    name: 'place_torches',
    description: 'Light an area by placing carried torches at spacing.',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'integer', description: 'Max torches (default 6)' },
        spacing: { type: 'integer', description: 'Spacing in blocks (default 7)' },
        radius: { type: 'integer', description: 'Radius (default 18)' }
      }
    }
  },
  {
    name: 'strip_mine',
    description: 'Descend to optimal Y (coal/copper:48, iron:16, lapis:0, gold:-16, redstone/diamond:-58, emerald:96, quartz:64, debris:15) and strip mine.',
    parameters: {
      type: 'object',
      properties: {
        ore: { type: 'string', description: 'coal, copper, iron, lapis, gold, redstone, diamond, emerald, quartz, nether_gold, ancient_debris' },
        count: { type: 'integer', description: 'Target ore count (default 8)' },
        maxLength: { type: 'integer', description: 'Max tunnel length (default 48)' },
        direction: { type: 'string', description: 'forward, north, south, east, or west' },
        targetY: { type: 'integer', description: 'Optional override Y-level' }
      },
      required: ['ore']
    }
  },
  {
    name: 'work_order',
    description: 'Start, check, or cancel a persistent multi-trip resource quota with chest deposits.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"start", "status", or "cancel"' },
        item: { type: 'string', description: 'Resource/ore for start (iron, diamond, coal, copper, gold, redstone, lapis, log)' },
        targetCount: { type: 'integer', description: 'Total quota (default 64)' },
        depositSurplus: { type: 'boolean', description: 'Deposit surplus between trips (default true)' }
      },
      required: ['action']
    }
  },
  {
    name: 'manage_zones',
    description: 'Manage mine entrance and persistent no-dig protected zones.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"add_zone", "remove_zone", "list", "set_mine_entrance", or "clear_mine_entrance"' },
        name: { type: 'string', description: 'Zone name for add_zone/remove_zone' },
        radius: { type: 'integer', description: 'Radius in blocks (4-128, default 24)' },
        x: { type: 'number', description: 'Optional center/entrance X' },
        y: { type: 'number', description: 'Optional center/entrance Y' },
        z: { type: 'number', description: 'Optional center/entrance Z' },
        x1: { type: 'number', description: 'Optional box corner 1 X' },
        y1: { type: 'number', description: 'Optional box corner 1 Y' },
        z1: { type: 'number', description: 'Optional box corner 1 Z' },
        x2: { type: 'number', description: 'Optional box corner 2 X' },
        y2: { type: 'number', description: 'Optional box corner 2 Y' },
        z2: { type: 'number', description: 'Optional box corner 2 Z' }
      },
      required: ['action']
    }
  },
  {
    name: 'stop_current_task',
    description: 'Stop the active task and stand ready.',
    parameters: {
      type: 'object',
      properties: {}
    }
  }
]

const CONTINUOUS_TOOLS = new Set(['follow_player', 'guard'])

module.exports = {
  TOOL_DEFINITIONS,
  CONTINUOUS_TOOLS,
  BREED_FOODS,
  findPlayer,
  carriedEdibleFoodPoints,
  findThreatNearEscort,
  claimNearbyBed,
  runAgentSkill,
  createWalkMovements,
  walkToPosition,
  followPlayer,
  guardArea,
  goToPlayer,
  dropItems,
  farmCrops,
  compostItems,
  containerAction,
  isBoatEntity,
  boatAction,
  hasNearbyLight,
  underOpenSkyIgnoringTrees,
  isVeryDark,
  maybeAutoPlaceTorch,
  placeTorches,
  ensureTaskSupplies,
  terraformArea,
  tendAnimals,
  tidyInventory,
  ORE_STRIP_SPECS,
  resolveOreStripSpec,
  maintainStripMineKit,
  stripMine,
  isMatureCrop
}
