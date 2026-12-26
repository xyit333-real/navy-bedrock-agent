'use strict'
const { Vec3 } = require('vec3')
const inventory = require('@bedboo/agent/src/inventory')
const {
  CONTAINER_BLOCKS,
  isProtectedCommunalGear,
  isLogItemName,
  findPlayer,
  getItemStackSize,
  formatStackCount,
  runAgentSkill
} = require('./common')
const { walkToPosition } = require('./navigation')
const { dropItems, computeTransferDelta } = require('./containers')
const { pullMaterialsForObtain } = require('./supplies')
const { resolveOreStripSpec } = require('./mining')
const { whatCanICraft } = require('./scout')
const {
  discoverStorageContainers,
  findInStorage,
  fetchFromStorage,
  scanStorageRoom,
  getContainerCanonicalId
} = require('../storage')

const DELIVERY_ITEM_ALIASES = {
  wood: 'log',
  logs: 'log',
  cobble: 'cobblestone',
  stone_blocks: 'stone',
  torches: 'torch',
  sticks: 'stick',
  iron: 'iron_ingot',
  copper: 'copper_ingot',
  gold: 'gold_ingot',
  diamonds: 'diamond',
  emeralds: 'emerald',
  pearls: 'ender_pearl',
  ender_pearls: 'ender_pearl',
  steak: 'cooked_beef',
  steaks: 'cooked_beef',
  apples: 'apple',
  carrots: 'carrot',
  potatoes: 'potato',
  bookshelves: 'bookshelf',
  chests: 'chest',
  ladders: 'ladder',
  scaffolding: 'scaffolding'
}

const STONE_VEIN_ITEMS = new Set([
  'granite', 'diorite', 'andesite', 'tuff', 'calcite', 'stone',
  'cobblestone', 'deepslate', 'cobbled_deepslate', 'blackstone',
  'basalt', 'netherrack', 'sandstone', 'red_sandstone', 'terracotta',
  'obsidian', 'dripstone_block', 'smooth_basalt'
])

function normalizeDeliveryItemName (bot, rawItem) {
  const clean = String(rawItem || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/[\s-]+/g, '_')
  if (!clean) return ''
  if (DELIVERY_ITEM_ALIASES[clean]) return DELIVERY_ITEM_ALIASES[clean]
  const regItems = bot?.registry?.itemsByName || {}
  const regBlocks = bot?.registry?.blocksByName || {}
  if (regItems[clean] || regBlocks[clean]) return clean
  if (clean.endsWith('s') && !clean.endsWith('ss')) {
    const singular = clean.slice(0, -1)
    if (regItems[singular] || regBlocks[singular]) return singular
  }
  return clean
}

function inferGatherStrategy (bot, rawItem) {
  const item = normalizeDeliveryItemName(bot, rawItem)
  const spec = resolveOreStripSpec(item)
  if (spec) {
    return { mode: 'strip_mine', verb: 'mine', ore: spec.key, item: spec.item }
  }
  if (STONE_VEIN_ITEMS.has(item)) {
    return { mode: 'mine_blocks', verb: 'mine', ore: null, item }
  }
  return { mode: 'gather_blocks', verb: 'gather', ore: null, item }
}

/**
 * Resolve a target chest for deliveries:
 * explicit x/y/z -> named landmark chest -> speaker's nearby chest (unique or look-raycasted) -> remembered target.
 */
