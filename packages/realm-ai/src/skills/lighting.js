'use strict'
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const stations = require('@bedboo/agent/src/stations')
const { isNight } = require('@bedboo/agent/src/skills/rest')
const { sleep, createWalkMovements, clampInt } = require('./common')

const LIGHT_SOURCE_BLOCKS = [
  'torch', 'soul_torch', 'copper_torch', 'redstone_torch', 'lantern', 'soul_lantern', 'copper_lantern', 'glowstone',
  'sea_lantern', 'shroomlight', 'jack_o_lantern', 'lit_pumpkin', 'campfire', 'soul_campfire',
  'lava', 'flowing_lava', 'lit_furnace', 'lit_smoker', 'lit_blast_furnace', 'end_rod',
  'beacon', 'ochre_froglight', 'verdant_froglight', 'pearlescent_froglight', 'copper_bulb', 'magma'
]
const LIGHT_SOURCE_SET = new Set(LIGHT_SOURCE_BLOCKS)
const _autoTorchState = new WeakMap()

/**
 * Check whether a light-emitting block exists within `radius` of `origin`.
 */
function hasNearbyLight (bot, origin = bot?.entity?.position?.floored?.(), radius = 8) {
  if (!bot || !origin) return false
  if (typeof bot.findBlocks === 'function') {
    const ids = LIGHT_SOURCE_BLOCKS.map(n => bot.registry?.blocksByName?.[n]?.id).filter(Boolean)
    if (ids.length) {
      const found = bot.findBlocks({ matching: ids, point: origin, maxDistance: radius, count: 1 })
      return Boolean(found && found.length > 0)
    }
  }
  if (typeof bot.blockAt !== 'function') return false
  const rXZ = Math.min(Math.max(1, Math.floor(radius)), 8)
  for (let dx = -rXZ; dx <= rXZ; dx++) {
    for (let dy = -3; dy <= 4; dy++) {
      for (let dz = -rXZ; dz <= rXZ; dz++) {
        const b = bot.blockAt(origin.offset(dx, dy, dz))
        if (b && LIGHT_SOURCE_SET.has(b.name)) return true
      }
    }
  }
  return false
}

const TREE_BLOCK_RE = /(?:leaves|_log$|_stem$|mangrove_roots|bamboo)/

function underOpenSkyIgnoringTrees (bot, floored = null) {
  if (typeof bot?.blockAt !== 'function') return true
  if (!floored) {
    const p = bot?.entity?.position
    if (!p) return true
    floored = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  }
  const roof = (b) => world.isSolid(b) && !TREE_BLOCK_RE.test(b.name)
  const checkCol = (x, z) => {
    for (let y = floored.y; y <= 319; y++) {
      const b = bot.blockAt(new Vec3(x, y, z))
      if (!b) break
      if (roof(b)) return false
    }
    return true
  }
  if (checkCol(floored.x, floored.z)) return true
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => checkCol(floored.x + dx, floored.z + dz))
}

/**
 * Determine whether the bot is currently in an unlit dark underground/enclosed area (or unlit surface at night if requested).
 */
function isVeryDark (bot, { lightRadius = 8, includeNightSurface = false } = {}) {
  const pos = bot?.entity?.position
  if (!pos) return false
  const floored = pos.floored ? pos.floored() : new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  let openSky = true
  if (typeof bot.blockAt === 'function') {
    try { openSky = underOpenSkyIgnoringTrees(bot, floored) } catch { openSky = true }
  }
  if (openSky) {
    if (!includeNightSurface || !isNight(bot)) return false
    return !hasNearbyLight(bot, floored, Math.max(lightRadius, 10))
  }
  return !hasNearbyLight(bot, floored, lightRadius)
}

function isTorchSupportBlock (bot, block) {
  if (!block || !world.isSolid(block) || world.isLiquid(block)) return false
  if (/(?:slab|stairs|fence|wall|door|gate|glass|leaves|chest|barrel|bed|carpet|torch|lantern|farmland|grass_path|dirt_path|copper_grate|rail|button|pressure_plate|snow|ice|water|lava|cactus|scaffolding|composter|anvil|enchanting_table|crafting_table|furnace|smoker|blast_furnace|hopper|dispenser|dropper|spawner)$/.test(block.name)) {
    return false
  }
  try {
    if (stations.isInteractive(bot, block)) return false
  } catch {}
  return true
}

function findTorchSpotNear (bot, origin) {
  if (!origin || typeof bot.blockAt !== 'function') return null
  const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [0, 0], [1, 1], [-1, 1], [1, -1], [-1, -1]]
  for (const dy of [0, -1, 1]) {
    for (const [dx, dz] of offsets) {
      const p = origin.offset(dx, dy, dz)
      if (p.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position) > 3.5) continue
      const at = bot.blockAt(p)
      if (!at || (at.name !== 'air' && at.name !== 'cave_air')) continue
      const below = bot.blockAt(p.offset(0, -1, 0))
      if (!isTorchSupportBlock(bot, below)) continue
      return { pos: p, floor: below }
    }
  }
  return null
}

/**
 * Automatically place a torch if the bot is in a very dark area and carrying torches.
 */
