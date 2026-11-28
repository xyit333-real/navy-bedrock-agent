'use strict'
const inventory = require('@bedboo/agent/src/inventory')
const { isNight } = require('@bedboo/agent/src/skills/rest')
const survive = require('@bedboo/agent/src/skills/survive')
const { classifyPhobia, isPrime } = require('./quirks')
const { isVeryDark } = require('./skills/lighting')
const { SORTABLE_CONTAINERS } = require('./storage')

const STATION_BLOCKS = ['crafting_table', 'furnace', 'lit_furnace', 'bed', 'composter', 'smoker', 'blast_furnace', 'anvil', 'enchanting_table']
const DURABLE_ITEM_RE = /_(?:pickaxe|axe|shovel|sword|hoe|helmet|chestplate|leggings|boots)$|^(?:bow|crossbow|shield|shears|fishing_rod|flint_and_steel|elytra|trident)$/

/**
 * Scan carried + worn tools/armor for items below `threshold` (default 20%) remaining durability.
 */
function findLowDurabilityTools (bot, threshold = 0.2) {
  const out = []
  const seen = new Set()
  const items = [
    ...(bot?.inventory?.items?.() || []),
    ...[5, 6, 7, 8, 45].map(idx => bot?.inventory?.slots?.[idx]).filter(Boolean)
  ]
  for (const it of items) {
    if (!it?.name || !DURABLE_ITEM_RE.test(it.name)) continue
    const key = `${it.slot ?? 'x'}:${it.name}`
    if (seen.has(key)) continue
    seen.add(key)
    const maxDur = Number(it.maxDurability ?? bot?.registry?.items?.[it.type]?.maxDurability ?? 0)
    if (!(maxDur > 0)) continue
    const used = Number(
      it.durabilityUsed ??
      it.nbt?.value?.Damage?.value ??
      it.nbt?.Damage ??
      (Number.isFinite(it.metadata) && it.metadata > 0 ? it.metadata : 0)
    )
    if (!Number.isFinite(used) || used <= 0) continue
    const remRatio = Math.max(0, (maxDur - used) / maxDur)
    if (remRatio < threshold) {
      out.push({ name: it.name, remainingPct: Math.round(remRatio * 100) })
      if (out.length >= 6) break
    }
  }
  return out
}

function formatCompactActiveOrder (activeOrder) {
  if (!activeOrder || !activeOrder.item) return null
  return {
    item: activeOrder.item,
    targetCount: activeOrder.targetCount,
    deposited: activeOrder.totalDeposited || 0,
    ...(Number.isFinite(activeOrder.targetY) ? { targetY: activeOrder.targetY } : {})
  }
}

function formatStandingEscort (escort) {
  if (!escort?.name) return null
  const who = escort.args?.username || escort.sender || 'area'
  return `${escort.name}:${who}`
}

/**
 * Ultra-compact O(1) state snapshot appended to multi-step tool results so LLM steps 2–5 never act on stale step-0 state.
 */
function buildCompactStateDelta (agent, ctx = {}) {
  const bot = agent?.bot
  if (!bot?.entity?.position) return null
  const pos = bot.entity.position
  const order = formatCompactActiveOrder(ctx.activeOrder)
  const lowDur = findLowDurabilityTools(bot)
  return {
    pos: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) },
    hp: Math.round((bot.health ?? 20) * 10) / 10,
    food: Math.round((bot.food ?? 20) * 10) / 10,
    freeSlots: typeof bot.inventory?.items === 'function' ? inventory.freeSlots(bot) : null,
    heldItem: bot.heldItem?.name || null,
    ...(order ? { activeOrder: order } : {}),
    ...(lowDur.length ? { lowDurabilityTools: lowDur } : {})
  }
}

/**
 * Build a compact, high-signal world snapshot for the LLM planner.
 * @param {import('@bedboo/agent').Agent} agent
 * @param {{ mode?: string, activeTask?: string | null, recentActions?: string[] }} [ctx]
 */
