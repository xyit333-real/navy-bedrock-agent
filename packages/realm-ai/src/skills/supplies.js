'use strict'
const { Vec3 } = require('vec3')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const dig = require('@bedboo/agent/src/dig')
const { SCAFFOLD_BLOCKS, toolTierRank, runAgentSkill } = require('./common')
const { containerAction } = require('./containers')
const { findInStorage, fetchFromStorage } = require('../storage')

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

/**
 * A priori self-provisioning before a task starts: acquire missing tools or scaffolding blocks
 * from remembered nearby storage, nearby home chest, autonomous crafting, or safe natural dirt gathering.
 */
async function ensureTaskSupplies (agent, { needTools = [], needScaffold = 0, memory = null, homeChest = null, signal } = {}) {
  const bot = agent?.bot
  if (!bot?.entity || signal?.aborted) {
    return { ok: true, obtainedTools: [], obtainedScaffold: 0 }
  }

  const pos = bot.entity.position
  const dimension = bot.game?.dimension || 'overworld'
  const obtainedTools = []
  const initialScaffold = countScaffoldBlocks(bot)
  let checkedHomeChest = false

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

module.exports = {
  hasToolOfKind,
  countScaffoldBlocks,
  ensureTaskSupplies
}