function resolveDeliveryChest (bot, { sender = null, memory = null, x, y, z, landmark = null, radius = 12 } = {}) {
  const pos = bot?.entity?.position
  if (!bot || !pos) return { ok: false, error: 'Bot is not spawned.' }
  const dim = bot.game?.dimension || 'overworld'

  if (Number.isFinite(Number(x)) && Number.isFinite(Number(z))) {
    const px = Math.floor(Number(x))
    const py = Math.floor(Number.isFinite(Number(y)) ? Number(y) : pos.y)
    const pz = Math.floor(Number(z))
    const reqVec = { x: px, y: py, z: pz }
    const near = discoverStorageContainers(bot, { origin: reqVec, radius: 4, maxVertical: 2 })
    if (near.length) {
      const c = near[0]
      return {
        ok: true,
        chestId: c.id,
        pos: { ...c.primaryPos, dimension: dim },
        positions: c.positions,
        isDouble: c.isDouble,
        signText: c.sign?.rawText || '',
        source: 'coords'
      }
    }
    const id = getContainerCanonicalId(bot, reqVec) || `${px},${py},${pz}`
    return {
      ok: true,
      chestId: id,
      pos: { x: px, y: py, z: pz, dimension: dim },
      positions: [{ x: px, y: py, z: pz }],
      isDouble: false,
      signText: '',
      source: 'coords'
    }
  }

  if (landmark && memory?.getLandmark) {
    const lm = memory.getLandmark(landmark, { dimension: dim })
    if (lm) {
      if (lm.chestPos && Number.isFinite(lm.chestPos.x) && Number.isFinite(lm.chestPos.z)) {
        const cid = getContainerCanonicalId(bot, lm.chestPos) || `${Math.floor(lm.chestPos.x)},${Math.floor(lm.chestPos.y)},${Math.floor(lm.chestPos.z)}`
        return {
          ok: true,
          chestId: cid,
          pos: { x: Math.floor(lm.chestPos.x), y: Math.floor(lm.chestPos.y ?? 64), z: Math.floor(lm.chestPos.z), dimension: lm.dimension || dim },
          positions: [{ x: Math.floor(lm.chestPos.x), y: Math.floor(lm.chestPos.y ?? 64), z: Math.floor(lm.chestPos.z) }],
          isDouble: false,
          signText: '',
          source: 'landmark'
        }
      }
      const nearLm = discoverStorageContainers(bot, { origin: lm, radius: 8, maxVertical: 4 })
      if (nearLm.length) {
        const c = nearLm[0]
        return {
          ok: true,
          chestId: c.id,
          pos: { ...c.primaryPos, dimension: dim },
          positions: c.positions,
          isDouble: c.isDouble,
          signText: c.sign?.rawText || '',
          source: 'landmark'
        }
      }
    }
  }

  const speaker = sender ? findPlayer(bot, sender)?.entity : null
  const searchOrigin = speaker?.position || pos
  const containers = discoverStorageContainers(bot, { origin: searchOrigin, radius, maxVertical: 4 })

  if (containers.length === 1) {
    const c = containers[0]
    return {
      ok: true,
      chestId: c.id,
      pos: { ...c.primaryPos, dimension: dim },
      positions: c.positions,
      isDouble: c.isDouble,
      signText: c.sign?.rawText || '',
      source: 'unique'
    }
  }

  if (containers.length > 1) {
    const stRoom = memory?.getStorage?.()?.roomCenter || null
    const inMainRoom = (c) => Boolean(
      stRoom &&
      (!stRoom.dimension || stRoom.dimension === dim) &&
      Math.hypot(c.primaryPos.x - stRoom.x, c.primaryPos.z - stRoom.z) <= 10
    )
    const hasNonRoom = containers.some(c => !inMainRoom(c))
    const hasLook = Boolean(speaker?.position && Number.isFinite(speaker.yaw))
    const pitch = Number(speaker?.pitch) || 0
    const cp = Math.cos(pitch)
    const lx = hasLook ? -Math.sin(speaker.yaw) * cp : 0
    const ly = hasLook ? Math.sin(pitch) : 0
    const lz = hasLook ? -Math.cos(speaker.yaw) * cp : 0
    const eye = speaker?.position
      ? { x: speaker.position.x, y: speaker.position.y + (speaker.eyeHeight ?? 1.62), z: speaker.position.z }
      : null

    const ranked = containers.map((c) => {
      const cx = c.primaryPos.x + 0.5
      const cy = c.primaryPos.y + 0.5
      const cz = c.primaryPos.z + 0.5
      const dist = Math.hypot(cx - searchOrigin.x, cy - searchOrigin.y, cz - searchOrigin.z)
      let lookBonus = 0
      if (hasLook && eye) {
        const vx = cx - eye.x
        const vy = cy - eye.y
        const vz = cz - eye.z
        const len = Math.hypot(vx, vy, vz) || 1
        const dot = (vx * lx + vy * ly + vz * lz) / len
        lookBonus = dot > 0.85 ? -10 : (dot > 0.65 ? -5 : -dot * 2)
      }
      const roomPenalty = (hasNonRoom && inMainRoom(c)) ? 20 : 0
      return { c, score: dist * 0.6 + lookBonus + roomPenalty }
    }).sort((a, b) => a.score - b.score)

    const best = ranked[0].c
    return {
      ok: true,
      chestId: best.id,
      pos: { ...best.primaryPos, dimension: dim },
      positions: best.positions,
      isDouble: best.isDouble,
      signText: best.sign?.rawText || '',
      source: hasLook ? 'gaze' : 'nearest'
    }
  }

  const prev = sender ? memory?.getLastDeliveryTarget?.(sender) : null
  if (prev?.type === 'chest' && prev.chestPos && (!prev.dimension || prev.dimension === dim)) {
    return {
      ok: true,
      chestId: prev.chestId || getContainerCanonicalId(bot, prev.chestPos) || `${Math.floor(prev.chestPos.x)},${Math.floor(prev.chestPos.y)},${Math.floor(prev.chestPos.z)}`,
      pos: { ...prev.chestPos, dimension: prev.dimension || dim },
      positions: [prev.chestPos],
      isDouble: false,
      signText: '',
      source: 'remembered'
    }
  }

  return { ok: false, error: `No delivery chest found within ${radius} blocks.` }
}

