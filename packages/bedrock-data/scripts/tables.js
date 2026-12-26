'use strict'

/**
 * Hand-maintained tables used by generate.js. Each one is verified: effect and enchantment ids against a
 * live BDS 1.26.51.1 (probe/1.26.51.json; generate.js fails on a mismatch), attribute names
 * against the update_attributes packets BDS sends (a recorded fixture), entity names against Cloudburst
 * entity_identifiers.dat.
 */

/**
 * Bedrock mob effects: [Bedrock id, minecraft-data (Java-style) name, displayName, type, Bedrock command name].
 * Ids from gophertunnel mob_effect.go (1..27) and the live probe (28..37). The `name`s are the ones
 * minecraft-data uses for Java so prismarine-physics / prismarine-block / plugins find them
 * (`effectsByName.JumpBoost`, `Haste`, `MiningFatigue`, `ConduitPower`, `Levitation`, `SlowFalling`, …).
 * Java-only effects (Glowing, Luck, BadLuck, DolphinsGrace) do not exist on Bedrock; Bedrock-only:
 * FatalPoison (25).
 */
const EFFECTS = [
  [1, 'Speed', 'Speed', 'good', 'speed'],
  [2, 'Slowness', 'Slowness', 'bad', 'slowness'],
  [3, 'Haste', 'Haste', 'good', 'haste'],
  [4, 'MiningFatigue', 'Mining Fatigue', 'bad', 'mining_fatigue'],
  [5, 'Strength', 'Strength', 'good', 'strength'],
  [6, 'InstantHealth', 'Instant Health', 'good', 'instant_health'],
  [7, 'InstantDamage', 'Instant Damage', 'bad', 'instant_damage'],
  [8, 'JumpBoost', 'Jump Boost', 'good', 'jump_boost'],
  [9, 'Nausea', 'Nausea', 'bad', 'nausea'],
  [10, 'Regeneration', 'Regeneration', 'good', 'regeneration'],
  [11, 'Resistance', 'Resistance', 'good', 'resistance'],
  [12, 'FireResistance', 'Fire Resistance', 'good', 'fire_resistance'],
  [13, 'WaterBreathing', 'Water Breathing', 'good', 'water_breathing'],
  [14, 'Invisibility', 'Invisibility', 'good', 'invisibility'],
  [15, 'Blindness', 'Blindness', 'bad', 'blindness'],
  [16, 'NightVision', 'Night Vision', 'good', 'night_vision'],
  [17, 'Hunger', 'Hunger', 'bad', 'hunger'],
  [18, 'Weakness', 'Weakness', 'bad', 'weakness'],
  [19, 'Poison', 'Poison', 'bad', 'poison'],
  [20, 'Wither', 'Wither', 'bad', 'wither'],
  [21, 'HealthBoost', 'Health Boost', 'good', 'health_boost'],
  [22, 'Absorption', 'Absorption', 'good', 'absorption'],
  [23, 'Saturation', 'Saturation', 'good', 'saturation'],
  [24, 'Levitation', 'Levitation', 'bad', 'levitation'],
  [25, 'FatalPoison', 'Fatal Poison', 'bad', 'fatal_poison'],
  [26, 'ConduitPower', 'Conduit Power', 'good', 'conduit_power'],
  [27, 'SlowFalling', 'Slow Falling', 'good', 'slow_falling'],
  [28, 'BadOmen', 'Bad Omen', 'bad', 'bad_omen'],
  [29, 'HeroOfTheVillage', 'Hero of the Village', 'good', 'village_hero'],
  [30, 'Darkness', 'Darkness', 'bad', 'darkness'],
  [31, 'TrialOmen', 'Trial Omen', 'bad', 'trial_omen'],
  [32, 'WindCharged', 'Wind Charged', 'bad', 'wind_charged'],
  [33, 'Weaving', 'Weaving', 'bad', 'weaving'],
  [34, 'Oozing', 'Oozing', 'bad', 'oozing'],
  [35, 'Infested', 'Infested', 'bad', 'infested'],
  [36, 'RaidOmen', 'Raid Omen', 'bad', 'raid_omen'],
  [37, 'BreathOfTheNautilus', 'Breath of the Nautilus', 'good', 'breath_of_the_nautilus']
]

/**
 * Enchantments added after minecraft-data's bedrock 1.19.1 list (ids 0..37): [Bedrock id, name]. Ids
 * verified with the live probe; the other fields come from minecraft-data pc 26.1. Java's sweeping_edge
 * does not exist on Bedrock.
 */
const ENCHANTMENTS_ADDED = [
  [38, 'wind_burst'],
  [39, 'density'],
  [40, 'breach'],
  [41, 'lunge']
]

/**
 * Java attributes (minecraft-data pc 26.1 `name`) that BDS also sends, with the Bedrock attribute name
 * (`update_attributes`) and the default BDS 1.26.51.1 reports for the player.
 * `resource` stays the Java key: bot.entity.attributes is keyed by it (CONTRIBUTING, entity_data.js) and
 * prismarine-physics reads `attributesByName.movementSpeed.resource`.
 */
