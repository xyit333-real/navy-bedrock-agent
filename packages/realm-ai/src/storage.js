'use strict'
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const inventory = require('@bedboo/agent/src/inventory')
const {
  classifyItem,
  parseSignLabel,
  itemMatchesChestRule,
  formatCategoryLabel
} = require('./item_catalog')
const { sleep, SURPLUS_KEEP_RE, isLogItemName, isProtectedCommunalGear } = require('./skills/common')

const COPPER_CHESTS = [
  'copper_chest', 'exposed_copper_chest', 'weathered_copper_chest', 'oxidized_copper_chest',
  'waxed_copper_chest', 'waxed_exposed_copper_chest', 'waxed_weathered_copper_chest', 'waxed_oxidized_copper_chest'
]
const COPPER_CHEST_SET = new Set(COPPER_CHESTS)
const SORTABLE_CONTAINERS = ['chest', 'trapped_chest', 'barrel', ...COPPER_CHESTS]
const SORTABLE_SET = new Set(SORTABLE_CONTAINERS)

const SIGN_OFFSETS = [
  new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1),
  new Vec3(0, 1, 0),
  new Vec3(1, 1, 0), new Vec3(-1, 1, 0), new Vec3(0, 1, 1), new Vec3(0, 1, -1)
]

function posKey (p) {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
}

function toVec3 (p) {
  return p instanceof Vec3 ? p : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
}

const storageMovementsCache = new WeakMap()

function createStorageWalkMovements (bot) {
  navigate.ensurePathfinder(bot)
  if (storageMovementsCache.has(bot)) return storageMovementsCache.get(bot)
  const moves = navigate.movements(bot, {
    canDig: false,
    allow1by1towers: false,
    allowSprinting: true,
    scafoldingBlocks: [],
    liquidCost: 4
  })
  if (Array.isArray(moves?.exclusionAreasBreak)) {
    storageMovementsCache.set(bot, moves)
  }
  return moves
}

/**
 * Look up the paired chest half on Bedrock via block entity `pairx`/`pairz`.
 */
function getPairedChestBlock (bot, block) {
  const be = block?.blockEntity || block?.entity
  if (!be || !block?.position) return null
  const rawX = be.pairx?.value ?? be.pairx
  const rawZ = be.pairz?.value ?? be.pairz
  if (rawX === undefined || rawZ === undefined) return null
  const px = Number(rawX)
  const pz = Number(rawZ)
  if (!Number.isFinite(px) || !Number.isFinite(pz)) return null
  const other = bot.blockAt?.(new Vec3(px, Math.floor(block.position.y), pz))
  return other && other.name === block.name ? other : null
}

function extractSignText (block) {
  if (!block) return ''
  if (typeof block.getSignText === 'function') {
    const sides = block.getSignText()
    const text = Array.isArray(sides) ? (String(sides[0] || '').trim() || String(sides[1] || '').trim()) : String(sides || '')
    return String(text || '').trim()
  }
  if (block.signText !== undefined) {
    const text = Array.isArray(block.signText) ? (String(block.signText[0] || '').trim() || String(block.signText[1] || '').trim()) : String(block.signText || '')
    return String(text || '').trim()
  }
  return ''
}

/**
 * Read attached/above signs for any block positions belonging to a container (read-only).
 */
function readSignForPositions (bot, positions) {
  if (typeof bot?.blockAt !== 'function') return { signBlock: null, rawText: '', parsed: null, blankSign: null }
  const seen = new Set()
  let blankSign = null
  for (const base of positions) {
    const v = toVec3(base)
    for (const off of SIGN_OFFSETS) {
      const sp = v.plus(off)
      const k = posKey(sp)
      if (seen.has(k)) continue
      seen.add(k)
      const b = bot.blockAt(sp)
      if (!b || typeof b.name !== 'string' || !b.name.includes('sign')) continue
      if (b.name.includes('wall_sign') && off.y === 0) {
        const facing = b.getProperties?.()?.facing_direction
        if (Number.isFinite(facing) && facing >= 2 && facing <= 5) {
          const attachedToPos = (facing === 2 && off.z === -1) ||
            (facing === 3 && off.z === 1) ||
            (facing === 4 && off.x === -1) ||
            (facing === 5 && off.x === 1)
          if (!attachedToPos) continue
        }
      }
      const rawText = extractSignText(b)
      if (!rawText) {
        if (!blankSign) blankSign = b
        continue
      }
      const parsed = parseSignLabel(rawText)
      if (parsed) return { signBlock: b, rawText, parsed, blankSign }
    }
  }
  return { signBlock: null, rawText: '', parsed: null, blankSign }
}

/**
 * Find and deduplicate sortable containers (pairing Bedrock double chests and excluding ender_chest/shulkers).
 */
function discoverStorageContainers (bot, { origin, radius = 12, maxVertical = 4 } = {}) {
  const pos = origin ? toVec3(origin) : (bot?.entity?.position ? toVec3(bot.entity.position) : null)
  if (!pos || typeof bot?.blockAt !== 'function') return []

  const rawPositions = []
  const ids = SORTABLE_CONTAINERS.map(n => bot.registry?.blocksByName?.[n]?.id).filter(Boolean)
  if (ids.length && typeof bot.findBlocks === 'function') {
    const found = bot.findBlocks({ matching: ids, point: pos, maxDistance: radius, count: 192 })
    for (const p of found) rawPositions.push(toVec3(p))
  } else {
    const r = Math.min(Math.max(1, Math.floor(radius)), 16)
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -maxVertical; dy <= maxVertical; dy++) {
        for (let dz = -r; dz <= r; dz++) {
          const p = pos.offset(dx, dy, dz)
          const b = bot.blockAt(p)
          if (b && SORTABLE_SET.has(b.name)) rawPositions.push(p)
        }
      }
    }
  }

  const byId = new Map()
  for (const rp of rawPositions) {
    if (Math.abs(rp.y - pos.y) > maxVertical) continue
    const block = bot.blockAt(rp)
    if (!block || !SORTABLE_SET.has(block.name)) continue
    const pair = getPairedChestBlock(bot, block)
    const p1 = toVec3(block.position || rp)
    const p2 = pair ? toVec3(pair.position) : null
    const k1 = posKey(p1)
    const k2 = p2 ? posKey(p2) : null
    const canonical = (k2 && k2 < k1) ? k2 : k1
    if (byId.has(canonical)) continue

    const positions = p2
      ? (k2 < k1 ? [{ x: p2.x, y: p2.y, z: p2.z }, { x: p1.x, y: p1.y, z: p1.z }] : [{ x: p1.x, y: p1.y, z: p1.z }, { x: p2.x, y: p2.y, z: p2.z }])
      : [{ x: p1.x, y: p1.y, z: p1.z }]

    const sign = readSignForPositions(bot, positions)
    byId.set(canonical, {
      id: canonical,
      name: block.name,
      isDouble: Boolean(p2),
      isCopper: COPPER_CHEST_SET.has(block.name),
      primaryPos: positions[0],
      positions,
      sign
    })
  }

  const list = [...byId.values()]
  const byPos = new Map()
  for (const c of list) {
    for (const p of c.positions) byPos.set(posKey(p), c)
  }
  for (const c of list) {
    if (c.isCopper || c.sign?.parsed) continue
    for (let dy = 1; dy <= 3; dy++) {
      const above = byPos.get(posKey({ x: c.primaryPos.x, y: c.primaryPos.y + dy, z: c.primaryPos.z }))
      if (!above) break
      if (above.sign?.parsed) {
        c.sign = { ...above.sign, inheritedFromColumn: true }
        break
      }
    }
  }
  list.sort((a, b) => {
    const da = Math.hypot(a.primaryPos.x - pos.x, a.primaryPos.y - pos.y, a.primaryPos.z - pos.z)
    const db = Math.hypot(b.primaryPos.x - pos.x, b.primaryPos.y - pos.y, b.primaryPos.z - pos.z)
    if (Math.abs(da - db) > 0.25) return da - db
    return a.id.localeCompare(b.id)
  })
  return list
}

function emptyInventorySlots (bot) {
  if (typeof bot?.inventory?.emptySlotCount === 'function') return bot.inventory.emptySlotCount()
  if (Array.isArray(bot?.inventory?.slots)) {
    const filled = bot.inventory.items ? bot.inventory.items().length : 0
    return Math.max(0, 36 - filled)
  }
  return 10
}

function summarizeStacks (stacks) {
  const counts = {}
  for (const it of stacks || []) {
    if (!it?.name) continue
    counts[it.name] = (counts[it.name] || 0) + (it.count || 1)
  }
  return counts
}

function inspectWindow (win) {
  const capacity = Number.isFinite(win?.inventoryStart) ? win.inventoryStart : 27
  const stacks = (win?.containerItems?.() || []).filter(Boolean)
  const items = summarizeStacks(stacks)
  const freeSlots = Array.isArray(win?.slots)
    ? win.slots.slice(0, capacity).filter(s => !s).length
    : Math.max(0, capacity - stacks.length)
  return { capacity, freeSlots, stacks, items }
}

const UNREACHABLE_TTL_MS = 5 * 60 * 1000

function isSavedUnreachable (saved, now = Date.now()) {
  if (!saved?.unreachable) return false
  if (!Number.isFinite(saved.unreachableAt)) return true
  return now - saved.unreachableAt < UNREACHABLE_TTL_MS
}

function markUnreachable (container, signal, agent = null) {
  if (!container || signal?.aborted) return
  if (agent?.safety?.busy || agent?.safety?.recentlyIntervened?.(5000)) return
  container.live = {
    capacity: container.live?.capacity || (container.isDouble ? 54 : 27),
    freeSlots: 0,
    stacks: [],
    items: {},
    ...(container.live || {}),
    unreachable: true,
    unreachableAt: Date.now()
  }
}