function countCarriedMatching (bot, item) {
  const clean = String(item || '').toLowerCase()
  let total = 0
  let firstMatchName = null
  for (const it of (bot?.inventory?.items?.() || [])) {
    if (!it || !(it.count > 0)) continue
    const match = clean === 'log'
      ? (isLogItemName(it.name) && !/^stripped_/.test(it.name))
      : it.name.toLowerCase() === clean
    if (match) {
      total += it.count
      if (!firstMatchName) firstMatchName = it.name
    }
  }
  return { total, actualName: firstMatchName || clean }
}

/**
 * Walk to a specific chest and deposit up to `count` of `item` without indexing foreign project chests as communal storage.
 */
async function depositItemToChest (agent, chestPos, item, count = 64, { signal } = {}) {
  const bot = agent?.bot
  if (!bot?.entity) return { ok: false, moved: 0, error: 'Bot is not spawned.' }
  if (!chestPos || !Number.isFinite(Number(chestPos.x)) || !Number.isFinite(Number(chestPos.z))) {
    return { ok: false, moved: 0, error: 'Missing chest coordinates for delivery deposit.' }
  }
  const dest = new Vec3(Math.floor(chestPos.x), Math.floor(chestPos.y ?? bot.entity.position.y), Math.floor(chestPos.z))
  const dist = bot.entity.position.distanceTo(dest)
  if (dist > 3.8) {
    const navTimeout = Math.min(480000, Math.max(60000, Math.round(dist * 550)))
    await walkToPosition(agent, dest, { range: 3, goal: 'near', timeout: navTimeout, signal })
  }
  const block = bot.blockAt?.(dest)
  if (!block || !CONTAINER_BLOCKS.includes(block.name)) {
    return { ok: false, moved: 0, error: `No chest or container found at (${dest.x}, ${dest.y}, ${dest.z}).` }
  }

  const clean = String(item || '').toLowerCase()
  let moved = 0
  let remaining = Math.max(1, Math.round(Number(count) || 1))
  let chestFull = false
  let win = null
  try {
    win = await bot.openContainer(block)
    const snapshot = (bot.inventory?.items?.() || []).filter(Boolean)
    for (const st of snapshot) {
      if (signal?.aborted || remaining <= 0) break
      const match = clean === 'log'
        ? (isLogItemName(st.name) && !/^stripped_/.test(st.name))
        : st.name.toLowerCase() === clean
      if (!match) continue
      const liveStack = (bot.inventory?.items?.() || []).find(cur => cur && cur.name === st.name && cur.type === st.type && cur.count > 0)
      if (!liveStack) continue
      const put = Math.min(liveStack.count, remaining)
      if (put <= 0) continue
      const beforeCnt = inventory.count(bot, liveStack.name)
      try {
        await win.deposit(liveStack.type, liveStack.metadata ?? null, put, liveStack.nbt)
        const afterCnt = inventory.count(bot, liveStack.name)
        const delta = computeTransferDelta(bot, beforeCnt, afterCnt, put, 'deposit')
        if (delta > 0) {
          moved += delta
          remaining -= delta
        } else {
          chestFull = true
          break
        }
      } catch {
        chestFull = true
        break
      }
    }
  } finally {
    if (win) {
      try {
        if (typeof win.close === 'function') await win.close()
        else await bot.closeWindow?.(win)
      } catch {}
    }
  }
  return { ok: moved > 0, moved, chestFull, at: { x: dest.x, y: dest.y, z: dest.z } }
}

