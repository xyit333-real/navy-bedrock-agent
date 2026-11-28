'use strict'
const { Vec3 } = require('vec3')
const combat = require('@bedboo/agent/src/skills/combat')
const inventory = require('@bedboo/agent/src/inventory')
const knowledge = require('@bedboo/agent/src/knowledge')
const world = require('@bedboo/agent/src/world')
const {
  CONTAINER_BLOCKS,
  isProtectedCommunalGear,
  isLogItemName,
  clampInt
} = require('./common')

const BLOCK_QUERY_ALIASES = {
  log: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log', 'mangrove_log', 'pale_oak_log'],
  logs: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log', 'mangrove_log', 'pale_oak_log'],
  wood: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log', 'mangrove_log', 'pale_oak_log'],
  trees: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log', 'mangrove_log', 'pale_oak_log'],
  iron: ['iron_ore', 'deepslate_iron_ore'],
  coal: ['coal_ore', 'deepslate_coal_ore'],
  copper: ['copper_ore', 'deepslate_copper_ore'],
  gold: ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
  diamond: ['diamond_ore', 'deepslate_diamond_ore'],
  redstone: ['redstone_ore', 'deepslate_redstone_ore'],
  lapis: ['lapis_ore', 'deepslate_lapis_ore'],
  emerald: ['emerald_ore', 'deepslate_emerald_ore'],
  amethyst: ['amethyst_block', 'budding_amethyst', 'amethyst_cluster'],
  dripstone: ['pointed_dripstone', 'dripstone_block'],
  spawner: ['mob_spawner', 'spawner'],
  chest: ['chest', 'trapped_chest', 'barrel'],
  chests: ['chest', 'trapped_chest', 'barrel'],
  spruce: ['spruce_log'],
  oak: ['oak_log'],
  birch: ['birch_log'],
  cherry: ['cherry_log'],
  dark_oak: ['dark_oak_log'],
  mangrove: ['mangrove_log'],
  ancient_debris: ['ancient_debris'],
  quartz: ['nether_quartz_ore', 'quartz_ore']
}

const PASSIVE_CREATURES = new Set([
  'cow', 'pig', 'sheep', 'chicken', 'rabbit', 'horse', 'donkey', 'mule', 'llama',
  'goat', 'mooshroom', 'wolf', 'cat', 'ocelot', 'fox', 'bee', 'turtle', 'panda',
  'frog', 'camel', 'armadillo', 'sniffer', 'strider', 'axolotl', 'dolphin',
  'squid', 'glow_squid', 'cod', 'salmon', 'tropical_fish', 'pufferfish',
  'bat', 'parrot', 'tadpole', 'polar_bear'
])

const POI_BLOCK_NAMES = [
  'mob_spawner', 'spawner', 'bell', 'amethyst_block', 'budding_amethyst',
  'pointed_dripstone', 'enchanting_table', 'brewing_stand', 'end_portal_frame',
  ...CONTAINER_BLOCKS
]

const FALLBACK_RECIPES = {
  torch: { ingredients: { coal: 1, stick: 1 }, result: { name: 'torch', count: 4 }, requiresTable: false },
  stick: { ingredients: { _planks: 2 }, result: { name: 'stick', count: 4 }, requiresTable: false },
  oak_planks: { ingredients: { oak_log: 1 }, result: { name: 'oak_planks', count: 4 }, requiresTable: false },
  spruce_planks: { ingredients: { spruce_log: 1 }, result: { name: 'spruce_planks', count: 4 }, requiresTable: false },
  birch_planks: { ingredients: { birch_log: 1 }, result: { name: 'birch_planks', count: 4 }, requiresTable: false },
  crafting_table: { ingredients: { _planks: 4 }, result: { name: 'crafting_table', count: 1 }, requiresTable: false },
  chest: { ingredients: { _planks: 8 }, result: { name: 'chest', count: 1 }, requiresTable: true },
  furnace: { ingredients: { cobblestone: 8 }, result: { name: 'furnace', count: 1 }, requiresTable: true },
  ladder: { ingredients: { stick: 7 }, result: { name: 'ladder', count: 3 }, requiresTable: true },
  bookshelf: { ingredients: { _planks: 6, book: 3 }, result: { name: 'bookshelf', count: 1 }, requiresTable: true },
  piston: { ingredients: { _planks: 3, cobblestone: 4, iron_ingot: 1, redstone: 1 }, result: { name: 'piston', count: 1 }, requiresTable: true },
  iron_pickaxe: { ingredients: { iron_ingot: 3, stick: 2 }, result: { name: 'iron_pickaxe', count: 1 }, requiresTable: true },
  iron_sword: { ingredients: { iron_ingot: 2, stick: 1 }, result: { name: 'iron_sword', count: 1 }, requiresTable: true },
  shield: { ingredients: { _planks: 6, iron_ingot: 1 }, result: { name: 'shield', count: 1 }, requiresTable: true },
  bucket: { ingredients: { iron_ingot: 3 }, result: { name: 'bucket', count: 1 }, requiresTable: true },
  lantern: { ingredients: { torch: 1, iron_nugget: 8 }, result: { name: 'lantern', count: 1 }, requiresTable: true },
  bread: { ingredients: { wheat: 3 }, result: { name: 'bread', count: 1 }, requiresTable: true },
  oak_boat: { ingredients: { oak_planks: 5 }, result: { name: 'oak_boat', count: 1 }, requiresTable: true }
}

