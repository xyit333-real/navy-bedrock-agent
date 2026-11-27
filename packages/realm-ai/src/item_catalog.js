'use strict'

const CATEGORIES = {
  tools: {
    id: 'tools',
    label: 'Tools & Gear',
    aliases: ['tool', 'tools', 'gear', 'armor', 'armour', 'weapon', 'weapons', 'combat', 'equipment', 'picks', 'pickaxes', 'swords']
  },
  ores: {
    id: 'ores',
    label: 'Ores & Gems',
    aliases: ['ore', 'ores', 'raw', 'raw ore', 'raw ores', 'ingot', 'ingots', 'metal', 'metals', 'gem', 'gems', 'mineral', 'minerals', 'valuables', 'mining', 'fuel']
  },
  redstone: {
    id: 'redstone',
    label: 'Redstone',
    aliases: ['redstone', 'tech', 'mech', 'mechanics', 'rails', 'rail', 'minecart', 'automation', 'circuits']
  },
  potions: {
    id: 'potions',
    label: 'Potions & Magic',
    aliases: ['potion', 'potions', 'brewing', 'brew', 'magic', 'enchant', 'enchanting', 'books', 'book', 'xp']
  },
  food: {
    id: 'food',
    label: 'Food & Crops',
    aliases: ['food', 'foods', 'crop', 'crops', 'farm', 'farming', 'seeds', 'seed', 'plants', 'plant', 'meat', 'produce', 'kitchen']
  },
  mobs: {
    id: 'mobs',
    label: 'Mob Drops',
    aliases: ['mob', 'mobs', 'drops', 'monster', 'loot', 'bones']
  },
  wood: {
    id: 'wood',
    label: 'Wood & Logs',
    aliases: ['wood', 'woods', 'log', 'logs', 'plank', 'planks', 'timber', 'lumber', 'tree', 'trees', 'bamboo']
  },
  nether_end: {
    id: 'nether_end',
    label: 'Nether & End',
    aliases: ['nether', 'end', 'the end', 'sculk', 'chorus']
  },
  decor: {
    id: 'decor',
    label: 'Decor & Dyes',
    aliases: ['decor', 'decoration', 'dye', 'dyes', 'wool', 'color', 'colors', 'colour', 'flowers', 'flower', 'lights', 'lighting', 'furniture', 'banners', 'carpet']
  },
  stone: {
    id: 'stone',
    label: 'Stone & Earth',
    aliases: ['stone', 'stones', 'cobble', 'cobblestone', 'dirt', 'earth', 'masonry', 'brick', 'bricks', 'terracotta', 'concrete', 'deepslate', 'sand', 'gravel']
  },
  misc: {
    id: 'misc',
    label: 'Misc',
    aliases: ['misc', 'miscellaneous', 'other', 'overflow', 'unsorted', 'random', 'stuff', 'junk', 'general']
  }
}

const BROAD_GROUPS = {
  blocks: {
    id: 'blocks',
    label: 'Blocks',
    categories: ['stone', 'wood', 'nether_end', 'decor'],
    aliases: ['blocks', 'block', 'building blocks', 'building', 'construction']
  },
  items: {
    id: 'items',
    label: 'Items',
    categories: ['ores', 'tools', 'food', 'redstone', 'mobs', 'potions', 'misc'],
    aliases: ['items', 'item', 'non-blocks', 'non blocks', 'materials', 'resources']
  }
}

const CATEGORY_ORDER = [
  'tools', 'potions', 'redstone', 'ores', 'food',
  'mobs', 'nether_end', 'wood', 'decor', 'stone', 'misc'
]

const DUMP_ALIASES = [
  'dump', 'inbox', 'drop off', 'dropoff', 'sort me',
  'to sort', 'input', 'incoming', 'deposit', 'unsorted dump'
]
const DUMP_EXACT_ONLY_ALIASES = new Set(['input', 'deposit'])
const DUMP_SUBSTRING_REGEXES = DUMP_ALIASES
  .filter(a => !DUMP_EXACT_ONLY_ALIASES.has(a))
  .map(a => new RegExp(`\\b${a.replace(/\s+/g, '\\s+')}\\b`, 'i'))