/**
 * Walk to a container (either half for a double chest), open it safely, run `fn(win, block)`, and close cleanly.
 */
async function withContainer (agent, container, fn, { signal } = {}) {
  const bot = agent.bot
  const walkMoves = createStorageWalkMovements(bot)
  const posList = [...(container.positions || [container.primaryPos])]
  const bp = bot.entity.position
  posList.sort((a, b) => Math.hypot(a.x - bp.x, a.y - bp.y, a.z - bp.z) - Math.hypot(b.x - bp.x, b.y - bp.y, b.z - bp.z))

  let lastErr = null
  for (let combatRetry = 0; combatRetry < 2; combatRetry++) {
    let sawCombatInterrupt = false
    for (const p of posList) {
      if (signal?.aborted) throw new Error('aborted')
      if (agent.safety?.busy) {
        sawCombatInterrupt = true
        await agent.safety.idle(signal).catch(() => {})
      }
      const dist = Math.hypot(p.x + 0.5 - bot.entity.position.x, p.y - bot.entity.position.y, p.z + 0.5 - bot.entity.position.z)
      const distY = Math.abs(p.y - bot.entity.position.y)
      let gotoErr = null
      if (dist > 14 || distY > 6) {
        const { walkToPosition } = require('./skills/navigation')
        await walkToPosition(agent, p, {
          range: 2.5,
          goal: 'near',
          timeout: Math.min(90000, Math.max(20000, Math.round(dist * 1000))),
          signal,
          allowDigFallback: false
        }).catch((err) => {
          gotoErr = err
          lastErr = err
        })
      } else if (dist > 3.2) {
        await navigate.goto(bot, new goals.GoalNear(p.x, p.y, p.z, 2.5), {
          signal,
          movements: walkMoves,
          timeout: 15000,
          attempts: dist > 4 ? 2 : 1,
          legs: false,
          escape: false
        }).catch((err) => {
          gotoErr = err
          lastErr = err
        })
      }
      if (agent.safety?.busy || agent.safety?.recentlyIntervened?.(4000)) {
        sawCombatInterrupt = true
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
      }
      const afterDist = Math.hypot(p.x + 0.5 - bot.entity.position.x, p.y - bot.entity.position.y, p.z + 0.5 - bot.entity.position.z)
      if (gotoErr && afterDist > 4.8) continue
      const block = bot.blockAt?.(toVec3(p))
      if (!block || !SORTABLE_SET.has(block.name)) continue

      let win = null
      try {
        win = await bot.openContainer(block)
        return await fn(win, block)
      } catch (err) {
        lastErr = err
        if (agent.safety?.busy || agent.safety?.recentlyIntervened?.(4000)) {
          sawCombatInterrupt = true
        }
      } finally {
        if (win) {
          await Promise.resolve(win.close?.()).catch(() => {})
        }
      }
    }
    if (!sawCombatInterrupt || signal?.aborted) break
    if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
  }
  throw lastErr || new Error(`Could not open container at ${container.id}`)
}

function stableNbtKey (nbt) {
  if (!nbt) return ''
  try { return JSON.stringify(nbt) } catch { return '' }
}

function itemSig (stack) {
  return `${stack.name}|${stack.metadata ?? 0}|${stableNbtKey(stack.nbt)}`
}

/**
 * Tracks ONLY items withdrawn from chests during the current sort/file operation so bot gear is never touched.
 */
function createShuttleBag () {
  const map = new Map()
  return {
    add (stack, count) {
      if (!stack?.name || count <= 0) return
      const nbtKey = stableNbtKey(stack.nbt)
      const sig = `${stack.name}|${stack.metadata ?? 0}|${nbtKey}`
      const prev = map.get(sig)
      if (prev) {
        prev.count += count
      } else {
        map.set(sig, {
          sig,
          type: stack.type,
          metadata: stack.metadata ?? null,
          nbt: stack.nbt,
          nbtKey,
          name: stack.name,
          count
        })
      }
    },
    remove (sig, count) {
      const prev = map.get(sig)
      if (!prev) return
      prev.count -= count
      if (prev.count <= 0) map.delete(sig)
    },
    entries () {
      return [...map.values()].filter(e => e.count > 0)
    },
    hasAny () {
      for (const e of map.values()) if (e.count > 0) return true
      return false
    },
    totalItems () {
      let s = 0
      for (const e of map.values()) s += e.count
      return s
    }
  }
}

function countCarriedMatching (bot, entry) {
  const wantNbtKey = entry.nbtKey ?? stableNbtKey(entry.nbt)
  let total = 0
  for (const it of (bot.inventory?.items?.() || [])) {
    if (!it || it.name !== entry.name) continue
    if (entry.metadata !== null && entry.metadata !== undefined && (it.metadata ?? 0) !== entry.metadata) continue
    if (stableNbtKey(it.nbt) !== wantNbtKey) continue
    total += it.count || 1
  }
  return total
}

async function withdrawMatchingToShuttle (win, bot, shuttle, wantFn, signal, skippedSigs = null) {
  let movedStacks = 0
  let movedItems = 0
  const stacks = (win.containerItems?.() || []).filter(Boolean)
  for (const stack of stacks) {
    if (signal?.aborted) break
    if (emptyInventorySlots(bot) <= 1) break
    const sig = itemSig(stack)
    if (skippedSigs?.has(sig)) continue
    if (!wantFn(stack)) continue
    const wantCount = stack.count || 1
    try {
      await win.withdraw(stack.type, stack.metadata ?? null, wantCount, stack.nbt)
      shuttle.add(stack, wantCount)
      movedStacks++
      movedItems += wantCount
    } catch (err) {
      if (signal?.aborted || emptyInventorySlots(bot) <= 1 || /inventory is full/i.test(err?.message || '')) {
        break
      }
      skippedSigs?.add(sig)
      continue
    }
  }
  return { movedStacks, movedItems }
}

async function depositShuttleMatching (win, bot, shuttle, filterFn, signal) {
  let depositedItems = 0
  let depositedStacks = 0
  for (const entry of shuttle.entries()) {
    if (signal?.aborted) break
    if (filterFn && !filterFn(entry)) continue
    const beforeCarried = countCarriedMatching(bot, entry)
    if (beforeCarried <= 0) {
      shuttle.remove(entry.sig, entry.count)
      continue
    }
    const put = Math.min(entry.count, beforeCarried)
    if (put <= 0) continue
    try {
      await win.deposit(entry.type, entry.metadata ?? null, put, entry.nbt)
      shuttle.remove(entry.sig, put)
      depositedItems += put
      depositedStacks++
    } catch (err) {
      const afterCarried = countCarriedMatching(bot, entry)
      const actualMoved = Math.max(0, beforeCarried - afterCarried)
      if (actualMoved > 0) {
        shuttle.remove(entry.sig, actualMoved)
        depositedItems += actualMoved
        depositedStacks++
      }
      if (afterCarried <= 0) {
        shuttle.remove(entry.sig, entry.count)
      }
      if (signal?.aborted || (typeof win.emptySlotCount === 'function' && win.emptySlotCount() === 0) || /full/i.test(err?.message || '')) {
        break
      }
      continue
    }
  }
  return { depositedItems, depositedStacks }
}

const STORAGE_SCHEMA_VERSION = 2

const TWO_BUCKETS = [
  { label: 'Blocks', categories: ['stone', 'wood', 'nether_end', 'decor'] },
  { label: 'Items', categories: ['ores', 'tools', 'food', 'redstone', 'mobs', 'potions', 'misc'] }
]

const THREE_BUCKETS = [
  { label: 'Blocks', categories: ['stone', 'wood', 'nether_end', 'decor'] },
  { label: 'Ores & Gear', categories: ['ores', 'tools', 'redstone', 'potions'] },
  { label: 'Food & Drops', categories: ['food', 'mobs', 'misc'] }
]

function isCategoryCoveredByAssignments (cat, assignments) {
  for (const r of assignments.values()) {
    if (r.role === 'category' && r.category === cat) return true
    if (r.role === 'group' && Array.isArray(r.categories) && r.categories.includes(cat)) return true
  }
  return false
}

/**
 * Pure planner: assign roles/categories to discovered chests (obeying signs first, then minimizing moves).
 */