const CURATED_CRAFT_LIST = [
  'torch', 'chest', 'crafting_table', 'furnace', 'stick',
  'oak_planks', 'spruce_planks', 'birch_planks', 'ladder', 'shield',
  'bucket', 'bread', 'iron_pickaxe', 'iron_sword', 'lantern', 'oak_boat'
]

function humanizeName (name) {
  return String(name || '').replace(/^minecraft:/, '').replace(/_/g, ' ').trim()
}

function compassDirection (from, to) {
  if (!from || !to) return ''
  const dx = Number(to.x) - Number(from.x)
  const dz = Number(to.z) - Number(from.z)
  if (!Number.isFinite(dx) || !Number.isFinite(dz) || (Math.abs(dx) < 0.5 && Math.abs(dz) < 0.5)) return ''
  // +X = East, -X = West, +Z = South, -Z = North
  const angle = Math.atan2(dx, -dz)
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
  const idx = Math.round(((angle + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 4)) % 8
  return dirs[idx]
}

function resolveBiomeName (bot, pos) {
  if (!bot || !pos) return null
  try {
    const direct = world.biomeAt(bot, pos)
    if (direct) return String(direct).toLowerCase().replace(/^minecraft:/, '')
  } catch {}
  try {
    const block = bot.blockAt?.(pos)
    const rawBiome = block?.biome ?? bot.world?.getBiome?.(pos)
    if (typeof rawBiome === 'string' && rawBiome) {
      return rawBiome.toLowerCase().replace(/^minecraft:/, '')
    }
    if (rawBiome && typeof rawBiome === 'object' && rawBiome.name) {
      return String(rawBiome.name).toLowerCase().replace(/^minecraft:/, '')
    }
    if (Number.isFinite(rawBiome)) {
      const regName = bot.registry?.biomes?.[rawBiome]?.name
      if (regName) return String(regName).toLowerCase().replace(/^minecraft:/, '')
    }
  } catch {}
  return null
}

function resolveMatchingBlockNames (bot, query) {
  const clean = String(query || '').toLowerCase().replace(/^minecraft:/, '').trim().replace(/[\s-]+/g, '_')
  if (!clean) return []
  if (BLOCK_QUERY_ALIASES[clean]) return BLOCK_QUERY_ALIASES[clean]
  const byName = bot?.registry?.blocksByName || {}
  if (byName[clean]) return [clean]
  const singular = clean.endsWith('s') && !clean.endsWith('ss') ? clean.slice(0, -1) : clean
  if (byName[singular]) return [singular]
  return Object.keys(byName).filter(n => n === clean || n.includes(singular)).slice(0, 16)
}

function summarizeEntities (bot, maxDist = 48) {
  const pos = bot?.entity?.position
  if (!pos || !bot?.entities) {
    return { totalCreatures: 0, hostiles: {}, passives: {}, villagers: {}, players: [], nearestHostile: null }
  }
  const dead = typeof bot.on === 'function' && typeof combat.deadEntities === 'function' ? combat.deadEntities(bot) : new Set()
  const hostiles = {}
  const passives = {}
  const villagers = {}
  const players = []
  let totalCreatures = 0
  let nearestHostile = null

  for (const e of Object.values(bot.entities)) {
    if (!e || e === bot.entity || !e.position || dead.has(e)) continue
    if (e.health !== undefined && e.health <= 0) continue
    const dist = Math.round(e.position.distanceTo(pos) * 10) / 10
    if (dist > maxDist) continue
    const name = String(e.name || '').toLowerCase()
    if (e.type === 'player' && e.username) {
      players.push({
        username: e.username,
        distance: dist,
        direction: compassDirection(pos, e.position)
      })
      continue
    }
    if (combat.isHostile(e)) {
      const key = name || 'hostile'
      totalCreatures++
      if (!hostiles[key] || dist < hostiles[key].nearest) {
        hostiles[key] = { count: (hostiles[key]?.count || 0) + 1, nearest: dist, direction: compassDirection(pos, e.position) }
      } else {
        hostiles[key].count++
      }
      if (!nearestHostile || dist < nearestHostile.distance) {
        nearestHostile = { name: key, distance: dist, direction: compassDirection(pos, e.position) }
      }
    } else if (['villager', 'wandering_trader', 'iron_golem', 'allay', 'snow_golem'].includes(name)) {
      totalCreatures++
      if (!villagers[name] || dist < villagers[name].nearest) {
        villagers[name] = { count: (villagers[name]?.count || 0) + 1, nearest: dist, direction: compassDirection(pos, e.position) }
      } else {
        villagers[name].count++
      }
    } else if (PASSIVE_CREATURES.has(name) || e.kind === 'Passive mobs' || e.type === 'animal') {
      const key = name || 'animal'
      totalCreatures++
      if (!passives[key] || dist < passives[key].nearest) {
        passives[key] = { count: (passives[key]?.count || 0) + 1, nearest: dist, direction: compassDirection(pos, e.position) }
      } else {
        passives[key].count++
      }
    }
  }
  players.sort((a, b) => a.distance - b.distance)
  return { totalCreatures, hostiles, passives, villagers, players, nearestHostile }
}

/**
 * Zero-movement, non-preempting loaded-chunk scan for blocks, biomes, POIs, entities, or a compact area summary.
 */
function scanArea (agent, { kind = 'summary', query = '', radius = 64, memory = null } = {}) {
  const bot = agent?.bot
  const pos = bot?.entity?.position
  if (!bot || !pos) return { ok: false, error: 'Bot is not spawned.' }

  const act = String(kind || 'summary').trim().toLowerCase()
  const q = String(query || '').trim()
  const dim = bot.game?.dimension || 'overworld'
  const mem = memory || agent?._memory || null

  if (act === 'blocks' || act === 'block') {
    if (!q) return { ok: false, error: 'Specify a block or resource query to scan for.' }
    const scanR = clampInt(radius, 8, 96, 64)
    const names = resolveMatchingBlockNames(bot, q)
    const ids = world.blockIds(bot, names)
    let rawPositions = []
    if (ids.length && typeof bot.findBlocks === 'function') {
      rawPositions = bot.findBlocks({ matching: ids, point: pos.floored(), maxDistance: scanR, count: 96 }) || []
    } else if (names.length && typeof bot.blockAt === 'function') {
      const nameSet = new Set(names)
      const origin = pos.floored()
      const bounded = Math.min(16, scanR)
      for (let dx = -bounded; dx <= bounded; dx++) {
        for (let dy = -6; dy <= 6; dy++) {
          for (let dz = -bounded; dz <= bounded; dz++) {
            const p = origin.offset(dx, dy, dz)
            const b = bot.blockAt(p)
            if (b && nameSet.has(b.name)) rawPositions.push(p)
          }
        }
      }
      rawPositions.sort((a, b) => pos.distanceTo(a) - pos.distanceTo(b))
    }

    const blocks = {}
    let nearest = null
    const samplePositions = []
    for (const rp of rawPositions) {
      const p = rp instanceof Vec3 ? rp : new Vec3(rp.x, rp.y, rp.z)
      const b = bot.blockAt?.(p)
      const bName = b?.name || names[0] || q
      blocks[bName] = (blocks[bName] || 0) + 1
      const distance = Math.round(pos.distanceTo(p) * 10) / 10
      const direction = compassDirection(pos, p)
      if (!nearest || distance < nearest.distance) {
        nearest = { name: bName, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z), distance, direction }
      }
      if (samplePositions.length < 12) {
        samplePositions.push({ name: bName, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z), distance, direction })
      }
    }
    return {
      ok: true,
      kind: 'blocks',
      query: q,
      radius: scanR,
      count: rawPositions.length,
      blocks,
      nearest,
      positions: samplePositions
    }
  }

  if (act === 'biome' || act === 'biomes') {
    const scanR = clampInt(radius, 16, 128, 96)
    const origin = pos.floored()
    const currentBiome = resolveBiomeName(bot, origin)
    const cleanQ = q.toLowerCase().replace(/^minecraft:/, '').replace(/[\s-]+/g, '_').trim()
    const byBiome = new Map()
    const step = 8
    for (let dx = -scanR; dx <= scanR; dx += step) {
      for (let dz = -scanR; dz <= scanR; dz += step) {
        if (dx * dx + dz * dz > scanR * scanR) continue
        const p = new Vec3(origin.x + dx, Math.max(-60, Math.min(300, origin.y)), origin.z + dz)
        const bName = resolveBiomeName(bot, p)
        if (!bName) continue
        const distance = Math.round(Math.hypot(dx, dz) * 10) / 10
        const prev = byBiome.get(bName)
        if (!prev || distance < prev.distance) {
          byBiome.set(bName, {
            name: bName,
            distance,
            direction: compassDirection(origin, p) || 'here',
            at: { x: p.x, y: p.y, z: p.z }
          })
        }
      }
    }
    if (currentBiome && !byBiome.has(currentBiome)) {
      byBiome.set(currentBiome, { name: currentBiome, distance: 0, direction: 'here', at: { x: origin.x, y: origin.y, z: origin.z } })
    }
    const nearbyBiomes = [...byBiome.values()].sort((a, b) => a.distance - b.distance)
    const matched = cleanQ
      ? nearbyBiomes.filter(b => b.name === cleanQ || b.name.includes(cleanQ))
      : nearbyBiomes
    return {
      ok: true,
      kind: 'biome',
      currentBiome,
      query: q || null,
      matched,
      nearbyBiomes
    }
  }

  const entSummary = summarizeEntities(bot, clampInt(radius, 8, 64, 48))
  const scanPoiR = Math.min(64, clampInt(radius, 8, 64, 48))
  const pois = {}
  const poiIds = world.blockIds(bot, POI_BLOCK_NAMES)
  if (poiIds.length && typeof bot.findBlocks === 'function') {
    const found = bot.findBlocks({ matching: poiIds, point: pos.floored(), maxDistance: scanPoiR, count: 64 }) || []
    for (const p of found) {
      const b = bot.blockAt?.(p)
      if (!b?.name) continue
      const d = Math.round(pos.distanceTo(p) * 10) / 10
      if (!pois[b.name] || d < pois[b.name].nearest) {
        pois[b.name] = { count: (pois[b.name]?.count || 0) + 1, nearest: d, at: { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) } }
      } else {
        pois[b.name].count++
      }
    }
  }

  if (act === 'poi' || act === 'entities' || act === 'mobs' || act === 'creatures') {
    return {
      ok: true,
      kind: act,
      position: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) },
      dimension: dim,
      ...entSummary,
      pois
    }
  }

  const currentBiome = resolveBiomeName(bot, pos.floored())
  let nearestLandmark = null
  if (mem && typeof mem.listLandmarks === 'function') {
    const landmarks = mem.listLandmarks({ dimension: dim, includeBuiltins: true })
    for (const lm of landmarks) {
      if (!lm || !Number.isFinite(lm.x) || !Number.isFinite(lm.z)) continue
      const d = Math.round(Math.hypot(lm.x - pos.x, (lm.y ?? pos.y) - pos.y, lm.z - pos.z) * 10) / 10
      if (!nearestLandmark || d < nearestLandmark.distance) {
        nearestLandmark = { name: lm.name, distance: d, direction: compassDirection(pos, lm) }
      }
    }
  }

  return {
    ok: true,
    kind: 'summary',
    position: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) },
    dimension: dim,
    currentBiome,
    ...entSummary,
    pois,
    nearestLandmark
  }
}

