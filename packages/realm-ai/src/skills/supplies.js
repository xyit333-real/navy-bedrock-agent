'use strict'
const { Vec3 } = require('vec3')
const inventory = require('@bedboo/agent/src/inventory')
const knowledge = require('@bedboo/agent/src/knowledge')
const world = require('@bedboo/agent/src/world')
const dig = require('@bedboo/agent/src/dig')
const {
  SCAFFOLD_BLOCKS,
  READY_FOOD_ITEMS,
  READY_FOOD_SET,
  TORCH_RE,
  isProtectedCommunalGear,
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
  maxChestDistance = 96,
  maxChestVertical = 32,
  allowCraft = true,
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

  const fetchMaxDist = maxChestDistance + 8

  const pullWoodFromMemory = async (targetWood) => {
    if (!memory || signal?.aborted) return
    for (const candidate of ['_planks', '_log', 'stick']) {
      const lack = targetWood - countSupplyItems(bot).wood
      if (lack <= 0 || signal?.aborted) break
      const lookup = findInStorage(memory, { item: candidate, dimension, origin: pos })
      const nearbyLoc = (lookup.locations || []).find(loc => isSameLevelChest(pos, loc?.at, maxChestDistance, maxChestVertical))
      if (!nearbyLoc) continue
      const foundName = Object.entries(nearbyLoc.items || {}).find(([nm, cnt]) => cnt > 0 && nm.includes(candidate))?.[0]
      if (!foundName) continue
      const take = isLogItemName(foundName) ? Math.max(2, Math.ceil(lack / 4)) : lack
      await fetchFromStorage(agent, { memory, item: foundName, count: take, radius: 16, maxDistance: fetchMaxDist, rescanOnMiss: false, signal }).catch(() => null)
    }
  }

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
            .filter(s => s.name && s.name.endsWith(`_${kind}`) && !isProtectedCommunalGear(s.name))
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
  if (wantsAnyKit && !checkedSupplyChest && isSameLevelChest(pos, supplyChest, Math.min(maxChestDistance, 48), maxChestVertical)) {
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
        memory,
        signal
      }).catch(() => null)
    }
  }

  // 2. Acquire missing tools (indexed storage nearest-first -> reachable homeChest -> live nearby chests -> self-craft)
  for (const kind of needTools) {
    if (signal?.aborted || toolSatisfied(kind)) continue

    if (memory) {
      const lookup = findInStorage(memory, { item: `_${kind}`, dimension, origin: pos })
      const nearbyLocs = (lookup.locations || []).filter(loc => isSameLevelChest(pos, loc?.at, maxChestDistance, maxChestVertical))
      const candidates = []
      for (const loc of nearbyLocs) {
        for (const [name, cnt] of Object.entries(loc.items || {})) {
          if (cnt > 0 && name.endsWith(`_${kind}`) && !isProtectedCommunalGear(name) && !candidates.includes(name)) candidates.push(name)
        }
      }
      candidates.sort((a, b) => toolTierRank(a) - toolTierRank(b))
      for (const bestTool of candidates) {
        if (signal?.aborted || toolSatisfied(kind)) break
        const needMore = kind === 'pickaxe' ? Math.max(1, (Number(minPickaxes) || 1) - countToolsOfKind(bot, 'pickaxe')) : 1
        const res = await fetchFromStorage(agent, { memory, item: bestTool, count: needMore, radius: 16, maxDistance: fetchMaxDist, rescanOnMiss: false, signal }).catch(() => null)
        if (res?.ok && res.fetched > 0) {
          obtainedTools.push(bestTool)
        }
      }
      if (toolSatisfied(kind)) continue
    }

    if (!checkedHomeChest && isSameLevelChest(pos, homeChest, Math.min(maxChestDistance, 48), maxChestVertical)) {
      checkedHomeChest = true
      await containerAction(agent, {
        action: 'withdraw',
        item: 'essentials',
        x: homeChest.x,
        y: homeChest.y,
        z: homeChest.z,
        memory,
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
    if (allowCraft && typeof agent.run === 'function' && !signal?.aborted) {
      const needIngots = kind === 'shovel' ? 1 : (kind === 'hoe' || kind === 'sword') ? 2 : 3
      if (memory) {
        if (inventory.count(bot, 'iron_ingot') < needIngots) {
          const ironLoc = findInStorage(memory, { item: 'iron_ingot', dimension, origin: pos })
          if ((ironLoc.locations || []).some(loc => isSameLevelChest(pos, loc?.at, maxChestDistance, maxChestVertical))) {
            await fetchFromStorage(agent, { memory, item: 'iron_ingot', count: needIngots, radius: 16, maxDistance: fetchMaxDist, rescanOnMiss: false, signal }).catch(() => null)
          }
        }
        if (countSupplyItems(bot).wood < 6) {
          await pullWoodFromMemory(8)
        }
        if (inventory.count(bot, 'iron_ingot') < needIngots && inventory.count(bot, 'cobblestone') < needIngots) {
          const cobbleLoc = findInStorage(memory, { item: 'cobblestone', dimension, origin: pos })
          if ((cobbleLoc.locations || []).some(loc => isSameLevelChest(pos, loc?.at, maxChestDistance, maxChestVertical))) {
            await fetchFromStorage(agent, { memory, item: 'cobblestone', count: needIngots * 2, radius: 16, maxDistance: fetchMaxDist, rescanOnMiss: false, signal }).catch(() => null)
          }
        }
      }
      // Never embark on a forest expedition just to pre-craft an optional axe when lacking even 2 sticks/wood
      if (kind === 'axe' && countSupplyItems(bot).wood < 2) {
        continue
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

  // 3. Provision wood (indexed storage nearest-first -> live chests -> gather logs if above ground)
  if (needWood > 0 && countSupplyItems(bot).wood < needWood && !signal?.aborted) {
    await pullWoodFromMemory(needWood)
    if (countSupplyItems(bot).wood < needWood) {
      await raidLiveNearbyChests()
    }
    if (allowCraft && countSupplyItems(bot).wood < needWood && pos.y >= 40 && typeof agent.run === 'function' && !signal?.aborted) {
      await runAgentSkill(agent, 'gather', { item: 'log', count: 2, maxDistance: 32, exploreDistance: 32 }, { signal, timeout: 45000 }).catch(() => null)
    }
  }

  // 4. Provision torches (indexed storage nearest-first -> live chests -> craft from coal + sticks)
  if (needTorches > 0 && countSupplyItems(bot).torches < needTorches && !signal?.aborted) {
    if (memory) {
      const lack = needTorches - countSupplyItems(bot).torches
      const lookup = findInStorage(memory, { item: 'torch', dimension, origin: pos })
      if ((lookup.locations || []).some(loc => isSameLevelChest(pos, loc?.at, maxChestDistance, maxChestVertical))) {
        await fetchFromStorage(agent, { memory, item: 'torch', count: lack, radius: 16, maxDistance: fetchMaxDist, rescanOnMiss: false, signal }).catch(() => null)
      }
    }
    if (countSupplyItems(bot).torches < needTorches) {
      await raidLiveNearbyChests()
    }
    if (allowCraft && countSupplyItems(bot).torches < needTorches && typeof agent.run === 'function' && !signal?.aborted) {
      const lack = needTorches - countSupplyItems(bot).torches
      const needCoal = Math.max(1, Math.ceil(lack / 4))
      if (inventory.count(bot, 'coal') + inventory.count(bot, 'charcoal') < needCoal && memory) {
        const coalLoc = findInStorage(memory, { item: 'coal', dimension, origin: pos })
        if ((coalLoc.locations || []).some(loc => isSameLevelChest(pos, loc?.at, maxChestDistance, maxChestVertical))) {
          await fetchFromStorage(agent, { memory, item: 'coal', count: needCoal, radius: 16, maxDistance: fetchMaxDist, rescanOnMiss: false, signal }).catch(() => null)
        }
      }
      if ((inventory.count(bot, 'coal') + inventory.count(bot, 'charcoal')) > 0 && countSupplyItems(bot).wood >= 2) {
        const wantTorchTotal = Math.min(32, Math.max(needTorches, countSupplyItems(bot).torches + lack))
        await runAgentSkill(agent, 'obtain', { item: 'torch', count: wantTorchTotal }, { signal, timeout: 30000 }).catch(() => null)
      }
    }
  }

  // 5. Provision food (indexed storage nearest-first -> live chests)
  if (needFood > 0 && countSupplyItems(bot).food < needFood && !signal?.aborted) {
    if (memory) {
      for (const foodItem of READY_FOOD_ITEMS) {
        const lack = needFood - countSupplyItems(bot).food
        if (lack <= 0 || signal?.aborted) break
        const lookup = findInStorage(memory, { item: foodItem, dimension, origin: pos })
        if (!(lookup.locations || []).some(loc => isSameLevelChest(pos, loc?.at, maxChestDistance, maxChestVertical))) continue
        await fetchFromStorage(agent, { memory, item: foodItem, count: lack, radius: 16, maxDistance: fetchMaxDist, rescanOnMiss: false, signal }).catch(() => null)
      }
    }
    if (countSupplyItems(bot).food < needFood) {
      await raidLiveNearbyChests()
    }
  }

  // 6. Provision scaffolding blocks (indexed storage nearest-first -> safe natural dirt gathering)
  if (needScaffold > 0 && !signal?.aborted) {
    let have = countScaffoldBlocks(bot)
    if (have < needScaffold && memory) {
      for (const candidate of ['dirt', 'cobblestone']) {
        if (signal?.aborted || have >= needScaffold) break
        const lookup = findInStorage(memory, { item: candidate, dimension, origin: pos })
        const hasNearby = (lookup.locations || []).some(loc => isSameLevelChest(pos, loc?.at, maxChestDistance, maxChestVertical))
        if (!hasNearby) continue
        await fetchFromStorage(agent, { memory, item: candidate, count: needScaffold - have, radius: 16, maxDistance: fetchMaxDist, rescanOnMiss: false, signal }).catch(() => null)
        have = countScaffoldBlocks(bot)
      }
    }

    if (allowCraft && have < needScaffold && !signal?.aborted && typeof agent.run === 'function') {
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

/**
 * Infer fallback crafting ingredients for common tools/items when `bot.recipesAll` is unavailable (e.g. unit tests or custom items).
 */
function fallbackRecipeIngredients (itemName) {
  const n = String(itemName || '').toLowerCase()
  const toolMatch = n.match(/^(wooden|stone|copper|iron|golden|diamond)_(pickaxe|axe|shovel|sword|hoe)$/)
  if (toolMatch) {
    const [, tier, kind] = toolMatch
    const matCount = kind === 'shovel' ? 1 : (kind === 'sword' || kind === 'hoe') ? 2 : 3
    const stickCount = kind === 'sword' ? 1 : 2
    const matMap = {
      wooden: '_planks',
      stone: 'cobblestone',
      copper: 'copper_ingot',
      iron: 'iron_ingot',
      golden: 'gold_ingot',
      diamond: 'diamond'
    }
    const mat = matMap[tier]
    return [{ result: { name: n, count: 1 }, ingredients: { stick: stickCount, [mat]: matCount } }]
  }
  if (n === 'torch') return [{ result: { name: n, count: 4 }, ingredients: { coal: 1, stick: 1 } }]
  if (n === 'crafting_table') return [{ result: { name: n, count: 1 }, ingredients: { _planks: 4 } }]
  if (n === 'chest') return [{ result: { name: n, count: 1 }, ingredients: { _planks: 8 } }]
  if (n === 'furnace') return [{ result: { name: n, count: 1 }, ingredients: { cobblestone: 8 } }]
  if (n === 'stick') return [{ result: { name: n, count: 4 }, ingredients: { _planks: 2 } }]
  if (n.endsWith('_planks')) return [{ result: { name: n, count: 4 }, ingredients: { _log: 1 } }]
  return []
}

/**
 * Storage-aware pre-obtain step: checks ALL indexed chests (nearest first) for the requested item directly,
 * and if not found directly, withdraws missing crafting ingredients (wood/planks/sticks, cobble, ingots, etc.)
 * from the nearest indexed chest BEFORE wandering out into the world to gather raw materials.
 */
async function pullMaterialsForObtain (agent, {
  item,
  count = 1,
  memory = null,
  maxDistance = 96,
  maxVertical = 32,
  signal
} = {}) {
  const bot = agent?.bot
  const req = String(item || '').trim().toLowerCase()
  const want = Math.max(1, Number(count) || 1)
  if (!bot?.entity || !memory || !req || signal?.aborted) {
    return { ok: false, satisfied: false, fetchedDirect: 0, pulledIngredients: {}, fromChests: [] }
  }
  if (inventory.count(bot, req) >= want) {
    return { ok: true, satisfied: true, fetchedDirect: 0, pulledIngredients: {}, fromChests: [] }
  }

  const pos = bot.entity.position
  const dimension = bot.game?.dimension || 'overworld'
  const fetchMaxDist = maxDistance + 8
  const fromChests = []
  const pulledIngredients = {}
  let fetchedDirect = 0

  const hasExactInReach = (itemName) => {
    const lookup = findInStorage(memory, { item: itemName, dimension, origin: pos })
    return (lookup.locations || []).some(loc =>
      isSameLevelChest(pos, loc?.at, maxDistance, maxVertical) &&
      (loc.items?.[itemName] ?? 0) > 0
    )
  }

  // 1. Direct lookup: if the exact item is already in an indexed chest, grab it directly!
  //    Leave communal diamond/netherite gear untouched so Navy crafts his own from mined diamonds.
  const missingDirect = want - inventory.count(bot, req)
  if (missingDirect > 0 && !isProtectedCommunalGear(req) && hasExactInReach(req)) {
    const res = await fetchFromStorage(agent, {
      memory,
      item: req,
      count: missingDirect,
      radius: 16,
      maxDistance: fetchMaxDist,
      rescanOnMiss: false,
      exactOnly: true,
      signal
    }).catch(() => null)
    if (res?.ok && res.fetched > 0) {
      fetchedDirect += res.fetched
      for (const cid of (res.fromChests || [])) if (!fromChests.includes(cid)) fromChests.push(cid)
    }
  }
  if (inventory.count(bot, req) >= want) {
    return { ok: true, satisfied: true, fetchedDirect, pulledIngredients, fromChests }
  }

  // 2. Ingredient lookup: inspect crafting recipes for `req` and pull missing raw materials from nearest indexed chests
  let recipes = []
  try {
    recipes = knowledge.recipesFor(bot, req) || []
  } catch {
    recipes = []
  }
  if (!recipes.length) {
    recipes = fallbackRecipeIngredients(req)
  }
  if (!recipes.length) {
    return { ok: fetchedDirect > 0, satisfied: false, fetchedDirect, pulledIngredients, fromChests }
  }

  const isWoodLike = (name) => name === 'stick' || name === '_planks' || name === '_log' || name.endsWith('_planks') || isLogItemName(name)
  const stillNeed = Math.max(1, want - inventory.count(bot, req))

  // Pick the recipe whose ingredients are most readily available in inventory + indexed storage
  let bestRecipe = null
  let bestScore = -Infinity
  for (const r of recipes) {
    const times = Math.ceil(stillNeed / Math.max(1, r.result?.count || 1))
    let score = 0
    for (const [ing, qty] of Object.entries(r.ingredients || {})) {
      const needQty = qty * times
      if (isWoodLike(ing)) {
        const haveWood = countSupplyItems(bot).wood
        if (haveWood >= needQty) score += 3
        else if (['_planks', '_log', 'stick'].some(tok => (findInStorage(memory, { item: tok, dimension, origin: pos }).locations || []).some(loc => isSameLevelChest(pos, loc?.at, maxDistance, maxVertical)))) score += 2
      } else if (inventory.count(bot, ing) >= needQty) {
        score += 4
      } else if (hasExactInReach(ing)) {
        score += 3
      } else {
        score -= 2
      }
    }
    if (score > bestScore) {
      bestScore = score
      bestRecipe = r
    }
  }

  if (bestRecipe) {
    const times = Math.ceil(stillNeed / Math.max(1, bestRecipe.result?.count || 1))
    let needWoodUnits = 0
    for (const [ing, qty] of Object.entries(bestRecipe.ingredients || {})) {
      if (signal?.aborted) break
      const needQty = qty * times
      if (isWoodLike(ing)) {
        if (ing === 'stick') {
          const lackSticks = needQty - inventory.count(bot, 'stick')
          if (lackSticks > 0 && hasExactInReach('stick')) {
            const res = await fetchFromStorage(agent, { memory, item: 'stick', count: lackSticks, radius: 16, maxDistance: fetchMaxDist, rescanOnMiss: false, exactOnly: true, signal }).catch(() => null)
            if (res?.ok && res.fetched > 0) {
              pulledIngredients.stick = (pulledIngredients.stick || 0) + res.fetched
              for (const cid of (res.fromChests || [])) if (!fromChests.includes(cid)) fromChests.push(cid)
            }
          }
          const remSticks = Math.max(0, needQty - inventory.count(bot, 'stick'))
          if (remSticks > 0) needWoodUnits += Math.max(2, Math.ceil(remSticks / 2))
        } else {
          needWoodUnits += isLogItemName(ing) || ing === '_log' ? needQty * 4 : needQty
        }
        continue
      }
      const lack = needQty - inventory.count(bot, ing)
      if (lack <= 0 || ing === 'diamond' || ing === 'netherite_ingot' || !hasExactInReach(ing)) continue
      const res = await fetchFromStorage(agent, {
        memory,
        item: ing,
        count: lack,
        radius: 16,
        maxDistance: fetchMaxDist,
        rescanOnMiss: false,
        exactOnly: true,
        signal
      }).catch(() => null)
      if (res?.ok && res.fetched > 0) {
        pulledIngredients[res.item || ing] = (pulledIngredients[res.item || ing] || 0) + res.fetched
        for (const cid of (res.fromChests || [])) if (!fromChests.includes(cid)) fromChests.push(cid)
      }
    }

    // If the recipe needs a crafting table and we don't have one nearby/carried, include 4 extra planks of wood
    if (bestRecipe.requiresTable && inventory.count(bot, 'crafting_table') <= 0) {
      needWoodUnits += 4
    }

    if (needWoodUnits > 0 && countSupplyItems(bot).wood < needWoodUnits && !signal?.aborted) {
      for (const tok of ['_planks', '_log']) {
        const lackWood = needWoodUnits - countSupplyItems(bot).wood
        if (lackWood <= 0 || signal?.aborted) break
        const lookup = findInStorage(memory, { item: tok, dimension, origin: pos })
        const nearbyLoc = (lookup.locations || []).find(loc => isSameLevelChest(pos, loc?.at, maxDistance, maxVertical))
        if (!nearbyLoc) continue
        const foundName = Object.entries(nearbyLoc.items || {}).find(([nm, cnt]) => cnt > 0 && nm.includes(tok))?.[0]
        if (!foundName) continue
        const take = isLogItemName(foundName) ? Math.max(1, Math.ceil(lackWood / 4)) : lackWood
        const res = await fetchFromStorage(agent, {
          memory,
          item: foundName,
          count: take,
          radius: 16,
          maxDistance: fetchMaxDist,
          rescanOnMiss: false,
          exactOnly: true,
          signal
        }).catch(() => null)
        if (res?.ok && res.fetched > 0) {
          pulledIngredients[res.item || foundName] = (pulledIngredients[res.item || foundName] || 0) + res.fetched
          for (const cid of (res.fromChests || [])) if (!fromChests.includes(cid)) fromChests.push(cid)
        }
      }
    }
  }

  return {
    ok: fetchedDirect > 0 || Object.keys(pulledIngredients).length > 0,
    satisfied: inventory.count(bot, req) >= want,
    fetchedDirect,
    pulledIngredients,
    fromChests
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
  ensureTaskSupplies,
  pullMaterialsForObtain
}
