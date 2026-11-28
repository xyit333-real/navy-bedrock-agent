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

const STACK_16_ITEMS = new Set([
  'ender_pearl', 'egg', 'snowball', 'bucket', 'honey_bottle', 'armor_stand', 'writable_book'
])
const STACK_16_RE = /(?:_sign|_hanging_sign|_banner)$/
const STACK_1_RE = /_(?:pickaxe|axe|shovel|sword|hoe|helmet|chestplate|leggings|boots|bed|boat|raft|minecart|shulker_box)$|^(?:shield|bow|crossbow|trident|elytra|shears|fishing_rod|flint_and_steel|water_bucket|lava_bucket|milk_bucket|powder_snow_bucket|saddle|totem_of_undying|spyglass|brush|mace)$/
const WORD_NUMBERS = {
  a: 1, an: 1, one: 1, two: 2, couple: 2, three: 3, few: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, dozen: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  half: 0.5
}

function parseWordOrNumber (raw) {
  if (raw === undefined || raw === null) return null
  const s = String(raw).trim().toLowerCase()
    .replace(/^a\s+couple(?:\s+of)?$/, 'couple')
    .replace(/^a\s+few$/, 'few')
    .replace(/^a\s+dozen$/, 'dozen')
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s)
  if (Object.prototype.hasOwnProperty.call(WORD_NUMBERS, s)) return WORD_NUMBERS[s]
  return null
}

function getItemStackSize (bot, itemName = '') {
  const clean = String(itemName || '').toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_').trim()
  const regSize = Number(bot?.registry?.itemsByName?.[clean]?.stackSize)
  if (Number.isFinite(regSize) && regSize > 0) return regSize
  if (STACK_1_RE.test(clean)) return 1
  if (STACK_16_ITEMS.has(clean) || STACK_16_RE.test(clean)) return 16
  return 64
}

/**
 * Parse natural item quantities including stacks ("4 stacks", "half a stack", "1.5 stacks", "a couple stacks")
 * and respect per-item stack limits (64, 16, or 1).
 */
function parseItemQuantity (text, itemName = '', bot = null) {
  const lower = String(text || '').toLowerCase()
  if (!lower.trim()) return null
  const stackSize = getItemStackSize(bot, itemName)
  const wordAlternation = 'a\\s+couple(?:\\s+of)?|a\\s+few|a\\s+dozen|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|\\d+(?:\\.\\d+)?'

  const numAndHalf = lower.match(new RegExp(`\\b(${wordAlternation})\\s+and\\s+(?:a\\s+)?half\\s+stacks?\\b`))
  if (numAndHalf) {
    const base = parseWordOrNumber(numAndHalf[1])
    if (base !== null && base > 0) {
      const stacks = base + 0.5
      return { count: Math.max(1, Math.round(stacks * stackSize)), stacks, stackSize, unit: 'stacks' }
    }
  }
  if (/\b(?:a\s+)?stacks?\s+and\s+(?:a\s+)?half\b/.test(lower)) {
    return { count: Math.max(1, Math.round(1.5 * stackSize)), stacks: 1.5, stackSize, unit: 'stacks' }
  }
  if (/\bhalf\s+(?:a\s+)?stack\b/.test(lower)) {
    return { count: Math.max(1, Math.round(0.5 * stackSize)), stacks: 0.5, stackSize, unit: 'stacks' }
  }
  const stackMatch = lower.match(new RegExp(`\\b(${wordAlternation})\\s+stacks?\\b`))
  if (stackMatch) {
    const stacks = parseWordOrNumber(stackMatch[1])
    if (stacks !== null && stacks > 0) {
      return { count: Math.max(1, Math.round(stacks * stackSize)), stacks, stackSize, unit: 'stacks' }
    }
  }
  if (/\b(?:a\s+)?double\s+chest(?:\s+of)?\b/.test(lower)) {
    const count = Math.min(1728, 54 * stackSize)
    return { count, stacks: Math.round((count / stackSize) * 10) / 10, stackSize, unit: 'double_chest' }
  }
  if (/\b(?:a\s+)?(?:shulker(?:\s+box)?|full\s+chest)(?:\s+of)?\b/.test(lower)) {
    const count = Math.min(1728, 27 * stackSize)
    return { count, stacks: Math.round((count / stackSize) * 10) / 10, stackSize, unit: 'chest' }
  }
  const intMatch = lower.match(/\b(\d{1,4})\b/)
  if (intMatch) {
    const count = Math.max(1, Number(intMatch[1]))
    return { count, stacks: Math.round((count / stackSize) * 100) / 100, stackSize, unit: 'items' }
  }
  return null
}

function formatStackCount (count, stackSize = 64) {
  const n = Math.max(0, Math.round(Number(count) || 0))
  const s = Math.max(1, Math.round(Number(stackSize) || 64))
  if (s <= 1 || n < s) return String(n)
  const stacks = Math.round((n / s) * 100) / 100
  if (Math.abs(stacks - Math.round(stacks)) < 0.01) {
    const whole = Math.round(stacks)
    return `${n} (${whole} ${whole === 1 ? 'stack' : 'stacks'})`
  }
  if (Math.abs(stacks * 2 - Math.round(stacks * 2)) < 0.01) {
    return `${n} (${stacks} stacks)`
  }
  return `${n}`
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
  getItemStackSize,
  parseItemQuantity,
  formatStackCount,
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