const EARTH_DIRT_EXACT = new Set([
  'dirt', 'coarse_dirt', 'rooted_dirt', 'dirt_with_roots', 'podzol', 'mycelium',
  'grass_block', 'grass_path', 'dirt_path', 'farmland', 'mud',
  'packed_mud', 'muddy_mangrove_roots', 'sand', 'red_sand', 'gravel',
  'suspicious_sand', 'suspicious_gravel', 'clay', 'clay_ball',
  'moss_block', 'moss_carpet', 'snow', 'snow_layer', 'snow_block'
])

const SPECIAL_SIGN_RULES = {
  stairs_slabs: {
    id: 'stairs_slabs',
    category: 'stone',
    label: 'Stairs & Slabs',
    aliases: [
      'stairs', 'stair', 'slabs', 'slab', 'stairs and slabs', 'stairs & slabs',
      'slabs and stairs', 'slabs & stairs', 'stairs/slabs', 'slabs/stairs',
      'walls and stairs', 'stairs and walls', 'walls & stairs', 'stairs & walls',
      'slabs and walls', 'slabs & walls'
    ],
    wordSet: new Set(['stair', 'stairs', 'slab', 'slabs', 'wall', 'walls', 'step', 'steps']),
    match: (name) => /(?:_stairs|_slab|_double_slab|_wall)$/.test(name)
  },
  earth_dirt: {
    id: 'earth_dirt',
    category: 'stone',
    label: 'Dirt & Earth',
    aliases: [
      'dirt', 'earth', 'soil', 'sand', 'gravel', 'clay', 'mud',
      'dirt and earth', 'dirt & earth', 'earth and dirt', 'earth & dirt',
      'dirt and sand', 'dirt & sand', 'dirt and gravel', 'dirt & gravel',
      'sand and gravel', 'sand & gravel', 'gravel and sand', 'gravel & sand'
    ],
    wordSet: new Set(['dirt', 'earth', 'soil', 'sand', 'gravel', 'clay', 'mud', 'moss']),
    match: (name) => EARTH_DIRT_EXACT.has(name)
  }
}

const TOOLS_EXACT = new Set([
  'mace', 'trident', 'bow', 'crossbow', 'arrow', 'spectral_arrow', 'tipped_arrow',
  'shield', 'elytra', 'wolf_armor', 'shears', 'flint_and_steel', 'fishing_rod',
  'carrot_on_a_stick', 'warped_fungus_on_a_stick', 'brush', 'spyglass', 'compass',
  'recovery_compass', 'clock', 'bucket', 'water_bucket', 'lava_bucket',
  'powder_snow_bucket', 'saddle', 'lead', 'name_tag', 'totem_of_undying',
  'firework_rocket', 'wind_charge', 'goat_horn', 'furnace', 'blast_furnace',
  'smoker', 'stonecutter', 'stonecutter_block', 'smithing_table', 'crafting_table', 'loom',
  'cartography_table', 'fletching_table', 'bundle'
])

const POTIONS_EXACT = new Set([
  'potion', 'splash_potion', 'lingering_potion', 'glass_bottle', 'brewing_stand',
  'cauldron', 'nether_wart', 'fermented_spider_eye', 'glowstone_dust',
  'dragon_breath', 'enchanted_book', 'book', 'writable_book', 'written_book',
  'paper', 'enchanting_table', 'anvil', 'chipped_anvil', 'damaged_anvil',
  'grindstone', 'ominous_bottle', 'ender_eye', 'end_crystal', 'beacon',
  'conduit', 'experience_bottle'
])

const REDSTONE_EXACT = new Set([
  'redstone', 'redstone_block', 'redstone_torch', 'redstone_lamp', 'repeater',
  'comparator', 'piston', 'sticky_piston', 'observer', 'hopper', 'dropper',
  'dispenser', 'crafter', 'lever', 'tripwire_hook', 'target', 'daylight_detector',
  'sculk_sensor', 'calibrated_sculk_sensor', 'lightning_rod', 'tnt', 'rail',
  'minecart', 'slime_block', 'honey_block', 'iron_door', 'iron_trapdoor',
  'stone_button', 'stone_pressure_plate', 'polished_blackstone_button',
  'polished_blackstone_pressure_plate'
])

