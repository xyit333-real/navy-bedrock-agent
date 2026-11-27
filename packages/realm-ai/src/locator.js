'use strict'

const DIMENSION_NAMES = {
  0: 'overworld',
  1: 'the_nether',
  2: 'the_end'
}

function dimensionNameFromId (id) {
  const n = Number(id)
  return DIMENSION_NAMES[n] || 'overworld'
}

function round1 (n) {
  return Math.round(n * 10) / 10
}

function isValidCoordTriple (x, y, z) {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(z) &&
    Math.abs(x) <= 30000000 &&
    Math.abs(z) <= 30000000 &&
    y >= -64 &&
    y <= 320
  )
}

/**
 * Parse explicit 3D coordinates shared by a player in chat (e.g. "697, 45, 470" or "at 697 45 470").
 */
function extractCoordsFromText (text) {
  const raw = String(text || '').trim()
  if (!raw) return null

  const labeled = raw.match(/\bx\s*[:=]?\s*(-?\d+(?:\.\d+)?)[,\s]+y\s*[:=]?\s*(-?\d+(?:\.\d+)?)[,\s]+z\s*[:=]?\s*(-?\d+(?:\.\d+)?)/i)
  if (labeled) {
    const x = Number(labeled[1])
    const y = Number(labeled[2])
    const z = Number(labeled[3])
    if (isValidCoordTriple(x, y, z)) return { x, y, z }
  }

  const commaTriple = raw.match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/)
  if (commaTriple) {
    const x = Number(commaTriple[1])
    const y = Number(commaTriple[2])
    const z = Number(commaTriple[3])
    if (isValidCoordTriple(x, y, z)) return { x, y, z }
  }

  if (/\b(?:location|coords?|coordinates?|position|at|base|chest|here|spot|home)\b/i.test(raw)) {
    const spaceTriple = raw.match(/(?:^|\s)(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?=\s|$|[,.!?])/)
    if (spaceTriple) {
      const x = Number(spaceTriple[1])
      const y = Number(spaceTriple[2])
      const z = Number(spaceTriple[3])
      if (isValidCoordTriple(x, y, z)) return { x, y, z }
    }
  }

  return null
}

/**
 * Tracks all Realm players across loaded and unloaded chunks via Bedrock Locator Bar,
 * player_location, visible entities, and explicit chat coordinates.
 */
class PlayerLocator {
  constructor ({ memory = null, log = console.log } = {}) {
    this.memory = memory
    this.log = log
    this.bot = null
    this.uniqueToUuid = new Map()
    this.uuidToName = new Map()
    this.groupHandleToName = new Map()
    this.locations = new Map()
    this._selfUniqueIds = new Set()
    this._lastSavedAt = new Map()
    this._lastSavedPos = new Map()
    this._loggedLocks = new Set()
    this._loggedUnmapped = false
    this._listeners = []
  }

  attach (bot) {
    this.detach()
    this.bot = bot
    if (!bot) return

    const selfUuid = (bot.username && bot.players?.[bot.username]?.uuid) || bot._client?.uuid || null
    if (selfUuid && bot.username) {
      this.uuidToName.set(String(selfUuid), String(bot.username))
    }
    const registerSelfUnique = (rawId) => {
      if (rawId === undefined || rawId === null) return
      try {
        const uid = BigInt(rawId)
        this._selfUniqueIds.add(uid)
        if (selfUuid) this.uniqueToUuid.set(uid, String(selfUuid))
      } catch {}
    }
    registerSelfUnique(bot.entity?.uniqueId)
    registerSelfUnique(bot.entity?.entityUniqueId)
    registerSelfUnique(bot.username && bot.players?.[bot.username]?.entityUniqueId)
    registerSelfUnique(bot._client?.entityId)

    for (const [uuid, name] of Object.entries(bot.uuidToUsername || {})) {
      if (uuid && name) this.uuidToName.set(String(uuid), String(name))
    }
    for (const p of Object.values(bot.players || {})) {
      if (p?.uuid && p?.username) this.uuidToName.set(String(p.uuid), String(p.username))
      if (p?.entityUniqueId !== undefined && p?.entityUniqueId !== null && p?.uuid) {
        try {
          const uid = BigInt(p.entityUniqueId)
          this.uniqueToUuid.set(uid, String(p.uuid))
          if (this._isSelf(p.username)) this._selfUniqueIds.add(uid)
        } catch {}
      }
    }
    const saved = this.memory?.getAllPlayerLocations?.() || {}
    const loadedSummary = []
    for (const [username, loc] of Object.entries(saved)) {
      if (loc && Number.isFinite(loc.x) && Number.isFinite(loc.y) && Number.isFinite(loc.z)) {
        this.locations.set(String(username).toLowerCase(), {
          username,
          x: loc.x,
          y: loc.y,
          z: loc.z,
          dimension: loc.dimension || 'overworld',
          source: loc.source || 'memory',
          updatedAt: loc.updatedAt || Date.now(),
          hidden: false
        })
        loadedSummary.push(`${username}@(${Math.round(loc.x)},${Math.round(loc.y)},${Math.round(loc.z)})`)
      }
    }
    if (loadedSummary.length) {
      this.log(`[locator] Loaded ${loadedSummary.length} saved player location(s) from memory: ${loadedSummary.join(', ')}`)
    }
    this.syncVisibleEntities(bot)

    const client = bot._client
    if (client && typeof client.on === 'function') {
      const onPlayerList = (packet) => this._onPlayerList(packet)
      const onPlayerLocation = (packet) => this._onPlayerLocation(packet)
      const onLocatorBar = (packet) => this._onLocatorBar(packet)
      client.on('player_list', onPlayerList)
      client.on('player_location', onPlayerLocation)
      client.on('locator_bar', onLocatorBar)
      this._listeners.push(
        ['player_list', onPlayerList],
        ['player_location', onPlayerLocation],
        ['locator_bar', onLocatorBar]
      )
    }
    bot._playerLocator = this
  }

