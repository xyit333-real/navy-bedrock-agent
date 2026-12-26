'use strict'
/** Inventory helpers over the public mineflayer API (`bot.inventory`, `bot.heldItem`, `bot.equip`). */
const { isPreserveOrePickaxe } = require('./skill')

/** items the bot carries: main inventory + hotbar, the off-hand and the armor slots too */
function allItems (bot) {
  const items = bot.inventory?.items?.() || []
  const slots = bot.inventory?.slots || []
  const extra = [slots[45], ...[5, 6, 7, 8].map((s) => slots[s])].filter(Boolean)
  return items.concat(extra)
}

/** how many `name` the bot carries (main inventory + hotbar + off-hand + armor) */
function count (bot, name) {
  let n = 0
  for (const item of allItems(bot)) if (item.name === name) n += item.count
  return n
}

/** name → count of everything the bot carries */
function counts (bot) {
  const out = {}
  for (const item of allItems(bot)) out[item.name] = (out[item.name] ?? 0) + item.count
  return out
}

/** first stack of `name` in the main inventory / hotbar (what bot.equip / toss take) */
function find (bot, name) {
  return bot.inventory.items().find((i) => i.name === name) ?? null
}

/** first stack of any of `names`, in the order given */
function findAny (bot, names) {
  const items = bot.inventory.items()
  for (const name of names) {
    const item = items.find((i) => i.name === name)
    if (item) return item
  }
  return null
}

const TIERS = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite']
/** tool material rank by mining speed / harvest level (golden mines fast but only wood-tier blocks) */
function toolTier (name) {
  const m = /^(wooden|golden|stone|copper|iron|diamond|netherite)_/.exec(name ?? '')
  return m ? TIERS.indexOf(m[1]) : -1
}

/** `pickaxe`, `axe`, `shovel`, `hoe`, `sword` or null */
function toolKind (name) {
  const m = /_(pickaxe|axe|shovel|hoe|sword)$/.exec(name ?? '')
  return m ? m[1] : null
}

/** tool kinds by block material (Bedrock material strings: 'mineable/pickaxe', 'leaves;mineable/hoe', …) */
function toolKindsFor (block) {
  const material = block?.material ?? ''
  const kinds = []
  for (const kind of ['pickaxe', 'axe', 'shovel', 'hoe']) if (material.includes(`mineable/${kind}`)) kinds.push(kind)
  return kinds
}

/** registry names of the tools that can harvest `block` (null: anything can, the hand included) */
function harvestToolNames (registry, block) {
  if (!block?.harvestTools) return null
  return Object.keys(block.harvestTools).map((id) => registry.items[id]?.name).filter(Boolean)
}

/** whether the bot carries something that harvests `block` (or nothing is needed) */
function canHarvest (bot, block) {
  const tools = harvestToolNames(bot.registry, block)
  if (!tools) return true
  return tools.some((t) => count(bot, t) > 0)
}

const BULK_ROCK_BLOCKS = new Set([
  'stone', 'cobblestone', 'deepslate', 'cobbled_deepslate',
  'andesite', 'diorite', 'granite', 'tuff', 'netherrack', 'blackstone', 'basalt'
])

const IRON_PLUS_HARVEST_BLOCKS = new Set([
  'diamond_ore', 'deepslate_diamond_ore', 'diamond_block',
  'gold_ore', 'deepslate_gold_ore', 'raw_gold_block', 'gold_block',
  'redstone_ore', 'deepslate_redstone_ore', 'lit_redstone_ore', 'lit_deepslate_redstone_ore',
  'emerald_ore', 'deepslate_emerald_ore', 'emerald_block',
  'obsidian', 'crying_obsidian', 'ancient_debris', 'respawn_anchor', 'netherite_block'
])

const WORKHORSE_ROCK_BLOCKS = new Set([
  ...BULK_ROCK_BLOCKS,
  'coal_ore', 'deepslate_coal_ore',
  'copper_ore', 'deepslate_copper_ore',
  'iron_ore', 'deepslate_iron_ore',
  'lapis_ore', 'deepslate_lapis_ore',
  'calcite', 'dripstone_block', 'smooth_basalt', 'sandstone', 'red_sandstone', 'terracotta', 'amethyst_block'
])