async function maybeAutoPlaceTorch (agent, { signal, lightRadius = 8, includeNightSurface = false, force = false } = {}) {
  const bot = agent?.bot
  if (signal?.aborted || !bot?.entity || bot.health <= 0 || bot.vehicle || bot.targetDigBlock || agent?.safety?.busy) {
    return { ok: false, placed: false, reason: 'busy_or_unavailable' }
  }
  if (typeof bot.placeBlock !== 'function') return { ok: false, placed: false, reason: 'no_place_api' }

  const now = Date.now()
  const pos = bot.entity.position
  const feet = pos.floored ? pos.floored() : new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  const st = _autoTorchState.get(bot) || { lastPlacedAt: 0, lastPos: null }
  if (!force && now - st.lastPlacedAt < 2500) return { ok: false, placed: false, reason: 'cooldown' }
  if (!force && st.lastPos && st.lastPos.distanceTo(feet) < 6) return { ok: false, placed: false, reason: 'too_close' }

  const torchItem = inventory.find(bot, 'torch') || inventory.find(bot, 'soul_torch') || inventory.find(bot, 'copper_torch')
  if (!torchItem) return { ok: false, placed: false, reason: 'no_torches' }

  if (!isVeryDark(bot, { lightRadius, includeNightSurface })) {
    return { ok: true, placed: false, reason: 'already_lit' }
  }

  const spot = findTorchSpotNear(bot, feet)
  if (!spot) return { ok: false, placed: false, reason: 'no_spot' }

  await bot.equip(torchItem, 'hand')
  await bot.placeBlock(spot.floor, new Vec3(0, 1, 0))
  _autoTorchState.set(bot, { lastPlacedAt: Date.now(), lastPos: spot.pos.clone() })
  agent.event?.('log', { msg: `auto-light: placed ${torchItem.name} at (${spot.pos.x}, ${spot.pos.y}, ${spot.pos.z})` })
  return { ok: true, placed: true, item: torchItem.name, at: { x: spot.pos.x, y: spot.pos.y, z: spot.pos.z } }
}

/**
 * Explicitly light up a cave, tunnel, or base area by placing torches at regular spacing.
 */
async function placeTorches (agent, { count = 6, spacing = 7, radius = 18, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const targetCount = clampInt(count, 1, 24, 6)
  const sp = clampInt(spacing, 4, 12, 7)
  const rad = clampInt(radius, 4, 24, 18)

  const getTorch = () => inventory.find(bot, 'torch') || inventory.find(bot, 'soul_torch') || inventory.find(bot, 'copper_torch')
  if (!getTorch()) {
    return { ok: false, error: 'No torches in inventory. Craft torches first with obtain_item.' }
  }

  const origin = bot.entity.position.floored()
  const walkMoves = createWalkMovements(bot)
  let placed = 0

  const firstItem = getTorch()
  if (firstItem && isVeryDark(bot, { lightRadius: sp, includeNightSurface: true })) {
    const spot = findTorchSpotNear(bot, origin)
    if (spot) {
      await bot.equip(firstItem, 'hand').catch(() => {})
      await bot.placeBlock(spot.floor, new Vec3(0, 1, 0)).then(() => { placed++ }).catch(() => {})
    }
  }

  const grid = []
  for (let gx = -rad; gx <= rad; gx += sp) {
    for (let gz = -rad; gz <= rad; gz += sp) {
      const dist = Math.hypot(gx, gz)
      if (dist < sp * 0.6 || dist > rad) continue
      grid.push({ pos: origin.offset(gx, 0, gz), dist })
    }
  }
  grid.sort((a, b) => a.dist - b.dist)

  for (const cell of grid) {
    if (signal?.aborted || placed >= targetCount) break
    const torchItem = getTorch()
    if (!torchItem) break
    if (agent.safety?.busy) {
      await agent.safety.idle(signal).catch(() => {})
    }
    if (hasNearbyLight(bot, cell.pos, sp)) continue
    try {
      await navigate.goto(bot, new goals.GoalNearXZ(cell.pos.x, cell.pos.z, 2), {
        signal,
        movements: walkMoves,
        timeout: 12000,
        attempts: 0,
        legs: false,
        escape: false,
        allowUnstick: false
      })
    } catch (err) {
      if (signal?.aborted) break
      continue
    }
    const feet = bot.entity.position.floored()
    if (hasNearbyLight(bot, feet, Math.max(4, sp - 1))) continue
    const spot = findTorchSpotNear(bot, feet)
    if (!spot) continue
    try {
      await bot.equip(torchItem, 'hand')
      await bot.placeBlock(spot.floor, new Vec3(0, 1, 0))
      placed++
      await sleep(150, signal)
    } catch {}
  }

  const remainingTorches = inventory.count(bot, 'torch') + inventory.count(bot, 'soul_torch') + inventory.count(bot, 'copper_torch')
  return {
    ok: placed > 0,
    placed,
    remainingTorches,
    ...(placed === 0 ? { error: 'Area is already lit or no valid torch spots found.' } : {})
  }
}

module.exports = {
  LIGHT_SOURCE_BLOCKS,
  hasNearbyLight,
  underOpenSkyIgnoringTrees,
  isVeryDark,
  isTorchSupportBlock,
  findTorchSpotNear,
  maybeAutoPlaceTorch,
  placeTorches
}
