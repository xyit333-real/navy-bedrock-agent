'use strict'
const fs = require('fs')
const path = require('path')

const DEFAULT_MEMORY_PATH = path.resolve(__dirname, '..', '.memory.json')
const DEFAULT_RULES = {
  stayNearPlayers: true,
  maxWanderRadius: 48,
  depositStone: true,
  noHandMining: true,
  custom: {}
}
const DEFAULT_NOTES = {
  proximity_protocol: 'Stay within 48 blocks of players instead of wandering far on your own.'
}
const DEFAULT_STORAGE = {
  schemaVersion: 1,
  roomCenter: null,
  radius: 12,
  dumpChestId: null,
  customCategories: {},
  chests: {},
  updatedAt: null
}
const DEFAULT_WAYPOINTS = { nodes: [], edges: [] }
const MAX_WAYPOINT_NODES = 160
const MAX_WAYPOINT_EDGES = 480
const MAX_LANDMARKS = 48
const MAX_LAST_DELIVERY_TARGETS = 16
const MAX_NOTES = 40
const MAX_SPAWNER_NOTES = 12
const MAX_PLAYER_LOCATIONS = 32
const PLAYER_LOCATION_TTL_MS = 14 * 24 * 60 * 60 * 1000
const PINNED_NOTE_KEYS = new Set([
  'proximity_protocol',
  'door_protocol',
  'home_bed',
  'my_chest',
  'home_chest',
  'personal_chest',
  'home_location',
  'chest_room_center',
  'mine_entrance_stairs'
])

function pruneNotesObject (notes = {}) {
  const out = { ...(notes || {}) }
  const spawnerKeys = Object.keys(out).filter(k => /^spawner_/i.test(k))
  while (spawnerKeys.length > MAX_SPAWNER_NOTES) {
    const oldest = spawnerKeys.shift()
    delete out[oldest]
  }
  const allKeys = Object.keys(out)
  if (allKeys.length > MAX_NOTES) {
    const evictable = allKeys.filter(k => !PINNED_NOTE_KEYS.has(k))
    let excess = allKeys.length - MAX_NOTES
    for (const k of evictable) {
      if (excess <= 0) break
      delete out[k]
      excess--
    }
  }
  return out
}

function prunePlayerLocations (locs = {}, now = Date.now()) {
  const entries = Object.entries(locs || {}).filter(([, v]) => v && Number.isFinite(v.x) && Number.isFinite(v.z))
  let fresh = entries.length > 8
    ? entries.filter(([, v]) => !Number.isFinite(v.updatedAt) || (now - v.updatedAt) <= PLAYER_LOCATION_TTL_MS)
    : entries
  if (fresh.length > MAX_PLAYER_LOCATIONS) {
    fresh = fresh
      .slice()
      .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0))
      .slice(0, MAX_PLAYER_LOCATIONS)
  }
  return Object.fromEntries(fresh)
}

function cloneWaypoints (w = {}) {
  const nodes = Array.isArray(w?.nodes)
    ? w.nodes
      .filter(n => n && n.id && Number.isFinite(Number(n.x)) && Number.isFinite(Number(n.y)) && Number.isFinite(Number(n.z)))
      .slice(-MAX_WAYPOINT_NODES)
      .map(n => ({
        id: String(n.id),
        x: Math.round(Number(n.x)),
        y: Math.round(Number(n.y)),
        z: Math.round(Number(n.z)),
        dimension: n.dimension || 'overworld',
        kind: n.kind || 'crumb',
        label: String(n.label || '').slice(0, 48),
        updatedAt: Number(n.updatedAt) || 0
      }))
    : []
  const nodeIds = new Set(nodes.map(n => n.id))
  const seenEdges = new Set()
  const edges = []
  if (Array.isArray(w?.edges)) {
    for (const pair of w.edges) {
      if (!Array.isArray(pair) || pair.length !== 2) continue
      const a = String(pair[0])
      const b = String(pair[1])
      if (a === b || !nodeIds.has(a) || !nodeIds.has(b)) continue
      const edge = a < b ? [a, b] : [b, a]
      const k = `${edge[0]}|${edge[1]}`
      if (seenEdges.has(k)) continue
      seenEdges.add(k)
      edges.push(edge)
      if (edges.length >= MAX_WAYPOINT_EDGES) break
    }
  }
  return { nodes, edges }
}

function normalizeLandmarkKey (name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/^(?:the|my|our|a|an)\s+/i, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
}

function cleanDeliveryTarget (dt) {
  if (!dt || typeof dt !== 'object') return null
  const type = dt.type === 'chest' ? 'chest' : 'player'
  const chestPos = (dt.chestPos && Number.isFinite(Number(dt.chestPos.x)) && Number.isFinite(Number(dt.chestPos.z)))
    ? {
        x: Math.floor(Number(dt.chestPos.x)),
        y: Math.floor(Number(dt.chestPos.y ?? 64)),
        z: Math.floor(Number(dt.chestPos.z)),
        dimension: dt.chestPos.dimension || 'overworld'
      }
    : null
  return {
    type,
    toPlayer: dt.toPlayer ? String(dt.toPlayer) : null,
    chestPos,
    landmark: dt.landmark ? String(dt.landmark).slice(0, 48) : null
  }
}

function cleanQuarryState (q) {
  if (!q || typeof q !== 'object' || !q.origin || !Number.isFinite(Number(q.origin.x))) return null
  return {
    origin: {
      x: Math.round(Number(q.origin.x)),
      y: Math.round(Number(q.origin.y ?? 64)),
      z: Math.round(Number(q.origin.z))
    },
    width: Math.max(3, Math.min(16, Math.round(Number(q.width) || 9))),
    length: Math.max(3, Math.min(16, Math.round(Number(q.length) || 9))),
    topY: Math.round(Number(q.topY ?? 63)),
    currentY: Math.round(Number(q.currentY ?? q.topY ?? 63)),
    targetY: Math.round(Number(q.targetY ?? -58)),
    staircase: q.staircase !== false,
    dimension: String(q.dimension || 'overworld'),
    layersCompleted: Math.max(0, Math.round(Number(q.layersCompleted) || 0)),
    totalBlocksDug: Math.max(0, Math.round(Number(q.totalBlocksDug) || 0))
  }
}

function cleanActiveOrder (order, { now = Date.now(), preserveUpdatedAt = false } = {}) {
  if (!order || typeof order !== 'object' || !order.item || !Number.isFinite(Number(order.targetCount))) return null
  const updatedAt = Number(order.updatedAt) || now
  if (preserveUpdatedAt && order.updatedAt && (now - Number(order.updatedAt) >= 24 * 60 * 60 * 1000)) return null
  const mode = order.mode === 'mine_blocks'
    ? 'mine_blocks'
    : (order.mode === 'gather_blocks'
        ? 'gather_blocks'
        : (order.mode === 'quarry' ? 'quarry' : 'strip_mine'))
  const quarry = cleanQuarryState(order.quarry)
  return {
    item: String(order.item),
    ore: order.ore ? String(order.ore) : null,
    mode,
    targetCount: Math.max(1, Math.min(1024, Math.round(Number(order.targetCount)))),
    targetY: (order.targetY !== null && order.targetY !== undefined && Number.isFinite(Number(order.targetY))) ? Math.round(Number(order.targetY)) : null,
    depositThreshold: Number.isFinite(Number(order.depositThreshold)) ? Math.max(1, Math.min(64, Math.round(Number(order.depositThreshold)))) : 16,
    depositSurplus: order.depositSurplus !== false,
    depositChest: (order.depositChest && Number.isFinite(Number(order.depositChest.x)))
      ? { x: Math.round(Number(order.depositChest.x)), y: Math.round(Number(order.depositChest.y ?? 64)), z: Math.round(Number(order.depositChest.z)) }
      : null,
    deliveryTarget: cleanDeliveryTarget(order.deliveryTarget),
    ...(quarry ? { quarry } : {}),
    owner: order.owner ? String(order.owner) : null,
    totalDeposited: Math.max(0, Math.round(Number(order.totalDeposited) || 0)),
    startedAt: Number(order.startedAt) || now,
    updatedAt: preserveUpdatedAt ? updatedAt : now
  }
}