/**
 * Best item in the inventory to dig `block` with: the fastest tool of the block's kind that can harvest it, else
 * the hand (null). Uses the bot's dig-time estimate when available.
 * When `bot._preserveOrePickaxe` is active (deep ore strip-mining / quarry) and no diamond/netherite pickaxe is carried,
 * prefers a copper/stone pickaxe on bulk rock & low-tier ores so iron pickaxe durability is reserved for diamond/gold/redstone/emerald.
 */
function bestToolFor (bot, block) {
  const harvest = harvestToolNames(bot.registry, block)
  const kinds = toolKindsFor(block)
  let best = null
  let bestTime = Infinity
  const items = bot.inventory.items()
  if (isPreserveOrePickaxe(bot) && block?.name && WORKHORSE_ROCK_BLOCKS.has(block.name) && !IRON_PLUS_HARVEST_BLOCKS.has(block.name)) {
    const have = counts(bot)
    if ((have.iron_pickaxe ?? 0) >= 1 && !(have.diamond_pickaxe > 0) && !(have.netherite_pickaxe > 0)) {
      const workhorse =
        items.find((i) => i.name === 'copper_pickaxe' && (!harvest || harvest.includes(i.name))) ||
        items.find((i) => i.name === 'stone_pickaxe' && (!harvest || harvest.includes(i.name)))
      if (workhorse) return workhorse
    }
  }
  const candidates = items.filter((i) => {
    const kind = toolKind(i.name)
    if (!kind || kind === 'sword' || kind === 'hoe') return harvest ? harvest.includes(i.name) : false
    return kinds.includes(kind) || harvest?.includes(i.name)
  })
  for (const item of candidates) {
    if (harvest && !harvest.includes(item.name)) continue
    const time = digTimeWith(bot, block, item)
    if (time < bestTime) { best = item; bestTime = time }
  }
  return best
}

/** prismarine-block's dig time estimate (public API; only used to rank tools) */
function digTimeWith (bot, block, item) {
  try {
    return block.digTime(item?.type ?? null, false, false, false, item?.enchants ?? [], bot.entity?.effects ?? {})
  } catch {
    return 1000 - toolTier(item?.name) * 100
  }
}

/** equip `item` (or the first stack named so) in the hand unless it is already held */
async function equip (bot, item, dest = 'hand') {
  if (typeof item === 'string') item = find(bot, item)
  if (!item) return null
  if (dest === 'hand' && bot.heldItem?.name === item.name && bot.heldItem?.type === item.type) return bot.heldItem
  await bot.equip(item, dest)
  return item
}

/** first free hotbar / inventory slot count */
function freeSlots (bot) {
  return typeof bot.inventory.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : 36 - bot.inventory.items().length
}

/** blocks the agent may use as scaffolding / filler, least useful first (cobblestone is a crafting / building material) */
const FILLER = ['dirt', 'andesite', 'diorite', 'granite', 'tuff', 'netherrack', 'cobbled_deepslate', 'cobblestone', 'stone', 'deepslate']

/** a filler block stack, or null */
function filler (bot, { keep = {} } = {}) {
  for (const name of FILLER) {
    const item = find(bot, name)
    if (item && count(bot, name) > (keep[name] ?? 0)) return item
  }
  return null
}

/** never worth a slot to the agent (mineshaft loot, leaves' drops, flowers, …) */
const JUNK = /^(leaf_litter|.*_sapling|torchflower_seeds|rail|.*_fence|.*_carpet|poisonous_potato|spider_eye|gunpowder|bone|feather|dandelion|poppy|.*_tulip|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|allium|blue_orchid|short_grass|tall_grass|fern|dead_bush|vine|glow_lichen|moss_carpet|pointed_dripstone|calcite|smooth_basalt|amethyst_shard|clay_ball|seagrass|ink_sac|leather|rabbit_hide)$/
/** blocks kept up to a number (the rest is tossed when the inventory is full): pillars, the house, scaffolding */
const KEEP = { cobblestone: 128, cobbled_deepslate: 64, dirt: 32, stone: 32, deepslate: 16, andesite: 16, diorite: 16, granite: 16, tuff: 16, gravel: 8, sand: 8, rotten_flesh: 8, stick: 16, arrow: 64 }
/** tighter rock/filler caps used as a second declutter pass when standard KEEP still leaves too few free slots */
const KEEP_TIGHT = { ...KEEP, cobblestone: 64, cobbled_deepslate: 32, dirt: 16, stone: 16, deepslate: 0, andesite: 0, diorite: 0, granite: 0, tuff: 0, gravel: 0, sand: 0 }
/**
 * `late` (the overworld's work is done, the Nether / the End ahead): building stone for pillars and bridges only, the
 * ores the milestones wanted are no longer needed
 */