function assignChestRoles (containers, { customCategories = {}, savedChests = {}, dumpChestId = null, schemaVersion = 1 } = {}) {
  const assignments = new Map()
  if (!containers.length) return assignments

  const activeContainers = containers.filter(c => {
    if (c.live?.unreachable) {
      assignments.set(c.id, {
        role: 'unreachable',
        category: 'misc',
        label: 'Unreachable',
        fromSign: false,
        manual: false,
        unreachable: true
      })
      return false
    }
    return true
  })
  if (!activeContainers.length) return assignments

  // 1. Identify dump chest: explicit Dump sign > v2 manual saved dumpChestId > single copper chest in a multi-chest room
  let resolvedDumpId = null
  const dumpSigned = activeContainers.find(c => c.sign?.parsed?.role === 'dump')
  if (dumpSigned) {
    resolvedDumpId = dumpSigned.id
  } else if (schemaVersion >= 2 && dumpChestId && savedChests?.[dumpChestId]?.manual === true && !savedChests?.[dumpChestId]?.fromSign && activeContainers.some(c => c.id === dumpChestId)) {
    resolvedDumpId = dumpChestId
  } else {
    const nonCopperCount = activeContainers.filter(c => !c.isCopper).length
    const firstCopper = activeContainers.find(c => c.isCopper)
    if (firstCopper && nonCopperCount >= 2) resolvedDumpId = firstCopper.id
  }

  // 2. Lock dump chest, live sign-labeled chests (fromSign: true, manual: false), and v2 manual overrides
  for (const c of activeContainers) {
    if (c.id === resolvedDumpId) {
      assignments.set(c.id, {
        role: 'dump',
        category: 'dump',
        label: c.sign?.parsed?.label || 'Dump',
        fromSign: Boolean(c.sign?.parsed),
        manual: !c.sign?.parsed && Boolean(savedChests?.[c.id]?.manual)
      })
      continue
    }
    if (c.sign?.parsed) {
      assignments.set(c.id, { ...c.sign.parsed, fromSign: true, manual: false })
      continue
    }
    const saved = savedChests?.[c.id]
    if (schemaVersion >= 2 && saved?.manual === true && !saved.fromSign && saved.role && saved.role !== 'dump' && saved.role !== 'unreachable') {
      assignments.set(c.id, {
        role: saved.role,
        category: saved.category || 'misc',
        ...(saved.categories ? { categories: [...saved.categories] } : {}),
        ...(saved.patternId ? { patternId: saved.patternId } : {}),
        ...(saved.itemTokens ? { itemTokens: saved.itemTokens } : {}),
        ...(saved.acceptsUnassigned ? { acceptsUnassigned: true } : {}),
        label: saved.label || formatCategoryLabel(saved.category),
        fromSign: false,
        manual: true
      })
    }
  }

  // 3. Measure stack demand per category for items not already claimed by item-specific or pattern chests
  const lockedSpecificRules = [...assignments.values()].filter(a => a.role === 'item' || a.role === 'pattern')
  const demand = {}
  const chestCatCounts = new Map()

  for (const c of activeContainers) {
    const perCat = {}
    for (const stack of (c.live?.stacks || [])) {
      const cat = classifyItem(stack.name, customCategories)
      perCat[cat] = (perCat[cat] || 0) + 1
      const claimedBySpecificChest = lockedSpecificRules.some(r => itemMatchesChestRule(stack.name, r, customCategories))
      if (!claimedBySpecificChest) {
        demand[cat] = (demand[cat] || 0) + 1
      }
    }
    chestCatCounts.set(c.id, perCat)
  }

  const unlabeled = activeContainers.filter(c => !assignments.has(c.id))
  if (!unlabeled.length) {
    // If any categories still lack a home among locked chests, mark an overflow/group chest as acceptsUnassigned
    const uncovered = Object.keys(demand).filter(k => demand[k] > 0 && !isCategoryCoveredByAssignments(k, assignments))
    if (uncovered.length) {
      const fallback = activeContainers.find(c => {
        const a = assignments.get(c.id)
        return a && a.role !== 'dump' && (a.role === 'overflow' || a.category === 'misc' || (a.role === 'group' && a.categories?.includes('misc')))
      }) || activeContainers.find(c => assignments.get(c.id)?.role !== 'dump')
      if (fallback) assignments.get(fallback.id).acceptsUnassigned = true
    }
    return assignments
  }

  const capByCat = {}
  let hasMiscChest = false
  for (const c of activeContainers) {
    const a = assignments.get(c.id)
    if (!a || a.role === 'dump') continue
    if (a.category === 'misc' || a.role === 'overflow' || (a.role === 'group' && a.categories?.includes('misc'))) hasMiscChest = true
    if (a.role === 'category') {
      const slots = Math.max(20, (c.live?.capacity || 27) - 4)
      capByCat[a.category] = (capByCat[a.category] || 0) + slots
    }
  }

  const neededCats = Object.keys(demand)
    .filter(k => k !== 'misc' && demand[k] > 0)
    .sort((a, b) => demand[b] - demand[a])

  const uncoveredCats = neededCats.filter(k => !isCategoryCoveredByAssignments(k, assignments))

  const pickBestChestForCategories = (cats) => {
    let bestIdx = -1
    let bestScore = -Infinity
    for (let i = 0; i < unlabeled.length; i++) {
      const c = unlabeled[i]
      const per = chestCatCounts.get(c.id) || {}
      let matchStacks = 0
      for (const cat of cats) matchStacks += per[cat] || 0
      const totalStacks = c.live?.stacks?.length || 0
      const score = matchStacks * 10 - (totalStacks - matchStacks)
      if (score > bestScore) {
        bestScore = score
        bestIdx = i
      }
    }
    return bestIdx >= 0 ? unlabeled.splice(bestIdx, 1)[0] : null
  }

  // Small-room super-bucketing: when there are fewer unlabeled chests than uncovered categories
  if (uncoveredCats.length > unlabeled.length) {
    if (unlabeled.length === 1) {
      const chosen = unlabeled.splice(0, 1)[0]
      assignments.set(chosen.id, {
        role: 'group',
        categories: [...new Set([...uncoveredCats, 'misc'])],
        label: 'Misc',
        fromSign: false,
        manual: false,
        acceptsUnassigned: true
      })
      return assignments
    }
    if (unlabeled.length === 2 || unlabeled.length === 3) {
      const preset = unlabeled.length === 2 ? TWO_BUCKETS : THREE_BUCKETS
      const uncoveredSet = new Set(uncoveredCats)
      const activeBuckets = preset
        .map(b => ({
          label: b.label,
          categories: b.categories.filter(cat => !isCategoryCoveredByAssignments(cat, assignments) && (uncoveredSet.has(cat) || cat === 'misc' || preset.length === unlabeled.length))
        }))
        .filter(b => b.categories.some(cat => uncoveredSet.has(cat)) || (b.categories.includes('misc') && (demand.misc || 0) > 0))

      // Ensure every uncovered category lands in at least one active bucket
      const coveredInBuckets = new Set(activeBuckets.flatMap(b => b.categories))
      for (const cat of uncoveredCats) {
        if (!coveredInBuckets.has(cat) && activeBuckets.length) {
          activeBuckets[activeBuckets.length - 1].categories.push(cat)
          coveredInBuckets.add(cat)
        }
      }

      if (activeBuckets.length > 0 && activeBuckets.length <= unlabeled.length) {
        for (const bucket of activeBuckets) {
          const chosen = pickBestChestForCategories(bucket.categories)
          if (!chosen) break
          assignments.set(chosen.id, {
            role: 'group',
            categories: [...new Set(bucket.categories)],
            label: bucket.label,
            fromSign: false,
            manual: false,
            ...(bucket.categories.includes('misc') ? { acceptsUnassigned: true } : {})
          })
        }
        for (const rem of unlabeled) {
          assignments.set(rem.id, {
            role: 'overflow',
            category: 'misc',
            label: 'Misc',
            fromSign: false,
            manual: false,
            acceptsUnassigned: true
          })
        }
        return assignments
      }
    }
  }

  const reserveMisc = (unlabeled.length >= 4 && !hasMiscChest) ? 1 : 0

  // Round 1: 1 primary chest per needed category (highest demand first)
  for (const cat of uncoveredCats) {
    if (unlabeled.length <= reserveMisc) break
    if ((capByCat[cat] || 0) > 0) continue
    const chosen = pickBestChestForCategories([cat])
    if (!chosen) break
    assignments.set(chosen.id, { role: 'category', category: cat, label: formatCategoryLabel(cat), fromSign: false, manual: false })
    capByCat[cat] = (capByCat[cat] || 0) + Math.max(20, (chosen.live?.capacity || 27) - 4)
  }

  // Round 2: overflow chests for categories exceeding their assigned slot capacity
  for (const cat of neededCats) {
    while (unlabeled.length > reserveMisc && demand[cat] > (capByCat[cat] || 0)) {
      const chosen = pickBestChestForCategories([cat])
      if (!chosen) break
      assignments.set(chosen.id, { role: 'category', category: cat, label: formatCategoryLabel(cat), fromSign: false, manual: false })
      capByCat[cat] = (capByCat[cat] || 0) + Math.max(20, (chosen.live?.capacity || 27) - 4)
    }
  }

  // Leftover unlabeled chests become Misc / Overflow (accepting any unassigned categories)
  for (const rem of unlabeled) {
    assignments.set(rem.id, {
      role: (demand.misc || 0) > 0 ? 'category' : 'overflow',
      category: 'misc',
      label: 'Misc',
      fromSign: false,
      manual: false,
      acceptsUnassigned: true
    })
  }

  const remainingUncovered = Object.keys(demand).filter(k => demand[k] > 0 && !isCategoryCoveredByAssignments(k, assignments))
  if (remainingUncovered.length) {
    const miscTarget = [...activeContainers].find(c => {
      const a = assignments.get(c.id)
      return a && a.role !== 'dump' && (a.role === 'overflow' || a.category === 'misc' || a.acceptsUnassigned)
    }) || [...activeContainers].reverse().find(c => assignments.get(c.id)?.role !== 'dump')
    if (miscTarget) assignments.get(miscTarget.id).acceptsUnassigned = true
  }

  return assignments
}

function serializeRoomChests (containers, assignments, { dimension = 'overworld' } = {}) {
  const out = {}
  let dumpChestId = null
  for (const c of containers) {
    const a = assignments.get(c.id) || { role: 'overflow', category: 'misc', label: 'Misc', fromSign: false, manual: false }
    if (a.role === 'dump') dumpChestId = c.id
    out[c.id] = {
      id: c.id,
      dimension,
      at: { ...c.primaryPos },
      positions: c.positions.map(p => ({ ...p })),
      isDouble: c.isDouble,
      isCopper: c.isCopper,
      block: c.name,
      role: a.role,
      category: a.category || 'misc',
      ...(a.categories ? { categories: [...a.categories] } : {}),
      ...(a.patternId ? { patternId: a.patternId } : {}),
      ...(a.itemTokens ? { itemTokens: a.itemTokens } : {}),
      ...(a.acceptsUnassigned ? { acceptsUnassigned: true } : {}),
      ...(c.live?.unreachable ? { unreachable: true, unreachableAt: c.live.unreachableAt || Date.now() } : {}),
      label: a.label || formatCategoryLabel(a.category),
      fromSign: Boolean(a.fromSign),
      manual: Boolean(a.manual),
      signText: c.sign?.rawText || '',
      capacity: c.live?.capacity || (c.isDouble ? 54 : 27),
      freeSlots: c.live?.freeSlots ?? (c.isDouble ? 54 : 27),
      items: { ...(c.live?.items || {}) }
    }
  }
  return { chests: out, dumpChestId }
}