function cloneLandmarks (l = {}) {
  const out = {}
  for (const [k, v] of Object.entries(l || {})) {
    if (!v || !Number.isFinite(Number(v.x)) || !Number.isFinite(Number(v.z))) continue
    const key = normalizeLandmarkKey(v.name || k)
    if (!key) continue
    out[key] = {
      name: String(v.name || key).trim().slice(0, 48),
      aliases: Array.isArray(v.aliases) ? v.aliases.map(a => String(a).trim().slice(0, 40)).filter(Boolean).slice(0, 6) : [],
      x: Math.round(Number(v.x)),
      y: Math.round(Number(v.y ?? 64)),
      z: Math.round(Number(v.z)),
      dimension: v.dimension || 'overworld',
      kind: v.kind || 'landmark',
      ...(v.chestPos && Number.isFinite(Number(v.chestPos.x)) ? {
        chestPos: {
          x: Math.floor(Number(v.chestPos.x)),
          y: Math.floor(Number(v.chestPos.y ?? v.y ?? 64)),
          z: Math.floor(Number(v.chestPos.z)),
          dimension: v.chestPos.dimension || v.dimension || 'overworld'
        }
      } : {}),
      ...(v.owner ? { owner: String(v.owner).slice(0, 32) } : {}),
      updatedAt: Number(v.updatedAt) || 0
    }
  }
  return out
}

function cloneStorage (s = {}) {
  return {
    schemaVersion: Number.isFinite(Number(s.schemaVersion)) ? Number(s.schemaVersion) : 1,
    roomCenter: s.roomCenter ? { ...s.roomCenter } : null,
    radius: Number.isFinite(Number(s.radius)) ? Number(s.radius) : 12,
    dumpChestId: s.dumpChestId || null,
    customCategories: { ...(s.customCategories || {}) },
    chests: Object.fromEntries(
      Object.entries(s.chests || {}).map(([k, v]) => [k, {
        ...v,
        ...(v.at ? { at: { ...v.at } } : {}),
        ...(Array.isArray(v.positions) ? { positions: v.positions.map(p => ({ ...p })) } : {}),
        items: { ...(v.items || {}) }
      }])
    ),
    updatedAt: s.updatedAt || null
  }
}

class MemoryStore {
  constructor (filePath = DEFAULT_MEMORY_PATH) {
    this.filePath = filePath
    this._saveTimer = null
    this._dirty = false
    this._saveSeq = 0
    this._asyncPending = 0
    this._asyncSaveQueue = Promise.resolve()
    this._lastLocSaveAt = 0
    this._lastCrumbSaveAt = 0
    this._edgeFailures = new Map()
    this.data = {
      nicknames: {},
      notes: { ...DEFAULT_NOTES },
      rules: { ...DEFAULT_RULES },
      playerLocations: {},
      lastBed: null,
      mineEntrance: null,
      mineSupplyChest: null,
      mineSupplyChests: [],
      protectedZones: [],
      landmarks: {},
      lastDeliveryTargets: {},
      storage: cloneStorage(DEFAULT_STORAGE),
      waypoints: cloneWaypoints(DEFAULT_WAYPOINTS),
      activeOrder: null
    }
    this.load()
  }

  _readParsedFile (targetPath) {
    if (!fs.existsSync(targetPath)) return null
    const raw = fs.readFileSync(targetPath, 'utf8')
    if (!raw || !raw.trim()) return null
    return JSON.parse(raw)
  }

