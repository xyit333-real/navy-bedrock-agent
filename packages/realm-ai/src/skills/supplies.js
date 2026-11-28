'use strict'
const { Vec3 } = require('vec3')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const dig = require('@bedboo/agent/src/dig')
const {
  SCAFFOLD_BLOCKS,
  READY_FOOD_ITEMS,
  READY_FOOD_SET,
  TORCH_RE,
  toolTierRank,
  isLogItemName,
  countSupplyItems,
  getMissingSupplies,
  runAgentSkill
} = require('./common')
const { containerAction } = require('./containers')
const { findInStorage, fetchFromStorage, discoverStorageContainers, withContainer } = require('../storage')

function hasToolOfKind (bot, kind) {
  return (bot?.inventory?.items?.() || []).some(it => it && it.count > 0 && String(it.name || '').endsWith(`_${kind}`))
}

function countToolsOfKind (bot, kind) {
  return (bot?.inventory?.items?.() || [])
    .filter(it => it && it.count > 0 && String(it.name || '').endsWith(`_${kind}`))
    .reduce((s, it) => s + (it.count || 1), 0)
}

function bestToolRankOfKind (bot, kind) {
  let best = 99
  for (const it of (bot?.inventory?.items?.() || [])) {
    if (!it || !(it.count > 0) || !String(it.name || '').endsWith(`_${kind}`)) continue
    const r = toolTierRank(it.name)
    if (r < best) best = r
  }
  return best
}

function countScaffoldBlocks (bot) {
  const set = new Set(SCAFFOLD_BLOCKS)
  let total = 0
  for (const it of (bot?.inventory?.items?.() || [])) {
    if (it && it.count > 0 && set.has(it.name)) total += it.count
  }
  return total
}

function isSameLevelChest (pos, chestPos, maxHoriz = 32, maxVert = 16) {
  if (!pos || !chestPos || !Number.isFinite(chestPos.x) || !Number.isFinite(chestPos.z)) return false
  if (Math.hypot(chestPos.x - pos.x, chestPos.z - pos.z) > maxHoriz) return false
  if (Number.isFinite(chestPos.y) && Math.abs(chestPos.y - pos.y) > maxVert) return false
  return true
}

/**
 * Self-provisioning readiness check: inspects nearby indexed storage, reachable supply/home chests,
 * and live unindexed nearby chests for missing tools, torches, food, wood, or scaffolding —
 * then crafts or gathers what's still missing on its own when chests lack it or none are nearby.
 */