  detach () {
    const client = this.bot?._client
    if (client && typeof client.removeListener === 'function') {
      for (const [event, fn] of this._listeners) {
        client.removeListener(event, fn)
      }
    }
    this._listeners = []
    this.uniqueToUuid.clear()
    this.uuidToName.clear()
    this.groupHandleToName.clear()
    this.locations.clear()
    this._selfUniqueIds.clear()
    this._loggedLocks.clear()
    this._loggedUnmapped = false
    if (this.bot && this.bot._playerLocator === this) {
      delete this.bot._playerLocator
    }
    this.bot = null
  }

  _isSelfUniqueId (rawId) {
    if (rawId === undefined || rawId === null) return false
    let key
    try { key = BigInt(rawId) } catch { return false }
    if (this._selfUniqueIds.has(key)) return true
    const bEnt = this.bot?.entity
    if (bEnt) {
      for (const cand of [bEnt.uniqueId, bEnt.entityUniqueId]) {
        if (cand !== undefined && cand !== null) {
          try {
            if (BigInt(cand) === key) {
              this._selfUniqueIds.add(key)
              return true
            }
          } catch {}
        }
      }
    }
    return false
  }

  _resolveUsernameByUniqueId (rawId) {
    if (rawId === undefined || rawId === null) return null
    let key
    try { key = BigInt(rawId) } catch { return null }
    const uuid = this.uniqueToUuid.get(key)
    if (!uuid) return null
    return this.uuidToName.get(uuid) || this.bot?.uuidToUsername?.[uuid] || null
  }

  _resolveUsernameByUuid (uuid) {
    if (!uuid) return null
    const key = String(uuid)
    return this.uuidToName.get(key) || this.bot?.uuidToUsername?.[key] || null
  }

  _isSelf (username) {
    const selfName = this.bot?.username
    return Boolean(selfName && username && username.toLowerCase() === selfName.toLowerCase())
  }

  _soleOtherOnlinePlayer () {
    const others = new Map()
    for (const p of Object.values(this.bot?.players || {})) {
      if (p?.username && !this._isSelf(p.username)) others.set(p.username.toLowerCase(), p.username)
    }
    if (!others.size) {
      for (const name of this.uuidToName.values()) {
        if (name && !this._isSelf(name)) others.set(name.toLowerCase(), name)
      }
    }
    return others.size === 1 ? [...others.values()][0] : null
  }

  _logFirstLock (username, pos, source) {
    const k = `${username.toLowerCase()}:${source}`
    if (this._loggedLocks.has(k)) return
    this._loggedLocks.add(k)
    this.log(`[locator] Tracking ${username} at (${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)}) via ${source}`)
  }