/**
 * Build a concise sitrep using scout data (biome, creature counts, position/landmark, HP, and current task).
 */
function buildSitrep (agent, { activeTask = null, activeOrder = null, memory = null, radius = 32 } = {}) {
  const bot = agent?.bot
  if (!bot?.entity?.position) {
    return { ok: false, reply: 'Offline or unspawned. No telemetry available.' }
  }
  const summary = scanArea(agent, { kind: 'summary', radius, memory })
  const hp = bot.health !== undefined ? Math.round(bot.health) : 20
  const hpPart = hp >= 18 ? 'Nominal' : `HP ${hp}/20`
  const biomePart = summary.currentBiome ? `in ${humanizeName(summary.currentBiome)}` : ''
  const p = summary.position
  const wherePart = summary.nearestLandmark && summary.nearestLandmark.distance <= 24
    ? `near ${summary.nearestLandmark.name} (${p.x}, ${p.y}, ${p.z})`
    : `at (${p.x}, ${p.y}, ${p.z})`

  let taskPart = ''
  if (activeOrder) {
    const done = (activeOrder.totalDeposited || 0) + inventory.count(bot, activeOrder.item === 'any' ? 'raw_iron' : activeOrder.item)
    taskPart = `${activeOrder.item} ${done}/${activeOrder.targetCount}`
  } else if (activeTask) {
    taskPart = String(activeTask).replace(/^command from [^:]+:\s*/i, '').slice(0, 28)
  }

  const creatureSegments = []
  const passiveEntries = Object.entries(summary.passives || {}).sort((a, b) => b[1].count - a[1].count)
  const hostileEntries = Object.entries(summary.hostiles || {}).sort((a, b) => b[1].count - a[1].count)
  const villagerEntries = Object.entries(summary.villagers || {}).sort((a, b) => b[1].count - a[1].count)
  for (const [k, v] of passiveEntries.slice(0, 2)) creatureSegments.push(`${v.count} ${k}`)
  for (const [k, v] of villagerEntries.slice(0, 1)) creatureSegments.push(`${v.count} ${humanizeName(k)}`)
  const hostileTotal = Object.values(summary.hostiles || {}).reduce((s, v) => s + (v.count || 0), 0)
  if (hostileTotal > 0 && hostileEntries[0]) {
    creatureSegments.push(`${hostileTotal} hostile (${hostileEntries[0][0]})`)
  }
  const creatureText = summary.totalCreatures > 0
    ? `${summary.totalCreatures} creatures (${creatureSegments.join(', ')})`
    : '0 creatures nearby'

  const locSegment = [biomePart, wherePart].filter(Boolean).join(' ')
  const statusSegment = taskPart ? `${hpPart}; ${taskPart}` : hpPart
  let reply = `${statusSegment}, ${locSegment}. ${creatureText}.`
  if (reply.length > 140) {
    reply = `${hpPart}, ${biomePart || wherePart}. ${creatureText}.`.slice(0, 140)
  }
  return {
    ok: true,
    reply,
    biome: summary.currentBiome,
    creatures: summary.totalCreatures,
    hostiles: summary.hostiles,
    passives: summary.passives,
    villagers: summary.villagers,
    position: summary.position,
    activeTask,
    nearestLandmark: summary.nearestLandmark
  }
}

