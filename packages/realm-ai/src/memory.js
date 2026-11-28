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
    this._lastLocSaveAt = 0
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
      storage: cloneStorage(DEFAULT_STORAGE)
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
        notes: { ...DEFAULT_NOTES, ...(parsed.notes || {}) },
        rules: cleanRules,
        playerLocations: { ...(parsed.playerLocations || {}) },
        lastBed: parsed.lastBed && Number.isFinite(parsed.lastBed.x) ? { ...parsed.lastBed } : null,
        mineEntrance: parsed.mineEntrance && Number.isFinite(parsed.mineEntrance.x) ? { ...parsed.mineEntrance } : null,
        mineSupplyChest: parsed.mineSupplyChest && Number.isFinite(parsed.mineSupplyChest.x) ? { ...parsed.mineSupplyChest } : null,
        mineSupplyChests: Array.isArray(parsed.mineSupplyChests)
          ? parsed.mineSupplyChests.filter(c => c && Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z)).map(c => ({ ...c }))
          : (parsed.mineSupplyChest && Number.isFinite(parsed.mineSupplyChest.x) ? [{ ...parsed.mineSupplyChest }] : []),
        protectedZones: Array.isArray(parsed.protectedZones)
          ? parsed.protectedZones.filter(z => z && z.name && z.min && z.max).map(z => ({ ...z, min: { ...z.min }, max: { ...z.max }, ...(z.center ? { center: { ...z.center } } : {}) }))
          : [],
        storage: cloneStorage(parsed.storage || DEFAULT_STORAGE)
      }
      if (!hadRules) this.save()
    }
  }

  save () {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    this._dirty = false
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

  scheduleSave (delayMs = 2000) {
    this._dirty = true
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      if (this._dirty) this.save()
    }, delayMs)
    this._saveTimer.unref?.()
  }

  flush () {
    if (this._saveTimer || this._dirty) this.save()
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
    this.data.playerLocations[cleanName] = {
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      z: Math.round(z * 10) / 10,
      dimension: dimension || 'overworld',
      source: source || 'chat',
      updatedAt: now
    }
    if (immediate || source === 'chat' || now - this._lastLocSaveAt >= 2000) {
      this._lastLocSaveAt = now
      this.save()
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
    this.data.notes[String(key).trim().slice(0, 40)] = String(value ?? '').trim().slice(0, 140)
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

  snapshot () {
    const playerLocations = {}
    for (const [k, v] of Object.entries(this.data.playerLocations || {})) {
      if (!v) continue
      playerLocations[k] = { x: Math.round(v.x), y: Math.round(v.y), z: Math.round(v.z), dimension: v.dimension || 'overworld', source: v.source || 'chat' }
    }
    return {
      nicknames: { ...this.data.nicknames },
      notes: { ...this.data.notes },
      rules: this.getRules(),
      mineEntrance: this.getMineEntrance(),
      mineSupplyChest: this.getMineSupplyChest(),
      mineSupplyChests: this.getMineSupplyChests(),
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