const KEEP_LATE = { ...KEEP, cobblestone: 64, cobbled_deepslate: 32, dirt: 0, andesite: 0, diorite: 0, granite: 0, tuff: 0, deepslate: 0, stone: 0, rotten_flesh: 0, raw_copper: 0, raw_iron: 8, raw_gold: 0, redstone: 0, lapis_lazuli: 0, emerald: 0, coal: 8 }

/**
 * What can go when the inventory is full: junk, blocks above their KEEP amount, tools a better one of the same kind
 * replaces (a wooden / stone pickaxe next to an iron one), arrows without a bow. @returns {Array<{ name, count }>}
 */
function junk (bot, { late = false, tight = false } = {}) {
  const have = counts(bot)
  const keep = late ? KEEP_LATE : tight ? KEEP_TIGHT : KEEP
  const out = []
  for (const [name, n] of Object.entries(have)) {
    if (JUNK.test(name)) { out.push({ name, count: n }); continue }
    if (name === 'arrow' && !have.bow) { out.push({ name, count: n }); continue }
    if (Object.hasOwn(keep, name) && n > keep[name]) { out.push({ name, count: n - keep[name] }); continue }
    const kind = toolKind(name)
    if (kind && kind !== 'hoe') {
      // a better tool of this kind is carried: this one is dead weight (golden ones are only kept for the Nether's
      // piglins as armor, never as tools)
      const tier = toolTier(name)
      const better = Object.keys(have).some((o) => o !== name && toolKind(o) === kind && toolTier(o) > tier && !o.startsWith('golden_'))
      if (isPreserveOrePickaxe(bot) && (name === 'stone_pickaxe' || name === 'copper_pickaxe')) continue
      if (better && !(name.startsWith('iron_') && kind === 'pickaxe')) out.push({ name, count: n })
    }
  }
  return out
}

/** whether picking up a drop of `name` would only add junk / surplus (see `junk`) */
function unwanted (bot, name) {
  if (!name) return false
  if (JUNK.test(name)) return true
  if (name === 'arrow' && !count(bot, 'bow')) return true
  return Object.hasOwn(KEEP, name) && count(bot, name) >= KEEP[name]
}

/**
 * Pick the longest open sightline (flat corridor, upward mine staircase, or downward slope) to toss unwanted items
 * away from the bot so they don't bounce off a nearby tunnel wall back into inventory.
 */
function findDumpDirection (bot, { maxDist = 5 } = {}) {
  const pos = bot?.entity?.position
  if (!pos || typeof bot.blockAt !== 'function') return null
  const { Vec3 } = require('vec3')
  const feet = pos.floored ? pos.floored() : new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  const isOpen = (x, y, z) => {
    const b = bot.blockAt(new Vec3(x, y, z))
    return !b || b.boundingBox === 'empty' || b.name === 'air' || b.name === 'cave_air' || b.name === 'torch' || b.name === 'wall_torch'
  }
  let best = null
  for (const [dx, dz] of [[0, -1], [0, 1], [1, 0], [-1, 0]]) {
    const yaw = Math.atan2(-dx, -dz)
    // 1. Flat corridor (eye level + feet level)
    let flat = 0
    for (let k = 1; k <= maxDist; k++) {
      if (isOpen(feet.x + dx * k, feet.y + 1, feet.z + dz * k)) flat = k
      else break
    }
    if (flat >= 1 && (!best || flat > best.score)) {
      best = { dx, dz, yaw, pitch: 0.18, clear: flat, score: flat, kind: 'flat' }
    }
    // 2. Upward staircase behind the bot (1 step up per block away)
    let stairUp = 0
    for (let k = 1; k <= maxDist; k++) {
      if (isOpen(feet.x + dx * k, feet.y + k, feet.z + dz * k) && isOpen(feet.x + dx * k, feet.y + k + 1, feet.z + dz * k)) {
        stairUp = k
      } else {
        break
      }
    }
    const stairScore = stairUp >= 2 ? stairUp + 0.5 : 0
    if (stairScore > 0 && (!best || stairScore > best.score)) {
      best = { dx, dz, yaw, pitch: 0.42, clear: stairUp, score: stairScore, kind: 'stair_up' }
    }
  }
  return best
}

