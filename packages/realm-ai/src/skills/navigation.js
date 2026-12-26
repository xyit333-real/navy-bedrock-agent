'use strict'
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const dig = require('@bedboo/agent/src/dig')
const combat = require('@bedboo/agent/src/skills/combat')
const survive = require('@bedboo/agent/src/skills/survive')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const restSkill = require('@bedboo/agent/src/skills/rest')
const { isNight } = restSkill
const { getAutoLight } = require('@bedboo/agent/src/skill')
const { classifyPhobia } = require('../quirks')
const {
  sleep,
  findPlayer,
  carriedEdibleFoodPoints,
  hasCarriedBedItem,
  runCombatUnderSafety,
  runAgentSkill,
  createWalkMovements
} = require('./common')
const { maybeAutoPlaceTorch } = require('./lighting')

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

function pickZonePerimeterPoint (zone, refFrom, refTo, pad = 3) {
  const clampedX = Math.max(zone.min.x - pad, Math.min(zone.max.x + pad, refFrom.x))
  const clampedZ = Math.max(zone.min.z - pad, Math.min(zone.max.z + pad, refFrom.z))
  const candidates = [
    { x: zone.min.x - pad, z: clampedZ },
    { x: zone.max.x + pad, z: clampedZ },
    { x: clampedX, z: zone.min.z - pad },
    { x: clampedX, z: zone.max.z + pad }
  ]
  const destRef = refTo || refFrom
  candidates.sort((a, b) =>
    (Math.hypot(a.x - refFrom.x, a.z - refFrom.z) + Math.hypot(a.x - destRef.x, a.z - destRef.z)) -
    (Math.hypot(b.x - refFrom.x, b.z - refFrom.z) + Math.hypot(b.x - destRef.x, b.z - destRef.z))
  )
  return candidates[0]
}

/**
 * Stage A of 3-stage transit: walk cleanly outside a starting protected zone (no digging) before overland travel.
 */
async function exitProtectedZoneIfNeeded (agent, destVec, { signal, timeout = 25000 } = {}) {
  const bot = agent?.bot
  const here = bot?.entity?.position
  if (!here) return false
  const startZone = typeof world.containingProtectedZone === 'function'
    ? world.containingProtectedZone(bot, here.floored())
    : (world.isProtected(bot, here.floored()) ? { name: 'protected', min: { x: Math.floor(here.x) - 16, z: Math.floor(here.z) - 16 }, max: { x: Math.floor(here.x) + 16, z: Math.floor(here.z) + 16 } } : null)
  if (!startZone) return false
  if (destVec && typeof world.containingProtectedZone === 'function') {
    const destZone = world.containingProtectedZone(bot, new Vec3(Math.floor(destVec.x), Math.floor(destVec.y ?? here.y), Math.floor(destVec.z)))
    if (destZone && destZone.name === startZone.name) return false
  }
  const exit = pickZonePerimeterPoint(startZone, here, destVec || here, 3)
  if (dig.nearStructure(bot)) {
    await dig.exitStructure(bot, { signal, toward: destVec || new Vec3(exit.x, here.y, exit.z) }).catch((err) => {
      if (signal?.aborted || err?.code === 'ABORTED' || /preempted|aborted/i.test(err?.message || '')) throw err
    })
  }
  const curPos = bot.entity?.position
  if (curPos && world.isProtected(bot, curPos.floored())) {
    const walkMoves = createWalkMovements(bot)
    await navigate.goto(bot, new goals.GoalNearXZ(exit.x, exit.z, 3), {
      signal,
      movements: walkMoves,
      timeout: Math.min(timeout, 25000),
      attempts: 1,
      legs: false,
      escape: false
    }).catch((err) => {
      if (signal?.aborted || err?.code === 'ABORTED' || /preempted|aborted/i.test(err?.message || '')) throw err
    })
  }
  const after = bot.entity?.position
  return Boolean(after && !world.isProtected(bot, after.floored()))
}

/**
 * Walk to a position via 3-stage protected-zone-aware transit and learned 3D waypoint routing.
 */