const ORES_EXACT = new Set([
  'coal', 'charcoal', 'diamond', 'emerald', 'lapis_lazuli', 'amethyst_shard',
  'quartz', 'netherite_scrap', 'ancient_debris', 'flint', 'echo_shard',
  'heavy_core', 'resin_clump', 'resin_brick', 'iron_block', 'gold_block',
  'diamond_block', 'emerald_block', 'coal_block', 'lapis_block', 'netherite_block',
  'raw_iron_block', 'raw_gold_block', 'raw_copper_block', 'copper_block',
  'amethyst_block', 'budding_amethyst'
])

const FOOD_EXACT = new Set([
  'beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon',
  'tropical_fish', 'pufferfish', 'bread', 'apple', 'golden_apple',
  'enchanted_golden_apple', 'melon_slice', 'melon', 'glistering_melon_slice',
  'pumpkin', 'carved_pumpkin', 'pumpkin_pie', 'cake', 'cookie', 'baked_potato',
  'potato', 'poisonous_potato', 'carrot', 'golden_carrot', 'beetroot',
  'beetroot_soup', 'mushroom_stew', 'rabbit_stew', 'suspicious_stew',
  'dried_kelp', 'dried_kelp_block', 'kelp', 'sweet_berries', 'glow_berries',
  'chorus_fruit', 'honey_bottle', 'milk_bucket', 'wheat', 'hay_block',
  'cocoa_beans', 'sugar', 'sugar_cane', 'egg', 'brown_egg', 'blue_egg',
  'bone_meal', 'brown_mushroom', 'red_mushroom', 'cactus', 'vine', 'lily_pad',
  'seagrass', 'sea_pickle', 'leaf_litter', 'short_grass', 'tall_grass', 'fern',
  'dead_bush', 'azalea', 'flowering_azalea', 'glow_lichen', 'hanging_roots',
  'composter', 'pitcher_pod'
])

const MOBS_EXACT = new Set([
  'rotten_flesh', 'bone', 'bone_block', 'string', 'spider_eye', 'gunpowder',
  'ender_pearl', 'slime_ball', 'leather', 'rabbit_hide', 'rabbit_foot',
  'feather', 'ink_sac', 'glow_ink_sac', 'phantom_membrane', 'scute',
  'turtle_scute', 'armadillo_scute', 'honeycomb', 'honeycomb_block',
  'breeze_rod', 'blaze_rod', 'blaze_powder', 'ghast_tear', 'magma_cream',
  'shulker_shell', 'nether_star', 'prismarine_shard', 'prismarine_crystals',
  'nautilus_shell', 'heart_of_the_sea', 'trial_key', 'ominous_trial_key'
])

const NETHER_END_EXACT = new Set([
  'netherrack', 'nether_bricks', 'red_nether_bricks', 'soul_sand', 'soul_soil',
  'soul_torch', 'soul_lantern', 'soul_campfire', 'glowstone', 'shroomlight',
  'magma', 'nether_wart_block', 'warped_wart_block', 'end_stone',
  'end_stone_bricks', 'end_rod', 'chorus_flower', 'popped_chorus_fruit',
  'respawn_anchor', 'lodestone', 'sculk', 'obsidian', 'crying_obsidian'
])

const WOOD_EXACT = new Set([
  'stick', 'bamboo', 'ladder', 'bowl', 'chest', 'trapped_chest', 'barrel',
  'bookshelf', 'chiseled_bookshelf', 'lectern', 'jukebox', 'note_block',
  'beehive', 'scaffolding', 'fence', 'fence_gate', 'wooden_door', 'trapdoor', 'boat'
])

const DECOR_EXACT = new Set([
  'bed', 'banner', 'candle', 'decorated_pot', 'flower_pot', 'painting', 'frame',
  'glow_frame', 'armor_stand', 'torch', 'copper_torch', 'lantern', 'copper_lantern',
  'campfire', 'sea_lantern', 'jack_o_lantern', 'chain', 'copper_chain',
  'iron_bars', 'copper_bars', 'copper_golem_statue', 'bell', 'dandelion', 'poppy',
  'blue_orchid', 'allium', 'azure_bluet', 'oxeye_daisy', 'cornflower',
  'lily_of_the_valley', 'wither_rose', 'torchflower', 'pitcher_plant',
  'sunflower', 'lilac', 'rose_bush', 'peony', 'pink_petals', 'wildflowers'
])

