'use strict'
const inventory = require('@bedboo/agent/src/inventory')
const restSkill = require('@bedboo/agent/src/skills/rest')
const { isNight } = restSkill
const { LOG_ITEMS, MINED_VALUABLE_ITEMS, isLogItemName, hasCarriedBed } = require('./skills/common')
const { underOpenSkyIgnoringTrees } = require('./skills/lighting')

function countOrderItem (bot, item) {
  if (item === 'any') {
    const counts = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
    return [...MINED_VALUABLE_ITEMS].reduce((sum, k) => sum + (counts[k] || 0), 0)
  }
  if (item === 'log') {
    const counts = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
    return Object.entries(counts).reduce((sum, [k, v]) => sum + (isLogItemName(k) ? v : 0), 0)
  }
  return inventory.count(bot, item)
}

function sumOrderDeposited (deposited = {}, item) {
  if (!deposited || typeof deposited !== 'object') return 0
  if (item === 'any') {
    return Object.entries(deposited).reduce((sum, [k, v]) => sum + (MINED_VALUABLE_ITEMS.has(k) ? (Number(v) || 0) : 0), 0)
  }
  if (item === 'log') {
    return Object.entries(deposited).reduce((sum, [k, v]) => sum + (isLogItemName(k) ? v : 0), 0)
  }
  return Number(deposited[item]) || 0
}

const WOOL_COLORS = [
  'white', 'light_gray', 'gray', 'black', 'brown', 'red', 'orange', 'yellow',
  'lime', 'green', 'cyan', 'light_blue', 'blue', 'purple', 'magenta', 'pink'
]

function resolveBedCraftItem (bot, woolColor = 'white') {
  if (bot?.registry?.itemsByName?.bed) return 'bed'
  const colored = `${woolColor}_bed`
  if (bot?.registry?.itemsByName?.[colored]) return colored
  return 'bed'
}

/**
 * Check whether the bot can craft a bed opportunistically WITHOUT going out of its way for wool:
 *  - `craft_now`: already carrying >= 3 matching wool + wood (logs >= 1 or planks >= 3)
 *  - `hunt_nearby_sheep`: dusk/night, carrying wood, and enough live sheep are ALREADY within 24m (no exploring)
 */
function findOpportunisticBedCraft (bot, { allowNearbySheep = false } = {}) {
  if (!bot?.inventory || typeof bot.inventory.items !== 'function' || hasCarriedBed(bot)) return null
  const counts = inventory.counts(bot)
  const logCount = LOG_ITEMS.reduce((s, n) => s + (counts[n] || 0), 0)
  const plankCount = Object.entries(counts)
    .filter(([k]) => /_planks$/.test(k))
    .reduce((s, [, v]) => s + v, 0)
  if (logCount < 1 && plankCount < 3) return null

  for (const color of WOOL_COLORS) {
    if ((counts[`${color}_wool`] || 0) >= 3) {
      return { mode: 'craft_now', woolColor: color, bedItem: resolveBedCraftItem(bot, color), sheepNeeded: 0 }
    }
  }

  if (allowNearbySheep && bot.entity?.position && bot.entities) {
    const pos = bot.entity.position
    let nearbySheep = 0
    for (const e of Object.values(bot.entities)) {
      if (!e || e === bot.entity || e.name !== 'sheep' || !e.position) continue
      if (e.health !== undefined && e.health <= 0) continue
      if (e.position.distanceTo(pos) <= 24) nearbySheep++
    }
    const haveWhite = counts.white_wool || 0
    const need = Math.max(0, 3 - haveWhite)
    if (need > 0 && nearbySheep >= need && nearbySheep <= 8) {
      return { mode: 'hunt_nearby_sheep', woolColor: 'white', bedItem: resolveBedCraftItem(bot, 'white'), sheepNeeded: need }
    }
  }
  return null
}

/**
 * Pick a sensible autonomous progression step without needing an LLM call.
 */