function mergeRoomChests (savedChests = {}, scannedChests = {}, { origin, radius = 12, maxVertical = 4, dimension = 'overworld', aborted = false, scannedIds = null } = {}) {
  const merged = {}
  const hKeep = radius + 2
  const vKeep = maxVertical + 2
  for (const [id, prev] of Object.entries(savedChests || {})) {
    if (!prev) continue
    const prevDim = prev.dimension || 'overworld'
    if (prevDim !== dimension) {
      merged[id] = prev
      continue
    }
    const p = prev.at
    const distXZ = (p && origin) ? Math.hypot(p.x - origin.x, p.z - origin.z) : 0
    const distY = (p && origin) ? Math.abs(p.y - origin.y) : 0
    if (distXZ > hKeep || distY > vKeep) {
      merged[id] = prev
      continue
    }
    if (aborted && scannedIds && !scannedIds.has(id)) {
      merged[id] = prev
    }
  }
  for (const [id, cur] of Object.entries(scannedChests || {})) {
    if (aborted && scannedIds && !scannedIds.has(id) && merged[id]) continue
    merged[id] = cur
  }
  return merged
}

function resolveRoomCenter (st, origin, scannedCount, radius, dimension) {
  const oldCenter = st?.roomCenter
  if (oldCenter && Number.isFinite(oldCenter.x) && Number.isFinite(oldCenter.z)) {
    const oldDim = oldCenter.dimension || 'overworld'
    const distFromOld = oldDim === dimension
      ? Math.hypot(origin.x - oldCenter.x, origin.z - oldCenter.z)
      : Infinity
    if (distFromOld > radius + 8) {
      const oldChestsCount = Object.values(st?.chests || {}).filter(c => {
        if (!c?.at || (c.dimension || 'overworld') !== oldDim) return false
        return Math.hypot(c.at.x - oldCenter.x, c.at.z - oldCenter.z) <= (st.radius || radius) + 4
      }).length
      if (oldChestsCount > scannedCount) {
        return oldCenter
      }
    }
  }
  return { x: origin.x, y: origin.y, z: origin.z, dimension }
}

function orderDestIdsNearest (destIds, containersById, startPos) {
  if (!Array.isArray(destIds) || destIds.length <= 1 || !startPos) return destIds || []
  const remaining = [...destIds]
  const ordered = []
  let curX = startPos.x
  let curY = startPos.y
  let curZ = startPos.z
  while (remaining.length) {
    let bestIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < remaining.length; i++) {
      const c = containersById.get(remaining[i])
      if (!c?.primaryPos) continue
      const d = Math.hypot(c.primaryPos.x - curX, c.primaryPos.y - curY, c.primaryPos.z - curZ)
      if (d < bestDist) {
        bestDist = d
        bestIdx = i
      }
    }
    const pickedId = remaining.splice(bestIdx, 1)[0]
    ordered.push(pickedId)
    const picked = containersById.get(pickedId)
    if (picked?.primaryPos) {
      curX = picked.primaryPos.x
      curY = picked.primaryPos.y
      curZ = picked.primaryPos.z
    }
  }
  return ordered
}

function hasActiveSpecificMatch (roleType, itemName, assignments, customCategories, excludedIds) {
  for (const [id, r] of assignments.entries()) {
    if (r.role !== roleType) continue
    if (excludedIds && excludedIds.has(id)) continue
    if (itemMatchesChestRule(itemName, r, customCategories)) return true
  }
  return false
}

function stackBelongsInChest (stack, chestId, assignments, customCategories, excludedIds = null) {
  const rule = assignments.get(chestId)
  if (!rule || rule.role === 'dump' || rule.role === 'unreachable') return false
  if (rule.role === 'item') return itemMatchesChestRule(stack.name, rule, customCategories)
  if (hasActiveSpecificMatch('item', stack.name, assignments, customCategories, excludedIds)) return false
  if (rule.role === 'pattern') return itemMatchesChestRule(stack.name, rule, customCategories)
  if (hasActiveSpecificMatch('pattern', stack.name, assignments, customCategories, excludedIds)) return false
  const itemCat = classifyItem(stack.name, customCategories)
  if (rule.role === 'category') {
    if (itemCat === rule.category) return true
    if (rule.acceptsUnassigned && !isCategoryCoveredByAssignments(itemCat, assignments)) return true
    return false
  }
  if (rule.role === 'group' && Array.isArray(rule.categories)) {
    if (rule.categories.includes(itemCat)) return true
    if (rule.acceptsUnassigned && !isCategoryCoveredByAssignments(itemCat, assignments)) return true
    return false
  }
  if (rule.role === 'overflow') {
    return !isCategoryCoveredByAssignments(itemCat, assignments)
  }
  return false
}

function pickDestinationIds (entry, containers, assignments, customCategories, fullSet = new Set()) {
  const cat = classifyItem(entry.name, customCategories)
  const usable = containers.filter(c => {
    if (c.live?.unreachable) return false
    const r = assignments.get(c.id)
    if (!r || r.role === 'dump' || r.role === 'unreachable') return false
    if (fullSet.has(c.id)) return false
    const free = c.live?.freeSlots ?? 1
    const hasItem = (c.live?.items?.[entry.name] || 0) > 0
    return free > 0 || hasItem
  })

  const scored = []
  for (const c of usable) {
    const r = assignments.get(c.id)
    const hasItem = (c.live?.items?.[entry.name] || 0) > 0
    const ruleCatMatch = (r.role === 'category' && r.category === cat) ||
      (r.role === 'group' && Array.isArray(r.categories) && r.categories.includes(cat))
    const itemMatch = r.role === 'item' && itemMatchesChestRule(entry.name, r, customCategories)
    const patternMatch = r.role === 'pattern' && itemMatchesChestRule(entry.name, r, customCategories)
    let tier = 99
    if (itemMatch && hasItem) tier = 1
    else if (itemMatch) tier = 2
    else if (patternMatch && hasItem) tier = 3
    else if (patternMatch) tier = 4
    else if (ruleCatMatch && hasItem) tier = 5
    else if (ruleCatMatch) tier = 6
    else if (r.role === 'overflow' || r.acceptsUnassigned || r.category === 'misc') tier = 8
    else if (!r.fromSign && !r.manual && (r.role === 'overflow' || r.acceptsUnassigned) && (c.live?.freeSlots ?? 0) >= (c.live?.capacity ?? 27)) tier = 9
    if (tier < 99) {
      scored.push({ id: c.id, tier, free: c.live?.freeSlots ?? 0 })
    }
  }

  scored.sort((a, b) => a.tier - b.tier || b.free - a.free)
  return scored.map(s => s.id)
}

async function applySignLabels (agent, containers, assignments, { overwriteSigns = false, signal } = {}) {
  const bot = agent.bot
  if (typeof bot.updateSign !== 'function') return 0
  let labeled = 0
  const labeledSignKeys = new Set()
  const walkMoves = createStorageWalkMovements(bot)
  for (const c of containers) {
    if (signal?.aborted) break
    if (c.sign?.inheritedFromColumn) continue
    const a = assignments.get(c.id)
    if (!a?.label) continue
    const targetSign = overwriteSigns ? (c.sign?.signBlock || c.sign?.blankSign) : c.sign?.blankSign
    if (!targetSign) continue
    const signKey = targetSign.position ? posKey(targetSign.position) : null
    if (signKey && labeledSignKeys.has(signKey)) continue
    const sp = toVec3(targetSign.position)
    if (sp.distanceTo(bot.entity.position) > 4) {
      await navigate.goto(bot, new goals.GoalNear(sp.x, sp.y, sp.z, 3), {
        signal,
        movements: walkMoves,
        timeout: 10000,
        attempts: 1,
        legs: false,
        escape: false
      }).catch(() => {})
    }
    try {
      await bot.updateSign(targetSign, a.label)
      if (signKey) labeledSignKeys.add(signKey)
      labeled++
      await sleep(100, signal)
    } catch {}
  }
  return labeled
}

function buildCategoryCounts (containers, assignments) {
  const counts = {}
  for (const c of containers) {
    const a = assignments.get(c.id)
    if (a?.role === 'unreachable') continue
    const key = a?.role === 'dump'
      ? 'dump'
      : (a?.role === 'group' || a?.role === 'pattern'
          ? (a.label || a.patternId || 'group')
          : (a?.category || 'misc'))
    counts[key] = (counts[key] || 0) + 1
  }
  return counts
}

/**
 * Discover and scan every container in the storage room without moving items.
 */