function getCombinedCraftStock (bot, { memory = null, includeStorage = true, allowDiamondGear = false } = {}) {
  const carried = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
  const combined = { ...carried }
  if (!includeStorage || !memory?.getStorage) {
    return { carried, combined }
  }
  const st = memory.getStorage() || {}
  const dim = bot?.game?.dimension || 'overworld'
  for (const c of Object.values(st.chests || {})) {
    if (!c || c.unreachable) continue
    if (c.dimension && c.dimension !== dim) continue
    for (const [name, cnt] of Object.entries(c.items || {})) {
      if (!(cnt > 0)) continue
      if (!allowDiamondGear && (isProtectedCommunalGear(name) || name === 'diamond' || name === 'netherite_ingot')) continue
      combined[name] = (combined[name] || 0) + cnt
    }
  }
  return { carried, combined }
}

function countCraftableForRecipe (recipe, stock = {}) {
  const ingredients = recipe?.ingredients || {}
  const entries = Object.entries(ingredients)
  if (!entries.length) return 0
  let totalLogs = 0
  let totalPlanks = 0
  let totalSticks = stock.stick || 0
  for (const [k, v] of Object.entries(stock)) {
    if (!(v > 0)) continue
    if (/_planks$/.test(k)) totalPlanks += v
    else if (isLogItemName(k) && !/^stripped_/.test(k)) totalLogs += v
  }
  let maxTimes = Infinity
  for (const [ing, qty] of entries) {
    const q = Math.max(1, Number(qty) || 1)
    let have = 0
    if (ing === '_log') have = totalLogs
    else if (ing === '_planks') have = totalPlanks + totalLogs * 4
    else if (ing === 'stick') have = totalSticks + Math.floor((totalPlanks + totalLogs * 4) / 2) * 4
    else have = stock[ing] || 0
    maxTimes = Math.min(maxTimes, Math.floor(have / q))
  }
  if (!Number.isFinite(maxTimes) || maxTimes <= 0) return 0
  return maxTimes * Math.max(1, recipe.result?.count || 1)
}