const ATTRIBUTES_JAVA = [
  { name: 'maxHealth', bedrockName: 'minecraft:health', default: 20 },
  { name: 'movementSpeed', bedrockName: 'minecraft:movement', default: 0.1 },
  { name: 'followRange', bedrockName: 'minecraft:follow_range', default: 16 },
  { name: 'knockbackResistance', bedrockName: 'minecraft:knockback_resistance', default: 0 },
  { name: 'attackDamage', bedrockName: 'minecraft:attack_damage', default: 1 },
  { name: 'maxAbsorption', bedrockName: 'minecraft:absorption', default: 0 },
  { name: 'luck', bedrockName: 'minecraft:luck', default: 0 },
  { name: 'jumpStrength', bedrockName: 'minecraft:horse.jump_strength' },
  { name: 'spawnReinforcements', bedrockName: 'minecraft:zombie.spawn_reinforcements' }
]

/** Bedrock-only attributes (no Java equivalent): `resource` = the Bedrock name. Bounds/defaults as BDS sends them. */
const FLOAT_MAX = 3.4028234663852886e+38
const ATTRIBUTES_BEDROCK_ONLY = [
  { name: 'underwaterMovement', bedrockName: 'minecraft:underwater_movement', min: 0, max: FLOAT_MAX, default: 0.02 },
  { name: 'lavaMovement', bedrockName: 'minecraft:lava_movement', min: 0, max: FLOAT_MAX, default: 0.02 },
  { name: 'frictionModifier', bedrockName: 'minecraft:friction_modifier', min: 0, max: 256, default: 1 },
  { name: 'bounciness', bedrockName: 'minecraft:bounciness', min: 0, max: 1, default: 0 },
  { name: 'airDragModifier', bedrockName: 'minecraft:air_drag_modifier', min: 0, max: 256, default: 1 },
  { name: 'playerHunger', bedrockName: 'minecraft:player.hunger', min: 0, max: 20, default: 20 },
  { name: 'playerSaturation', bedrockName: 'minecraft:player.saturation', min: 0, max: 20, default: 5 },
  { name: 'playerExhaustion', bedrockName: 'minecraft:player.exhaustion', min: 0, max: 20, default: 0 },
  { name: 'playerLevel', bedrockName: 'minecraft:player.level', min: 0, max: 24791, default: 0 },
  { name: 'playerExperience', bedrockName: 'minecraft:player.experience', min: 0, max: 1, default: 0 }
]

/** Bedrock entity identifier → minecraft-data pc name, where they differ (used only for display names/category). */
const ENTITY_JAVA_NAMES = {
  chest_boat: 'oak_chest_boat',
  boat: 'oak_boat',
  breeze_wind_charge_projectile: 'breeze_wind_charge',
  wind_charge_projectile: 'wind_charge',
  zombie_pigman: 'zombified_piglin',
  evocation_illager: 'evoker',
  evocation_fang: 'evoker_fangs',
  tropicalfish: 'tropical_fish',
  xp_orb: 'experience_orb',
  xp_bottle: 'experience_bottle',
  ender_crystal: 'end_crystal',
  eye_of_ender_signal: 'eye_of_ender',
  fireworks_rocket: 'firework_rocket',
  thrown_trident: 'trident',
  villager_v2: 'villager',
  zombie_villager_v2: 'zombie_villager',
  splash_potion: 'splash_potion',
  lingering_potion: 'lingering_potion',
  snow_golem: 'snow_golem',
  leash_knot: 'leash_knot',
  wither_skull_dangerous: 'wither_skull',
  command_block_minecart: 'command_block_minecart',
  fishing_hook: 'fishing_bobber',
  lightning_bolt: 'lightning_bolt'
}

/**
 * Bedrock identifiers that minecraft-data bedrock 1.21.80 lists more than once (Java-only variants filed under
 * the identifier they map to, and placeholder rows): identifier → displayName of the entry describing the
 * Bedrock entity itself. Giant, Trader Llama (Bedrock: trader_llama), Spectral Arrow and Illusioner are
 * Java-only or have their own Bedrock identifier.
 */
const ENTITY_DUPLICATES = {
  zombie: 'Zombie',
  llama: 'Llama',
  arrow: 'Arrow',
  evocation_illager: 'Evoker',
  armor_stand: 'Armor Stand',
  minecart: 'Minecart'
}

/** Bedrock-only entities with no minecraft-data entry: display name, type, category (size from the probe). */
const ENTITIES_MANUAL = {
  cushion: { displayName: 'Cushion', type: 'other', category: 'Immobile' },
  sulfur_cube: { displayName: 'Sulfur Cube', type: 'hostile', category: 'Hostile mobs' },
  elder_guardian_ghost: { displayName: 'Elder Guardian Ghost', type: 'other', category: 'UNKNOWN' },
  // 1.26.60: the thrown ice ball (the frostbite's ranged attack; a projectile like snowball)
  ice_ball: { displayName: 'Ice Ball', type: 'projectile', category: 'Projectiles' },
  // 1.26.70: Deep Freeze hostile ranged mob
  frostbite: { displayName: 'Frostbite', type: 'hostile', category: 'Hostile mobs' }
}