async function scanStorageRoom (agent, { memory, radius = 12, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const origin = toVec3(bot.entity.position)
  const dimension = bot.game?.dimension || 'overworld'
  const containers = discoverStorageContainers(bot, { origin, radius })
  if (!containers.length) {
    return { ok: false, error: `No chests or barrels found within ${radius} blocks.` }
  }

  let totalItems = 0
  const scannedIds = new Set()
  for (const c of containers) {
    if (signal?.aborted) break
    try {
      c.live = await withContainer(agent, c, async (win) => inspectWindow(win), { signal })
      scannedIds.add(c.id)
      totalItems += Object.values(c.live.items).reduce((s, n) => s + n, 0)
    } catch {
      markUnreachable(c, signal, agent)
      if (!signal?.aborted) scannedIds.add(c.id)
      if (!c.live) c.live = { capacity: c.isDouble ? 54 : 27, freeSlots: 0, stacks: [], items: {} }
    }
  }

  const st = memory?.getStorage?.() || {}
  const assignments = assignChestRoles(containers, {
    customCategories: st.customCategories,
    savedChests: st.chests,
    dumpChestId: st.dumpChestId,
    schemaVersion: st.schemaVersion
  })

  const { chests: scannedChests, dumpChestId } = serializeRoomChests(containers, assignments, { dimension })
  const mergedChests = mergeRoomChests(st.chests, scannedChests, {
    origin,
    radius,
    dimension,
    aborted: Boolean(signal?.aborted),
    scannedIds
  })
  const finalDumpChestId = dumpChestId || (st.dumpChestId && mergedChests[st.dumpChestId] && !scannedChests[st.dumpChestId] ? st.dumpChestId : null)
  memory?.updateStorage?.({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    roomCenter: resolveRoomCenter(st, origin, containers.length, radius, dimension),
    radius,
    dumpChestId: finalDumpChestId,
    chests: mergedChests
  })

  for (const sc of Object.values(scannedChests)) {
    const labelText = `${sc.signText || ''} ${sc.label || ''}`
    if (/navy\s*supply/i.test(labelText) && sc.at) {
      memory?.setMineSupplyChest?.({
        x: sc.at.x,
        y: sc.at.y,
        z: sc.at.z,
        dimension,
        label: String(sc.signText || sc.label || 'Navy Supply Chest').replace(/\s+/g, ' ').trim()
      })
      break
    }
  }

  return {
    ok: true,
    chestsScanned: containers.length,
    doubleChests: containers.filter(c => c.isDouble).length,
    totalItems,
    dumpChestId,
    categories: buildCategoryCounts(containers, assignments)
  }
}

/**
 * Full Hybrid Quartermaster sort: scan room, assign categories, protect bot gear via shuttle bag, and organize all chests.
 */
async function sortStorageRoom (agent, { memory, radius = 12, labelSigns = false, overwriteSigns = false, maxPasses = 20, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  if (emptyInventorySlots(bot) < 2) {
    return { ok: false, error: 'Need at least 2 free inventory slots to shuttle items safely.' }
  }

  const origin = toVec3(bot.entity.position)
  const dimension = bot.game?.dimension || 'overworld'
  const containers = discoverStorageContainers(bot, { origin, radius })
  if (!containers.length) {
    return { ok: false, error: `No chests or barrels found within ${radius} blocks.` }
  }
  if (containers.length === 1) {
    return scanStorageRoom(agent, { memory, radius, signal })
  }

  const scannedIds = new Set()
  for (const c of containers) {
    if (signal?.aborted) break
    try {
      c.live = await withContainer(agent, c, async (win) => inspectWindow(win), { signal })
      scannedIds.add(c.id)
    } catch {
      markUnreachable(c, signal, agent)
      if (!signal?.aborted) scannedIds.add(c.id)
      if (!c.live) c.live = { capacity: c.isDouble ? 54 : 27, freeSlots: 0, stacks: [], items: {} }
    }
  }

  const st = memory?.getStorage?.() || {}
  const customCategories = st.customCategories || {}
  const assignments = assignChestRoles(containers, {
    customCategories,
    savedChests: st.chests,
    dumpChestId: st.dumpChestId,
    schemaVersion: st.schemaVersion
  })

  const containersById = new Map(containers.map(c => [c.id, c]))
  const shuttle = createShuttleBag()
  const fullSet = new Set(containers.filter(c => c.live?.unreachable).map(c => c.id))
  const skippedWithdrawByChest = new Map()
  const deadline = Date.now() + 240000
  let itemsMoved = 0
  let stacksMoved = 0

  for (let pass = 0; pass < maxPasses && !signal?.aborted && Date.now() < deadline; pass++) {
    let passMoved = 0

    // 1. Pick up misplaced stacks into shuttle
    for (const src of containers) {
      if (signal?.aborted || Date.now() >= deadline) break
      if (src.live?.unreachable) continue
      if (emptyInventorySlots(bot) <= 1) break
      let skippedSet = skippedWithdrawByChest.get(src.id)
      if (!skippedSet) {
        skippedSet = new Set()
        skippedWithdrawByChest.set(src.id, skippedSet)
      }
      const misplaced = (src.live?.stacks || []).filter(s => !skippedSet.has(itemSig(s)) && !stackBelongsInChest(s, src.id, assignments, customCategories, fullSet))
      if (!misplaced.length) continue

      const touched = await withContainer(agent, src, async (win) => {
        const res = await withdrawMatchingToShuttle(
          win,
          bot,
          shuttle,
          (stack) => !stackBelongsInChest(stack, src.id, assignments, customCategories, fullSet),
          signal,
          skippedSet
        )
        src.live = inspectWindow(win)
        return res
      }, { signal }).catch(() => {
        markUnreachable(src, signal, agent)
        if (src.live?.unreachable) fullSet.add(src.id)
        return { movedStacks: 0, movedItems: 0 }
      })

      if (touched.movedItems > 0) {
        fullSet.delete(src.id)
        passMoved += touched.movedItems
        stacksMoved += touched.movedStacks
      }
      if (emptyInventorySlots(bot) <= 1) break
    }

    // 2. Deposit shuttled items into their target chests
    if (shuttle.hasAny()) {
      let progress = true
      while (shuttle.hasAny() && progress && !signal?.aborted && Date.now() < deadline) {
        progress = false
        const byDest = new Map()
        for (const entry of shuttle.entries()) {
          const destIds = pickDestinationIds(entry, containers, assignments, customCategories, fullSet)
          if (!destIds.length) continue
          const destId = destIds[0]
          if (!byDest.has(destId)) byDest.set(destId, new Set())
          byDest.get(destId).add(entry.sig)
        }
        if (!byDest.size) break

        for (const destId of orderDestIdsNearest([...byDest.keys()], containersById, bot.entity.position)) {
          if (signal?.aborted) break
          const sigSet = byDest.get(destId)
          const dest = containersById.get(destId)
          if (!dest || dest.live?.unreachable) {
            fullSet.add(destId)
            continue
          }
          const beforeCount = shuttle.totalItems()
          await withContainer(agent, dest, async (win) => {
            const dep = await depositShuttleMatching(win, bot, shuttle, e => sigSet.has(e.sig), signal)
            dest.live = inspectWindow(win)
            if (dep.depositedItems > 0) {
              itemsMoved += dep.depositedItems
              progress = true
            } else {
              fullSet.add(destId)
            }
          }, { signal }).catch(() => {
            markUnreachable(dest, signal, agent)
            if (dest.live?.unreachable) fullSet.add(destId)
          })
          if (shuttle.totalItems() < beforeCount) progress = true
        }
      }
    }

    // Safety fallback: return any leftover shuttled items to any chest with space so nothing stays stuck on bot
    if (shuttle.hasAny()) {
      for (const fallback of containers) {
        if (!shuttle.hasAny() || signal?.aborted) break
        if (fallback.live?.unreachable) continue
        await withContainer(agent, fallback, async (win) => {
          const dep = await depositShuttleMatching(win, bot, shuttle, () => true, signal)
          fallback.live = inspectWindow(win)
          itemsMoved += dep.depositedItems
        }, { signal }).catch(() => {
          markUnreachable(fallback, signal, agent)
          fullSet.add(fallback.id)
        })
      }
      break
    }

    if (passMoved === 0) break
  }

  let signsLabeled = 0
  if (labelSigns === true) {
    signsLabeled = await applySignLabels(agent, containers, assignments, { overwriteSigns, signal })
  }

  const { chests: scannedChests, dumpChestId } = serializeRoomChests(containers, assignments, { dimension })
  const mergedChests = mergeRoomChests(st.chests, scannedChests, {
    origin,
    radius,
    dimension,
    aborted: Boolean(signal?.aborted),
    scannedIds
  })
  const finalDumpChestId = dumpChestId || (st.dumpChestId && mergedChests[st.dumpChestId] && !scannedChests[st.dumpChestId] ? st.dumpChestId : null)
  memory?.updateStorage?.({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    roomCenter: resolveRoomCenter(st, origin, containers.length, radius, dimension),
    radius,
    dumpChestId: finalDumpChestId,
    chests: mergedChests
  })

  for (const sc of Object.values(scannedChests)) {
    const labelText = `${sc.signText || ''} ${sc.label || ''}`
    if (/navy\s*supply/i.test(labelText) && sc.at) {
      memory?.setMineSupplyChest?.({
        x: sc.at.x,
        y: sc.at.y,
        z: sc.at.z,
        dimension,
        label: String(sc.signText || sc.label || 'Navy Supply Chest').replace(/\s+/g, ' ').trim()
      })
      break
    }
  }

  return {
    ok: true,
    chestsScanned: containers.length,
    doubleChests: containers.filter(c => c.isDouble).length,
    unreachableChests: containers.filter(c => c.live?.unreachable).length,
    itemsMoved,
    stacksMoved,
    signsLabeled,
    dumpChestId,
    categories: buildCategoryCounts(containers, assignments)
  }
}

/**
 * Copper Golem++ drop-off filing: pull items from dump/copper chest into matching storage chests.
 */
async function fileDumpChest (agent, { memory, x, y, z, radius = 14, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  if (emptyInventorySlots(bot) < 2) {
    return { ok: false, error: 'Need at least 2 free inventory slots to empty the dump chest.' }
  }

  const st = memory?.getStorage?.() || {}
  const customCategories = st.customCategories || {}
  const dimension = bot.game?.dimension || 'overworld'
  const searchOrigin = (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))
    ? new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
    : toVec3(bot.entity.position)

  const containers = discoverStorageContainers(bot, { origin: searchOrigin, radius })
  if (!containers.length) {
    return { ok: false, error: 'No chests found nearby.' }
  }

  let dump = null
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    dump = containers[0]
  } else {
    dump = containers.find(c => c.sign?.parsed?.role === 'dump')
      || (st.dumpChestId ? containers.find(c => c.id === st.dumpChestId) : null)
      || (containers.filter(c => !c.isCopper).length >= 2 ? containers.find(c => c.isCopper) : null)
  }

  if (!dump) {
    return { ok: false, error: 'No dump/inbox chest found. Place a sign reading "Dump", use a copper chest, or set one with set_dump.' }
  }

  const destinations = containers.filter(c => c.id !== dump.id)
  const needsDestScan = destinations.some(c => !(st.chests?.[c.id] && Array.isArray(st.chests[c.id].positions) && st.chests[c.id].items))
  const shuttle = createShuttleBag()
  const skippedDumpSigs = new Set()
  let batch0Picked = null

  // Fast open-first check on dump chest (also pulls batch 0 right away when destinations are already cached)
  dump.live = await withContainer(agent, dump, async (win) => {
    const inspected = inspectWindow(win)
    if (inspected.stacks.length > 0 && destinations.length > 0 && !needsDestScan && emptyInventorySlots(bot) > 1) {
      batch0Picked = await withdrawMatchingToShuttle(win, bot, shuttle, () => true, signal, skippedDumpSigs)
      return inspectWindow(win)
    }
    return inspected
  }, { signal }).catch(() => null)
  if (!dump.live) return { ok: false, error: `Could not open dump chest at ${dump.id}.` }
  if (!dump.live.stacks.length && !shuttle.hasAny()) {
    return { ok: true, status: 'empty', moved: 0, stacksMoved: 0, dumpChestId: dump.id }
  }

  if (!destinations.length) {
    return { ok: false, error: 'No destination storage chests found near the dump chest.' }
  }

  // Populate live info from saved index or scan missing sibling chests
  for (const c of destinations) {
    const saved = st.chests?.[c.id]
    if (saved && Array.isArray(saved.positions) && saved.items) {
      c.live = {
        capacity: saved.capacity || (c.isDouble ? 54 : 27),
        freeSlots: saved.freeSlots ?? (c.isDouble ? 54 : 27),
        stacks: Object.entries(saved.items).map(([name, count]) => ({ name, count })),
        items: { ...saved.items },
        ...(isSavedUnreachable(saved) ? { unreachable: true, unreachableAt: saved.unreachableAt } : {})
      }
    } else {
      c.live = await withContainer(agent, c, async (win) => inspectWindow(win), { signal }).catch(() => {
        const mark = !signal?.aborted && !(agent?.safety?.busy || agent?.safety?.recentlyIntervened?.(5000))
        return {
          capacity: c.isDouble ? 54 : 27,
          freeSlots: 0,
          stacks: [],
          items: {},
          unreachable: mark,
          ...(mark ? { unreachableAt: Date.now() } : {})
        }
      })
    }
  }

  const assignments = assignChestRoles(containers, {
    customCategories,
    savedChests: st.chests,
    dumpChestId: dump.id,
    schemaVersion: st.schemaVersion
  })

  const destsById = new Map(destinations.map(c => [c.id, c]))
  const fullSet = new Set(destinations.filter(c => c.live?.unreachable).map(c => c.id))
  const usedDests = new Set()
  let moved = 0
  let stacksMoved = 0

  for (let batch = 0; batch < 6 && !signal?.aborted; batch++) {
    let picked
    if (batch === 0 && batch0Picked !== null) {
      picked = batch0Picked
    } else {
      if (emptyInventorySlots(bot) <= 1) break
      picked = await withContainer(agent, dump, async (win) => {
        const res = await withdrawMatchingToShuttle(win, bot, shuttle, () => true, signal, skippedDumpSigs)
        dump.live = inspectWindow(win)
        return res
      }, { signal }).catch(() => ({ movedStacks: 0, movedItems: 0 }))
    }

    stacksMoved += picked.movedStacks
    if (!shuttle.hasAny()) break

    let progress = true
    while (shuttle.hasAny() && progress && !signal?.aborted) {
      progress = false
      const byDest = new Map()
      for (const entry of shuttle.entries()) {
        const destIds = pickDestinationIds(entry, destinations, assignments, customCategories, fullSet)
        if (!destIds.length) continue
        const destId = destIds[0]
        if (!byDest.has(destId)) byDest.set(destId, new Set())
        byDest.get(destId).add(entry.sig)
      }
      if (!byDest.size) break

      for (const destId of orderDestIdsNearest([...byDest.keys()], destsById, bot.entity.position)) {
        if (signal?.aborted) break
        const sigSet = byDest.get(destId)
        const dest = destsById.get(destId)
        if (!dest || dest.live?.unreachable) {
          fullSet.add(destId)
          continue
        }
        await withContainer(agent, dest, async (win) => {
          const dep = await depositShuttleMatching(win, bot, shuttle, e => sigSet.has(e.sig), signal)
          dest.live = inspectWindow(win)
          if (dep.depositedItems > 0) {
            moved += dep.depositedItems
            usedDests.add(destId)
            progress = true
          } else {
            fullSet.add(destId)
          }
        }, { signal }).catch(() => {
          markUnreachable(dest, signal, agent)
          fullSet.add(destId)
        })
      }
    }

    // If anything didn't fit in any destination chest, return it safely to the dump chest and stop
    if (shuttle.hasAny()) {
      await withContainer(agent, dump, async (win) => {
        await depositShuttleMatching(win, bot, shuttle, () => true, signal)
        dump.live = inspectWindow(win)
      }, { signal }).catch(() => {})
      break
    }

    if (!dump.live.stacks.some(s => !skippedDumpSigs.has(itemSig(s)))) break
  }

  const serialized = serializeRoomChests(containers, assignments, { dimension })
  const mergedChests = mergeRoomChests(st.chests, serialized.chests, {
    origin: dump.primaryPos,
    radius,
    dimension,
    aborted: Boolean(signal?.aborted)
  })
  memory?.updateStorage?.({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    roomCenter: resolveRoomCenter(st, dump.primaryPos, containers.length, radius, dimension),
    radius,
    dumpChestId: dump.id,
    chests: mergedChests
  })

  return {
    ok: true,
    status: moved > 0 ? 'filed' : 'no_room',
    moved,
    stacksMoved,
    destinationsUsed: usedDests.size,
    dumpChestId: dump.id
  }
}

/**
 * Upsert any opened chest/barrel/copper chest into memory's storage index so every chest Navy has ever opened
 * becomes searchable for resupply, crafting ingredients, and fetch operations.
 */
function recordOpenedChest (memory, bot, block, contents = [], { capacity, freeSlots } = {}) {
  if (!memory || typeof memory.getStorage !== 'function' || typeof memory.updateStorage !== 'function') return null
  if (!block || !block.position || !SORTABLE_SET.has(block.name)) return null
  const pair = getPairedChestBlock(bot, block)
  const p1 = toVec3(block.position)
  const p2 = pair ? toVec3(pair.position) : null
  const k1 = posKey(p1)
  const k2 = p2 ? posKey(p2) : null
  const id = (k2 && k2 < k1) ? k2 : k1
  const positions = p2
    ? (k2 < k1 ? [{ x: p2.x, y: p2.y, z: p2.z }, { x: p1.x, y: p1.y, z: p1.z }] : [{ x: p1.x, y: p1.y, z: p1.z }, { x: p2.x, y: p2.y, z: p2.z }])
    : [{ x: p1.x, y: p1.y, z: p1.z }]
  const isDouble = Boolean(p2) || (Number.isFinite(capacity) && capacity > 27)
  const isCopper = COPPER_CHEST_SET.has(block.name)
  const dimension = bot?.game?.dimension || 'overworld'
  const st = memory.getStorage() || {}
  const prev = st.chests?.[id] || {}
  const stacks = (contents || []).filter(Boolean)
  const items = summarizeStacks(stacks)
  const cap = Number.isFinite(capacity) ? capacity : (prev.capacity || (isDouble ? 54 : 27))
  const free = Number.isFinite(freeSlots) ? freeSlots : Math.max(0, cap - stacks.length)
  const entry = {
    ...prev,
    id,
    dimension,
    at: { ...positions[0] },
    positions,
    isDouble,
    isCopper,
    block: block.name,
    role: prev.role || 'overflow',
    category: prev.category || 'misc',
    label: prev.label || formatCategoryLabel(prev.category || 'misc'),
    fromSign: Boolean(prev.fromSign),
    manual: Boolean(prev.manual),
    signText: prev.signText || '',
    capacity: cap,
    freeSlots: free,
    items
  }
  delete entry.unreachable
  delete entry.unreachableAt
  const nextChests = { ...(st.chests || {}), [id]: entry }
  memory.updateStorage({ chests: nextChests })
  return entry
}

function getContainerCanonicalId (bot, blockOrPos) {
  if (!blockOrPos) return null
  const p = blockOrPos.position || blockOrPos
  if (!Number.isFinite(p?.x) || !Number.isFinite(p?.z)) return null
  const p1 = toVec3(p)
  const block = blockOrPos.blockEntity || blockOrPos.entity ? blockOrPos : bot?.blockAt?.(p1)
  const pair = block ? getPairedChestBlock(bot, block) : null
  const p2 = pair ? toVec3(pair.position) : null
  const k1 = posKey(p1)
  const k2 = p2 ? posKey(p2) : null
  return (k2 && k2 < k1) ? k2 : k1
}

/**
 * Instant memory lookup of stored items or categories without walking to every chest.
 * When `origin` is provided, matching chests are sorted nearest-first.
 * Supports `excludeChestIds` / `excludeNearPos` so delivery jobs never pull from the destination chest.
 */
function findInStorage (memory, { item, category, dimension = null, origin = null, excludeChestIds = null, excludeNearPos = null } = {}) {
  const st = memory?.getStorage?.() || {}
  const chests = Object.values(st.chests || {})
  if (!chests.length) {
    return { ok: false, error: 'Storage room is not indexed yet. Run scan or sort first.', locations: [] }
  }

  const excludedSet = excludeChestIds
    ? (excludeChestIds instanceof Set ? excludeChestIds : new Set([...excludeChestIds].filter(Boolean)))
    : null
  const exclRadius = excludeNearPos ? Math.max(0.5, Number(excludeNearPos.radius ?? 2)) : 0
  const isExcludedChest = (c) => {
    if (!c) return true
    if (excludedSet && excludedSet.has(c.id)) return true
    if (excludeNearPos && Number.isFinite(excludeNearPos.x) && Number.isFinite(excludeNearPos.z) && c.at) {
      if (!excludeNearPos.dimension || (c.dimension || 'overworld') === excludeNearPos.dimension) {
        if (Math.hypot(c.at.x - excludeNearPos.x, (c.at.y ?? excludeNearPos.y ?? 0) - (excludeNearPos.y ?? c.at.y ?? 0), c.at.z - excludeNearPos.z) <= exclRadius) {
          return true
        }
      }
    }
    return false
  }

  const qItem = item ? String(item).toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_').trim() : ''
  const qCat = category ? String(category).toLowerCase().trim() : ''
  const locations = []
  let totalCount = 0

  for (const c of chests) {
    if (isSavedUnreachable(c)) continue
    if (isExcludedChest(c)) continue
    if (dimension && (c.dimension || 'overworld') !== dimension) continue
    const chestCatMatch = Boolean(qCat) && (
      c.category === qCat ||
      (c.role === 'group' && Array.isArray(c.categories) && c.categories.includes(qCat))
    )
    const matchedItems = {}
    for (const [name, cnt] of Object.entries(c.items || {})) {
      const lower = name.toLowerCase()
      const itemHit = qItem && (
        qItem === '_log'
          ? (lower.includes('_log') && !/^stripped_/.test(lower))
          : (lower === qItem || lower.includes(qItem))
      )
      const catHit = qCat && classifyItem(lower, st.customCategories) === qCat
      if ((qItem && itemHit) || (!qItem && qCat && (catHit || chestCatMatch))) {
        matchedItems[name] = cnt
        totalCount += cnt
      }
    }
    const categoryChestMatch = !qItem && chestCatMatch && !Object.keys(matchedItems).length
    if (Object.keys(matchedItems).length || categoryChestMatch) {
      locations.push({
        chestId: c.id,
        at: c.at,
        label: c.label || c.category,
        category: c.category,
        items: matchedItems
      })
    }
  }

  if (origin && Number.isFinite(origin.x) && Number.isFinite(origin.z) && locations.length > 1) {
    const oy = Number.isFinite(origin.y) ? origin.y : 64
    locations.sort((a, b) => {
      const da = a?.at ? Math.hypot(a.at.x - origin.x, (a.at.y ?? oy) - oy, a.at.z - origin.z) : Infinity
      const db = b?.at ? Math.hypot(b.at.x - origin.x, (b.at.y ?? oy) - oy, b.at.z - origin.z) : Infinity
      return da - db
    })
  }

  return {
    ok: locations.length > 0,
    query: item || category,
    totalCount,
    locations
  }
}

/**
 * Withdraw a requested item (exact or fuzzy match) from remembered storage chests (nearest chest first).
 */
async function fetchFromStorage (agent, { memory, item, count = 1, radius = 14, maxDistance = null, rescanOnMiss = true, exactOnly = false, excludeChestIds = null, excludeNearPos = null, allowDiamondGear = true, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  if (!item) return { ok: false, error: 'Specify which item to fetch from storage.' }

  const dimension = bot.game?.dimension || 'overworld'
  const origin = bot.entity.position
  const filterLocs = (res) => {
    if (!Number.isFinite(maxDistance) || !res?.locations) return res
    const pos = bot.entity.position
    const filtered = res.locations.filter(loc =>
      loc?.at && Number.isFinite(loc.at.x) && Number.isFinite(loc.at.z) &&
      Math.hypot(loc.at.x - pos.x, loc.at.z - pos.z) <= maxDistance
    )
    return { ...res, ok: filtered.length > 0, locations: filtered }
  }

  let lookup = filterLocs(findInStorage(memory, { item, dimension, origin, excludeChestIds, excludeNearPos }))
  if ((!lookup.ok || !lookup.locations.length) && rescanOnMiss !== false) {
    const scan = await scanStorageRoom(agent, { memory, radius, signal })
    if (scan.ok) lookup = filterLocs(findInStorage(memory, { item, dimension, origin, excludeChestIds, excludeNearPos }))
  }
  if (!lookup.ok || !lookup.locations.length) {
    return { ok: false, error: `Could not find "${item}" in storage.` }
  }

  const st = memory.getStorage()
  const want = (!Number.isFinite(Number(count)) || Number(count) <= 0) ? 64 : Number(count)
  let remaining = want
  let fetched = 0
  let actualName = null
  const fromChests = []
  const qLower = String(item).toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_').trim()

  for (const loc of lookup.locations) {
    if (remaining <= 0 || signal?.aborted) break
    if (emptyInventorySlots(bot) === 0) break
    const chestMeta = st.chests?.[loc.chestId]
    const container = {
      id: loc.chestId,
      primaryPos: loc.at,
      positions: chestMeta?.positions || [loc.at]
    }
    try {
      await withContainer(agent, container, async (win) => {
        const stacks = (win.containerItems?.() || []).filter(Boolean)
        stacks.sort((a, b) => (a.name === qLower ? 0 : 1) - (b.name === qLower ? 0 : 1))
        for (const stack of stacks) {
          if (remaining <= 0 || signal?.aborted || emptyInventorySlots(bot) === 0) break
          if (qLower === '_log') {
            if (!stack.name.includes('_log') || /^stripped_/.test(stack.name)) continue
          } else if (exactOnly ? stack.name !== qLower : (stack.name !== qLower && !stack.name.includes(qLower))) {
            continue
          }
          if (!allowDiamondGear && (isProtectedCommunalGear(stack.name) || stack.name === 'diamond' || stack.name === 'netherite_ingot')) continue
          const take = Math.min(stack.count, remaining)
          await win.withdraw(stack.type, stack.metadata ?? null, take, stack.nbt)
          fetched += take
          remaining -= take
          actualName = actualName || stack.name
        }
        const live = inspectWindow(win)
        if (chestMeta) {
          chestMeta.items = live.items
          chestMeta.freeSlots = live.freeSlots
        }
        fromChests.push(loc.chestId)
      }, { signal })
    } catch {}
  }

  memory.updateStorage({ chests: st.chests })
  if (!fetched) {
    return { ok: false, error: `Found storage records for "${item}" but could not withdraw any (inventory full or chest moved).` }
  }
  return { ok: true, item: actualName || item, fetched, fromChests }
}

function resolveTargetContainer (bot, { x, y, z, radius = 12 } = {}) {
  const origin = (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))
    ? new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
    : toVec3(bot.entity.position)
  const list = discoverStorageContainers(bot, { origin, radius: Number.isFinite(x) ? 4 : radius })
  return list[0] || null
}

function setDumpChest (agent, { memory, x, y, z, radius = 12 } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  const target = resolveTargetContainer(bot, { x, y, z, radius })
  if (!target) return { ok: false, error: 'No chest found nearby to set as the dump chest.' }
  memory.setDumpChest(target.id, {
    id: target.id,
    at: target.primaryPos,
    positions: target.positions,
    isDouble: target.isDouble,
    isCopper: target.isCopper,
    block: target.name
  })
  return { ok: true, dumpChestId: target.id, at: target.primaryPos }
}

function setChestCategory (agent, { memory, category, item, x, y, z, radius = 12 } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  const target = resolveTargetContainer(bot, { x, y, z, radius })
  if (!target) return { ok: false, error: 'No chest found nearby to configure.' }

  if (item) {
    const parsed = parseSignLabel(item)
    const rule = parsed?.role === 'item'
      ? parsed
      : { role: 'item', itemTokens: [String(item).toLowerCase().replace(/\s+/g, '_')], category: classifyItem(item), label: item }
    memory.setChestRule(target.id, {
      id: target.id,
      at: target.primaryPos,
      positions: target.positions,
      ...rule
    })
    return { ok: true, chestId: target.id, at: target.primaryPos, rule }
  }

  const parsedCat = parseSignLabel(category || 'misc')
  const rule = parsedCat?.role === 'pattern'
    ? {
        role: 'pattern',
        patternId: parsedCat.patternId,
        category: parsedCat.category,
        label: parsedCat.label
      }
    : {
        role: 'category',
        category: parsedCat?.category || 'misc',
        label: formatCategoryLabel(parsedCat?.category || 'misc')
      }
  memory.setChestRule(target.id, {
    id: target.id,
    at: target.primaryPos,
    positions: target.positions,
    ...rule
  })
  return { ok: true, chestId: target.id, at: target.primaryPos, rule }
}

async function labelStorageSigns (agent, { memory, radius = 12, overwriteSigns = false, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  const origin = toVec3(bot.entity.position)
  const dimension = bot.game?.dimension || 'overworld'
  const containers = discoverStorageContainers(bot, { origin, radius })
  if (!containers.length) return { ok: false, error: 'No chests found nearby.' }

  const st = memory?.getStorage?.() || {}
  const scannedIds = new Set()
  for (const c of containers) {
    if (signal?.aborted) break
    const saved = st.chests?.[c.id]
    if (saved && Array.isArray(saved.positions) && saved.items) {
      c.live = {
        capacity: saved.capacity || (c.isDouble ? 54 : 27),
        freeSlots: saved.freeSlots ?? (c.isDouble ? 54 : 27),
        stacks: Object.entries(saved.items).map(([name, count]) => ({ name, count })),
        items: { ...saved.items },
        ...(isSavedUnreachable(saved) ? { unreachable: true, unreachableAt: saved.unreachableAt } : {})
      }
    } else {
      try {
        c.live = await withContainer(agent, c, async (win) => inspectWindow(win), { signal })
        scannedIds.add(c.id)
      } catch {
        markUnreachable(c, signal, agent)
        if (!signal?.aborted) scannedIds.add(c.id)
        if (!c.live) c.live = { capacity: c.isDouble ? 54 : 27, freeSlots: 0, stacks: [], items: {} }
      }
    }
  }

  const assignments = assignChestRoles(containers, {
    customCategories: st.customCategories,
    savedChests: st.chests,
    dumpChestId: st.dumpChestId,
    schemaVersion: st.schemaVersion
  })
  const labeled = await applySignLabels(agent, containers, assignments, { overwriteSigns, signal })
  if (scannedIds.size > 0) {
    const serialized = serializeRoomChests(containers, assignments, { dimension })
    const mergedChests = mergeRoomChests(st.chests, serialized.chests, {
      origin,
      radius,
      dimension,
      aborted: Boolean(signal?.aborted),
      scannedIds
    })
    memory?.updateStorage?.({
      schemaVersion: STORAGE_SCHEMA_VERSION,
      roomCenter: resolveRoomCenter(st, origin, containers.length, radius, dimension),
      radius,
      dumpChestId: serialized.dumpChestId || st.dumpChestId || null,
      chests: mergedChests
    })
  }
  return { ok: true, signsLabeled: labeled }
}

/**
 * Unload carried surplus resources directly from the bot's backpack into matching category chests in the storage room.
 * Honors optional category (e.g. "wood") or item (e.g. "log") filters and keeps a small emergency reserve of planks/sticks.
 */
async function unloadToStorageRoom (agent, { memory, radius = 14, category = null, item = null, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const st = memory?.getStorage?.() || {}
  const customCategories = st.customCategories || {}
  const dimension = bot.game?.dimension || 'overworld'
  const origin = toVec3(bot.entity.position)
  const containers = discoverStorageContainers(bot, { origin, radius })
  if (!containers.length) {
    return { ok: false, error: 'No chests found nearby to unload into.' }
  }

  for (const c of containers) {
    const saved = st.chests?.[c.id]
    if (saved && Array.isArray(saved.positions) && saved.items) {
      c.live = {
        capacity: saved.capacity || (c.isDouble ? 54 : 27),
        freeSlots: saved.freeSlots ?? (c.isDouble ? 54 : 27),
        stacks: Object.entries(saved.items).map(([name, count]) => ({ name, count })),
        items: { ...saved.items },
        ...(isSavedUnreachable(saved) ? { unreachable: true, unreachableAt: saved.unreachableAt } : {})
      }
    } else {
      c.live = await withContainer(agent, c, async (win) => inspectWindow(win), { signal }).catch(() => {
        const mark = !signal?.aborted && !(agent?.safety?.busy || agent?.safety?.recentlyIntervened?.(5000))
        return {
          capacity: c.isDouble ? 54 : 27,
          freeSlots: 0,
          stacks: [],
          items: {},
          unreachable: mark,
          ...(mark ? { unreachableAt: Date.now() } : {})
        }
      })
    }
  }

  const assignments = assignChestRoles(containers, {
    customCategories,
    savedChests: st.chests,
    dumpChestId: st.dumpChestId,
    schemaVersion: st.schemaVersion
  })
  const destinations = containers.filter(c => assignments.get(c.id)?.role !== 'dump' && !c.live?.unreachable)
  const usableDests = destinations.length ? destinations : containers.filter(c => !c.live?.unreachable)
  const usableById = new Map(usableDests.map(c => [c.id, c]))

  const wantCategory = category ? String(category).trim().toLowerCase() : null
  const wantItem = item ? String(item).trim().toLowerCase().replace(/\s+/g, '_') : null
  const explicitPlanks = Boolean(wantItem && (wantItem === 'planks' || wantItem.endsWith('_planks')))
  const explicitSticks = Boolean(wantItem && (wantItem === 'stick' || wantItem === 'sticks'))

  const matchesUnloadFilter = (it) => {
    if (!it || !(it.count > 0)) return false
    if (SURPLUS_KEEP_RE.test(it.name)) return false
    if (wantItem) {
      if (wantItem === 'log' || wantItem === 'logs') return isLogItemName(it.name)
      if (wantItem === 'planks') return it.name.endsWith('_planks')
      if (wantItem === 'sticks') return it.name === 'stick'
      return it.name === wantItem || it.name.includes(wantItem)
    }
    if (wantCategory) {
      return classifyItem(it.name, customCategories) === wantCategory
    }
    return true
  }

  const computeDepositPlan = () => {
    const items = (bot.inventory?.items?.() || []).filter(matchesUnloadFilter)
    let reservePlanksLeft = explicitPlanks ? 0 : 8
    let reserveSticksLeft = explicitSticks ? 0 : 8
    const plan = []
    for (const it of items) {
      let amount = it.count || 0
      if (reservePlanksLeft > 0 && it.name.endsWith('_planks')) {
        const keep = Math.min(amount, reservePlanksLeft)
        reservePlanksLeft -= keep
        amount -= keep
      } else if (reserveSticksLeft > 0 && it.name === 'stick') {
        const keep = Math.min(amount, reserveSticksLeft)
        reserveSticksLeft -= keep
        amount -= keep
      }
      if (amount > 0) plan.push({ item: it, amount })
    }
    return plan
  }

  const initialPlan = computeDepositPlan()
  if (!initialPlan.length) {
    return { ok: true, status: 'nothing_to_unload', moved: 0, deposited: {}, chestsUsed: 0 }
  }

  const fullSet = new Set(containers.filter(c => c.live?.unreachable).map(c => c.id))
  const usedChests = new Set()
  const deposited = {}
  let moved = 0

  for (let pass = 0; pass < 3 && !signal?.aborted; pass++) {
    const remainingPlan = computeDepositPlan()
    if (!remainingPlan.length) break
    const byDest = new Map()
    for (const entry of remainingPlan) {
      const destIds = pickDestinationIds({ name: entry.item.name }, usableDests, assignments, customCategories, fullSet)
      if (!destIds.length) continue
      const destId = destIds[0]
      if (!byDest.has(destId)) byDest.set(destId, [])
      byDest.get(destId).push(entry)
    }
    if (!byDest.size) break

    let passMoved = 0
    for (const destId of orderDestIdsNearest([...byDest.keys()], usableById, bot.entity.position)) {
      if (signal?.aborted) break
      const entriesForDest = byDest.get(destId)
      const dest = usableById.get(destId)
      if (!dest || dest.live?.unreachable) {
        fullSet.add(destId)
        continue
      }
      await withContainer(agent, dest, async (win) => {
        let chestDeposited = 0
        for (const { item: it, amount: plannedCount } of entriesForDest) {
          if (signal?.aborted) break
          const liveItem = (bot.inventory?.items?.() || []).find(cur =>
            cur && cur.name === it.name && cur.type === it.type &&
            (cur.metadata ?? 0) === (it.metadata ?? 0) && stableNbtKey(cur.nbt) === stableNbtKey(it.nbt)
          )
          if (!liveItem || !(liveItem.count > 0)) continue
          const putCount = Math.min(liveItem.count, plannedCount)
          if (putCount <= 0) continue
          const itemName = liveItem.name
          try {
            await win.deposit(liveItem.type, liveItem.metadata ?? null, putCount, liveItem.nbt)
            deposited[itemName] = (deposited[itemName] || 0) + putCount
            moved += putCount
            chestDeposited += putCount
            passMoved += putCount
          } catch {
            fullSet.add(destId)
            break
          }
        }
        dest.live = inspectWindow(win)
        if (chestDeposited > 0) usedChests.add(destId)
      }, { signal }).catch(() => {
        markUnreachable(dest, signal, agent)
        fullSet.add(destId)
      })
    }
    if (passMoved === 0) break
  }

  const serialized = serializeRoomChests(containers, assignments, { dimension })
  const mergedChests = mergeRoomChests(st.chests, serialized.chests, {
    origin,
    radius,
    dimension,
    aborted: Boolean(signal?.aborted)
  })
  memory?.updateStorage?.({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    roomCenter: st.roomCenter || resolveRoomCenter(st, containers[0].primaryPos, containers.length, radius, dimension),
    radius,
    dumpChestId: st.dumpChestId ?? null,
    chests: mergedChests
  })

  return {
    ok: moved > 0,
    status: moved > 0 ? 'unloaded' : 'no_room',
    moved,
    deposited,
    chestsUsed: usedChests.size,
    ...(moved === 0 ? { error: 'Could not deposit items into nearby storage chests (chests full or unreachable).' } : {})
  }
}

module.exports = {
  COPPER_CHESTS,
  SORTABLE_CONTAINERS,
  posKey,
  getPairedChestBlock,
  getContainerCanonicalId,
  readSignForPositions,
  discoverStorageContainers,
  withContainer,
  createShuttleBag,
  assignChestRoles,
  scanStorageRoom,
  sortStorageRoom,
  fileDumpChest,
  recordOpenedChest,
  findInStorage,
  fetchFromStorage,
  setDumpChest,
  setChestCategory,
  labelStorageSigns,
  unloadToStorageRoom
}