const ORE_PAIRED_ITEMS = {
  iron_ingot: 'raw_iron',
  raw_iron: 'iron_ingot',
  copper_ingot: 'raw_copper',
  raw_copper: 'copper_ingot',
  gold_ingot: 'raw_gold',
  raw_gold: 'gold_ingot'
}

/**
 * Atomic storage-backed item delivery (`deliver_item`):
 * anchors destination, checks carried + base storage (excluding target chest), delivers available stock immediately,
 * and constructs a follow-up gather/mine offer if storage runs short.
 */
async function deliverItem (agent, {
  item,
  count = 1,
  targetType = null,
  toPlayer = null,
  chestPos = null,
  x,
  y,
  z,
  landmark = null,
  allowCraft = true,
  allowDiamondGear = false,
  memory = null,
  say = null,
  signal
} = {}) {
  const bot = agent?.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  const mem = memory || agent?._memory || null
  const dim = bot.game?.dimension || 'overworld'
  let normItem = normalizeDeliveryItemName(bot, item)
  if (!normItem) return { ok: false, error: 'Specify an item to deliver.' }

  const rawCountStr = String(count ?? '').trim().toLowerCase()
  const rawCountNum = Number(count)
  const deliverAll = rawCountStr === 'all' || (Number.isFinite(rawCountNum) && rawCountNum <= 0)

  // When asked for "all" of an ore/ingot (e.g. "give me all your iron"), automatically resolve to raw_<ore> if carrying/storing raw ore instead of smelted ingots
  if (deliverAll && ORE_PAIRED_ITEMS[normItem]) {
    const primaryCarried = countCarriedMatching(bot, normItem).total
    const altName = ORE_PAIRED_ITEMS[normItem]
    const altCarried = countCarriedMatching(bot, altName).total
    if (primaryCarried === 0 && altCarried > 0) {
      normItem = altName
    } else if (primaryCarried === 0 && altCarried === 0 && mem) {
      const primaryStored = findInStorage(mem, { item: normItem, dimension: dim, origin: bot.entity.position })?.totalCount || 0
      const altStored = findInStorage(mem, { item: altName, dimension: dim, origin: bot.entity.position })?.totalCount || 0
      if (primaryStored === 0 && altStored > 0) {
        normItem = altName
      }
    }
  }

  let wantCount
  if (deliverAll) {
    const carriedNow = countCarriedMatching(bot, normItem).total
    const storedNow = mem
      ? (findInStorage(mem, { item: normItem === 'log' ? '_log' : normItem, dimension: dim, origin: bot.entity.position })?.totalCount || 0)
      : 0
    // If carrying items right next to the requesting player, hand over everything carried immediately unless carrying 0
    const targetEnt = toPlayer ? findPlayer(bot, toPlayer)?.entity : null
    const playerRightHere = Boolean(targetEnt?.position && targetEnt.position.distanceTo(bot.entity.position) <= 24)
    wantCount = (carriedNow > 0 && playerRightHere)
      ? Math.min(1728, carriedNow)
      : Math.max(1, Math.min(1728, carriedNow + storedNow || 64))
  } else {
    wantCount = Math.max(1, Math.min(1728, Math.round(rawCountNum || 1)))
  }
  const explicitDiamond = Boolean(allowDiamondGear || isProtectedCommunalGear(normItem) || normItem === 'diamond' || normItem === 'netherite_ingot')
  const hasExplicitCoords = Number.isFinite(Number(chestPos?.x ?? x)) && Number.isFinite(Number(chestPos?.z ?? z))

  let modeTarget = targetType ? String(targetType).trim().toLowerCase() : null
  if (!modeTarget) {
    modeTarget = hasExplicitCoords ? 'chest' : (landmark ? 'landmark' : (toPlayer ? 'player' : 'chest'))
  }

  let resolvedChest = null
  let resolvedLandmark = null
  if (modeTarget === 'landmark' && landmark && mem?.getLandmark) {
    resolvedLandmark = mem.getLandmark(landmark, { dimension: dim })
    if (!resolvedLandmark) {
      return { ok: false, error: `No saved landmark matching "${landmark}".` }
    }
    if (resolvedLandmark.chestPos) modeTarget = 'chest'
  }

  if (modeTarget === 'chest') {
    resolvedChest = resolveDeliveryChest(bot, {
      sender: toPlayer,
      memory: mem,
      x: chestPos?.x ?? x,
      y: chestPos?.y ?? y,
      z: chestPos?.z ?? z,
      landmark
    })
    if (!resolvedChest.ok) {
      return { ok: false, error: resolvedChest.error }
    }
    if (toPlayer && mem?.setLastDeliveryTarget) {
      mem.setLastDeliveryTarget(toPlayer, {
        type: 'chest',
        chestPos: resolvedChest.pos,
        chestId: resolvedChest.chestId,
        landmark: landmark || null,
        dimension: dim
      })
    }
  } else if (!toPlayer && modeTarget === 'player') {
    return { ok: false, error: 'Specify target player or chest for delivery.' }
  }

  const excludeChestIds = resolvedChest?.chestId ? [resolvedChest.chestId] : null
  const excludeNearPos = resolvedChest?.pos ? { ...resolvedChest.pos, radius: 2, dimension: dim } : null

  const storageState = mem?.getStorage?.() || {}
  const roomCenter = storageState.roomCenter && (!storageState.roomCenter.dimension || storageState.roomCenter.dimension === dim)
    ? storageState.roomCenter
    : null

  let totalDelivered = 0
  let trips = 0
  let chestFull = false
  let storageExhausted = false
  let liveRoomScanned = false
  let craftAttempted = false
  let announcedChestTrip = false

  for (let batch = 0; batch < 8 && totalDelivered < wantCount && !signal?.aborted; batch++) {
    const remaining = wantCount - totalDelivered
    let carried = countCarriedMatching(bot, normItem)

    if (carried.total < remaining && !storageExhausted) {
      const needMore = remaining - carried.total
      let pulledAny = false

      if (mem) {
        let lookup = findInStorage(mem, {
          item: normItem === 'log' ? '_log' : normItem,
          dimension: dim,
          origin: bot.entity.position,
          excludeChestIds,
          excludeNearPos
        })
        const firstLoc = lookup.locations?.[0]?.at || null
        const distToFirstLoc = firstLoc
          ? Math.hypot(firstLoc.x - bot.entity.position.x, (firstLoc.y ?? bot.entity.position.y) - bot.entity.position.y, firstLoc.z - bot.entity.position.z)
          : Infinity
        const dRoom = roomCenter
          ? Math.hypot(roomCenter.x - bot.entity.position.x, (roomCenter.y ?? bot.entity.position.y) - bot.entity.position.y, roomCenter.z - bot.entity.position.z)
          : Infinity
        // Only trek to roomCenter when NO indexed chest already holds the item (or when roomCenter is closer than the indexed source)
        const shouldWalkToRoomFirst = Boolean(
          roomCenter &&
          dRoom > 18 &&
          (!firstLoc || distToFirstLoc > dRoom + 12)
        )
        const fetchDest = firstLoc && !shouldWalkToRoomFirst ? firstLoc : (shouldWalkToRoomFirst ? roomCenter : null)
        if (!announcedChestTrip && fetchDest && modeTarget === 'player' && typeof say === 'function') {
          const fetchDist = Math.hypot(fetchDest.x - bot.entity.position.x, (fetchDest.y ?? bot.entity.position.y) - bot.entity.position.y, fetchDest.z - bot.entity.position.z)
          if (fetchDist > 16) {
            announcedChestTrip = true
            const label = firstLoc && !shouldWalkToRoomFirst
              ? `chest at (${Math.round(firstLoc.x)}, ${Math.round(firstLoc.y ?? bot.entity.position.y)}, ${Math.round(firstLoc.z)})`
              : 'storage room'
            say(`Heading to the ${label} to grab ${normItem.replace(/_/g, ' ')} for you.`)
          }
        }
        if (shouldWalkToRoomFirst) {
          const roomTimeout = Math.min(480000, Math.max(60000, Math.round(dRoom * 550)))
          await walkToPosition(agent, roomCenter, { range: 3, goal: 'near', timeout: roomTimeout, signal })
          lookup = findInStorage(mem, {
            item: normItem === 'log' ? '_log' : normItem,
            dimension: dim,
            origin: bot.entity.position,
            excludeChestIds,
            excludeNearPos
          })
        }

        if (lookup.ok && lookup.locations.length) {
          const queryName = normItem === 'log' ? '_log' : normItem
          const res = await fetchFromStorage(agent, {
            memory: mem,
            item: queryName,
            count: needMore,
            exactOnly: normItem !== 'log',
            excludeChestIds,
            excludeNearPos,
            allowDiamondGear: explicitDiamond,
            rescanOnMiss: false,
            signal
          }).catch(() => null)
          if (res?.ok && res.fetched > 0) pulledAny = true
        }

        carried = countCarriedMatching(bot, normItem)
        if (carried.total < remaining && !liveRoomScanned) {
          liveRoomScanned = true
          const dRoomNow = roomCenter ? Math.hypot(roomCenter.x - bot.entity.position.x, roomCenter.z - bot.entity.position.z) : Infinity
          if (roomCenter && dRoomNow <= 24) {
            await scanStorageRoom(agent, { memory: mem, radius: 14, signal }).catch(() => null)
            const rescanLookup = findInStorage(mem, {
              item: normItem === 'log' ? '_log' : normItem,
              dimension: dim,
              origin: bot.entity.position,
              excludeChestIds,
              excludeNearPos
            })
            if (rescanLookup.ok && rescanLookup.locations.length) {
              const res = await fetchFromStorage(agent, {
                memory: mem,
                item: normItem === 'log' ? '_log' : normItem,
                count: remaining - carried.total,
                exactOnly: normItem !== 'log',
                excludeChestIds,
                excludeNearPos,
                allowDiamondGear: explicitDiamond,
                rescanOnMiss: false,
                signal
              }).catch(() => null)
              if (res?.ok && res.fetched > 0) pulledAny = true
            }
          }
        }
      }

      carried = countCarriedMatching(bot, normItem)
      if (carried.total < remaining && allowCraft !== false && !craftAttempted && normItem !== 'log') {
        craftAttempted = true
        const craftCheck = whatCanICraft(agent, {
          item: normItem,
          count: 1,
          includeStorage: true,
          memory: mem,
          allowDiamondGear: explicitDiamond
        })
        if (craftCheck.ok && craftCheck.craftableTotal > 0) {
          const toCraft = Math.min(remaining - carried.total, craftCheck.craftableTotal)
          if (mem) {
            await pullMaterialsForObtain(agent, {
              item: normItem,
              count: carried.total + toCraft,
              memory: mem,
              signal
            }).catch(() => null)
          }
          await runAgentSkill(agent, 'craft', { item: normItem, count: toCraft }, { signal, timeout: 60000 }).catch(() => null)
          carried = countCarriedMatching(bot, normItem)
          if (carried.total > 0) pulledAny = true
        }
      }

      const freeSlots = bot.inventory?.emptySlotCount?.() ?? 10
      if (!pulledAny && freeSlots > 0) {
        storageExhausted = true
      }
    }

    carried = countCarriedMatching(bot, normItem)
    if (carried.total <= 0) break

    const batchSend = Math.min(carried.total, remaining)
    if (modeTarget === 'chest') {
      const dep = await depositItemToChest(agent, resolvedChest.pos, normItem, batchSend, { signal })
      if (dep.moved > 0) {
        totalDelivered += dep.moved
        trips++
      }
      if (dep.chestFull) {
        chestFull = true
        break
      }
      if (!dep.ok) {
        return { ok: totalDelivered > 0, error: dep.error, delivered: totalDelivered, shortage: Math.max(0, wantCount - totalDelivered) }
      }
    } else if (modeTarget === 'landmark' && resolvedLandmark) {
      const lDist = Math.hypot(resolvedLandmark.x - bot.entity.position.x, resolvedLandmark.z - bot.entity.position.z)
      if (lDist > 4) {
        await walkToPosition(agent, resolvedLandmark, { range: 2.5, goal: 'near', timeout: Math.min(480000, Math.max(60000, Math.round(lDist * 550))), signal })
      }
      const dropRes = await dropItems(agent, { item: normItem, count: batchSend, signal })
      if (dropRes?.ok) {
        const moved = Object.values(dropRes.dropped || {}).reduce((s, n) => s + n, 0) || dropRes.count || batchSend
        totalDelivered += moved
        trips++
      } else {
        return { ok: totalDelivered > 0, error: dropRes?.error || 'Could not drop items at landmark.', delivered: totalDelivered }
      }
    } else {
      const dropRes = await dropItems(agent, { item: normItem, count: batchSend, toPlayer, signal })
      if (dropRes?.ok) {
        const moved = Object.values(dropRes.dropped || {}).reduce((s, n) => s + n, 0) || dropRes.count || batchSend
        totalDelivered += moved
        trips++
      } else {
        return { ok: totalDelivered > 0, error: dropRes?.error || 'Could not hand over items to player.', delivered: totalDelivered }
      }
    }

    if (storageExhausted) break
  }

  const shortage = Math.max(0, wantCount - totalDelivered)
  const stackSize = getItemStackSize(bot, normItem)
  let offer = null
  if (shortage > 0 && !chestFull && !signal?.aborted && !explicitDiamond) {
    const strat = inferGatherStrategy(bot, normItem)
    offer = {
      kind: 'gather_and_deliver',
      requestedBy: toPlayer || null,
      item: strat.item,
      requestedItem: normItem,
      missingCount: shortage,
      originalCount: wantCount,
      deliveredSoFar: totalDelivered,
      strategy: strat.mode,
      ore: strat.ore || null,
      verb: strat.verb,
      target: {
        type: modeTarget === 'chest' ? 'chest' : 'player',
        toPlayer: toPlayer || null,
        chestPos: resolvedChest?.pos ? { ...resolvedChest.pos } : null,
        landmark: landmark || null
      },
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60 * 1000
    }
  }

  const label = normItem.replace(/_/g, ' ')
  const whereDesc = modeTarget === 'chest'
    ? (resolvedChest?.pos ? `your chest at (${resolvedChest.pos.x}, ${resolvedChest.pos.y}, ${resolvedChest.pos.z})` : 'your chest')
    : (landmark ? landmark : (toPlayer || 'you'))

  let summary
  if (chestFull) {
    summary = totalDelivered > 0
      ? `Delivered ${formatStackCount(totalDelivered, stackSize)} ${label} to ${whereDesc}, but the chest is full.`
      : `Could not deposit ${label} because ${whereDesc} is full.`
  } else if (totalDelivered === 0 && offer) {
    summary = `No ${label} found in storage. Would you like me to ${offer.verb} ${formatStackCount(shortage, stackSize)} and deliver it to ${modeTarget === 'chest' ? 'your chest' : whereDesc}?`
  } else if (shortage > 0 && offer) {
    summary = `Delivered ${formatStackCount(totalDelivered, stackSize)} ${label} to ${whereDesc}; storage is out. Want me to ${offer.verb} the remaining ${formatStackCount(shortage, stackSize)}?`
  } else if (shortage > 0) {
    summary = `Delivered ${formatStackCount(totalDelivered, stackSize)} ${label} to ${whereDesc} (${formatStackCount(shortage, stackSize)} short).`
  } else {
    summary = `Delivered ${formatStackCount(totalDelivered, stackSize)} ${label} to ${whereDesc}.`
  }

  if (say && summary) say(summary)

  return {
    ok: totalDelivered > 0 || Boolean(offer),
    item: normItem,
    requested: wantCount,
    delivered: totalDelivered,
    shortage,
    trips,
    targetType: modeTarget,
    ...(resolvedChest ? { chestPos: resolvedChest.pos, chestId: resolvedChest.chestId } : {}),
    ...(toPlayer ? { toPlayer } : {}),
    chestFull,
    offer,
    summary
  }
}

module.exports = {
  normalizeDeliveryItemName,
  inferGatherStrategy,
  resolveDeliveryChest,
  depositItemToChest,
  deliverItem
}