function nextSurvivalStep (bot, { autoSleep = true, skipSleep = false, skipFood = false, skipMine = false, skipSmelt = false, skipWood = false, memory = null } = {}) {
  const counts = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
  const count = (name) => counts[name] || 0
  const hasAny = (names) => names.some(n => count(n) > 0)
  const logCount = LOG_ITEMS.reduce((s, n) => s + count(n), 0)
  const plankCount = Object.entries(counts)
    .filter(([k]) => /_planks$/.test(k))
    .reduce((s, [, v]) => s + v, 0)

  const hasAnyPick = hasAny(['wooden_pickaxe', 'stone_pickaxe', 'copper_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'])
  const hasAnySword = hasAny(['wooden_sword', 'stone_sword', 'copper_sword', 'iron_sword', 'diamond_sword', 'netherite_sword'])

  // Base instinct: sleep at night in carried bed, nearby placed bed (<=32m), remembered bed (<=72m), or opportunistic nearby-wool bed
  if (autoSleep && !skipSleep) {
    if (isNight(bot)) {
      if (hasCarriedBed(bot) || restSkill.bedNear(bot, 32)) {
        return { name: 'sleep_or_shelter', args: { shelter: false } }
      }
      const lastBed = memory?.getLastBed?.()
      const pos = bot?.entity?.position
      const curDim = bot?.game?.dimension || 'overworld'
      if (lastBed && pos && (lastBed.dimension || 'overworld') === curDim) {
        const bedDist = Math.hypot(lastBed.x - pos.x, lastBed.z - pos.z)
        let onOrNearSurface = pos.y >= 52
        if (!onOrNearSurface && typeof bot.blockAt === 'function') {
          try { onOrNearSurface = underOpenSkyIgnoringTrees(bot) } catch {}
        }
        if (bedDist <= 72 && onOrNearSurface) {
          return { name: 'sleep_or_shelter', args: { shelter: false, bedPos: { x: lastBed.x, y: lastBed.y, z: lastBed.z } } }
        }
      }
      const oppBed = findOpportunisticBedCraft(bot, { allowNearbySheep: true })
      if (oppBed) {
        return oppBed.mode === 'craft_now'
          ? { name: 'obtain_item', args: { item: oppBed.bedItem, count: 1 } }
          : { name: 'craft_opportunistic_bed', args: { woolColor: oppBed.woolColor, bedItem: oppBed.bedItem, sheepNeeded: oppBed.sheepNeeded, sleepAfter: true } }
      }
      // Unarmed & without a pickaxe on the open surface at night -> shelter instead of marching naked into skeletons
      if (!hasAnyPick && !hasAnySword && (bot.food ?? 20) > 6 && typeof bot.blockAt === 'function') {
        let openSky = false
        try { openSky = underOpenSkyIgnoringTrees(bot) } catch {}
        if (openSky) return { name: 'sleep_or_shelter', args: { shelter: true } }
      }
    } else {
      // Daytime opportunistic pocket-bed craft ONLY if >= 3 matching wool + wood are already in inventory
      const freeBed = findOpportunisticBedCraft(bot, { allowNearbySheep: false })
      if (freeBed) {
        return { name: 'obtain_item', args: { item: freeBed.bedItem, count: 1 } }
      }
    }
  }

  const undergroundWithoutPick = !hasAnyPick && (bot.food ?? 20) > 6 && (
    (bot.entity?.position?.y !== undefined && bot.entity.position.y < 48) ||
    (typeof bot.blockAt === 'function' && !underOpenSkyIgnoringTrees(bot))
  )
  const nightHazard = isNight(bot) && (bot.food ?? 20) > 8 && !hasAny(['iron_chestplate', 'diamond_chestplate', 'netherite_chestplate'])
  if (!skipFood && !nightHazard && !undergroundWithoutPick && (bot.food ?? 20) < 14 && !hasAny(['cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'bread', 'apple'])) {
    return { name: 'get_food', args: { min: 10 } }
  }
  const woodUnits = logCount * 4 + plankCount + Math.floor(count('stick') / 2) + (count('crafting_table') > 0 ? 4 : 0)
  if (!skipWood && !nightHazard && woodUnits < 10 && !hasAnyPick) {
    return { name: 'gather_blocks', args: { item: 'log', count: 6 } }
  }
  if (!hasAny(['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'])) {
    if (count('iron_ingot') >= 3 && (logCount >= 1 || count('oak_planks') >= 2 || count('stick') >= 2)) {
      return { name: 'obtain_item', args: { item: 'iron_pickaxe', count: 1 } }
    }
    return { name: 'obtain_item', args: { item: 'stone_pickaxe', count: 1 } }
  }
  if (!hasAny(['stone_sword', 'iron_sword', 'diamond_sword', 'netherite_sword'])) {
    if (count('iron_ingot') >= 2 && (logCount >= 1 || count('oak_planks') >= 2 || count('stick') >= 1)) {
      return { name: 'obtain_item', args: { item: 'iron_sword', count: 1 } }
    }
    return { name: 'obtain_item', args: { item: 'stone_sword', count: 1 } }
  }
  if (!skipSmelt && count('raw_iron') >= 4 && count('coal') >= 1) {
    if (!hasAny(['furnace']) && count('cobblestone') >= 8) {
      return { name: 'obtain_item', args: { item: 'furnace', count: 1 } }
    }
    return { name: 'smelt_item', args: { item: 'iron_ingot', count: Math.min(8, count('raw_iron')) } }
  }
  if (!skipMine && count('coal') < 4) {
    return { name: 'mine_blocks', args: { item: 'coal', count: 6 } }
  }
  if (!hasAny(['iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'])) {
    return { name: 'obtain_item', args: { item: 'iron_pickaxe', count: 1 } }
  }
  if (count('iron_ingot') >= 8 && !hasAny(['iron_chestplate', 'diamond_chestplate', 'netherite_chestplate'])) {
    return { name: 'obtain_item', args: { item: 'iron_chestplate', count: 1 } }
  }
  if (count('iron_ingot') >= 1 && logCount >= 2 && !hasAny(['shield'])) {
    return { name: 'obtain_item', args: { item: 'shield', count: 1 } }
  }
  if (count('torch') < 8) {
    return { name: 'obtain_item', args: { item: 'torch', count: 8 } }
  }
  if (count('iron_ingot') >= 2 && !hasAny(['iron_sword', 'diamond_sword', 'netherite_sword'])) {
    return { name: 'obtain_item', args: { item: 'iron_sword', count: 1 } }
  }
  if (count('iron_ingot') >= 3 && !hasAny(['iron_axe', 'diamond_axe', 'netherite_axe'])) {
    return { name: 'obtain_item', args: { item: 'iron_axe', count: 1 } }
  }
  if (count('iron_ingot') >= 1 && !hasAny(['iron_shovel', 'diamond_shovel', 'netherite_shovel'])) {
    return { name: 'obtain_item', args: { item: 'iron_shovel', count: 1 } }
  }
  if (count('iron_ingot') >= 2 && !hasAny(['iron_hoe', 'diamond_hoe', 'netherite_hoe'])) {
    return { name: 'obtain_item', args: { item: 'iron_hoe', count: 1 } }
  }
  if (skipMine) {
    let openSky = true
    if (typeof bot.blockAt === 'function') {
      try { openSky = underOpenSkyIgnoringTrees(bot) } catch {}
    }
    if (!openSky) return null
    return logCount < 16
      ? { name: 'gather_blocks', args: { item: 'log', count: 6 } }
      : { name: 'farm_crops', args: { crop: 'any', mode: 'both', count: 8 } }
  }
  if (count('iron_ingot') >= 24) {
    let openSky = false
    if (typeof bot.blockAt === 'function') {
      try { openSky = underOpenSkyIgnoringTrees(bot) } catch {}
    }
    if (openSky && logCount < 16) return { name: 'gather_blocks', args: { item: 'log', count: 6 } }
    return null
  }
  return { name: 'mine_blocks', args: { item: 'raw_iron', count: 6 } }
}

module.exports = {
  countOrderItem,
  sumOrderDeposited,
  WOOL_COLORS,
  resolveBedCraftItem,
  findOpportunisticBedCraft,
  nextSurvivalStep
}