async function walkToPosition (agent, position, { range = 2, goal = 'near', timeout = 90000, signal, allowDigFallback = true, useWaypoints = true, memory = null } = {}) {
  const bot = agent.bot
  const mem = memory || agent?._memory || null
  const dim = bot.game?.dimension || 'overworld'
  const here = bot.entity?.position
  const startOrigin = here?.clone ? here.clone() : (here ? new Vec3(here.x, here.y, here.z) : null)
  const deadline = Date.now() + timeout
  const timeLeft = () => Math.max(5000, deadline - Date.now())
  const destVec = new Vec3(Math.floor(position.x), Math.floor(position.y ?? here?.y ?? 64), Math.floor(position.z))
  const inProtectedAtStart = Boolean(
    (here && world.isProtected(bot, here.floored())) ||
    world.isProtected(bot, destVec)
  )
  const effectiveDigFallback = allowDigFallback && !inProtectedAtStart

  let corridorLastPos = startOrigin
  let corridorLastId = null
  const recordCorridorCrumb = (toP) => {
    if (!useWaypoints || !mem || typeof mem.recordWaypoint !== 'function' || !toP || bot.vehicle) return
    if (!corridorLastPos) {
      corridorLastPos = toP.clone ? toP.clone() : new Vec3(toP.x, toP.y, toP.z)
      return
    }
    const movedXZ = Math.hypot(toP.x - corridorLastPos.x, toP.z - corridorLastPos.z)
    const movedY = Math.abs(toP.y - corridorLastPos.y)
    const moved3D = Math.hypot(movedXZ, movedY)
    if (moved3D > 56) {
      corridorLastPos = toP.clone ? toP.clone() : new Vec3(toP.x, toP.y, toP.z)
      corridorLastId = null
      return
    }
    if (movedXZ >= 18 || movedY >= 8) {
      const kind = movedY >= 6 ? 'stair' : 'crumb'
      if (!corridorLastId) {
        const startWp = mem.recordWaypoint({ x: corridorLastPos.x, y: corridorLastPos.y, z: corridorLastPos.z, dimension: dim, kind, saveNow: false })
        corridorLastId = startWp?.id || null
      }
      const wp = mem.recordWaypoint({ x: toP.x, y: toP.y, z: toP.z, dimension: dim, kind, connectFromId: corridorLastId })
      if (wp) {
        corridorLastPos = toP.clone ? toP.clone() : new Vec3(toP.x, toP.y, toP.z)
        corridorLastId = wp.id
      }
    }
  }

  // Route hop-by-hop over learned 3D waypoint graph for long or multi-level journeys (e.g. mine staircases)
  let routedViaWaypoints = false
  if (useWaypoints && mem && typeof mem.findWaypointPath === 'function' && here) {
    const startDistXZ = Math.hypot(destVec.x - here.x, destVec.z - here.z)
    const startDy = Math.abs(destVec.y - here.y)
    const startDist3D = Math.hypot(startDistXZ, startDy)
    if (startDist3D > 36 || startDy > 14) {
      const hops = mem.findWaypointPath(here, destVec, { dimension: dim })
      if (hops.length) {
        routedViaWaypoints = true
        let prevHopId = null
        if (typeof mem.getWaypoints === 'function') {
          const nearStart = (mem.getWaypoints(dim).nodes || []).find(n => Math.hypot(n.x - here.x, n.y - here.y, n.z - here.z) <= 8)
          if (nearStart) prevHopId = nearStart.id
        }
        for (let hi = 0; hi < hops.length; hi++) {
          if (signal?.aborted || Date.now() >= deadline) break
          const hop = hops[hi]
          const curP = bot.entity?.position
          if (curP && Math.hypot(hop.x - curP.x, hop.y - curP.y, hop.z - curP.z) <= 3.5) {
            if (prevHopId) mem.reportWaypointEdgeSuccess?.(prevHopId, hop.id)
            prevHopId = hop.id
            continue
          }
          const hopDy = curP ? Math.abs(hop.y - curP.y) : 0
          const remLegs = Math.max(1, hops.length - hi + 1)
          const hopBudget = hopDy > 10
            ? Math.min(45000, timeLeft())
            : Math.min(35000, Math.max(15000, Math.floor(timeLeft() / remLegs)))
          try {
            await walkToPosition(agent, hop, {
              range: 3,
              goal: 'near',
              timeout: hopBudget,
              signal,
              allowDigFallback: false,
              useWaypoints: false,
              memory: mem
            })
            if (prevHopId) mem.reportWaypointEdgeSuccess?.(prevHopId, hop.id)
            prevHopId = hop.id
          } catch (err) {
            if (signal?.aborted || err?.code === 'ABORTED' || /preempted|aborted/i.test(err?.message || '')) throw err
            if (prevHopId) mem.reportWaypointEdgeFailure?.(prevHopId, hop.id)
            break
          }
        }
      }
    }
  }

  const curHere = bot.entity?.position || here
  const distXZ = curHere ? Math.hypot(position.x - curHere.x, position.z - curHere.z) : 0
  const distY = curHere ? Math.abs(destVec.y - curHere.y) : 0
  const remTimeout = routedViaWaypoints ? timeLeft() : timeout
  if (distXZ > 48) {
    // Stage A: Protected Departure (exit base doors cleanly without disabling terrain agility for the whole 300m trip)
    if (curHere && world.isProtected(bot, curHere.floored())) {
      await exitProtectedZoneIfNeeded(agent, destVec, { signal, timeout: Math.min(25000, remTimeout) })
      recordCorridorCrumb(bot.entity?.position)
    }
    const afterDep = bot.entity?.position || curHere
    const stillInProtected = Boolean(afterDep && world.isProtected(bot, afterDep.floored()))
    const destZone = typeof world.containingProtectedZone === 'function'
      ? world.containingProtectedZone(bot, destVec)
      : (world.isProtected(bot, destVec) ? { name: 'dest', min: { x: destVec.x - 16, z: destVec.z - 16 }, max: { x: destVec.x + 16, z: destVec.z + 16 } } : null)

    if (allowDigFallback && !stillInProtected) {
      if (destZone) {
        // Stage B: Overland Transit up to protected destination perimeter, then Stage C: Protected Arrival (canDig: false)
        const approach = pickZonePerimeterPoint(destZone, afterDep, destVec, 4)
        const appDist = afterDep ? Math.hypot(approach.x - afterDep.x, approach.z - afterDep.z) : 0
        if (appDist > 16) {
          await runAgentSkill(
            agent,
            'navigate',
            {
              position: { x: approach.x, y: destVec.y, z: approach.z },
              range: 4,
              goal: 'xz',
              timeout: Math.max(15000, Math.floor(timeLeft() * 0.75)),
              ...(useWaypoints ? { onLeg: recordCorridorCrumb } : {})
            },
            { signal, timeout: timeLeft() }
          ).catch((err) => {
            if (signal?.aborted || err?.code === 'ABORTED' || /preempted|aborted/i.test(err?.message || '')) throw err
          })
          recordCorridorCrumb(bot.entity?.position)
        }
        const walkMovesArrival = createWalkMovements(bot)
        const r = await navigate.goto(bot, navigate.goalFor({ position, range, goal }, bot), {
          signal,
          movements: walkMovesArrival,
          timeout: timeLeft(),
          attempts: 2,
          legs: false,
          escape: false
        })
        const p = bot.entity.position
        recordCorridorCrumb(p)
        return { reached: true, position: { x: p.x, y: p.y, z: p.z }, ms: r.ms }
      }

      if (dig.nearStructure(bot) || (afterDep && world.isProtected(bot, afterDep.floored()))) {
        await dig.exitStructure(bot, { signal, toward: new Vec3(position.x, position.y ?? afterDep.y, position.z) }).catch((err) => {
          if (signal?.aborted || err?.code === 'ABORTED') throw err
        })
      }
      const navRes = await runAgentSkill(
        agent,
        'navigate',
        {
          position,
          range,
          goal,
          timeout: timeLeft(),
          ...(useWaypoints ? { onLeg: recordCorridorCrumb } : {})
        },
        { signal, timeout: timeLeft() }
      )
      recordCorridorCrumb(bot.entity?.position)
      return navRes
    }

    const walkMovesLong = createWalkMovements(bot)
    let isSurfaceWalk = true
    try { isSurfaceWalk = survive.underOpenSky(bot) } catch {}
    const r = await navigate.goto(bot, navigate.goalFor({ position, range, goal }, bot), {
      signal,
      movements: walkMovesLong,
      timeout: timeLeft(),
      attempts: 2,
      legs: isSurfaceWalk,
      escape: false,
      ...(useWaypoints ? { onLeg: recordCorridorCrumb } : {})
    })
    const p = bot.entity.position
    recordCorridorCrumb(p)
    return { reached: true, position: { x: p.x, y: p.y, z: p.z }, ms: r.ms }
  }

  const walkMoves = createWalkMovements(bot)
  const baseShortMs = distY > 14 ? 45000 : Math.max(18000, Math.min(45000, Math.round(distXZ * 700 + distY * 1200)))
  const shortTimeout = Math.min(remTimeout, baseShortMs)
  const shortAttempts = (distXZ > 14 || distY > 6) ? 2 : 1
  try {
    const r = await navigate.goto(bot, navigate.goalFor({ position, range, goal }, bot), {
      signal,
      movements: walkMoves,
      timeout: shortTimeout,
      attempts: shortAttempts,
      legs: false,
      escape: false
    })
    const p = bot.entity.position
    recordCorridorCrumb(p)
    return { reached: true, position: { x: p.x, y: p.y, z: p.z }, ms: r.ms }
  } catch (err) {
    if (signal?.aborted || err?.code === 'ABORTED' || /preempted|aborted/i.test(err?.message || '')) throw err
    if (!effectiveDigFallback) throw err
    return runAgentSkill(agent, 'navigate', { position, range, goal, timeout: remTimeout }, { signal, timeout: remTimeout })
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
  let waitingWithoutTargetSince = 0
  let lastFoodAskAt = agent?._lastFoodAskAt || 0
  let waitingForFoodAck = false
  let foodPickupUntil = 0
  let sleepRetryAfter = agent?._sleepRetryAfter || 0
  const wpMem = memory || agent?._memory || null
  let lastCrumbPos = bot.entity?.position?.clone?.() || null
  let lastCrumbId = null
  let lastCrumbDim = bot.game?.dimension || 'overworld'
  let activeWpHops = []
  let activeWpIdx = 0
  let activeWpTarget = null
  let activeWpGoalId = null
  let activeWpPrevId = null
  let activeWpStallAt = 0
  let legSideways = 0
  let bestLegDist = Infinity
  let lastLegTarget = null
  let lastWaterUnstickPos = null
  let waterLoopCount = 0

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

      // Auto-record 3D breadcrumb waypoints while following players (especially up/down mine staircases)
      if (wpMem && typeof wpMem.recordWaypoint === 'function' && !bot.vehicle && pos) {
        const curDim = bot.game?.dimension || 'overworld'
        if (curDim !== lastCrumbDim || (lastCrumbPos && pos.distanceTo(lastCrumbPos) > 48)) {
          lastCrumbPos = pos.clone()
          lastCrumbId = null
          lastCrumbDim = curDim
        }
        const horizMoved = lastCrumbPos ? Math.hypot(pos.x - lastCrumbPos.x, pos.z - lastCrumbPos.z) : Infinity
        const vertMoved = lastCrumbPos ? Math.abs(pos.y - lastCrumbPos.y) : Infinity
        if (horizMoved >= 18 || vertMoved >= 8) {
          const kind = vertMoved >= 6 ? 'stair' : 'crumb'
          if (!lastCrumbId && lastCrumbPos) {
            const anchor = wpMem.recordWaypoint({
              x: lastCrumbPos.x,
              y: lastCrumbPos.y,
              z: lastCrumbPos.z,
              dimension: curDim,
              kind,
              saveNow: false
            })
            lastCrumbId = anchor?.id || null
          }
          const wp = wpMem.recordWaypoint({
            x: pos.x,
            y: pos.y,
            z: pos.z,
            dimension: curDim,
            kind,
            connectFromId: lastCrumbId
          })
          if (wp) {
            lastCrumbPos = pos.clone()
            lastCrumbId = wp.id
            lastCrumbDim = curDim
          }
        }
      }

      const foodPts = carriedEdibleFoodPoints(bot)
      if (waitingForFoodAck && foodPts > 0) {
        waitingForFoodAck = false
        foodPickupUntil = 0
        try { onFoodReceived?.({ username: player?.username || username, foodPoints: foodPts }) } catch {}
      }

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

      if (autoSleep && !bot.vehicle && isNight(bot) && now >= Math.max(sleepRetryAfter, agent?._sleepRetryAfter || 0) && entity?.position && pos.distanceTo(entity.position) <= 18) {
        const nearBed = hasCarriedBedItem(bot) || restSkill.bedNear(bot, 28)
        if (nearBed) {
          if (goalActive) {
            try { bot.pathfinder.setGoal(null) } catch {}
            goalActive = false
          }
          activeEntity = null
          activeMode = null
          sleepRetryAfter = Date.now() + 90000
          if (agent) agent._sleepRetryAfter = sleepRetryAfter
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
          if (agent) agent._sleepRetryAfter = Math.max(agent._sleepRetryAfter || 0, sleepRetryAfter)
        }
      }

      if (!bot.vehicle && entity?.position) {
        const playerDist = pos.distanceTo(entity.position)
        const hungry = (bot.food ?? 20) <= 12 || ((bot.health ?? 20) < 15 && (bot.food ?? 20) < 18)
        const effectiveLastFoodAskAt = Math.max(lastFoodAskAt, agent?._lastFoodAskAt || 0)
        if (foodPts <= 0 && hungry && playerDist <= 14 && onRequestFood && (effectiveLastFoodAskAt === 0 || now - effectiveLastFoodAskAt >= 180000)) {
          lastFoodAskAt = now
          if (agent) agent._lastFoodAskAt = now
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
            if (!waitingWithoutTargetSince) waitingWithoutTargetSince = now
            if (exitOnDisconnectMs > 0 && ((!player && now - lastSeenOnlineAt >= exitOnDisconnectMs) || (now - waitingWithoutTargetSince >= exitOnDisconnectMs))) {
              return { ok: true, status: player ? 'player_out_of_range' : 'player_left', following: username }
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
      waitingWithoutTargetSince = 0

      if (!lastPos || pos.distanceTo(lastPos) > 0.6) {
        lastPos = pos.clone()
        lastMovedAt = now
      }
      const dist = pos.distanceTo(targetPos)
      const targetDy = Math.abs(targetPos.y - pos.y)
      const trackingEntity = entity && targetPos === entity.position
      if (!lastLegTarget || Math.hypot(targetPos.x - lastLegTarget.x, targetPos.z - lastLegTarget.z) > 20) {
        lastLegTarget = targetPos.clone ? targetPos.clone() : new Vec3(targetPos.x, targetPos.y, targetPos.z)
        bestLegDist = dist
        legSideways = 0
        waterLoopCount = 0
        lastWaterUnstickPos = null
      } else if (dist < bestLegDist - 8) {
        bestLegDist = dist
        legSideways = 0
        waterLoopCount = 0
        lastWaterUnstickPos = null
      }

      // Route over learned 3D waypoint graph (e.g. mine staircases) when target is far or on another elevation
      let currentWpHop = null
      if (wpMem && typeof wpMem.findWaypointPath === 'function') {
        const needWaypointRoute = !trackingEntity || dist > 24 || targetDy > 10
        if (!needWaypointRoute) {
          activeWpHops = []
          activeWpIdx = 0
          activeWpTarget = null
          activeWpGoalId = null
          activeWpPrevId = null
        } else {
          const targetShifted = !activeWpTarget ||
            Math.hypot(targetPos.x - activeWpTarget.x, targetPos.y - activeWpTarget.y, targetPos.z - activeWpTarget.z) > 14
          if (!activeWpHops.length || activeWpIdx >= activeWpHops.length || targetShifted) {
            const foundHops = wpMem.findWaypointPath(pos, targetPos, { dimension: bot.game?.dimension || 'overworld' })
            if (foundHops.length) {
              activeWpHops = foundHops
              activeWpIdx = 0
              activeWpTarget = targetPos.clone ? targetPos.clone() : new Vec3(targetPos.x, targetPos.y, targetPos.z)
              activeWpGoalId = null
              activeWpStallAt = now
              const nearStart = wpMem.getWaypoints?.(bot.game?.dimension || 'overworld')?.nodes?.find(n =>
                Math.hypot(n.x - pos.x, n.y - pos.y, n.z - pos.z) <= 8
              )
              activeWpPrevId = nearStart?.id || null
            } else if (targetShifted) {
              activeWpHops = []
              activeWpIdx = 0
              activeWpTarget = targetPos.clone ? targetPos.clone() : new Vec3(targetPos.x, targetPos.y, targetPos.z)
              activeWpGoalId = null
              activeWpPrevId = null
            }
          }
          while (activeWpIdx < activeWpHops.length) {
            const h = activeWpHops[activeWpIdx]
            if (Math.hypot(h.x - pos.x, h.y - pos.y, h.z - pos.z) <= 4.5) {
              if (activeWpPrevId) wpMem.reportWaypointEdgeSuccess?.(activeWpPrevId, h.id)
              activeWpPrevId = h.id
              activeWpIdx++
              activeWpGoalId = null
              activeWpStallAt = now
            } else {
              break
            }
          }
          if (activeWpIdx < activeWpHops.length) {
            currentWpHop = activeWpHops[activeWpIdx]
          }
        }
      }

      if (dist <= range + 1.5) {
        lastMovedAt = now
        lastPathStatus = null
        legSideways = 0
        waterLoopCount = 0
        lastWaterUnstickPos = null
        bestLegDist = dist
      } else if (currentWpHop) {
        if (lastPathStatus === 'noPath' || lastPathStatus === 'timeout' || now - lastMovedAt > 8000) {
          lastPathStatus = null
          lastMovedAt = now
          if (dig.nearStructure(bot)) {
            await navigate.throughDoor(bot, pos.floored(), signal, new Vec3(currentWpHop.x, currentWpHop.y, currentWpHop.z)).catch(() => {})
          }
          if (now - activeWpStallAt > 16000) {
            if (activeWpPrevId) wpMem.reportWaypointEdgeFailure?.(activeWpPrevId, currentWpHop.id)
            activeWpHops = []
            activeWpIdx = 0
            activeWpGoalId = null
            currentWpHop = null
          }
          goalActive = false
        }
      } else if (lastPathStatus === 'noPath' || lastPathStatus === 'timeout' || now - lastMovedAt > 4500) {
        lastPathStatus = null
        lastMovedAt = now
        if (dig.nearStructure(bot)) {
          await navigate.throughDoor(bot, pos.floored(), signal, targetPos).catch(() => {})
        } else {
          const feetBlock = typeof bot.blockAt === 'function' ? bot.blockAt(pos.floored()) : null
          const inWaterNow = Boolean(survive.inWater?.(bot) || (feetBlock && world.isWater(feetBlock)))
          if (inWaterNow && (usingTerrain || waterLoopCount > 0)) {
            const sameSpot = lastWaterUnstickPos && Math.hypot(pos.x - lastWaterUnstickPos.x, pos.z - lastWaterUnstickPos.z) <= 10
            if (sameSpot) {
              waterLoopCount++
            } else {
              waterLoopCount = 1
              lastWaterUnstickPos = pos.clone()
            }
          }
          if (activeMode === 'leg' || !trackingEntity || dist > 24 || inWaterNow) {
            legSideways = (legSideways % 6) + 1
          }
          if (waterLoopCount >= 3) {
            try { bot.pathfinder.setGoal(null) } catch {}
            terrainUntil = 0
            if (waterLoopCount === 3 || waterLoopCount === 6) {
              agent.event?.('log', { msg: `follow: water-bank loop (${waterLoopCount}x) — detouring laterally (sideways=${legSideways})` })
            }
          } else {
            if (usingTerrain) {
              try { bot.pathfinder.setGoal(null) } catch {}
              await navigate.unstick(bot, { signal, toward: targetPos, canDig: true }).catch(() => {})
            }
            terrainUntil = Date.now() + 10000
          }
        }
        goalActive = false
      }

      const wantTerrain = !currentWpHop && Date.now() < terrainUntil && !dig.nearStructure(bot)
      const wantMode = currentWpHop ? 'waypoint' : (!trackingEntity || dist > 24 ? 'leg' : 'follow')
      if (
        !goalActive ||
        (trackingEntity ? entity : null) !== activeEntity ||
        wantTerrain !== usingTerrain ||
        wantMode !== activeMode ||
        (wantMode === 'waypoint' && currentWpHop.id !== activeWpGoalId) ||
        (wantMode === 'leg' && now - lastLegAt > 4000)
      ) {
        bot.pathfinder.setMovements(wantTerrain ? terrainMoves : walkMoves)
        if (wantMode === 'waypoint') {
          bot.pathfinder.setGoal(new goals.GoalNear(currentWpHop.x, currentWpHop.y, currentWpHop.z, 3), false)
          activeWpGoalId = currentWpHop.id
        } else if (wantMode === 'leg') {
          const dx = targetPos.x - pos.x
          const dy = targetPos.y - pos.y
          const dz = targetPos.z - pos.z
          const xz = Math.hypot(dx, dz) || 1
          const step = Math.min(20, xz)
          let wx = pos.x + (dx / xz) * step
          let wz = pos.z + (dz / xz) * step
          if (legSideways > 0) {
            const offset = legSideways <= 2 ? 16 : legSideways <= 4 ? 28 : 40
            const side = (legSideways % 2 ? 1 : -1) * offset
            wx += -(dz / xz) * side
            wz += (dx / xz) * side
          }
          if (waterLoopCount < 3 && typeof bot.blockAt === 'function' && typeof navigate.dryNear === 'function') {
            const dry = navigate.dryNear(bot, { x: wx, z: wz })
            if (dry) {
              wx = dry.x
              wz = dry.z
            }
          }
          if (Math.abs(dy) > 6) {
            const wy = Math.round(pos.y + Math.sign(dy) * Math.min(12, Math.abs(dy)))
            bot.pathfinder.setGoal(new goals.GoalNear(wx, wy, wz, 3), false)
          } else {
            bot.pathfinder.setGoal(new goals.GoalNearXZ(wx, wz, 3), false)
          }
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
      if (getAutoLight(bot) && !agent.safety?.busy && !bot.vehicle) {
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
      if (getAutoLight(bot) && !agent.safety?.busy && !bot.vehicle) {
        await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
      }
    }
  } finally {
    try { bot.pathfinder?.setGoal(null) } catch {}
    try { bot.clearControlStates() } catch {}
  }
  return { status: 'stopped', guarding: username || 'area' }
}

/**
 * When underground, try walking up a learned 3D waypoint staircase (e.g. mine stairs -> chest room / home bed)
 * before resorting to vertical digging via `survive.surface`.
 */
async function walkUpToSurfaceViaWaypoints (agent, { memory = null, signal } = {}) {
  const bot = agent?.bot
  const mem = memory || agent?._memory || null
  if (!bot?.entity?.position || !mem || typeof mem.findWaypointPath !== 'function') return false
  if (survive.underOpenSky(bot)) return true
  const here = bot.entity.position
  const dim = bot.game?.dimension || 'overworld'
  const candidates = []
  const pushCand = (p) => {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return
    if (p.dimension && p.dimension !== dim) return
    if (p.y < 55 || p.y <= here.y + 8) return
    candidates.push({ x: p.x, y: p.y, z: p.z })
  }
  pushCand(mem.getStorage?.()?.roomCenter)
  pushCand(mem.getLastBed?.())
  for (const n of (mem.getWaypoints?.(dim)?.nodes || [])) {
    pushCand(n)
  }
  let bestTarget = null
  let bestCost = Infinity
  for (const cand of candidates) {
    const hops = mem.findWaypointPath(here, cand, { dimension: dim })
    if (!hops.length) continue
    const cost = hops.length * 10 + Math.hypot(cand.x - here.x, cand.z - here.z)
    if (cost < bestCost) {
      bestCost = cost
      bestTarget = cand
    }
  }
  if (!bestTarget) return false
  try {
    await walkToPosition(agent, bestTarget, {
      range: 3,
      goal: 'near',
      timeout: 120000,
      signal,
      allowDigFallback: false,
      memory: mem
    })
  } catch (err) {
    if (signal?.aborted || err?.code === 'ABORTED' || /preempted|aborted/i.test(err?.message || '')) throw err
  }
  const afterY = bot.entity?.position?.y ?? here.y
  return survive.underOpenSky(bot) || afterY >= 55
}

async function surfaceIfNeededFor (agent, targetPos, signal) {
  const bot = agent.bot
  if (!bot?.entity || !targetPos) return
  const myY = bot.entity.position.y
  const hasTargetY = Number.isFinite(targetPos.y)
  const distXZ = Math.hypot((targetPos.x ?? 0) - bot.entity.position.x, (targetPos.z ?? 0) - bot.entity.position.z)
  if (hasTargetY && targetPos.y < 40 && myY < 40 && distXZ <= 160) {
    // Both bot and destination are underground (e.g. Y=-39 -> Y=16): never dig a vertical shaft to open sky
    // through an overhead surface protected zone; let waypoint routing or direct climb handle it.
    return
  }
  if (hasTargetY && targetPos.y < myY - 6 && distXZ <= 96) return
  const mem = agent?._memory || null
  if (mem && typeof mem.findWaypointPath === 'function') {
    const knownHops = mem.findWaypointPath(bot.entity.position, targetPos, { dimension: bot.game?.dimension || 'overworld' })
    if (knownHops.length > 0) return
  }
  if (((hasTargetY && targetPos.y - myY > 10) || (distXZ > 48 && (!hasTargetY || targetPos.y >= 40))) && !survive.underOpenSky(bot)) {
    const climbedStairs = await walkUpToSurfaceViaWaypoints(agent, { memory: mem, signal }).catch(() => false)
    if (climbedStairs || survive.underOpenSky(bot)) return
    await runAgentSkill(agent, 'surface', {}, { signal, timeout: 120000 }).catch(() => {})
  }
}

async function goToPlayer (agent, { username, range = 2, signal }) {
  const bot = agent.bot
  let player = findPlayer(bot, username)
  if (!player?.entity) {
    let loc = bot._playerLocator?.getLocation?.(username)
    if (!loc && bot._playerLocator) {
      for (let attempt = 0; attempt < 6 && !signal?.aborted; attempt++) {
        await sleep(250, signal)
        player = findPlayer(bot, username)
        if (player?.entity) break
        loc = bot._playerLocator?.getLocation?.(username, { maxAgeMs: 15 * 60 * 1000 })
        if (loc) break
      }
    }
    if (!player?.entity && !loc) {
      return { ok: false, needsCoordinates: true, error: `Player "${username}" is not currently visible or tracked. Please share your coordinates (X, Y, Z) so I can head there.` }
    }
    if (!player?.entity && loc) {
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
        // If the player kept moving while Navy walked a long distance, refresh once from locator
        const updatedLoc = bot._playerLocator?.getLocation?.(username)
        if (updatedLoc && (!updatedLoc.dimension || updatedLoc.dimension === (bot.game?.dimension || 'overworld'))) {
          const shifted = Math.hypot(updatedLoc.x - loc.x, updatedLoc.z - loc.z)
          if (shifted > 16) {
            const d2 = bot.entity?.position ? Math.hypot(updatedLoc.x - bot.entity.position.x, updatedLoc.z - bot.entity.position.z) : shifted
            await walkToPosition(agent, { x: updatedLoc.x, y: updatedLoc.y, z: updatedLoc.z }, { range: Math.max(range, 3), goal: 'near', timeout: Math.min(240000, Math.max(60000, Math.round(d2 * 550))), signal })
            loc = updatedLoc
            player = findPlayer(bot, username)
          }
        }
      }
      if (!player?.entity) {
        const p = bot.entity.position
        return { reached: true, via: loc.source, note: `Reached ${loc.source} coordinates for ${username}.`, position: { x: p.x, y: p.y, z: p.z } }
      }
      if (player.entity.position.distanceTo(bot.entity.position) <= range + 1.5) {
        const p = bot.entity.position
        return { reached: true, via: loc.source, position: { x: p.x, y: p.y, z: p.z } }
      }
    }
  }
  await surfaceIfNeededFor(agent, player.entity.position, signal)
  const fresh = findPlayer(bot, username)
  const p = fresh?.entity?.position || player.entity.position
  return walkToPosition(agent, { x: p.x, y: p.y, z: p.z }, { range, goal: 'near', timeout: 120000, signal })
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

module.exports = {
  findThreatNearEscort,
  claimNearbyBed,
  exitProtectedZoneIfNeeded,
  walkToPosition,
  walkUpToSurfaceViaWaypoints,
  followPlayer,
  guardArea,
  surfaceIfNeededFor,
  goToPlayer,
  isBoatEntity,
  findNearestBoat,
  boatAction
}