  _setLocation (username, { x, y, z, dimension = 'overworld', source = 'locator', hidden = false, now = Date.now(), persist = true }) {
    if (!username || this._isSelf(username)) return
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return
    const key = username.toLowerCase()
    const loc = {
      username,
      x: round1(x),
      y: round1(y),
      z: round1(z),
      dimension: dimension || 'overworld',
      source,
      updatedAt: now,
      hidden
    }
    this.locations.set(key, loc)
    if (persist && !hidden && this.memory?.setPlayerLocation && (source === 'locator' || source === 'locator_bar' || source === 'entity')) {
      const last = this._lastSavedAt.get(key) || 0
      if (now - last >= 30_000) {
        const prevPos = this._lastSavedPos.get(key)
        const moved = prevPos ? Math.hypot(loc.x - prevPos.x, loc.z - prevPos.z) : Infinity
        this._lastSavedAt.set(key, now)
        this._lastSavedPos.set(key, { x: loc.x, y: loc.y, z: loc.z })
        this.memory.setPlayerLocation(username, { x: loc.x, y: loc.y, z: loc.z, dimension: loc.dimension, source })
        if (!prevPos || moved >= 16) {
          this.log(`[locator] Persisted ${username} at (${Math.round(loc.x)}, ${Math.round(loc.y)}, ${Math.round(loc.z)}) via ${source}`)
        }
      }
    }
  }

  _onPlayerList (packet) {
    const list = Array.isArray(packet?.records) ? packet.records : (packet?.records?.records ?? [])
    for (const r of list) {
      const type = r?.type ?? packet?.records?.type
      if (type === 'remove') {
        const uuid = r?.uuid ? String(r.uuid) : null
        if (!uuid) continue
        this.uuidToName.delete(uuid)
        for (const [uid, mappedUuid] of this.uniqueToUuid) {
          if (mappedUuid === uuid) this.uniqueToUuid.delete(uid)
        }
        continue
      }
      if (type === 'add' && r?.uuid) {
        const uuid = String(r.uuid)
        if (r.username) this.uuidToName.set(uuid, String(r.username))
        if (r.entity_unique_id !== undefined && r.entity_unique_id !== null) {
          try {
            const uid = BigInt(r.entity_unique_id)
            this.uniqueToUuid.set(uid, uuid)
            if (r.username && this._isSelf(r.username)) this._selfUniqueIds.add(uid)
          } catch {}
        }
      }
    }
  }