const STONE_EXACT = new Set([
  'stone', 'cobblestone', 'mossy_cobblestone', 'smooth_stone', 'deepslate',
  'cobbled_deepslate', 'deepslate_tiles', 'granite', 'diorite', 'andesite', 'tuff', 'calcite',
  'dripstone_block', 'pointed_dripstone', 'dirt', 'coarse_dirt', 'rooted_dirt', 'dirt_with_roots',
  'grass_block', 'podzol', 'mycelium', 'mud', 'packed_mud', 'clay', 'clay_ball',
  'hardened_clay', 'brick', 'brick_block', 'stonebrick', 'quartz_block', 'prismarine',
  'sand', 'red_sand', 'gravel', 'sandstone', 'red_sandstone', 'glass',
  'glass_pane', 'ice', 'packed_ice', 'blue_ice', 'snow', 'snow_layer', 'snow_block',
  'moss_block', 'moss_carpet'
])

/**
 * Classify a Bedrock item ID into one of the 11 canonical storage categories.
 */
function classifyItem (itemName, customOverrides = {}) {
  const name = String(itemName || '').toLowerCase().replace(/^minecraft:/, '').trim()
  if (!name) return 'misc'
  if (customOverrides && CATEGORIES[customOverrides[name]]) return customOverrides[name]

  if (TOOLS_EXACT.has(name) || /_(pickaxe|axe|shovel|hoe|sword|spear|helmet|chestplate|leggings|boots|horse_armor|nautilus_armor|bundle|harness)$/.test(name)) {
    return 'tools'
  }
  if (POTIONS_EXACT.has(name) || /_smithing_template$/.test(name)) {
    return 'potions'
  }
  if (REDSTONE_EXACT.has(name) || /_rail$/.test(name) || /_minecart$/.test(name) || /copper_bulb$/.test(name) || /weighted_pressure_plate$/.test(name)) {
    return 'redstone'
  }
  if (ORES_EXACT.has(name) || /_ore$/.test(name) || /^raw_(iron|gold|copper)/.test(name) || /_(ingot|nugget)$/.test(name)) {
    return 'ores'
  }
  if (FOOD_EXACT.has(name) || /^cooked_/.test(name) || /_seeds$/.test(name)) {
    return 'food'
  }
  if (MOBS_EXACT.has(name) || /(?:_head|_skull)$/.test(name)) {
    return 'mobs'
  }
  if (NETHER_END_EXACT.has(name) || /^(?:crimson|warped|purpur|sculk)_/.test(name) || /shulker_box$/.test(name) || /blackstone/.test(name) || /basalt/.test(name)) {
    return 'nether_end'
  }
  if (WOOD_EXACT.has(name) || /_(log|wood|planks|stem|hyphae|sapling|leaves|boat|raft|sign|hanging_sign)$/.test(name) || /^(?:oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|poplar|bamboo|wooden)_/.test(name)) {
    return 'wood'
  }
  if (DECOR_EXACT.has(name) || /_(dye|wool|carpet|bed|banner|candle|pottery_sherd|coral|coral_block|coral_fan|tulip)$/.test(name) || /froglight$/.test(name) || /^music_disc_/.test(name) || /^disc_fragment_/.test(name) || /banner_pattern/.test(name) || /stained_glass/.test(name)) {
    return 'decor'
  }
  if (STONE_EXACT.has(name) || /(?:_bricks?|_deepslate|_stone|_granite|_diorite|_andesite|_tuff|_sandstone|_terracotta|_concrete|_concrete_powder|_prismarine|_wall|_slab|_stairs|copper_grate|cut_copper|chiseled_copper|copper_door|copper_trapdoor|copper_chest)$/.test(name)) {
    return 'stone'
  }
  return 'misc'
}

/**
 * Parse a sign's text into a chest role rule: dump, category, or item-specific.
 */