  load () {
    const bakPath = `${this.filePath}.bak`
    if (!fs.existsSync(this.filePath) && !fs.existsSync(bakPath)) {
      this.save()
      return
    }
    let parsed = null
    try {
      parsed = this._readParsedFile(this.filePath)
    } catch (err) {
      console.warn(`[memory] Primary memory file corrupted (${err.message}); attempting backup recovery`)
    }
    if (!parsed) {
      try {
        parsed = this._readParsedFile(bakPath)
      } catch (err) {
        console.warn(`[memory] Backup memory file unreadable (${err.message})`)
      }
    }
    if (parsed && typeof parsed === 'object') {
      const hadRules = Boolean(parsed.rules && typeof parsed.rules === 'object')
      const cleanRules = { ...DEFAULT_RULES, custom: {} }
      if (parsed.rules && typeof parsed.rules === 'object') {
        if (typeof parsed.rules.stayNearPlayers === 'boolean') cleanRules.stayNearPlayers = parsed.rules.stayNearPlayers
        if (Number.isFinite(Number(parsed.rules.maxWanderRadius)) && Number(parsed.rules.maxWanderRadius) >= 12) {
          cleanRules.maxWanderRadius = Math.round(Number(parsed.rules.maxWanderRadius))
        }
        if (typeof parsed.rules.depositStone === 'boolean') cleanRules.depositStone = parsed.rules.depositStone
        if (typeof parsed.rules.noHandMining === 'boolean') cleanRules.noHandMining = parsed.rules.noHandMining
        if (parsed.rules.custom && typeof parsed.rules.custom === 'object') {
          for (const [ck, cv] of Object.entries(parsed.rules.custom)) {
            if (ck) cleanRules.custom[String(ck).slice(0, 40)] = String(cv ?? '').slice(0, 140)
          }
        }
      }
      this.data = {
        nicknames: { ...(parsed.nicknames || {}) },
        notes: pruneNotesObject({ ...DEFAULT_NOTES, ...(parsed.notes || {}) }),
        rules: cleanRules,
        playerLocations: prunePlayerLocations(parsed.playerLocations || {}),
        lastBed: parsed.lastBed && Number.isFinite(parsed.lastBed.x) ? { ...parsed.lastBed } : null,
        mineEntrance: parsed.mineEntrance && Number.isFinite(parsed.mineEntrance.x) ? { ...parsed.mineEntrance } : null,
        mineSupplyChest: parsed.mineSupplyChest && Number.isFinite(parsed.mineSupplyChest.x) ? { ...parsed.mineSupplyChest } : null,
        mineSupplyChests: Array.isArray(parsed.mineSupplyChests)
          ? parsed.mineSupplyChests.filter(c => c && Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z)).map(c => ({ ...c }))
          : (parsed.mineSupplyChest && Number.isFinite(parsed.mineSupplyChest.x) ? [{ ...parsed.mineSupplyChest }] : []),
        protectedZones: Array.isArray(parsed.protectedZones)
          ? parsed.protectedZones.filter(z => z && z.name && z.min && z.max).map(z => ({ ...z, min: { ...z.min }, max: { ...z.max }, ...(z.center ? { center: { ...z.center } } : {}) }))
          : [],
        landmarks: cloneLandmarks(parsed.landmarks || {}),
        lastDeliveryTargets: Object.fromEntries(
          Object.entries(parsed.lastDeliveryTargets || {})
            .filter(([k, v]) => k && v && typeof v === 'object')
            .slice(-MAX_LAST_DELIVERY_TARGETS)
            .map(([k, v]) => [String(k).slice(0, 32), {
              ...cleanDeliveryTarget(v),
              chestId: v.chestId ? String(v.chestId) : null,
              dimension: v.dimension || 'overworld',
              updatedAt: Number(v.updatedAt) || 0
            }])
        ),
        storage: cloneStorage(parsed.storage || DEFAULT_STORAGE),
        waypoints: cloneWaypoints(parsed.waypoints || DEFAULT_WAYPOINTS),
        activeOrder: cleanActiveOrder(parsed.activeOrder, { preserveUpdatedAt: true })
      }
      this._seedWaypointsFromHubs()
      if (!hadRules) this.save()
    }
  }

  save () {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    this._dirty = false
    this._saveSeq++
    const payload = JSON.stringify(this.data, null, 2)
    const tmpPath = `${this.filePath}.tmp`
    const bakPath = `${this.filePath}.bak`
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      fs.writeFileSync(tmpPath, payload, 'utf8')
      if (fs.existsSync(this.filePath)) {
        try { fs.copyFileSync(this.filePath, bakPath) } catch {}
      }
      try {
        fs.renameSync(tmpPath, this.filePath)
      } catch {
        // Windows fallback if rename races an indexer/AV handle
        fs.writeFileSync(this.filePath, payload, 'utf8')
        try { fs.rmSync(tmpPath, { force: true }) } catch {}
      }
    } catch (err) {
      console.warn(`[memory] Failed to save ${this.filePath}: ${err.message}`)
    }
  }

  /**
   * Non-blocking atomic disk write for debounced/background updates so Bedrock physics ticks never hitch on I/O.
   */
  saveAsync () {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    this._dirty = false
    const seq = ++this._saveSeq
    const payload = JSON.stringify(this.data, null, 2)
    const filePath = this.filePath
    const tmpPath = `${filePath}.async.${seq}.tmp`
    const bakPath = `${filePath}.bak`
    this._asyncPending++
    const run = async () => {
      try {
        if (seq !== this._saveSeq) return
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
        await fs.promises.writeFile(tmpPath, payload, 'utf8')
        if (seq !== this._saveSeq) {
          await fs.promises.rm(tmpPath, { force: true }).catch(() => {})
          return
        }
        await fs.promises.copyFile(filePath, bakPath).catch(() => {})
        try {
          await fs.promises.rename(tmpPath, filePath)
        } catch {
          if (seq === this._saveSeq) {
            await fs.promises.writeFile(filePath, payload, 'utf8')
          }
          await fs.promises.rm(tmpPath, { force: true }).catch(() => {})
        }
      } catch (err) {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => {})
        console.warn(`[memory] Failed async save ${filePath}: ${err.message}`)
      } finally {
        this._asyncPending = Math.max(0, this._asyncPending - 1)
      }
    }
    this._asyncSaveQueue = this._asyncSaveQueue.then(run, run)
    return this._asyncSaveQueue
  }

  scheduleSave (delayMs = 2000) {
    this._dirty = true
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      if (this._dirty) this.saveAsync()
    }, delayMs)
    this._saveTimer.unref?.()
  }

  flush () {
    if (this._saveTimer || this._dirty || this._asyncPending > 0) this.save()
  }

  setNickname (username, nickname) {
    if (!username || !nickname) return
    this.data.nicknames[String(username)] = String(nickname).trim().slice(0, 32)
    this.save()
  }

  setPlayerLocation (username, { x, y, z, dimension = 'overworld', source = 'chat', immediate = false } = {}) {
    if (!username || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return
    this.data.playerLocations ||= {}
    const cleanName = String(username).trim()
    const lower = cleanName.toLowerCase()
    for (const existingKey of Object.keys(this.data.playerLocations)) {
      if (existingKey !== cleanName && existingKey.toLowerCase() === lower) {
        delete this.data.playerLocations[existingKey]
      }
    }
    const now = Date.now()
    const hadPrevLoc = Object.prototype.hasOwnProperty.call(this.data.playerLocations, cleanName)
    this.data.playerLocations[cleanName] = {
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      z: Math.round(z * 10) / 10,
      dimension: dimension || 'overworld',
      source: source || 'chat',
      updatedAt: now
    }
    this.data.playerLocations = prunePlayerLocations(this.data.playerLocations, now)
    if (immediate || source === 'chat' || !hadPrevLoc) {
      this._lastLocSaveAt = now
      this.save()
    } else if (now - this._lastLocSaveAt >= 2000) {
      this._lastLocSaveAt = now
      this.saveAsync()
    } else {
      this.scheduleSave(2000)
    }
  }

  getPlayerLocation (username) {
    if (!username) return null
    const map = this.data.playerLocations || {}
    if (map[username]) return { username, ...map[username] }
    const lower = String(username).trim().toLowerCase()
    if (!lower) return null
    for (const [k, v] of Object.entries(map)) {
      if (k.toLowerCase() === lower) return { username: k, ...v }
    }
    if (lower.length >= 3) {
      for (const [k, v] of Object.entries(map)) {
        if (k.toLowerCase().includes(lower)) return { username: k, ...v }
      }
    }
    return null
  }

  getAllPlayerLocations () {
    return { ...(this.data.playerLocations || {}) }
  }

  setLastBed (pos) {
    if (!pos) {
      this.data.lastBed = null
      this.save()
      return
    }
    const { x, y, z, dimension = 'overworld' } = pos
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return
    this.data.lastBed = {
      x: Math.round(x),
      y: Math.round(y),
      z: Math.round(z),
      dimension: dimension || 'overworld',
      updatedAt: Date.now()
    }
    this.recordWaypoint({ ...this.data.lastBed, kind: 'home', label: 'home_bed', saveNow: false })
    this.save()
  }

  getLastBed () {
    return this.data.lastBed ? { ...this.data.lastBed } : null
  }

  setMineEntrance (pos) {
    if (!pos) {
      this.data.mineEntrance = null
      this.save()
      return null
    }
    const { x, y, z, dimension = 'overworld' } = pos
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null
    this.data.mineEntrance = {
      x: Math.round(x),
      y: Math.round(y),
      z: Math.round(z),
      dimension: dimension || 'overworld',
      updatedAt: Date.now()
    }
    this.recordWaypoint({ ...this.data.mineEntrance, kind: 'mine_entrance', label: 'mine_entrance', saveNow: false })
    this.save()
    return { ...this.data.mineEntrance }
  }

  getMineEntrance () {
    return this.data.mineEntrance ? { ...this.data.mineEntrance } : null
  }

  setMineSupplyChest (pos, { replaceAll = false } = {}) {
    if (!pos) {
      this.data.mineSupplyChest = null
      this.data.mineSupplyChests = []
      this.save()
      return null
    }
    const { x, y, z, dimension = 'overworld', label = 'Navy Supply Chest' } = pos
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null
    const entry = {
      x: Math.round(x),
      y: Math.round(y),
      z: Math.round(z),
      dimension: dimension || 'overworld',
      label: String(label || 'Navy Supply Chest').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Navy Supply Chest',
      updatedAt: Date.now()
    }
    const existing = replaceAll
      ? []
      : (Array.isArray(this.data.mineSupplyChests) ? this.data.mineSupplyChests : (this.data.mineSupplyChest ? [this.data.mineSupplyChest] : []))
    const deduped = existing.filter(c => {
      if (!c || (c.dimension || 'overworld') !== entry.dimension) return true
      return Math.hypot(c.x - entry.x, c.y - entry.y, c.z - entry.z) > 4
    })
    deduped.push(entry)
    this.data.mineSupplyChests = deduped.slice(-12)
    this.data.mineSupplyChest = entry
    this.recordWaypoint({ ...entry, kind: 'supply_chest', label: entry.label, saveNow: false })
    this.save()
    return { ...entry }
  }

  getMineSupplyChests (dimension = null) {
    const list = Array.isArray(this.data.mineSupplyChests) && this.data.mineSupplyChests.length
      ? this.data.mineSupplyChests
      : (this.data.mineSupplyChest ? [this.data.mineSupplyChest] : [])
    return list
      .filter(c => c && Number.isFinite(c.x) && Number.isFinite(c.z) && (!dimension || (c.dimension || 'overworld') === dimension))
      .map(c => ({ ...c }))
  }

  getMineSupplyChest (nearPos = null, dimension = null) {
    const list = this.getMineSupplyChests(dimension)
    if (!list.length) return null
    if (nearPos && Number.isFinite(nearPos.x) && Number.isFinite(nearPos.z)) {
      const ny = Number.isFinite(nearPos.y) ? nearPos.y : null
      let best = null
      let bestScore = Infinity
      for (const c of list) {
        const horiz = Math.hypot(c.x - nearPos.x, c.z - nearPos.z)
        const vert = ny !== null && Number.isFinite(c.y) ? Math.abs(c.y - ny) : 0
        // Strongly prefer same-level supply chests (within 20 blocks vertically) over chests on other Y levels
        const score = (vert <= 20 ? 0 : 10000) + vert * 8 + horiz
        if (score < bestScore) {
          bestScore = score
          best = c
        }
      }
      if (best) return { ...best }
    }
    return this.data.mineSupplyChest ? { ...this.data.mineSupplyChest } : { ...list[list.length - 1] }
  }

  addProtectedZone ({ name = 'base', center = null, radius = 24, yRadius = null, min = null, max = null, dimension = 'overworld' } = {}) {
    const cleanName = String(name || 'base').trim().slice(0, 40) || 'base'
    let zoneMin
    let zoneMax
    let zoneCenter = null
    let zoneRadius = null
    let zoneYRadius = null
    if (min && max && Number.isFinite(min.x) && Number.isFinite(min.z) && Number.isFinite(max.x) && Number.isFinite(max.z)) {
      zoneMin = {
        x: Math.round(Math.min(min.x, max.x)),
        y: Number.isFinite(min.y) ? Math.round(Math.min(min.y, max.y ?? min.y)) : -64,
        z: Math.round(Math.min(min.z, max.z))
      }
      zoneMax = {
        x: Math.round(Math.max(min.x, max.x)),
        y: Number.isFinite(max.y) ? Math.round(Math.max(min.y ?? max.y, max.y)) : 320,
        z: Math.round(Math.max(min.z, max.z))
      }
      zoneCenter = {
        x: Math.round((zoneMin.x + zoneMax.x) / 2),
        y: Math.round((zoneMin.y + zoneMax.y) / 2),
        z: Math.round((zoneMin.z + zoneMax.z) / 2)
      }
    } else if (center && Number.isFinite(center.x) && Number.isFinite(center.z)) {
      const r = Math.max(4, Math.min(128, Math.round(Number(radius) || 24)))
      const cx = Math.round(center.x)
      const cy = Number.isFinite(center.y) ? Math.round(center.y) : 64
      const cz = Math.round(center.z)
      zoneCenter = { x: cx, y: cy, z: cz }
      zoneRadius = r
      const yrNum = Number(yRadius)
      if (yRadius !== null && yRadius !== undefined && Number.isFinite(yrNum) && yrNum > 0) {
        zoneYRadius = Math.max(2, Math.min(256, Math.round(yrNum)))
        zoneMin = { x: cx - r, y: Math.max(-64, cy - zoneYRadius), z: cz - r }
        zoneMax = { x: cx + r, y: Math.min(320, cy + zoneYRadius), z: cz + r }
      } else {
        zoneMin = { x: cx - r, y: -64, z: cz - r }
        zoneMax = { x: cx + r, y: 320, z: cz + r }
      }
    } else {
      return null
    }
    const zone = {
      name: cleanName,
      dimension: dimension || 'overworld',
      center: zoneCenter,
      ...(zoneRadius !== null ? { radius: zoneRadius } : {}),
      ...(zoneYRadius !== null ? { yRadius: zoneYRadius } : {}),
      min: zoneMin,
      max: zoneMax,
      updatedAt: Date.now()
    }
    const list = Array.isArray(this.data.protectedZones) ? this.data.protectedZones : []
    const lower = cleanName.toLowerCase()
    const idx = list.findIndex(z => String(z?.name || '').toLowerCase() === lower)
    if (idx >= 0) list[idx] = zone
    else list.push(zone)
    this.data.protectedZones = list
    this.save()
    return { ...zone, min: { ...zone.min }, max: { ...zone.max }, center: { ...zone.center } }
  }

  removeProtectedZone (name) {
    const clean = String(name || '').trim().toLowerCase()
    const list = Array.isArray(this.data.protectedZones) ? this.data.protectedZones : []
    if (!clean || !list.length) return { removed: false, zone: null }
    let idx = list.findIndex(z => String(z?.name || '').toLowerCase() === clean)
    if (idx < 0) {
      const matches = list
        .map((z, i) => ({ z, i }))
        .filter(({ z }) => String(z?.name || '').toLowerCase().includes(clean) || clean.includes(String(z?.name || '').toLowerCase()))
      if (matches.length === 1) idx = matches[0].i
    }
    if (idx < 0) return { removed: false, zone: null }
    const [removed] = list.splice(idx, 1)
    this.data.protectedZones = list
    this.save()
    return { removed: true, zone: removed }
  }

  getProtectedZones () {
    return (this.data.protectedZones || []).map(z => ({
      ...z,
      min: { ...z.min },
      max: { ...z.max },
      ...(z.center ? { center: { ...z.center } } : {})
    }))
  }

  setNote (key, value) {
    if (!key) return
    const cleanKey = String(key).trim().slice(0, 40)
    if (!cleanKey) return
    // Touch key on update so insertion order maintains LRU ordering
    if (Object.prototype.hasOwnProperty.call(this.data.notes, cleanKey)) {
      delete this.data.notes[cleanKey]
    }
    this.data.notes[cleanKey] = String(value ?? '').trim().slice(0, 140)
    this.data.notes = pruneNotesObject(this.data.notes)
    this.save()
  }

  setRule (key, value) {
    if (!key) return
    const cleanKey = String(key).trim().slice(0, 40)
    const lowerKey = cleanKey.toLowerCase().replace(/[\s-]+/g, '_')
    const parseBoolVal = (v) => /^(1|true|yes|on|always|enable|enabled)$/i.test(String(v).trim()) || v === true
    if (!this.data.rules || typeof this.data.rules !== 'object') {
      this.data.rules = { ...DEFAULT_RULES, custom: {} }
    }
    if (!this.data.rules.custom || typeof this.data.rules.custom !== 'object') {
      this.data.rules.custom = {}
    }
    if (key === 'stayNearPlayers' || lowerKey === 'stay_near_players') {
      this.data.rules.stayNearPlayers = parseBoolVal(value)
      this.save()
    } else if (key === 'maxWanderRadius' || lowerKey === 'max_wander_radius') {
      const n = Number(value)
      if (Number.isFinite(n) && n >= 12) {
        this.data.rules.maxWanderRadius = Math.round(n)
        this.save()
      }
    } else if (['depositstone', 'deposit_stone', 'deposit_stones', 'save_stone', 'keep_stone'].includes(lowerKey)) {
      this.data.rules.depositStone = parseBoolVal(value)
      this.save()
    } else if (['mine_with_hands', 'hand_mining', 'dig_with_hands'].includes(lowerKey)) {
      this.data.rules.noHandMining = !parseBoolVal(value)
      this.save()
    } else if (['nohandmining', 'no_hand_mining', 'never_mine_with_hands'].includes(lowerKey)) {
      this.data.rules.noHandMining = parseBoolVal(value)
      this.save()
    } else {
      const keys = Object.keys(this.data.rules.custom)
      if (!Object.prototype.hasOwnProperty.call(this.data.rules.custom, cleanKey) && keys.length >= 24) {
        delete this.data.rules.custom[keys[0]]
      }
      this.data.rules.custom[cleanKey] = String(value ?? '').trim().slice(0, 140)
      this.save()
    }
  }

  getRules () {
    const r = this.data.rules || {}
    return {
      ...DEFAULT_RULES,
      ...r,
      custom: { ...(r.custom || {}) }
    }
  }

  getStorage () {
    return cloneStorage(this.data.storage || DEFAULT_STORAGE)
  }

  updateStorage (patch = {}) {
    const cur = this.data.storage || DEFAULT_STORAGE
    const next = {
      ...cur,
      ...(patch.schemaVersion !== undefined ? { schemaVersion: Number(patch.schemaVersion) } : {}),
      ...(patch.roomCenter !== undefined ? { roomCenter: patch.roomCenter ? { ...patch.roomCenter } : null } : {}),
      ...(patch.radius !== undefined ? { radius: Number(patch.radius) || 12 } : {}),
      ...(patch.dumpChestId !== undefined ? { dumpChestId: patch.dumpChestId || null } : {}),
      ...(patch.customCategories ? { customCategories: { ...(cur.customCategories || {}), ...patch.customCategories } } : {}),
      ...(patch.chests ? { chests: patch.chests } : {}),
      updatedAt: patch.updatedAt || Date.now()
    }
    this.data.storage = cloneStorage(next)
    if (this.data.storage.roomCenter && Number.isFinite(this.data.storage.roomCenter.x)) {
      this.recordWaypoint({
        x: this.data.storage.roomCenter.x,
        y: this.data.storage.roomCenter.y ?? 64,
        z: this.data.storage.roomCenter.z,
        dimension: this.data.storage.roomCenter.dimension || 'overworld',
        kind: 'storage',
        label: 'storage_room',
        saveNow: false
      })
    }
    this.save()
    return cloneStorage(this.data.storage)
  }

  setDumpChest (id, meta = null) {
    const cur = this.getStorage()
    if (meta && id) {
      cur.chests[id] = { ...(cur.chests[id] || {}), ...meta, role: 'dump', label: meta.label || 'Dump', fromSign: false, manual: true }
    }
    cur.schemaVersion = 2
    cur.dumpChestId = id || null
    cur.updatedAt = Date.now()
    this.data.storage = cur
    this.save()
    return this.getStorage()
  }

  setChestRule (id, rule = {}) {
    if (!id) return null
    const cur = this.getStorage()
    cur.chests[id] = {
      ...(cur.chests[id] || {}),
      ...rule,
      fromSign: false,
      manual: true
    }
    cur.schemaVersion = 2
    if (rule.role === 'dump') cur.dumpChestId = id
    cur.updatedAt = Date.now()
    this.data.storage = cur
    this.save()
    return cur.chests[id]
  }

  setCustomItemCategory (itemName, category) {
    const clean = String(itemName || '').toLowerCase().replace(/^minecraft:/, '').trim()
    if (!clean || !category) return
    const cur = this.getStorage()
    cur.customCategories[clean] = category
    cur.updatedAt = Date.now()
    this.data.storage = cur
    this.save()
  }

  storageSummary () {
    const st = this.data.storage || DEFAULT_STORAGE
    const chestEntries = Object.values(st.chests || {})
    const categories = {}
    for (const c of chestEntries) {
      if (c.role === 'unreachable' || (c.unreachable && (!Number.isFinite(c.unreachableAt) || Date.now() - c.unreachableAt < 5 * 60 * 1000))) continue
      const cat = c.role === 'dump'
        ? 'dump'
        : (c.role === 'group' || c.role === 'pattern' ? (c.label || c.patternId || 'group') : (c.category || 'misc'))
      categories[cat] = (categories[cat] || 0) + 1
    }
    return {
      roomCenter: st.roomCenter ? { ...st.roomCenter } : null,
      chestCount: chestEntries.length,
      dumpChestId: st.dumpChestId,
      categories,
      updatedAt: st.updatedAt
    }
  }

  _seedWaypointsFromHubs () {
    if (this.data.lastBed) {
      this.recordWaypoint({ ...this.data.lastBed, kind: 'home', label: 'home_bed', saveNow: false })
    }
    if (this.data.mineEntrance) {
      this.recordWaypoint({ ...this.data.mineEntrance, kind: 'mine_entrance', label: 'mine_entrance', saveNow: false })
    }
    for (const sc of this.getMineSupplyChests()) {
      this.recordWaypoint({ ...sc, kind: 'supply_chest', label: sc.label || 'supply_chest', saveNow: false })
    }
    if (this.data.storage?.roomCenter && Number.isFinite(this.data.storage.roomCenter.x)) {
      this.recordWaypoint({
        x: this.data.storage.roomCenter.x,
        y: this.data.storage.roomCenter.y ?? 64,
        z: this.data.storage.roomCenter.z,
        dimension: this.data.storage.roomCenter.dimension || 'overworld',
        kind: 'storage',
        label: 'storage_room',
        saveNow: false
      })
    }
    for (const lm of Object.values(this.data.landmarks || {})) {
      if (!lm || !Number.isFinite(lm.x) || !Number.isFinite(lm.z)) continue
      this.recordWaypoint({
        x: lm.x,
        y: lm.y ?? 64,
        z: lm.z,
        dimension: lm.dimension || 'overworld',
        kind: 'landmark',
        label: lm.name || 'landmark',
        saveNow: false
      })
    }
  }

  saveLandmark ({ name, x, y, z, dimension = 'overworld', kind = 'landmark', chestPos = null, owner = null, aliases = [] } = {}) {
    const key = normalizeLandmarkKey(name)
    if (!key || !Number.isFinite(Number(x)) || !Number.isFinite(Number(z))) return null
    this.data.landmarks ||= {}
    const cleanName = String(name || key).trim().slice(0, 48) || key
    const dim = dimension || 'overworld'
    const rx = Math.round(Number(x))
    const ry = Number.isFinite(Number(y)) ? Math.round(Number(y)) : 64
    const rz = Math.round(Number(z))
    const entry = {
      name: cleanName,
      aliases: Array.isArray(aliases) ? aliases.map(a => String(a).trim().slice(0, 40)).filter(Boolean).slice(0, 6) : [],
      x: rx,
      y: ry,
      z: rz,
      dimension: dim,
      kind: ['project_site', 'quarry', 'farm', 'delivery_chest'].includes(kind) ? kind : 'landmark',
      ...(chestPos && Number.isFinite(Number(chestPos.x)) && Number.isFinite(Number(chestPos.z)) ? {
        chestPos: {
          x: Math.floor(Number(chestPos.x)),
          y: Math.floor(Number(chestPos.y ?? ry)),
          z: Math.floor(Number(chestPos.z)),
          dimension: chestPos.dimension || dim
        }
      } : {}),
      ...(owner ? { owner: String(owner).slice(0, 32) } : {}),
      updatedAt: Date.now()
    }
    if (Object.prototype.hasOwnProperty.call(this.data.landmarks, key)) {
      delete this.data.landmarks[key]
    }
    this.data.landmarks[key] = entry
    const keys = Object.keys(this.data.landmarks)
    while (keys.length > MAX_LANDMARKS) {
      const oldest = keys.shift()
      delete this.data.landmarks[oldest]
    }
    this.recordWaypoint({ x: rx, y: ry, z: rz, dimension: dim, kind: 'landmark', label: cleanName, saveNow: false })
    this.save()
    return { ...entry, ...(entry.chestPos ? { chestPos: { ...entry.chestPos } } : {}) }
  }

  getLandmark (query, { dimension = null } = {}) {
    const qKey = normalizeLandmarkKey(query)
    if (!qKey) return null
    const map = this.data.landmarks || {}

    const direct = map[qKey]
    if (direct && (!dimension || (direct.dimension || 'overworld') === dimension)) {
      return { ...direct, ...(direct.chestPos ? { chestPos: { ...direct.chestPos } } : {}) }
    }

    if (['storage', 'storage_room', 'chest_room', 'chests'].includes(qKey)) {
      const rc = this.data.storage?.roomCenter
      if (rc && Number.isFinite(rc.x) && (!dimension || (rc.dimension || 'overworld') === dimension)) {
        return { name: 'storage_room', x: Math.round(rc.x), y: Math.round(rc.y ?? 64), z: Math.round(rc.z), dimension: rc.dimension || 'overworld', kind: 'storage', virtual: true }
      }
    }
    if (['home', 'house', 'home_bed', 'bed', 'spawn'].includes(qKey)) {
      const b = this.getLastBed()
      if (b && (!dimension || (b.dimension || 'overworld') === dimension)) {
        return { name: 'home_bed', x: b.x, y: b.y, z: b.z, dimension: b.dimension || 'overworld', kind: 'home', virtual: true }
      }
    }
    if (['mine', 'mine_entrance', 'mine_shaft', 'mineshaft'].includes(qKey)) {
      const m = this.getMineEntrance()
      if (m && (!dimension || (m.dimension || 'overworld') === dimension)) {
        return { name: 'mine_entrance', x: m.x, y: m.y, z: m.z, dimension: m.dimension || 'overworld', kind: 'mine_entrance', virtual: true }
      }
    }
    if (['supply_chest', 'mine_supply_chest', 'navy_supply_chest'].includes(qKey)) {
      const sc = this.getMineSupplyChest(null, dimension)
      if (sc) {
        return { name: sc.label || 'supply_chest', x: sc.x, y: sc.y, z: sc.z, dimension: sc.dimension || 'overworld', kind: 'supply_chest', chestPos: { x: sc.x, y: sc.y, z: sc.z, dimension: sc.dimension || 'overworld' }, virtual: true }
      }
    }

    const candidates = Object.entries(map).filter(([, lm]) => lm && (!dimension || (lm.dimension || 'overworld') === dimension))
    const aliasHit = candidates.find(([, lm]) => (lm.aliases || []).some(a => normalizeLandmarkKey(a) === qKey))
    if (aliasHit) return { ...aliasHit[1], ...(aliasHit[1].chestPos ? { chestPos: { ...aliasHit[1].chestPos } } : {}) }
    const partial = candidates.filter(([k, lm]) => k.includes(qKey) || qKey.includes(k) || normalizeLandmarkKey(lm.name).includes(qKey))
    if (partial.length >= 1) {
      const lm = partial[0][1]
      return { ...lm, ...(lm.chestPos ? { chestPos: { ...lm.chestPos } } : {}) }
    }
    // Fall back to coordinate-bearing saved notes (e.g. remember(kind:"note", key:"house", value:"x:1700 y:79 z:1769"))
    for (const [noteKey, noteVal] of Object.entries(this.data.notes || {})) {
      const nKey = normalizeLandmarkKey(noteKey)
      if (!nKey || !(nKey === qKey || nKey.includes(qKey) || qKey.includes(nKey))) continue
      const m = String(noteVal || '').match(/x\s*[:=]?\s*(-?\d+(?:\.\d+)?)\s*(?:,\s*|\s+)y\s*[:=]?\s*(-?\d+(?:\.\d+)?)\s*(?:,\s*|\s+)z\s*[:=]?\s*(-?\d+(?:\.\d+)?)/i)
      if (m) {
        return {
          name: noteKey,
          x: Math.round(Number(m[1])),
          y: Math.round(Number(m[2])),
          z: Math.round(Number(m[3])),
          dimension: dimension || 'overworld',
          kind: 'landmark',
          virtual: true
        }
      }
    }
    return null
  }

  removeLandmark (query) {
    const qKey = normalizeLandmarkKey(query)
    const map = this.data.landmarks || {}
    if (!qKey || !Object.keys(map).length) return { removed: false, landmark: null }
    let matchKey = map[qKey] ? qKey : null
    if (!matchKey) {
      const hits = Object.keys(map).filter(k => k.includes(qKey) || qKey.includes(k))
      if (hits.length === 1) matchKey = hits[0]
    }
    if (!matchKey) return { removed: false, landmark: null }
    const removed = map[matchKey]
    delete map[matchKey]
    this.save()
    return { removed: true, landmark: removed }
  }

  listLandmarks ({ dimension = null, includeBuiltins = false } = {}) {
    const list = Object.values(this.data.landmarks || {})
      .filter(lm => lm && (!dimension || (lm.dimension || 'overworld') === dimension))
      .map(lm => ({ ...lm, ...(lm.chestPos ? { chestPos: { ...lm.chestPos } } : {}) }))
    if (includeBuiltins) {
      for (const virt of ['storage_room', 'home_bed', 'mine_entrance', 'supply_chest']) {
        const hit = this.getLandmark(virt, { dimension })
        if (hit && !list.some(l => Math.hypot(l.x - hit.x, l.z - hit.z) <= 3)) {
          list.push(hit)
        }
      }
    }
    return list.sort((a, b) => (a.name || '').localeCompare(b.name || ''))
  }

  setLastDeliveryTarget (username, target) {
    if (!username || !target) return null
    const cleanUser = String(username).trim().slice(0, 32)
    if (!cleanUser) return null
    this.data.lastDeliveryTargets ||= {}
    const lower = cleanUser.toLowerCase()
    for (const k of Object.keys(this.data.lastDeliveryTargets)) {
      if (k !== cleanUser && k.toLowerCase() === lower) delete this.data.lastDeliveryTargets[k]
    }
    const entry = {
      ...cleanDeliveryTarget(target),
      chestId: target.chestId ? String(target.chestId) : null,
      dimension: target.dimension || target.chestPos?.dimension || 'overworld',
      updatedAt: Date.now()
    }
    this.data.lastDeliveryTargets[cleanUser] = entry
    const keys = Object.keys(this.data.lastDeliveryTargets)
    while (keys.length > MAX_LAST_DELIVERY_TARGETS) {
      delete this.data.lastDeliveryTargets[keys.shift()]
    }
    this.save()
    return { ...entry, ...(entry.chestPos ? { chestPos: { ...entry.chestPos } } : {}) }
  }

  getLastDeliveryTarget (username) {
    if (!username) return null
    const map = this.data.lastDeliveryTargets || {}
    if (map[username]) return { ...map[username], ...(map[username].chestPos ? { chestPos: { ...map[username].chestPos } } : {}) }
    const lower = String(username).trim().toLowerCase()
    for (const [k, v] of Object.entries(map)) {
      if (k.toLowerCase() === lower) {
        return { ...v, ...(v.chestPos ? { chestPos: { ...v.chestPos } } : {}) }
      }
    }
    return null
  }

  getWaypoints (dimension = null) {
    const wp = cloneWaypoints(this.data.waypoints || DEFAULT_WAYPOINTS)
    if (!dimension) return wp
    const nodes = wp.nodes.filter(n => (n.dimension || 'overworld') === dimension)
    const ids = new Set(nodes.map(n => n.id))
    const edges = wp.edges.filter(([a, b]) => ids.has(a) && ids.has(b))
    return { nodes, edges }
  }

  recordWaypoint ({ x, y, z, dimension = 'overworld', kind = 'crumb', label = '', connectFromId = null, mergeRadius = 8, saveNow = true } = {}) {
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y)) || !Number.isFinite(Number(z))) return null
    if (!this.data.waypoints) this.data.waypoints = cloneWaypoints(DEFAULT_WAYPOINTS)
    const wp = this.data.waypoints
    const rx = Math.round(Number(x))
    const ry = Math.round(Number(y))
    const rz = Math.round(Number(z))
    const dim = dimension || 'overworld'
    const now = Date.now()
    const isHub = kind !== 'crumb' && kind !== 'stair'

    let node = null
    let bestDist = Infinity
    for (const existing of wp.nodes) {
      if ((existing.dimension || 'overworld') !== dim) continue
      const d = Math.hypot(existing.x - rx, existing.y - ry, existing.z - rz)
      if (d <= mergeRadius && d < bestDist) {
        bestDist = d
        node = existing
      }
    }

    if (node) {
      node.updatedAt = now
      if (isHub && (node.kind === 'crumb' || node.kind === 'stair' || node.kind === kind)) {
        node.kind = kind
        node.x = rx
        node.y = ry
        node.z = rz
        if (label) node.label = String(label).slice(0, 48)
      } else if (label && !node.label) {
        node.label = String(label).slice(0, 48)
      }
    } else {
      let id = `wp_${rx}_${ry}_${rz}`
      if (wp.nodes.some(n => n.id === id)) id = `${id}_${now % 1000}`
      node = {
        id,
        x: rx,
        y: ry,
        z: rz,
        dimension: dim,
        kind: kind || 'crumb',
        label: String(label || '').slice(0, 48),
        updatedAt: now
      }
      wp.nodes.push(node)
    }

    const addEdge = (a, b) => {
      if (!a || !b || a === b) return
      const pair = a < b ? [a, b] : [b, a]
      const existingIdx = wp.edges.findIndex(([ea, eb]) => ea === pair[0] && eb === pair[1])
      if (existingIdx !== -1) {
        wp.edges.splice(existingIdx, 1)
      }
      wp.edges.push(pair)
    }

    if (connectFromId && connectFromId !== node.id) {
      const prev = wp.nodes.find(n => n.id === connectFromId && (n.dimension || 'overworld') === dim)
      if (prev && Math.hypot(prev.x - node.x, prev.y - node.y, prev.z - node.z) <= 56) {
        addEdge(prev.id, node.id)
      }
    }
    for (const other of wp.nodes) {
      if (other.id === node.id || (other.dimension || 'overworld') !== dim) continue
      const d = Math.hypot(other.x - node.x, other.y - node.y, other.z - node.z)
      if (d <= 18) addEdge(other.id, node.id)
    }

    // Prune oldest non-hub breadcrumbs if above node cap
    if (wp.nodes.length > MAX_WAYPOINT_NODES) {
      const removable = wp.nodes
        .filter(n => n.id !== node.id && (n.kind === 'crumb' || n.kind === 'stair'))
        .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
      const dropIds = new Set()
      let excess = wp.nodes.length - MAX_WAYPOINT_NODES
      for (const r of removable) {
        if (excess <= 0) break
        dropIds.add(r.id)
        excess--
      }
      if (dropIds.size) {
        wp.nodes = wp.nodes.filter(n => !dropIds.has(n.id))
        wp.edges = wp.edges.filter(([a, b]) => !dropIds.has(a) && !dropIds.has(b))
      }
    }
    if (wp.edges.length > MAX_WAYPOINT_EDGES) {
      const byId = new Map(wp.nodes.map(n => [n.id, n]))
      let excessEdges = wp.edges.length - MAX_WAYPOINT_EDGES
      const nextEdges = []
      for (const pair of wp.edges) {
        if (excessEdges > 0) {
          const na = byId.get(pair[0])
          const nb = byId.get(pair[1])
          if (na?.kind === 'crumb' && nb?.kind === 'crumb') {
            excessEdges--
            continue
          }
        }
        nextEdges.push(pair)
      }
      wp.edges = nextEdges.length > MAX_WAYPOINT_EDGES ? nextEdges.slice(-MAX_WAYPOINT_EDGES) : nextEdges
    }

    if (saveNow) {
      if (isHub || now - (this._lastCrumbSaveAt || 0) >= 4000) {
        this._lastCrumbSaveAt = now
        this.save()
      }
    }
    return { ...node }
  }

  reportWaypointEdgeSuccess (idA, idB) {
    if (!idA || !idB || idA === idB) return
    const k = idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`
    this._edgeFailures?.delete(k)
  }

  reportWaypointEdgeFailure (idA, idB) {
    if (!idA || !idB || idA === idB || !this.data.waypoints?.edges) return false
    const pair = idA < idB ? [idA, idB] : [idB, idA]
    const k = `${pair[0]}|${pair[1]}`
    this._edgeFailures ||= new Map()
    const fails = (this._edgeFailures.get(k) || 0) + 1
    this._edgeFailures.set(k, fails)
    if (fails < 2) return false
    const idx = this.data.waypoints.edges.findIndex(([a, b]) => a === pair[0] && b === pair[1])
    if (idx === -1) return false
    this.data.waypoints.edges.splice(idx, 1)
    this._edgeFailures.delete(k)
    this.scheduleSave(2000)
    return true
  }

  findWaypointPath (fromPos, toPos, { dimension = 'overworld', maxAttachDist = 36 } = {}) {
    if (!fromPos || !toPos) return []
    const { nodes, edges } = this.getWaypoints(dimension)
    if (nodes.length < 2 || !edges.length) return []

    const directDist = Math.hypot(toPos.x - fromPos.x, (toPos.y ?? fromPos.y) - fromPos.y, toPos.z - fromPos.z)
    const directDy = Math.abs((toPos.y ?? fromPos.y) - fromPos.y)
    if (directDist <= 28 && directDy <= 12) return []

    const byId = new Map(nodes.map(n => [n.id, n]))
    const adj = new Map(nodes.map(n => [n.id, []]))
    for (const [a, b] of edges) {
      const na = byId.get(a)
      const nb = byId.get(b)
      if (!na || !nb) continue
      const w = Math.hypot(na.x - nb.x, na.y - nb.y, na.z - nb.z) + Math.abs(na.y - nb.y) * 0.5
      adj.get(a).push({ id: b, w })
      adj.get(b).push({ id: a, w })
    }

    const pickNearest = (p) => {
      let best = null
      let bestScore = Infinity
      for (const n of nodes) {
        const dy = Math.abs(n.y - (p.y ?? n.y))
        const d3 = Math.hypot(n.x - p.x, n.y - (p.y ?? n.y), n.z - p.z)
        // Same-elevation mine tunnels can extend 60-90 blocks past the last recorded crumb; allow wider attachment
        // when |dy| <= 8 so Navy still finds his supply chest and main staircase instead of digging blind vertical shafts.
        const effectiveMaxAttach = dy <= 8 ? Math.max(maxAttachDist, 96) : maxAttachDist
        if (d3 > effectiveMaxAttach) continue
        const score = d3 + (dy > 14 ? dy * 2 : dy * 0.4)
        if (score < bestScore) {
          bestScore = score
          best = n
        }
      }
      return best
    }

    const startNode = pickNearest(fromPos)
    const endNode = pickNearest(toPos)
    if (!startNode || !endNode) return []
    if (startNode.id === endNode.id) return []

    // Dijkstra over small graph (<= 64 nodes)
    const dist = new Map([[startNode.id, 0]])
    const prev = new Map()
    const unvisited = new Set(nodes.map(n => n.id))
    while (unvisited.size) {
      let u = null
      let bestD = Infinity
      for (const id of unvisited) {
        const d = dist.get(id) ?? Infinity
        if (d < bestD) { bestD = d; u = id }
      }
      if (!u || !Number.isFinite(bestD)) break
      unvisited.delete(u)
      if (u === endNode.id) break
      for (const { id: v, w } of (adj.get(u) || [])) {
        if (!unvisited.has(v)) continue
        const alt = bestD + w
        if (alt < (dist.get(v) ?? Infinity)) {
          dist.set(v, alt)
          prev.set(v, u)
        }
      }
    }

    const totalCost = dist.get(endNode.id)
    if (!Number.isFinite(totalCost)) return []
    if (totalCost > Math.max(directDist * 4, directDist + 120)) return []

    const pathNodes = []
    let cur = endNode.id
    while (cur) {
      const n = byId.get(cur)
      if (n) pathNodes.push({ id: n.id, x: n.x, y: n.y, z: n.z, kind: n.kind, label: n.label })
      cur = prev.get(cur) || null
    }
    pathNodes.reverse()

    // Trim endpoints already within 4 blocks of start/destination
    while (pathNodes.length && Math.hypot(pathNodes[0].x - fromPos.x, pathNodes[0].y - fromPos.y, pathNodes[0].z - fromPos.z) <= 4) {
      pathNodes.shift()
    }
    while (pathNodes.length && Math.hypot(pathNodes[pathNodes.length - 1].x - toPos.x, pathNodes[pathNodes.length - 1].y - (toPos.y ?? pathNodes[pathNodes.length - 1].y), pathNodes[pathNodes.length - 1].z - toPos.z) <= 4) {
      pathNodes.pop()
    }
    return pathNodes
  }

  setActiveOrder (order) {
    const clean = cleanActiveOrder(order)
    if (!clean) {
      if (this.data.activeOrder !== null) {
        this.data.activeOrder = null
        this.save()
      }
      return null
    }
    this.data.activeOrder = clean
    this.save()
    return {
      ...clean,
      ...(clean.depositChest ? { depositChest: { ...clean.depositChest } } : {}),
      ...(clean.quarry ? { quarry: { ...clean.quarry, origin: { ...clean.quarry.origin } } } : {}),
      ...(clean.deliveryTarget ? {
        deliveryTarget: {
          ...clean.deliveryTarget,
          ...(clean.deliveryTarget.chestPos ? { chestPos: { ...clean.deliveryTarget.chestPos } } : {})
        }
      } : {})
    }
  }

  getActiveOrder () {
    const o = this.data.activeOrder
    if (!o) return null
    if (o.updatedAt && Date.now() - o.updatedAt >= 24 * 60 * 60 * 1000) return null
    return {
      ...o,
      ...(o.depositChest ? { depositChest: { ...o.depositChest } } : {}),
      ...(o.quarry ? { quarry: { ...o.quarry, ...(o.quarry.origin ? { origin: { ...o.quarry.origin } } : {}) } } : {}),
      ...(o.deliveryTarget ? {
        deliveryTarget: {
          ...o.deliveryTarget,
          ...(o.deliveryTarget.chestPos ? { chestPos: { ...o.deliveryTarget.chestPos } } : {})
        }
      } : {})
    }
  }

  snapshot () {
    const playerLocations = {}
    for (const [k, v] of Object.entries(this.data.playerLocations || {})) {
      if (!v) continue
      playerLocations[k] = { x: Math.round(v.x), y: Math.round(v.y), z: Math.round(v.z), dimension: v.dimension || 'overworld', source: v.source || 'chat' }
    }
    const landmarks = {}
    for (const [k, v] of Object.entries(this.data.landmarks || {})) {
      if (!v) continue
      landmarks[k] = {
        name: v.name,
        x: v.x,
        y: v.y,
        z: v.z,
        dimension: v.dimension || 'overworld',
        kind: v.kind || 'landmark',
        ...(v.chestPos ? { chestPos: { ...v.chestPos } } : {})
      }
    }
    return {
      nicknames: { ...this.data.nicknames },
      notes: { ...this.data.notes },
      rules: this.getRules(),
      mineEntrance: this.getMineEntrance(),
      mineSupplyChest: this.getMineSupplyChest(),
      mineSupplyChests: this.getMineSupplyChests(),
      landmarks,
      protectedZones: this.getProtectedZones().map(z => ({
        name: z.name,
        ...(z.center ? { center: z.center } : {}),
        ...(z.radius !== undefined ? { radius: z.radius } : {}),
        ...(z.yRadius !== undefined ? { yRadius: z.yRadius } : {}),
        min: z.min,
        max: z.max,
        dimension: z.dimension || 'overworld'
      })),
      playerLocations
    }
  }
}

module.exports = { MemoryStore, DEFAULT_MEMORY_PATH, DEFAULT_RULES, DEFAULT_STORAGE }