/**
 * Free inventory slots: toss junk / surplus (see `junk`) until `minFree` slots are free. Aims down the longest
 * open corridor or upward staircase so items fly well past pickup range even in narrow mine shafts.
 * @returns {Promise<Record<string, number>>} what was tossed
 */
async function declutter (bot, { minFree = 4, keep = null, late = false, turnBehind = true } = {}) {
  const tossed = {}
  if (freeSlots(bot) >= minFree || typeof bot.toss !== 'function') return tossed
  try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch {}
  // whole stacks first (junk), then the surplus of the blocks; `keep`: a name or names never tossed (what is collected)
  const keeps = [].concat(keep ?? [])
  const runPass = async (tight) => {
    const list = junk(bot, { late, tight })
      .filter((j) => !keeps.includes(j.name))
      .sort((a, b) => (JUNK.test(b.name) ? 1 : 0) - (JUNK.test(a.name) ? 1 : 0))
    if (!list.length) return
    if (turnBehind && bot.entity && typeof bot.look === 'function') {
      const aim = findDumpDirection(bot)
      if (aim && aim.clear >= 2) {
        await bot.look(aim.yaw, aim.pitch, true).catch(() => {})
      } else {
        await bot.look((bot.entity.yaw ?? 0) + Math.PI, 0.25, true).catch(() => {})
      }
    }
    let noGainStreak = 0
    for (const { name, count: n } of list) {
      if (freeSlots(bot) >= minFree) break
      const def = bot.registry?.itemsByName?.[name]
      if (!def) continue
      const beforeCount = count(bot, name)
      try {
        await bot.toss(def.id, null, n)
        const afterCount = count(bot, name)
        const dropped = Math.max(0, beforeCount - afterCount)
        if (dropped > 0) {
          tossed[name] = (tossed[name] || 0) + dropped
          noGainStreak = 0
        } else if (++noGainStreak >= 2) {
          break
        }
      } catch {}
    }
  }
  await runPass(false)
  if (freeSlots(bot) < minFree && !late) {
    await runPass(true)
  }
  return tossed
}

/**
 * Room before collecting: fewer than `min` free slots → junk and surplus tossed until `target` are free (never what is
 * being collected: `keep`). A full inventory leaves a new kind of drop on the ground: an ore dug for nothing, again and
 * again; meat a hunt killed for. `away`: a point to toss away from (the prey: the chase would
 * walk over the tossed stacks and take them back). @returns {Promise<Record<string, number>>} what was tossed
 */
async function makeRoom (bot, { min = 3, target = min + 2, keep = null, away = null } = {}) {
  if (freeSlots(bot) >= min) return {}
  if (away && bot.entity?.position && typeof bot.lookAt === 'function') {
    const p = bot.entity.position
    await bot.lookAt(p.offset(p.x - away.x, 1.6, p.z - away.z), true).catch(() => {})
  }
  return declutter(bot, { minFree: target, keep, turnBehind: !away })
}

module.exports = { allItems, count, counts, find, findAny, toolTier, toolKind, toolKindsFor, harvestToolNames, canHarvest, bestToolFor, equip, freeSlots, FILLER, filler, TIERS, junk, unwanted, findDumpDirection, declutter, makeRoom, JUNK, KEEP, KEEP_TIGHT, KEEP_LATE }