function parseSignLabel (rawText) {
  const displayText = String(rawText || '')
    .replace(/\u00a7./g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!displayText) return null

  const clean = displayText.toLowerCase().replace(/[^a-z0-9_\s&/-]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return null
  const stripped = clean.replace(/\s+chests?$/i, '').trim() || clean

  if (DUMP_EXACT_ONLY_ALIASES.has(clean) || DUMP_EXACT_ONLY_ALIASES.has(stripped) || DUMP_SUBSTRING_REGEXES.some(re => re.test(stripped))) {
    return { role: 'dump', label: displayText }
  }

  for (const grp of Object.values(BROAD_GROUPS)) {
    const terms = [grp.id, grp.label.toLowerCase(), ...grp.aliases]
    if (terms.some(term => clean === term || stripped === term)) {
      return { role: 'group', group: grp.id, categories: [...grp.categories], label: displayText }
    }
  }

  const rawWords = stripped.split(/[\s&/-]+/).filter(w => w && !['and', 'or', 'the', 'all', 'box', 'bin', 'supplies', 'items', 'stuff'].includes(w))

  for (const rule of Object.values(SPECIAL_SIGN_RULES)) {
    if (rule.aliases.some(term => clean === term || stripped === term)) {
      return { role: 'pattern', patternId: rule.id, category: rule.category, label: displayText }
    }
    if (rawWords.length >= 2 && rawWords.every(w => rule.wordSet.has(w))) {
      return { role: 'pattern', patternId: rule.id, category: rule.category, label: displayText }
    }
  }

  for (const catId of CATEGORY_ORDER) {
    const cat = CATEGORIES[catId]
    const terms = [cat.id, cat.label.toLowerCase(), ...cat.aliases]
    for (const term of terms) {
      if (clean === term || stripped === term) {
        return { role: 'category', category: cat.id, label: displayText }
      }
    }
  }

  // Word-level match for multi-word category labels like "ores & gems", "food & crops", or "tools and armor"
  if (rawWords.length >= 2) {
    for (const catId of CATEGORY_ORDER) {
      const cat = CATEGORIES[catId]
      const singleTerms = new Set([cat.id, ...cat.aliases].filter(t => !t.includes(' ')))
      if (rawWords.every(w => singleTerms.has(w))) {
        return { role: 'category', category: cat.id, label: displayText }
      }
    }
  }

  // Item-specific sign (e.g. "Cobblestone", "Oak Logs", "Iron Ingots")
  const base = stripped.replace(/\s+/g, '_')
  const tokenSet = new Set([base])
  if (base.endsWith('ies') && base.length > 4) {
    tokenSet.add(`${base.slice(0, -3)}y`)
  } else if (/(?:ch|sh|x|s|o)es$/.test(base) && base.length > 4) {
    tokenSet.add(base.slice(0, -2))
  } else if (base.endsWith('s') && base.length > 3 && !base.endsWith('ss') && !base.endsWith('leaves')) {
    tokenSet.add(base.slice(0, -1))
  }
  const itemTokens = [...tokenSet]
  const category = classifyItem(itemTokens[itemTokens.length - 1] || base)
  return {
    role: 'item',
    itemTokens,
    category,
    label: displayText
  }
}

/**
 * Determine whether `itemName` matches a chest's assigned rule.
 */
function itemMatchesChestRule (itemName, chestRule, customOverrides = {}) {
  const name = String(itemName || '').toLowerCase().replace(/^minecraft:/, '').trim()
  if (!name || !chestRule) return false
  if (chestRule.role === 'item' && Array.isArray(chestRule.itemTokens)) {
    return chestRule.itemTokens.some(tok => name === tok || name.endsWith(`_${tok}`) || name.startsWith(`${tok}_`))
  }
  if (chestRule.role === 'pattern' && chestRule.patternId) {
    const rule = SPECIAL_SIGN_RULES[chestRule.patternId]
    return rule ? Boolean(rule.match(name)) : false
  }
  if (chestRule.role === 'category') {
    return classifyItem(name, customOverrides) === chestRule.category
  }
  if (chestRule.role === 'group' && Array.isArray(chestRule.categories)) {
    return chestRule.categories.includes(classifyItem(name, customOverrides))
  }
  if (chestRule.role === 'overflow') {
    return classifyItem(name, customOverrides) === 'misc'
  }
  return false
}

function formatCategoryLabel (category) {
  return CATEGORIES[category]?.label || 'Misc'
}

module.exports = {
  CATEGORIES,
  BROAD_GROUPS,
  CATEGORY_ORDER,
  DUMP_ALIASES,
  SPECIAL_SIGN_RULES,
  classifyItem,
  parseSignLabel,
  itemMatchesChestRule,
  formatCategoryLabel
}