  _onPlayerLocation (packet) {
    if (this._isSelfUniqueId(packet?.entity_unique_id)) return
    let username = this._resolveUsernameByUniqueId(packet?.entity_unique_id)
    if (!username) {
      const sole = this._soleOtherOnlinePlayer()
      if (sole) {
        username = sole
        const uuid = this.bot?.players?.[sole]?.uuid
        if (uuid && packet?.entity_unique_id !== undefined && packet?.entity_unique_id !== null) {
          try { this.uniqueToUuid.set(BigInt(packet.entity_unique_id), String(uuid)) } catch {}
        }
      } else if (!this._loggedUnmapped) {
        this._loggedUnmapped = true
        this.log(`[locator] Unmapped player_location packet (entity_unique_id=${packet?.entity_unique_id}, knownIds=${this.uniqueToUuid.size})`)
      }
    }
    if (!username || this._isSelf(username)) return
    const key = username.toLowerCase()
    if (packet.type === 'type_hide') {
      const existing = this.locations.get(key)
      if (existing) existing.hidden = true
      return
    }
    const pos = packet?.position
    if (packet.type === 'coordinates' && pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)) {
      this._setLocation(username, {
        x: pos.x,
        y: pos.y,
        z: pos.z,
        dimension: this.bot?.game?.dimension || 'overworld',
        source: 'locator',
        hidden: false
      })
      this._logFirstLock(username, pos, 'player_location')
    }
  }

  _onLocatorBar (packet) {
    const waypoints = packet?.waypoints || []
    for (const entry of waypoints) {
      const action = entry?.action
      const handle = entry?.group_handle ? String(entry.group_handle) : ''
      if (action === 'remove') {
        if (handle) this.groupHandleToName.delete(handle)
        continue
      }
      if (action !== 'add' && action !== 'update') continue
      const wp = entry?.waypoint
      if (this._isSelfUniqueId(wp?.actor_unique_id)) continue
      const worldPos = wp?.world_position
      const pos = worldPos?.position

      let username =
        this._resolveUsernameByUniqueId(wp?.actor_unique_id) ||
        this._resolveUsernameByUuid(handle) ||
        (handle ? this.groupHandleToName.get(handle) : null)
      if (!username && pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)) {
        username = this._soleOtherOnlinePlayer()
      }
      if (username && !this._isSelf(username) && handle) {
        this.groupHandleToName.set(handle, username)
      }
      if (!username || this._isSelf(username)) {
        if (!this._loggedUnmapped && pos) {
          this._loggedUnmapped = true
          this.log(`[locator] Unmapped locator_bar waypoint (handle=${handle}, actor=${wp?.actor_unique_id}, knownIds=${this.uniqueToUuid.size})`)
        }
        continue
      }
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) continue

      this._setLocation(username, {
        x: pos.x,
        y: pos.y,
        z: pos.z,
        dimension: dimensionNameFromId(worldPos.dimension_id),
        source: 'locator_bar',
        hidden: wp.visible === false
      })
      this._logFirstLock(username, pos, 'locator_bar')
    }
  }

  syncVisibleEntities (bot = this.bot, now = Date.now()) {
    if (!bot?.entities) return
    for (const e of Object.values(bot.entities)) {
      if (!e || e === bot.entity || e.type !== 'player' || !e.username || !e.position) continue
      this._setLocation(e.username, {
        x: e.position.x,
        y: e.position.y,
        z: e.position.z,
        dimension: bot.game?.dimension || 'overworld',
        source: 'entity',
        hidden: false,
        now
      })
    }
  }

  recordManualCoords (username, pos, source = 'chat') {
    if (!username || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return null
    const dimension = this.bot?.game?.dimension || 'overworld'
    const now = Date.now()
    this._setLocation(username, { x: pos.x, y: pos.y, z: pos.z, dimension, source, hidden: false, now, persist: false })
    this._lastSavedAt.set(String(username).toLowerCase(), now)
    this.memory?.setPlayerLocation?.(username, { x: pos.x, y: pos.y, z: pos.z, dimension, source })
    this.log(`[locator] Recorded ${source} coordinates for ${username}: (${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})`)
    return this.locations.get(String(username).toLowerCase()) || null
  }

  getLocation (username, { maxAgeMs = 30 * 60 * 1000, now = Date.now() } = {}) {
    if (!username) return null
    this.syncVisibleEntities(this.bot, now)
    const rawQ = String(username).trim().toLowerCase()
    const q = rawQ.replace(/'s$|s$/, '')
    const matchesName = (candidate) => {
      const c = String(candidate || '').toLowerCase()
      return c === rawQ || c.startsWith(rawQ) || (q.length >= 3 && (c === q || c.startsWith(q) || c.includes(q)))
    }
    let match = this.locations.get(rawQ) || null
    if (!match) {
      for (const entry of this.locations.values()) {
        if (matchesName(entry.username)) {
          match = entry
          break
        }
      }
    }
    if (!match) {
      const fromMem = this.memory?.getPlayerLocation?.(username)
      if (fromMem) {
        match = { username: fromMem.username || username, ...fromMem }
      } else {
        const allSaved = this.memory?.getAllPlayerLocations?.() || {}
        for (const [savedName, loc] of Object.entries(allSaved)) {
          if (loc && matchesName(savedName)) {
            match = { username: savedName, ...loc }
            break
          }
        }
      }
    }
    if (!match) return null
    const persistSource = match.source === 'chat' || match.source === 'memory'
    if (!persistSource && now - (match.updatedAt || 0) > maxAgeMs) return null
    return { ...match }
  }

  getRemoteLocations (bot = this.bot, now = Date.now()) {
    this.syncVisibleEntities(bot, now)
    const selfPos = bot?.entity?.position
    const selfDim = bot?.game?.dimension || 'overworld'
    const visibleNames = new Set(
      Object.values(bot?.entities || {})
        .filter(e => e && e !== bot.entity && e.type === 'player' && e.username && e.position && (!selfPos || e.position.distanceTo(selfPos) <= 48))
        .map(e => e.username.toLowerCase())
    )
    const out = []
    for (const loc of this.locations.values()) {
      if (!loc || this._isSelf(loc.username)) continue
      if (visibleNames.has(loc.username.toLowerCase())) continue
      const persistSource = loc.source === 'chat' || loc.source === 'memory'
      if (!persistSource && now - (loc.updatedAt || 0) > 15 * 60 * 1000) continue
      const sameDim = (loc.dimension || 'overworld') === selfDim
      const distance = (selfPos && sameDim)
        ? Math.round(Math.hypot(loc.x - selfPos.x, loc.y - selfPos.y, loc.z - selfPos.z))
        : null
      out.push({
        username: loc.username,
        position: { x: Math.round(loc.x), y: Math.round(loc.y), z: Math.round(loc.z) },
        dimension: loc.dimension || 'overworld',
        ...(distance !== null ? { distance } : {}),
        source: loc.source,
        ageSeconds: Math.max(0, Math.round((now - (loc.updatedAt || now)) / 1000))
      })
    }
    out.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity))
    return out
  }
}

module.exports = {
  PlayerLocator,
  dimensionNameFromId,
  extractCoordsFromText
}