async function ensureTaskSupplies (agent, {
  needTools = [],
  minPickaxes = 1,
  needScaffold = 0,
  needTorches = 0,
  needFood = 0,
  needWood = 0,
  scanLiveChests,
  memory = null,
  homeChest = null,
  supplyChest = null,
  signal
} = {}) {
  const bot = agent?.bot
  if (!bot?.entity || signal?.aborted) {
    return { ok: true, obtainedTools: [], obtainedScaffold: 0, obtainedTorches: 0, obtainedFood: 0, obtainedWood: 0 }
  }

  const pos = bot.entity.position
  const dimension = bot.game?.dimension || 'overworld'
  const obtainedTools = []
  const initialScaffold = countScaffoldBlocks(bot)
  const initialCounts = countSupplyItems(bot)
  const allowLiveScan = scanLiveChests ?? Boolean(needTorches > 0 || needFood > 0 || needWood > 0 || supplyChest || !homeChest)
  let checkedHomeChest = false
  let checkedSupplyChest = false
  let scannedLiveChests = false

  const toolSatisfied = (kind) => {
    if (kind === 'pickaxe') {
      const cnt = countToolsOfKind(bot, 'pickaxe')
      const wantCnt = Math.max(1, Number(minPickaxes) || 1)
      return cnt >= wantCnt
    }
    return hasToolOfKind(bot, kind)
  }

  // Helper: scan any reachable unindexed chests within 14 blocks and pull missing supplies directly
  const raidLiveNearbyChests = async () => {
    if (!allowLiveScan || scannedLiveChests || signal?.aborted) return
    scannedLiveChests = true
    if (typeof bot.findBlocks !== 'function' || typeof bot.openContainer !== 'function') return
    const liveContainers = discoverStorageContainers(bot, { origin: pos, radius: 14, maxVertical: 5 })
    if (!liveContainers.length) return

    const homeKey = (checkedHomeChest && homeChest && Number.isFinite(homeChest.x))
      ? `${Math.floor(homeChest.x)},${Math.floor(homeChest.y ?? pos.y)},${Math.floor(homeChest.z)}`
      : null

    for (const c of liveContainers.slice(0, 12)) {
      if (signal?.aborted) break
      if (homeKey && c.id === homeKey) continue
      const stillNeedToolKinds = needTools.filter(k => !toolSatisfied(k))
      const cur = countSupplyItems(bot)
      const stillNeedTorch = needTorches > 0 && cur.torches < needTorches
      const stillNeedFood = needFood > 0 && cur.food < needFood
      const stillNeedWood = needWood > 0 && cur.wood < needWood
      if (!stillNeedToolKinds.length && !stillNeedTorch && !stillNeedFood && !stillNeedWood) break

      await withContainer(agent, c, async (win) => {
        const stacks = (win.containerItems?.() || []).filter(Boolean)
        if (!stacks.length) return

        for (const kind of stillNeedToolKinds) {
          if (signal?.aborted || toolSatisfied(kind)) continue
          const wantMore = kind === 'pickaxe' ? Math.max(1, (Number(minPickaxes) || 1) - countToolsOfKind(bot, 'pickaxe')) : 1
          const matchingTools = stacks
            .filter(s => s.name && s.name.endsWith(`_${kind}`))
            .sort((a, b) => toolTierRank(a.name) - toolTierRank(b.name))
          let pulled = 0
          for (const st of matchingTools) {
            if (pulled >= wantMore || signal?.aborted) break
            try {
              await win.withdraw(st.type, st.metadata ?? null, 1, st.nbt)
              obtainedTools.push(st.name)
              pulled++
            } catch {
              break
            }
          }
        }

        if (needTorches > 0 && countSupplyItems(bot).torches < needTorches && !signal?.aborted) {
          for (const st of stacks) {
            const lack = needTorches - countSupplyItems(bot).torches
            if (lack <= 0 || signal?.aborted) break
            if (!TORCH_RE.test(st.name || '')) continue
            const take = Math.min(lack, st.count || 1)
            try { await win.withdraw(st.type, st.metadata ?? null, take, st.nbt) } catch { break }
          }
        }

        if (needFood > 0 && countSupplyItems(bot).food < needFood && !signal?.aborted) {
          for (const st of stacks) {
            const lack = needFood - countSupplyItems(bot).food
            if (lack <= 0 || signal?.aborted) break
            if (!(READY_FOOD_SET.has(st.name) || String(st.name || '').startsWith('cooked_'))) continue
            const take = Math.min(lack, st.count || 1)
            try { await win.withdraw(st.type, st.metadata ?? null, take, st.nbt) } catch { break }
          }
        }

        if (needWood > 0 && countSupplyItems(bot).wood < needWood && !signal?.aborted) {
          for (const st of stacks) {
            const lack = needWood - countSupplyItems(bot).wood
            if (lack <= 0 || signal?.aborted) break
            const nm = String(st.name || '')
            if (!(nm.endsWith('_planks') || isLogItemName(nm) || nm === 'stick')) continue
            const take = Math.min(isLogItemName(nm) ? Math.ceil(lack / 4) : lack, st.count || 1)
            try { await win.withdraw(st.type, st.metadata ?? null, take, st.nbt) } catch { break }
          }
        }
      }, { signal }).catch(() => null)
    }
  }

  // 1. Check reachable same-level supplyChest first if mining kit / tools / torches / food / wood needed
  const wantsAnyKit = needTools.length > 0 || needTorches > 0 || needFood > 0 || needWood > 0
  if (wantsAnyKit && !checkedSupplyChest && isSameLevelChest(pos, supplyChest, 28, 16)) {
    const needAnyNow = needTools.some(k => !toolSatisfied(k)) ||
      (needTorches > 0 && countSupplyItems(bot).torches < needTorches) ||
      (needFood > 0 && countSupplyItems(bot).food < needFood) ||
      (needWood > 0 && countSupplyItems(bot).wood < needWood)
    if (needAnyNow) {
      checkedSupplyChest = true
      await containerAction(agent, {
        action: 'withdraw',
        item: 'mining_kit',
        x: supplyChest.x,
        y: supplyChest.y,
        z: supplyChest.z,
        signal
      }).catch(() => null)
    }
  }

  // 2. Acquire missing tools (indexed nearby storage -> reachable homeChest -> live nearby chests -> self-craft)
  for (const kind of needTools) {
    if (signal?.aborted || toolSatisfied(kind)) continue

    if (memory) {
      const lookup = findInStorage(memory, { item: `_${kind}`, dimension })
      const nearbyLocs = (lookup.locations || []).filter(loc => isSameLevelChest(pos, loc?.at, 32, 16))
      const candidates = []
      for (const loc of nearbyLocs) {
        for (const [name, cnt] of Object.entries(loc.items || {})) {
          if (cnt > 0 && name.endsWith(`_${kind}`)) candidates.push(name)
        }
      }
      candidates.sort((a, b) => toolTierRank(a) - toolTierRank(b))
      for (const bestTool of candidates) {
        if (signal?.aborted || toolSatisfied(kind)) break
        const needMore = kind === 'pickaxe' ? Math.max(1, (Number(minPickaxes) || 1) - countToolsOfKind(bot, 'pickaxe')) : 1
        const res = await fetchFromStorage(agent, { memory, item: bestTool, count: needMore, radius: 16, maxDistance: 36, rescanOnMiss: false, signal }).catch(() => null)
        if (res?.ok && res.fetched > 0) {
          obtainedTools.push(bestTool)
        }
      }
      if (toolSatisfied(kind)) continue
    }

    if (!checkedHomeChest && isSameLevelChest(pos, homeChest, 28, 16)) {
      checkedHomeChest = true
      await containerAction(agent, {
        action: 'withdraw',
        item: 'essentials',
        x: homeChest.x,
        y: homeChest.y,
        z: homeChest.z,
        signal
      }).catch(() => null)
      if (toolSatisfied(kind)) {
        obtainedTools.push(`home_chest:${kind}`)
        continue
      }
    }

    await raidLiveNearbyChests()
    if (toolSatisfied(kind)) continue

    // Self-craft when chests didn't have the tool (or no chests nearby)
    if (typeof agent.run === 'function' && !signal?.aborted) {
      const needIngots = kind === 'shovel' ? 1 : (kind === 'hoe' || kind === 'sword') ? 2 : 3
      if (inventory.count(bot, 'iron_ingot') < needIngots && memory) {
        const ironLoc = findInStorage(memory, { item: 'iron_ingot', dimension })
        if ((ironLoc.locations || []).some(loc => isSameLevelChest(pos, loc?.at, 32, 16))) {
          await fetchFromStorage(agent, { memory, item: 'iron_ingot', count: needIngots, radius: 16, maxDistance: 36, rescanOnMiss: false, signal }).catch(() => null)
        }
      }
      const wantTools = kind === 'pickaxe' ? Math.min(2, Math.max(1, Number(minPickaxes) || 1)) : 1
      const curTools = countToolsOfKind(bot, kind)
      const missingTools = Math.max(1, wantTools - curTools)
      const targetTool = inventory.count(bot, 'iron_ingot') >= needIngots ? `iron_${kind}` : `stone_${kind}`
      const existingOfTarget = inventory.count(bot, targetTool)
      const desiredTargetCount = existingOfTarget + (targetTool.startsWith('iron_') ? 1 : missingTools)
      const beforeCnt = curTools
      await runAgentSkill(agent, 'obtain', { item: targetTool, count: desiredTargetCount }, { signal, timeout: 60000 }).catch(() => null)
      if (countToolsOfKind(bot, kind) > beforeCnt) {
        obtainedTools.push(targetTool)
        if (toolSatisfied(kind)) continue
      }
      if (!hasToolOfKind(bot, kind) && !signal?.aborted) {
        const woodTool = `wooden_${kind}`
        if (targetTool !== woodTool) {
          await runAgentSkill(agent, 'obtain', { item: woodTool, count: 1 }, { signal, timeout: 45000 }).catch(() => null)
          if (hasToolOfKind(bot, kind)) obtainedTools.push(woodTool)
        }
      }
    }
  }

  // 3. Provision wood (nearby storage -> live chests -> gather logs if above ground)
  if (needWood > 0 && countSupplyItems(bot).wood < needWood && !signal?.aborted) {
    if (memory) {
      for (const candidate of ['_planks', '_log', 'stick']) {
        const lack = needWood - countSupplyItems(bot).wood
        if (lack <= 0 || signal?.aborted) break
        const lookup = findInStorage(memory, { item: candidate, dimension })
        const nearbyLoc = (lookup.locations || []).find(loc => isSameLevelChest(pos, loc?.at, 32, 16))
        if (!nearbyLoc) continue
        const foundName = Object.entries(nearbyLoc.items || {}).find(([nm, cnt]) => cnt > 0 && nm.includes(candidate))?.[0]
        if (!foundName) continue
        const take = isLogItemName(foundName) ? Math.max(2, Math.ceil(lack / 4)) : lack
        await fetchFromStorage(agent, { memory, item: foundName, count: take, radius: 16, maxDistance: 36, rescanOnMiss: false, signal }).catch(() => null)
      }
    }
    if (countSupplyItems(bot).wood < needWood) {
      await raidLiveNearbyChests()
    }
    if (countSupplyItems(bot).wood < needWood && pos.y >= 40 && typeof agent.run === 'function' && !signal?.aborted) {
      await runAgentSkill(agent, 'gather', { item: 'log', count: 2, maxDistance: 32, exploreDistance: 32 }, { signal, timeout: 45000 }).catch(() => null)
    }
  }

  // 4. Provision torches (nearby storage -> live chests -> craft from coal + sticks)
  if (needTorches > 0 && countSupplyItems(bot).torches < needTorches && !signal?.aborted) {
    if (memory) {
      const lack = needTorches - countSupplyItems(bot).torches
      const lookup = findInStorage(memory, { item: 'torch', dimension })
      if ((lookup.locations || []).some(loc => isSameLevelChest(pos, loc?.at, 32, 16))) {
        await fetchFromStorage(agent, { memory, item: 'torch', count: lack, radius: 16, maxDistance: 36, rescanOnMiss: false, signal }).catch(() => null)
      }
    }
    if (countSupplyItems(bot).torches < needTorches) {
      await raidLiveNearbyChests()
    }
    if (countSupplyItems(bot).torches < needTorches && typeof agent.run === 'function' && !signal?.aborted) {
      const lack = needTorches - countSupplyItems(bot).torches
      const needCoal = Math.max(1, Math.ceil(lack / 4))
      if (inventory.count(bot, 'coal') + inventory.count(bot, 'charcoal') < needCoal && memory) {
        const coalLoc = findInStorage(memory, { item: 'coal', dimension })
        if ((coalLoc.locations || []).some(loc => isSameLevelChest(pos, loc?.at, 32, 16))) {
          await fetchFromStorage(agent, { memory, item: 'coal', count: needCoal, radius: 16, maxDistance: 36, rescanOnMiss: false, signal }).catch(() => null)
        }
      }
      if ((inventory.count(bot, 'coal') + inventory.count(bot, 'charcoal')) > 0 && countSupplyItems(bot).wood >= 2) {
        const wantTorchTotal = Math.min(32, Math.max(needTorches, countSupplyItems(bot).torches + lack))
        await runAgentSkill(agent, 'obtain', { item: 'torch', count: wantTorchTotal }, { signal, timeout: 30000 }).catch(() => null)
      }
    }
  }

  // 5. Provision food (nearby storage -> live chests)
  if (needFood > 0 && countSupplyItems(bot).food < needFood && !signal?.aborted) {
    if (memory) {
      for (const foodItem of READY_FOOD_ITEMS) {
        const lack = needFood - countSupplyItems(bot).food
        if (lack <= 0 || signal?.aborted) break
        const lookup = findInStorage(memory, { item: foodItem, dimension })
        if (!(lookup.locations || []).some(loc => isSameLevelChest(pos, loc?.at, 32, 16))) continue
        await fetchFromStorage(agent, { memory, item: foodItem, count: lack, radius: 16, maxDistance: 36, rescanOnMiss: false, signal }).catch(() => null)
      }
    }
    if (countSupplyItems(bot).food < needFood) {
      await raidLiveNearbyChests()
    }
  }

  // 6. Provision scaffolding blocks (nearby storage -> safe natural dirt gathering)
  if (needScaffold > 0 && !signal?.aborted) {
    let have = countScaffoldBlocks(bot)
    if (have < needScaffold && memory) {
      for (const candidate of ['dirt', 'cobblestone']) {
        if (signal?.aborted || have >= needScaffold) break
        const lookup = findInStorage(memory, { item: candidate, dimension })
        const hasNearby = (lookup.locations || []).some(loc => isSameLevelChest(pos, loc?.at, 32, 16))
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

  const finalCounts = countSupplyItems(bot)
  const obtainedScaffold = Math.max(0, countScaffoldBlocks(bot) - initialScaffold)
  return {
    ok: true,
    obtainedTools,
    obtainedScaffold,
    obtainedTorches: Math.max(0, finalCounts.torches - initialCounts.torches),
    obtainedFood: Math.max(0, finalCounts.food - initialCounts.food),
    obtainedWood: Math.max(0, finalCounts.wood - initialCounts.wood),
    readiness: getMissingSupplies(bot, {
      minPickaxes: needTools.includes('pickaxe') ? Math.max(1, Number(minPickaxes) || 1) : 1,
      minTorches: Math.max(8, needTorches),
      minFood: Math.max(4, needFood),
      minWood: Math.max(4, needWood)
    })
  }
}

module.exports = {
  READY_FOOD_ITEMS,
  hasToolOfKind,
  countToolsOfKind,
  bestToolRankOfKind,
  countScaffoldBlocks,
  countSupplyItems,
  getMissingSupplies,
  ensureTaskSupplies
}
