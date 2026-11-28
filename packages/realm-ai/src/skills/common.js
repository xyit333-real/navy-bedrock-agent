'use strict'
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const combat = require('@bedboo/agent/src/skills/combat')
const survive = require('@bedboo/agent/src/skills/survive')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const stations = require('@bedboo/agent/src/stations')
const agentData = require('@bedboo/agent/src/data')

const LOG_ITEMS = [
  'oak_log', 'birch_log', 'spruce_log', 'jungle_log',
  'acacia_log', 'dark_oak_log', 'cherry_log', 'mangrove_log',
  'pale_oak_log', 'poplar_log'
]

function isLogItemName (name) {
  return /_(?:log|stem)$/.test(String(name || ''))
}

const TOOL_TIER_ORDER = ['netherite', 'diamond', 'iron', 'copper', 'stone', 'golden', 'wooden']
const PROTECTED_COMMUNAL_GEAR_RE = /^(?:diamond|netherite)_(?:pickaxe|axe|shovel|sword|hoe|helmet|chestplate|leggings|boots)$/

function isProtectedCommunalGear (itemOrName) {
  const name = typeof itemOrName === 'string' ? itemOrName : String(itemOrName?.name || '')
  return PROTECTED_COMMUNAL_GEAR_RE.test(name.toLowerCase())
}

function toolTierRank (name) {
  const m = String(name || '').match(/^([a-z]+)_/)
  const idx = m ? TOOL_TIER_ORDER.indexOf(m[1]) : -1
  return idx === -1 ? 99 : idx
}

const SCAFFOLD_BLOCKS = [
  'dirt', 'cobblestone', 'cobbled_deepslate', 'coarse_dirt', 'stone',
  'tuff', 'netherrack', 'andesite', 'diorite', 'granite', 'sandstone', 'mud'
]

const CONTAINER_BLOCKS = [
  'chest', 'trapped_chest', 'barrel', 'ender_chest', 'shulker_box', 'undyed_shulker_box',
  'white_shulker_box', 'orange_shulker_box', 'magenta_shulker_box', 'light_blue_shulker_box',
  'yellow_shulker_box', 'lime_shulker_box', 'pink_shulker_box', 'gray_shulker_box',
  'light_gray_shulker_box', 'cyan_shulker_box', 'purple_shulker_box', 'blue_shulker_box',
  'brown_shulker_box', 'green_shulker_box', 'red_shulker_box', 'black_shulker_box',
  'copper_chest', 'exposed_copper_chest', 'weathered_copper_chest', 'oxidized_copper_chest',
  'waxed_copper_chest', 'waxed_exposed_copper_chest', 'waxed_weathered_copper_chest', 'waxed_oxidized_copper_chest'
]

const SURPLUS_KEEP_RE = /(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots|shield|bow|arrow|torch|bread|apple|bed|crafting_table)$|^cooked_/

const MINED_VALUABLE_ITEMS = new Set([
  'coal', 'raw_iron', 'raw_copper', 'raw_gold',
  'diamond', 'emerald', 'lapis_lazuli', 'redstone',
  'quartz', 'gold_nugget', 'ancient_debris', 'amethyst_shard'
])

const MINED_STONE_ITEMS = new Set([
  'cobblestone', 'cobbled_deepslate', 'stone', 'deepslate',
  'granite', 'diorite', 'andesite', 'tuff', 'calcite', 'blackstone'
])

const READY_FOOD_ITEMS = [
  'cooked_beef', 'cooked_porkchop', 'golden_carrot', 'cooked_mutton',
  'cooked_chicken', 'cooked_salmon', 'cooked_cod', 'cooked_rabbit',
  'bread', 'baked_potato', 'pumpkin_pie', 'apple', 'carrot', 'sweet_berries'
]
const READY_FOOD_SET = new Set(READY_FOOD_ITEMS)
const TORCH_RE = /^(?:torch|soul_torch|copper_torch)$/

function countSupplyItems (bot) {
  const items = (bot?.inventory?.items?.() || []).filter(it => it && it.count > 0)
  let pickaxes = 0
  let torches = 0
  let food = 0
  let wood = 0
  for (const it of items) {
    const n = String(it.name || '')
    const c = it.count || 1
    if (n.endsWith('_pickaxe')) pickaxes += c
    else if (TORCH_RE.test(n)) torches += c
    else if (READY_FOOD_SET.has(n) || n.startsWith('cooked_')) food += c
    else if (n.endsWith('_planks')) wood += c
    else if (isLogItemName(n)) wood += c * 4
    else if (n === 'stick') wood += c
  }
  return { pickaxes, torches, food, wood }
}

function getMissingSupplies (bot, { minPickaxes = 1, minTorches = 8, minFood = 4, minWood = 4 } = {}) {
  const counts = countSupplyItems(bot)
  const outOf = []
  const lowOn = []
  const check = (key, label, min) => {
    if (min <= 0) return
    if (counts[key] <= 0) outOf.push(label)
    else if (counts[key] < min) lowOn.push(label)
  }
  check('pickaxes', 'pickaxes', minPickaxes)
  check('torches', 'torches', minTorches)
  check('food', 'food', minFood)
  check('wood', 'wood', minWood)
  return {
    counts,
    outOf,
    lowOn,
    missingAny: outOf.length > 0 || lowOn.length > 0
  }
}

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

function hasCarriedBed (bot) {
  if (!bot?.inventory || typeof bot.inventory.items !== 'function') return false
  return bot.inventory.items().some(i => i && i.count > 0 && (i.name === 'bed' || /_bed$/.test(i.name)))
}

async function runCombatUnderSafety (agent, fn) {
  if (typeof agent?.safety?.runExclusive === 'function') {
    return agent.safety.runExclusive('fight', fn)
  }
  return fn()
}

/**
 * Run a skill via Agent#run while linking an external AbortSignal (so chat commands can preempt immediately).
 */
async function runAgentSkill (agent, skill, args, { signal, timeout = 300000, retries = 1 } = {}) {
  if (signal?.aborted) throw new Error('aborted')
  const onAbort = () => {
    if (typeof agent?.cancelTask === 'function') {
      agent.cancelTask('preempted by new command')
    } else {
      try { agent?._abortTask?.(new Error('preempted by new command')) } catch {}
    }
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await agent.run(skill, args, { timeout, retries, signal })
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

function createFarmMovements (bot) {
  navigate.ensurePathfinder(bot)
  return navigate.movements(bot, { canDig: false, allowParkour: false, liquidCost: 20 })
}

function clampInt (val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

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

module.exports = {
  Vec3,
  goals,
  LOG_ITEMS,
  isLogItemName,
  TOOL_TIER_ORDER,
  isProtectedCommunalGear,
  toolTierRank,
  SCAFFOLD_BLOCKS,
  CONTAINER_BLOCKS,
  SURPLUS_KEEP_RE,
  MINED_VALUABLE_ITEMS,
  MINED_STONE_ITEMS,
  READY_FOOD_ITEMS,
  READY_FOOD_SET,
  TORCH_RE,
  countSupplyItems,
  getMissingSupplies,
  sleep,
  findPlayer,
  carriedEdibleFoodPoints,
  hasCarriedBed,
  hasCarriedBedItem: hasCarriedBed,
  runCombatUnderSafety,
  runAgentSkill,
  createWalkMovements,
  createFarmMovements,
  clampInt,
  pickFillerItem,
  findPlacementRef
}
