'use strict'

/**
 * Monitor physics tick stalls, pending chunk columns, and stuck idle jumps.
 */
function checkHealthWatchdog (brain, now = Date.now()) {
  if (!brain._running) return
  const bot = brain.agent?.bot
  if (!bot?.entity || bot.health <= 0) return

  const activeVehicle = Boolean(
    bot.vehicle &&
    (!bot.entities || bot.vehicle.id === undefined || Boolean(bot.entities[bot.vehicle.id]))
  )
  if (bot.vehicle && !activeVehicle) {
    try { bot.vehicle = null } catch {}
  }

  if (activeVehicle) {
    brain._wasInVehicle = true
    brain.health.lastPhysicsTickAt = now
  } else if (brain.health.physicsTicks > 0 && brain.health.lastPhysicsTickAt > 0) {
    const gap = now - brain.health.lastPhysicsTickAt
    if (gap >= 3000 && now - brain._lastStallLogAt >= 5000) {
      brain._lastStallLogAt = now
      brain.health.physicsStalls++
      if (gap > brain.health.maxPhysicsGapMs) brain.health.maxPhysicsGapMs = gap
      const p = bot.entity.position
      const cx = Math.floor(p.x) >> 4
      const cz = Math.floor(p.z) >> 4
      const colLoaded = Boolean(bot.world?.getColumnAt?.(p))
      const pending = bot._bedrock?.world?.pendingColumns?.get?.(`${cx},${cz}`)
      const pendingStr = pending ? `${pending.received || 0}recv/${pending.remaining?.size ?? '?'}rem` : 'none'
      let ctrlJump = false
      try { ctrlJump = Boolean(bot.getControlState?.('jump')) } catch {}
      let recoveredCol = false
      if (!colLoaded && typeof bot._bedrock?.world?.ensureColumn === 'function') {
        if (!brain._lastEnsureColumnAt || now - brain._lastEnsureColumnAt >= 4000) {
          brain._lastEnsureColumnAt = now
          try {
            bot._bedrock.world.ensureColumn(p)
            recoveredCol = true
          } catch {}
        }
      }
      brain.log(`[physics] STALL ${gap}ms at=(${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}) chunk=(${cx},${cz}) colLoaded=${colLoaded} pending=${pendingStr} jumpQ=${Boolean(bot.jumpQueued)} ctrlJump=${ctrlJump}${recoveredCol ? ' action=ensureColumn' : ''}`)
    }
  }

  if (brain.mode === 'idle' && !brain._taskAbort && !brain._taskPromise) {
    let ctrlJump = false
    try { ctrlJump = Boolean(bot.getControlState?.('jump')) } catch {}
    if (Boolean(bot.jumpQueued) || ctrlJump) {
      brain._idleJumpStreak++
      if (brain._idleJumpStreak >= 2) {
        brain._idleJumpStreak = 0
        brain.health.stuckJumpAlerts++
        brain.log(`[physics] WARN jump active while idle! jumpQ=${Boolean(bot.jumpQueued)} ctrlJump=${ctrlJump} — clearing controls`)
        try { bot.clearControlStates?.() } catch {}
      }
    } else {
      brain._idleJumpStreak = 0
    }
  } else {
    brain._idleJumpStreak = 0
  }
}

module.exports = { checkHealthWatchdog }
