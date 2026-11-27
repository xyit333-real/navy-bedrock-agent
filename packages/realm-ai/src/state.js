'use strict'
const inventory = require('@bedboo/agent/src/inventory')
const { isNight } = require('@bedboo/agent/src/skills/rest')
const survive = require('@bedboo/agent/src/skills/survive')
const { classifyPhobia, isPrime } = require('./quirks')
const { isVeryDark } = require('./skills')

const STATION_BLOCKS = ['crafting_table', 'furnace', 'lit_furnace', 'bed', 'composter', 'smoker', 'blast_furnace', 'anvil', 'enchanting_table']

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
    if (e.name === 'item' && dist <= 8) {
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
  const containerIds = [
    'chest', 'trapped_chest', 'barrel',
    'copper_chest', 'exposed_copper_chest', 'weathered_copper_chest', 'oxidized_copper_chest',
    'waxed_copper_chest', 'waxed_exposed_copper_chest', 'waxed_weathered_copper_chest', 'waxed_oxidized_copper_chest'
  ]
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

  return {
    spawned: true,
    username: bot.username,
    mode: ctx.mode || 'idle',
    ...(ctx.activeTask ? { activeTask: ctx.activeTask } : {}),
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

module.exports = { buildWorldState }