function recipesForItem (bot, target) {
  let recipes = []
  try {
    recipes = knowledge.recipesFor(bot, target) || []
  } catch {
    recipes = []
  }
  if (!recipes.length && FALLBACK_RECIPES[target]) {
    recipes = [FALLBACK_RECIPES[target]]
  }
  return recipes
}

/**
 * Read-only check of what Navy can craft from carried inventory + indexed storage.
 */
function whatCanICraft (agent, { item = '', count = 1, includeStorage = true, memory = null, allowDiamondGear = false } = {}) {
  const bot = agent?.bot
  const mem = memory || agent?._memory || null
  const cleanItem = String(item || '').toLowerCase().replace(/^minecraft:/, '').replace(/[\s-]+/g, '_').trim()
  const explicitDiamond = allowDiamondGear || /diamond|netherite/.test(cleanItem)
  const { carried, combined } = getCombinedCraftStock(bot, {
    memory: mem,
    includeStorage: includeStorage !== false,
    allowDiamondGear: explicitDiamond
  })

  if (cleanItem) {
    const reqCount = Math.max(1, Math.round(Number(count) || 1))
    const recipes = recipesForItem(bot, cleanItem)
    if (!recipes.length) {
      return { ok: false, item: cleanItem, requestedCount: reqCount, canCraft: false, craftableCarried: 0, craftableTotal: 0, error: `No known crafting recipe for "${cleanItem}".` }
    }
    let bestCarried = 0
    let bestTotal = 0
    let bestMissing = {}
    for (const r of recipes) {
      const cNow = countCraftableForRecipe(r, carried)
      const cAll = countCraftableForRecipe(r, combined)
      if (cNow > bestCarried) bestCarried = cNow
      if (cAll >= bestTotal) {
        bestTotal = cAll
        const needTimes = Math.ceil(reqCount / Math.max(1, r.result?.count || 1))
        const missing = {}
        for (const [ing, qty] of Object.entries(r.ingredients || {})) {
          const needQty = qty * needTimes
          const haveQty = combined[ing] || 0
          if (haveQty < needQty) missing[ing] = needQty - haveQty
        }
        bestMissing = missing
      }
    }
    return {
      ok: true,
      item: cleanItem,
      requestedCount: reqCount,
      craftableCarried: bestCarried,
      craftableTotal: bestTotal,
      canCraft: bestTotal >= reqCount,
      fromStorageUsed: bestTotal > bestCarried,
      missing: bestTotal >= reqCount ? {} : bestMissing
    }
  }

  const craftableNow = []
  const craftableWithStorage = []
  for (const name of CURATED_CRAFT_LIST) {
    const recipes = recipesForItem(bot, name)
    if (!recipes.length) continue
    let maxNow = 0
    let maxAll = 0
    for (const r of recipes) {
      maxNow = Math.max(maxNow, countCraftableForRecipe(r, carried))
      maxAll = Math.max(maxAll, countCraftableForRecipe(r, combined))
    }
    if (maxNow > 0) craftableNow.push({ item: name, maxCount: maxNow })
    if (maxAll > 0) craftableWithStorage.push({ item: name, maxCount: maxAll })
  }
  return {
    ok: true,
    craftableNow,
    craftableWithStorage
  }
}

module.exports = {
  compassDirection,
  resolveBiomeName,
  scanArea,
  buildSitrep,
  whatCanICraft
}