/**
 * Entity sizes [width, height] that the probe cannot measure:
 * - slime / magma_cube: random size per spawn; this is size 1 (BDS scales it: a size-4 slime probed 2.08x2.08,
 *   a size-2 magma cube 1.04x1.02).
 * - shulker: BDS reports the default actor box (0.6x1.8) in its entity data; the shell is a full block.
 */
const ENTITY_SIZES = {
  slime: [0.52, 0.52],
  magma_cube: [0.52, 0.51],
  shulker: [1, 1]
}

/**
 * Vanilla numeric biome ids missing from pmmp/BedrockData's biome_id_map.json (1.26.30): biomes added in
 * 1.26.50. BDS 1.26.51.1 lists the vanilla biomes in `biome_definition_list` in id order (every entry has
 * `biome_id` 65535, i.e. "use the vanilla id"); dappled_forest is the last entry, right after sulfur_caves
 * (194). generate.js checks the whole order against the probe (`biomeOrder`).
 */
const BIOME_IDS_ADDED = {
  dappled_forest: 195
}

/**
 * Biomes not in minecraft-data bedrock 1.20.0 (the last minecraft-data Bedrock biome list keyed by vanilla
 * ids): displayName and minecraft-data `category` (the Java-style categories 1.20.0 uses: cherry grove and
 * pale garden as `forest` like Java's cherry_grove and Bedrock's roofed_forest, the cave biomes as
 * `underground` like lush_caves / dripstone_caves). Display names are checked against minecraft-data pc 26.1
 * where Java has the biome.
 */
const BIOMES_ADDED = {
  cherry_grove: { displayName: 'Cherry Grove', category: 'forest' },
  pale_garden: { displayName: 'Pale Garden', category: 'forest' },
  sulfur_caves: { displayName: 'Sulfur Caves', category: 'underground' },
  dappled_forest: { displayName: 'Dappled Forest', category: 'forest' }
}

/**
 * Block fields corrected after minecraft-data PR #1335 (field → value, with the reason):
 * - air: PR #1335 (and BDS's own dump, Cloudburst `hardness` -1) give hardness -1 (unbreakable); raw minecraft-data
 *   bedrock and Java have 0. mineflayer relies on 0: `bot.digTime(air)` is 0 and `bot.dig(air)` resolves at once;
 *   with -1 digTime is Infinity and dig throws. Nothing on Bedrock digs air either way.
 */
const BLOCK_FIXES = {
  air: { hardness: 0 }
}

/** a copy of `table` without the given keys (a version that lacks entries of a base table) */
function without (table, ...names) {
  for (const name of names) if (!(name in table)) throw new Error(`tables: no ${name} to leave out`)
  return Object.fromEntries(Object.entries(table).filter(([name]) => !names.includes(name)))
}

const BASE = { BLOCK_FIXES, BIOME_IDS_ADDED, BIOMES_ADDED, EFFECTS, ENTITY_SIZES, ENCHANTMENTS_ADDED, ATTRIBUTES_JAVA, ATTRIBUTES_BEDROCK_ONLY, ENTITY_JAVA_NAMES, ENTITY_DUPLICATES, ENTITIES_MANUAL }

/**
 * Per data version: the tables above are those of 1.26.51 and the base of every version; a version whose
 * sources or BDS differ replaces whole tables here (`'<version>': { EFFECTS: [...] }`, each with a comment on
 * what the server or the sources showed).
 */
const VERSION_TABLES = {
  // BDS 1.26.44.3 (probe/1.26.40.json): its biome_definition_list ends at sulfur_caves; dappled_forest came with 26.50
  '1.26.40': {
    BIOME_IDS_ADDED: without(BIOME_IDS_ADDED, 'dappled_forest'),
    BIOMES_ADDED: without(BIOMES_ADDED, 'dappled_forest')
  },
  // BDS 1.26.45.1 (probe/1.26.45.json): the same, its biome_definition_list ends at sulfur_caves
  '1.26.45': {
    BIOME_IDS_ADDED: without(BIOME_IDS_ADDED, 'dappled_forest'),
    BIOMES_ADDED: without(BIOMES_ADDED, 'dappled_forest')
  },
  // BDS 1.26.70 (Deep Freeze): adds ice_caves (196) after dappled_forest (195)
  '1.26.70': {
    BIOME_IDS_ADDED: { ...BIOME_IDS_ADDED, ice_caves: 196 },
    BIOMES_ADDED: { ...BIOMES_ADDED, ice_caves: { displayName: 'Ice Caves', category: 'underground' } }
  }
}

/** The tables of one data version (generate.js). */
function forVersion (version) {
  const own = VERSION_TABLES[version] ?? {}
  for (const name of Object.keys(own)) if (!(name in BASE)) throw new Error(`tables ${version}: unknown table ${name}`)
  return { ...BASE, ...own }
}

module.exports = { ...BASE, VERSION_TABLES, forVersion }
