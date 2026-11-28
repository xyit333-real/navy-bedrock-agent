'use strict'
const common = require('./skills/common')
const lighting = require('./skills/lighting')
const navigation = require('./skills/navigation')
const containers = require('./skills/containers')
const farming = require('./skills/farming')
const supplies = require('./skills/supplies')
const mining = require('./skills/mining')
const toolDefs = require('./skills/tool_definitions')

module.exports = {
  TOOL_DEFINITIONS: toolDefs.TOOL_DEFINITIONS,
  CONTINUOUS_TOOLS: toolDefs.CONTINUOUS_TOOLS,
  LOG_ITEMS: common.LOG_ITEMS,
  isLogItemName: common.isLogItemName,
  TOOL_TIER_ORDER: common.TOOL_TIER_ORDER,
  SCAFFOLD_BLOCKS: common.SCAFFOLD_BLOCKS,
  CONTAINER_BLOCKS: common.CONTAINER_BLOCKS,
  SURPLUS_KEEP_RE: common.SURPLUS_KEEP_RE,
  MINED_VALUABLE_ITEMS: common.MINED_VALUABLE_ITEMS,
  MINED_STONE_ITEMS: common.MINED_STONE_ITEMS,
  sleep: common.sleep,
  hasCarriedBed: common.hasCarriedBed,
  BREED_FOODS: farming.BREED_FOODS,
  findPlayer: common.findPlayer,
  carriedEdibleFoodPoints: common.carriedEdibleFoodPoints,
  findThreatNearEscort: navigation.findThreatNearEscort,
  claimNearbyBed: navigation.claimNearbyBed,
  runAgentSkill: common.runAgentSkill,
  createWalkMovements: common.createWalkMovements,
  walkToPosition: navigation.walkToPosition,
  walkUpToSurfaceViaWaypoints: navigation.walkUpToSurfaceViaWaypoints,
  surfaceIfNeededFor: navigation.surfaceIfNeededFor,
  followPlayer: navigation.followPlayer,
  guardArea: navigation.guardArea,
  goToPlayer: navigation.goToPlayer,
  dropItems: containers.dropItems,
  farmCrops: farming.farmCrops,
  compostItems: farming.compostItems,
  containerAction: containers.containerAction,
  isBoatEntity: navigation.isBoatEntity,
  boatAction: navigation.boatAction,
  hasNearbyLight: lighting.hasNearbyLight,
  underOpenSkyIgnoringTrees: lighting.underOpenSkyIgnoringTrees,
  isVeryDark: lighting.isVeryDark,
  maybeAutoPlaceTorch: lighting.maybeAutoPlaceTorch,
  placeTorches: lighting.placeTorches,
  countSupplyItems: supplies.countSupplyItems,
  getMissingSupplies: supplies.getMissingSupplies,
  ensureTaskSupplies: supplies.ensureTaskSupplies,
  pullMaterialsForObtain: supplies.pullMaterialsForObtain,
  terraformArea: mining.terraformArea,
  tendAnimals: farming.tendAnimals,
  tidyInventory: containers.tidyInventory,
  ORE_STRIP_SPECS: mining.ORE_STRIP_SPECS,
  ALL_ORE_BLOCKS: mining.ALL_ORE_BLOCKS,
  resolveOreStripSpec: mining.resolveOreStripSpec,
  maintainStripMineKit: mining.maintainStripMineKit,
  stripMine: mining.stripMine,
  normalizeSpawnerMobType: mining.normalizeSpawnerMobType,
  readSpawnerMobType: mining.readSpawnerMobType,
  scanNearbySpawners: mining.scanNearbySpawners,
  findSpawner: mining.findSpawner,
  isMatureCrop: farming.isMatureCrop
}