function buildWorldState (agent, ctx = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { spawned: false }

  const pos = bot.entity.position
  const nearbyPlayers = []
  const nearbyCatsAndDogs = []
  const nearbyDroppedItems = []
  const nearbyBoats = []
  const hostiles = {}
  const passives = {}

  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || e === bot.entity || !e.position) continue
    const dist = Math.round(e.position.distanceTo(pos) * 10) / 10
    if (dist > 48) continue
    const phobiaKind = classifyPhobia(e)
    if (phobiaKind) {
      nearbyCatsAndDogs.push({ name: e.name, kind: phobiaKind, distance: dist })
    }
    if (e.name && /boat/i.test(e.name) && dist <= 24) {
      nearbyBoats.push({
        name: e.name,
        distance: dist,
        position: { x: Math.round(e.position.x), y: Math.round(e.position.y), z: Math.round(e.position.z) }
      })
    }
    if ((e.name === 'item' || e.name === 'item_entity') && dist <= 8) {
      try {
        const d = e.getDroppedItem?.()
        if (d?.name) nearbyDroppedItems.push({ item: d.name, count: d.count || 1, distance: dist })
      } catch {}
    } else if (e.type === 'player' && e.username) {
      nearbyPlayers.push({
        username: e.username,
        distance: dist,
        heldItem: e.heldItem?.name || null,
        position: { x: Math.round(e.position.x), y: Math.round(e.position.y), z: Math.round(e.position.z) }
      })
    } else if (e.kind === 'Hostile mobs' || e.type === 'hostile') {
      const name = e.name || 'hostile'
      if (!hostiles[name] || dist < hostiles[name].nearest) {
        hostiles[name] = { count: (hostiles[name]?.count || 0) + 1, nearest: dist }
      } else {
        hostiles[name].count++
      }
    } else if (['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom', 'goat', 'horse', 'donkey', 'llama'].includes(e.name)) {
      const name = e.name
      if (!passives[name] || dist < passives[name].nearest) {
        passives[name] = { count: (passives[name]?.count || 0) + 1, nearest: dist }
      } else {
        passives[name].count++
      }
    }
  }

  nearbyPlayers.sort((a, b) => a.distance - b.distance)

  const nearbyStations = []
  let nearbyContainerCount = 0
  const stationIds = STATION_BLOCKS
    .map(name => bot.registry.blocksByName?.[name]?.id)
    .filter(Boolean)
  const containerIds = SORTABLE_CONTAINERS
    .map(name => bot.registry.blocksByName?.[name]?.id)
    .filter(Boolean)
  if (containerIds.length && typeof bot.findBlocks === 'function') {
    nearbyContainerCount = bot.findBlocks({ matching: containerIds, maxDistance: 16, count: 96 }).length
  }
  if (stationIds.length && typeof bot.findBlocks === 'function') {
    const seen = new Set()
    const positions = bot.findBlocks({ matching: stationIds, maxDistance: 24, count: 32 })
    for (const p of positions) {
      const b = bot.blockAt?.(p)
      if (!b || seen.has(b.name)) continue
      seen.add(b.name)
      nearbyStations.push({
        name: b.name,
        position: { x: p.x, y: p.y, z: p.z }
      })
    }
  }

  const inv = inventory.counts(bot)
  const totalItems = Object.values(inv).reduce((sum, n) => sum + n, 0)
  const armor = ['head', 'torso', 'legs', 'feet']
    .map((slot, i) => bot.inventory?.slots?.[5 + i]?.name ? `${slot}:${bot.inventory.slots[5 + i].name}` : null)
    .filter(Boolean)

  nearbyCatsAndDogs.sort((a, b) => a.distance - b.distance)
  nearbyDroppedItems.sort((a, b) => a.distance - b.distance)
  nearbyBoats.sort((a, b) => a.distance - b.distance)

  const now = Date.now()
  const recentItemGains = (ctx.recentItemGains || []).map((g) => ({
    item: g.item,
    count: g.count,
    secondsAgo: Math.max(0, Math.round((now - g.at) / 1000)),
    ...(g.nearPlayer ? { nearPlayer: g.nearPlayer } : {})
  }))

  let underOpenSky = true
  try { underOpenSky = survive.underOpenSky(bot) } catch {}
  let veryDark = false
  try { veryDark = isVeryDark(bot) } catch {}
  const remotePlayers = bot._playerLocator?.getRemoteLocations?.(bot) || []

  const rawMem = ctx.memory || { nicknames: {}, notes: {} }
  const { playerLocations: _omitPlayerLocations, ...compactMemory } = rawMem
  const recentActions = (ctx.recentActions || []).slice(-6)
  const hostileEntries = Object.keys(hostiles)
  const passiveEntries = Object.keys(passives)
  const trimmedDropped = nearbyDroppedItems.slice(0, 8)
  const trimmedBoats = nearbyBoats.slice(0, 4)
  const trimmedPlayers = nearbyPlayers.slice(0, 8)
  const trimmedRemote = remotePlayers.slice(0, 6)
  const trimmedPhobia = nearbyCatsAndDogs.slice(0, 6)

  const lowDurabilityTools = findLowDurabilityTools(bot)
  const compactOrder = formatCompactActiveOrder(ctx.activeOrder)
  const escortLabel = formatStandingEscort(ctx.standingEscort)

  return {
    spawned: true,
    username: bot.username,
    mode: ctx.mode || 'idle',
    ...(ctx.activeTask ? { activeTask: ctx.activeTask } : {}),
    ...(compactOrder ? { activeOrder: compactOrder } : {}),
    ...(ctx.pendingOffer ? {
      pendingOffer: {
        item: ctx.pendingOffer.item,
        missingCount: ctx.pendingOffer.missingCount,
        verb: ctx.pendingOffer.verb,
        targetType: ctx.pendingOffer.target?.type || 'player',
        requestedBy: ctx.pendingOffer.requestedBy || null
      }
    } : {}),
    ...(escortLabel ? { standingEscort: escortLabel } : {}),
    ...(ctx.holdPosition ? { holdPosition: true } : {}),
    ...(bot.vehicle ? { inVehicle: bot.vehicle.name || 'vehicle' } : {}),
    dimension: bot.game?.dimension || 'overworld',
    timeOfDay: bot.time?.timeOfDay ?? null,
    isNight: isNight(bot),
    underOpenSky,
    isVeryDark: veryDark,
    position: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) },
    health: Math.round((bot.health ?? 20) * 10) / 10,
    food: Math.round((bot.food ?? 20) * 10) / 10,
    heldItem: bot.heldItem?.name || null,
    ...(armor.length ? { armor } : {}),
    ...(lowDurabilityTools.length ? { lowDurabilityTools } : {}),
    freeInventorySlots: typeof bot.inventory?.items === 'function' ? inventory.freeSlots(bot) : null,
    inventory: inv,
    ...(recentItemGains.length ? { recentItemGains } : {}),
    ...(trimmedDropped.length ? { nearbyDroppedItems: trimmedDropped } : {}),
    ...(trimmedBoats.length ? { nearbyBoats: trimmedBoats } : {}),
    totalItemCount: totalItems,
    totalItemsIsPrime: isPrime(totalItems),
    ...(trimmedPlayers.length ? { nearbyPlayers: trimmedPlayers } : {}),
    ...(trimmedRemote.length ? { remotePlayers: trimmedRemote } : {}),
    ...(trimmedPhobia.length ? { nearbyCatsAndDogs: trimmedPhobia } : {}),
    ...(hostileEntries.length ? { nearbyHostiles: hostiles } : {}),
    ...(passiveEntries.length ? { nearbyAnimals: passives } : {}),
    ...(nearbyStations.length ? { nearbyStations } : {}),
    ...(nearbyContainerCount > 0 ? { nearbyContainerCount } : {}),
    ...(ctx.storage && (ctx.storage.chestCount > 0 || ctx.storage.dumpChestId) ? { storageRoom: ctx.storage } : {}),
    memory: compactMemory,
    ...(recentActions.length ? { recentActions } : {})
  }
}

module.exports = { buildWorldState, buildCompactStateDelta, findLowDurabilityTools }
