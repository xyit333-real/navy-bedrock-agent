'use strict'
const inventory = require('@bedboo/agent/src/inventory')
const dig = require('@bedboo/agent/src/dig')
const combat = require('@bedboo/agent/src/skills/combat')
const { isWorthRecovering, hasHighValueDrops } = require('@bedboo/agent/src/runner')
const restSkill = require('@bedboo/agent/src/skills/rest')
const { isNight } = restSkill
const { setAutoLight } = require('@bedboo/agent/src/skill')
const { buildWorldState, buildCompactStateDelta } = require('./state')
const { QuirkMonitor, fleeFromEntity, checkChatEasterEgg } = require('./quirks')
const { MemoryStore } = require('./memory')
const { SoakTestController } = require('./soak')
const { PlayerLocator, extractCoordsFromText } = require('./locator')
const {
  TOOL_DEFINITIONS,
  CONTINUOUS_TOOLS,
  claimNearbyBed,
  containerAction,
  maybeAutoPlaceTorch,
  tidyInventory,
  ensureTaskSupplies,
  stripMine,
  digQuarry,
  scanArea,
  whatCanICraft,
  depositItemToChest,
  dropItems
} = require('./skills')
const { hasCarriedBed } = require('./skills/common')
const { COPPER_CHESTS, discoverStorageContainers, fileDumpChest, findInStorage } = require('./storage')
const {
  RESUMABLE_TOOLS,
  TASK_REPLACING_TOOLS,
  ONE_SHOT_ACK_TOOLS,
  COMMAND_SYSTEM_PROMPT,
  IDLE_SYSTEM_PROMPT,
  JOIN_QUESTIONS,
  pickJoinQuestion
} = require('./prompts')
const {
  buildAddressNames,
  shouldRespondToChat,
  cleanCommandText,
  checkSocialAck,
  checkStatusQuery,
  checkPendingOfferResponse,
  isReadOnlyQuery,
  formatCommandError,
  summarizeFallbackResult,
  parseFallbackCommand
} = require('./chat_router')
const {
  countOrderItem,
  sumOrderDeposited,
  findOpportunisticBedCraft,
  nextSurvivalStep
} = require('./survival_planner')
const { checkHealthWatchdog } = require('./watchdog')
const { executeTool } = require('./tool_executor')

class RealmBrain {
  /**
   * @param {{ agent: import('@bedboo/agent').Agent, llm: import('./llm').LLMClient, config: object, log?: (msg: string) => void }} opts
   */
  constructor ({ agent, llm, config, memory, log = console.log }) {
    this.agent = agent
    this.llm = llm
    this.config = config
    this.memory = memory || new MemoryStore()
    if (this.agent) this.agent._memory = this.memory
    this.log = log
    this.mode = 'idle'
    this.activeTaskLabel = null
    this.activeIdleStep = null
    this.activeOrder = null
    this.resumableTask = null
    this.standingEscort = null
    this.preferredFollowTarget = null
    this.pendingOffer = null
    this._holdPosition = false
    this._startedAt = 0
    this._wasInVehicle = false
    this._claimedBedKey = null
    this._awaitingRespawn = false
    this._needsManualRecover = false
    this._needsPostDeathRestock = false
    this.recentActions = []
    this.chatHistory = []
    this._running = false
    this._taskAbort = null
    this._taskPromise = null
    this._idleTimer = null
    this._joinTimer = null
    this._joinGreeted = false
    this._commandQueue = Promise.resolve()
    this._commandSeq = 0
    this._lastCommandAt = 0
    this._idlePausedUntil = 0
    this._foodCooldownUntil = 0
    this._mineCooldownUntil = 0
    this._smeltCooldownUntil = 0
    this._sleepCooldownUntil = 0
    this._woodCooldownUntil = 0
    this._obtainCooldownUntil = 0
    this._dumpCheckCooldownUntil = 0
    this._declutterCooldownUntil = 0
    this._lastInventory = null
    this.recentItemGains = []
    this._recentStucks = []
    this._failureStreak = new Map()
    this._lastErrorChatAt = 0
    this._lastErrorMsg = ''
    this._lastDeathChatAt = 0
    this._suppressToolBreakUntil = 0
    this._suppressToolBreakDepth = 0
    this._lastToolBreakChatAt = 0
    this._respawnTimer = null
    this._phobiaPending = false
    this.locator = null
    this.soak = null
    this.health = {
      chunkRecoveries: 0,
      chunkPartialCommits: 0,
      chunkRetries: 0,
      chunkRequests: 0,
      nearBotSaves: 0,
      physicsStalls: 0,
      maxPhysicsGapMs: 0,
      stuckJumpAlerts: 0,
      unsticks: 0,
      noPaths: 0,
      declutters: 0,
      physicsTicks: 0,
      lastPhysicsTickAt: 0
    }
    this._watchdogTimer = null
    this._lastNearBotLogAt = 0
    this._lastStallLogAt = 0
    this._idleJumpStreak = 0
  }

  hasReplacementMaterials (counts, kind) {
    let planks = 0
    let logs = 0
    for (const [k, v] of Object.entries(counts || {})) {
      if (v <= 0) continue
      if (/_planks$/.test(k)) planks += v
      else if (/_log$/.test(k) && !/^stripped_/.test(k)) logs += v
    }
    const stickEquiv = (counts.stick || 0) + planks * 2 + logs * 4
    if (stickEquiv < 2) return false
    const needIngots = kind === 'shovel' ? 1 : (kind === 'sword' || kind === 'hoe') ? 2 : 3
    const stoneMat = (counts.cobblestone || 0) + (counts.cobbled_deepslate || 0) + (counts.blackstone || 0)
    return (counts.iron_ingot || 0) >= needIngots || stoneMat >= needIngots
  }

  async withSuppressedToolBreak (fn, tailMs = 3000) {
    this._suppressToolBreakDepth++
    this._suppressToolBreakUntil = Math.max(this._suppressToolBreakUntil, Date.now() + 5000)
    try {
      return await fn()
    } finally {
      this._suppressToolBreakDepth = Math.max(0, this._suppressToolBreakDepth - 1)
      this._suppressToolBreakUntil = Math.max(this._suppressToolBreakUntil, Date.now() + tailMs)
    }
  }

  syncInventoryDiff (bot = this.agent?.bot, now = Date.now()) {
    if (!bot?.inventory || typeof bot.inventory.items !== 'function') return
    if ((bot.health ?? 20) <= 0) return
    const current = inventory.counts(bot)
    if (this._lastInventory === null) {
      this._lastInventory = current
      return
    }
    if (this._running && this._suppressToolBreakDepth === 0 && now >= this._suppressToolBreakUntil && (!this._lastToolBreakChatAt || now - this._lastToolBreakChatAt > 30000)) {
      for (const [prevName, prevCount] of Object.entries(this._lastInventory)) {
        if (prevCount <= 0 || (current[prevName] || 0) > 0) continue
        const m = prevName.match(/_(pickaxe|sword|axe|shovel)$/)
        if (!m) continue
        const kind = m[1]
        const hasFallbackOfKind = Object.entries(current).some(([n, c]) => c > 0 && n.endsWith(`_${kind}`))
        if (hasFallbackOfKind) continue
        this._lastToolBreakChatAt = now
        const label = prevName.replace(/_/g, ' ')
        if (this.hasReplacementMaterials(current, kind)) {
          this.saySafe(`My ${label} broke. Crafting a replacement.`)
        } else {
          this.saySafe(`My ${label} broke and I lack materials to replace it. Requesting assistance.`)
        }
        break
      }
    }
    const near = this.findNearestPlayer()
    const nearPlayer = near && near.distance <= 10 ? near.username : null
    for (const [item, count] of Object.entries(current)) {
      const delta = count - (this._lastInventory[item] || 0)
      if (delta <= 0) continue
      const existing = this.recentItemGains.find(
        g => g.item === item && g.nearPlayer === nearPlayer && now - g.at <= 8000
      )
      if (existing) {
        existing.count += delta
        existing.at = now
      } else {
        this.recentItemGains.push({ item, count: delta, at: now, nearPlayer })
      }
    }
    this._lastInventory = current
    const cutoff = now - 600000
    if (this.recentItemGains.length > 15 || (this.recentItemGains[0]?.at ?? now) < cutoff) {
      this.recentItemGains = this.recentItemGains.filter(g => g.at >= cutoff).slice(-15)
    }
  }

  getProximitySettings () {
    const memRules = this.memory.getRules?.() || {}
    return {
      stayNearPlayers: this.config.stayNearPlayers === false ? false : (memRules.stayNearPlayers ?? true),
      maxWanderRadius: Math.max(12, Number(this.config.maxWanderRadius || memRules.maxWanderRadius || 48))
    }
  }

  findNearestPlayer () {
    const bot = this.agent?.bot
    const pos = bot?.entity?.position
    if (!pos) return null
    let nearest = null
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === bot.entity || e.type !== 'player' || !e.username || !e.position) continue
      const distance = e.position.distanceTo(pos)
      if (!nearest || distance < nearest.distance) {
        nearest = { username: e.username, entity: e, distance }
      }
    }
    return nearest
  }

  listOnlinePlayers (now = Date.now()) {
    const bot = this.agent?.bot
    if (!bot) return []
    const selfLower = String(bot.username || '').toLowerCase()
    const seen = new Map()
    const addName = (u) => {
      const clean = String(u || '').trim()
      if (!clean || clean.toLowerCase() === selfLower) return
      const key = clean.toLowerCase()
      if (!seen.has(key)) seen.set(key, clean)
    }
    for (const e of Object.values(bot.entities ?? {})) {
      if (e && e !== bot.entity && e.type === 'player' && e.username) addName(e.username)
    }
    for (const p of Object.values(bot.players ?? {})) {
      if (p?.username) addName(p.username)
    }
    if (this.locator?.locations instanceof Map) {
      for (const [, entry] of this.locator.locations.entries()) {
        if (!entry?.username || !entry.updatedAt) continue
        if (entry.source !== 'player_location' && entry.source !== 'locator' && entry.source !== 'locator_bar') continue
        if (this._startedAt > 0 && entry.updatedAt < this._startedAt) continue
        if (now - entry.updatedAt <= 20000) addName(entry.username)
      }
    }
    return [...seen.values()]
  }

  resolveOnlinePlayer (username, now = Date.now()) {
    if (!username) return null
    const lower = String(username).trim().toLowerCase()
    if (!lower) return null
    const online = this.listOnlinePlayers(now)
    const exact = online.find(u => u.toLowerCase() === lower)
    if (exact) return exact
    return online.find(u => u.toLowerCase().includes(lower)) || null
  }

  findEscortTarget (fallbackUsername = null, now = Date.now()) {
    const bot = this.agent?.bot
    const curDim = bot?.game?.dimension || 'overworld'
    const hasReachableFix = (name) => {
      if (!name || !bot) return false
      const lower = name.toLowerCase()
      const playerObj = Object.values(bot.players || {}).find(p => p?.username?.toLowerCase() === lower)
      if (playerObj?.entity?.position) return true
      for (const e of Object.values(bot.entities || {})) {
        if (e && e !== bot.entity && e.type === 'player' && e.position && e.username?.toLowerCase() === lower) return true
      }
      const loc = bot._playerLocator?.getLocation?.(name, { maxAgeMs: 10 * 60 * 1000 })
      if (loc && (!loc.dimension || loc.dimension === curDim)) return true
      return false
    }

    if (this.preferredFollowTarget) {
      const pref = this.resolveOnlinePlayer(this.preferredFollowTarget, now)
      if (pref && hasReachableFix(pref)) return pref
    }
    if (fallbackUsername) {
      const fb = this.resolveOnlinePlayer(fallbackUsername, now)
      if (fb && hasReachableFix(fb)) return fb
    }
    const nearest = this.findNearestPlayer()
    if (nearest?.username) return nearest.username
    const online = this.listOnlinePlayers(now)
    const tracked = online.find(u => hasReachableFix(u))
    if (tracked) return tracked
    if (this.preferredFollowTarget) {
      const pref = this.resolveOnlinePlayer(this.preferredFollowTarget, now)
      if (pref) return pref
    }
    if (fallbackUsername) {
      const fb = this.resolveOnlinePlayer(fallbackUsername, now)
      if (fb) return fb
    }
    return online[0] || null
  }

  getHomeChest () {
    const notes = this.memory?.snapshot?.().notes || {}
    const orderedKeys = [
      'my_chest', 'home_chest', 'personal_chest',
      ...Object.keys(notes).filter(k => !['my_chest', 'home_chest', 'personal_chest'].includes(k))
    ]
    for (const key of orderedKeys) {
      const val = String(notes[key] || '')
      if (!/chest/i.test(`${key} ${val}`)) continue
      if (/supply[_\s-]*chest/i.test(`${key} ${val}`)) continue
      const coords = extractCoordsFromText(val)
      if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y) && Number.isFinite(coords.z)) {
        return { x: Math.round(coords.x), y: Math.round(coords.y), z: Math.round(coords.z), key }
      }
    }
    return null
  }

  getMineSupplyChest (nearPos = null) {
    const pos = nearPos || this.agent?.bot?.entity?.position || null
    const dim = this.agent?.bot?.game?.dimension || 'overworld'
    const direct = this.memory?.getMineSupplyChest?.(pos, dim)
    if (direct && Number.isFinite(direct.x) && Number.isFinite(direct.z)) return direct
    const st = this.memory?.getStorage?.()
    for (const c of Object.values(st?.chests || {})) {
      const labelText = `${c?.signText || ''} ${c?.label || ''}`
      if (/navy\s*supply/i.test(labelText) && c?.at && Number.isFinite(c.at.x) && Number.isFinite(c.at.z)) {
        return {
          x: Math.round(c.at.x),
          y: Math.round(c.at.y ?? 0),
          z: Math.round(c.at.z),
          dimension: c.dimension || 'overworld',
          label: String(c.signText || c.label || 'Navy Supply Chest').replace(/\s+/g, ' ').trim()
        }
      }
    }
    const notes = this.memory?.snapshot?.().notes || {}
    for (const [key, val] of Object.entries(notes)) {
      if (!/supply[_\s-]*chest/i.test(`${key} ${val}`)) continue
      const coords = extractCoordsFromText(String(val || ''))
      if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y) && Number.isFinite(coords.z)) {
        return { x: Math.round(coords.x), y: Math.round(coords.y), z: Math.round(coords.z), dimension: 'overworld', label: 'Navy Supply Chest' }
      }
    }
    return null
  }

  syncProtectedZonesToAgent () {
    const state = this.agent?.state
    if (!state) return
    const existing = Array.isArray(state.protectedZones) ? state.protectedZones.filter(z => z && z.source !== 'memory') : []
    const memZones = (this.memory?.getProtectedZones?.() || []).map(z => ({
      name: z.name,
      dimension: z.dimension || 'overworld',
      min: { ...z.min },
      max: { ...z.max },
      source: 'memory'
    }))
    state.protectedZones = [...existing, ...memZones]
  }

  syncBedNotesToLastBed () {
    const snap = this.memory?.snapshot?.()
    const notes = snap?.notes || {}
    for (const [key, val] of Object.entries(notes)) {
      if (!/(?:bed|spawn)/i.test(`${key} ${val}`)) continue
      const coords = extractCoordsFromText(String(val || ''))
      if (!coords || !Number.isFinite(coords.x) || !Number.isFinite(coords.y) || !Number.isFinite(coords.z)) continue
      const cur = this.memory?.getLastBed?.()
      if (!cur || Math.hypot(cur.x - coords.x, cur.z - coords.z) > 8) {
        this.memory?.setLastBed?.({ x: coords.x, y: coords.y, z: coords.z, dimension: this.agent?.bot?.game?.dimension || 'overworld' })
      }
      break
    }
    if (!this.memory?.getMineEntrance?.()) {
      for (const [key, val] of Object.entries(notes)) {
        if (!/mine[_\s-]*entrance/i.test(`${key} ${val}`)) continue
        const coords = extractCoordsFromText(String(val || ''))
        if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y) && Number.isFinite(coords.z)) {
          this.memory?.setMineEntrance?.({ x: coords.x, y: coords.y, z: coords.z, dimension: this.agent?.bot?.game?.dimension || 'overworld' })
          break
        }
      }
    }
    if (!this.memory?.getMineSupplyChest?.()) {
      const found = this.getMineSupplyChest()
      if (found) this.memory?.setMineSupplyChest?.(found)
    }
  }

  async maybeClaimHomeBed (signal) {
    const bot = this.agent?.bot
    const pos = bot?.entity?.position
    const lastBed = this.memory?.getLastBed?.()
    if (!pos || !lastBed) return null
    const key = `${lastBed.x},${lastBed.y},${lastBed.z}`
    if (this._claimedBedKey === key) return null
    const curDim = bot.game?.dimension || 'overworld'
    if ((lastBed.dimension || 'overworld') !== curDim) return null
    if (Math.hypot(lastBed.x - pos.x, lastBed.z - pos.z) > 16) return null
    if (typeof bot.activateBlock !== 'function') {
      this._claimedBedKey = key
      return null
    }
    const res = await claimNearbyBed(this.agent, {
      x: lastBed.x,
      y: lastBed.y,
      z: lastBed.z,
      radius: 16,
      memory: this.memory,
      stayAsleepAtNight: false,
      signal
    }).catch(() => null)
    if (res?.spawnSet) {
      const p = res.position || lastBed
      this._claimedBedKey = `${p.x},${p.y},${p.z}`
      this.log(`[bed] Claimed spawn point at (${p.x}, ${p.y}, ${p.z})`)
    }
    return res
  }

  reportFailure (source, message, { force = false, cooldownMs = 90000 } = {}) {
    if (this.config.announceErrors === false) return false
    const now = Date.now()
    const clean = String(message || 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 85)
    if (/preempted|aborted|proximity tether/i.test(clean)) return false
    const sameRecent = clean === this._lastErrorMsg && now - this._lastErrorChatAt < 180000
    if (!force && (now - this._lastErrorChatAt < cooldownMs || sameRecent)) return false
    this._lastErrorChatAt = now
    this._lastErrorMsg = clean
    this.saySafe(`Operational difficulty (${source}): ${clean}.`)
    return true
  }

  start () {
    if (this._running) return
    this._running = true
    this._startedAt = Date.now()
    const bot = this.agent.bot
    this.agent._memory = this.memory

    this.syncBedNotesToLastBed()
    this.syncProtectedZonesToAgent()
    if (!this.soak && !this.activeOrder) {
      const savedOrder = this.memory?.getActiveOrder?.()
      if (savedOrder) {
        this.activeOrder = savedOrder
        this.log(`[order] Restored persisted work order: ${savedOrder.item} (${savedOrder.totalDeposited}/${savedOrder.targetCount}${savedOrder.targetY != null ? ` @ Y=${savedOrder.targetY}` : ''})`)
      }
    }
    const rememberNearbyBed = () => {
      try {
        const b = restSkill.bedNear(bot, 14)
        if (b?.position) {
          this.memory?.setLastBed?.({ x: b.position.x, y: b.position.y, z: b.position.z, dimension: bot.game?.dimension || 'overworld' })
        }
      } catch {}
    }
    rememberNearbyBed()

    this._onDeath = () => {
      const prevInv = this._lastInventory
      this._awaitingRespawn = true
      this._suppressToolBreakUntil = Date.now() + 15000
      this._lastInventory = null
      if (this._respawnTimer) {
        clearTimeout(this._respawnTimer)
        this._respawnTimer = null
      }
      this.soak?.recordDeath()
      this._lastDeathAt = Date.now()
      const p = bot.entity?.position
      const coords = p ? `(${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})` : 'unknown coordinates'
      if (this.soak) {
        this.abortCurrentTask('died')
        this.log(`[death] Died at ${coords}`)
        return
      }
      const inAgentRun = Boolean(this.agent?.isRunning || (this.agent?.tasks || []).some(t => t && t.ms == null))
      this._needsManualRecover = !inAgentRun
      this._needsPostDeathRestock = true
      this.setActiveOrder(null)
      this.pendingOffer = null
      this.resumableTask = null
      this.abortCurrentTask('died')

      const lostInv = this.agent?.state?.lastDeath?.inventory || prevInv || null
      let feet = this.agent?.state?.lastDeath?.feet || ''
      if (!feet && p && typeof bot.blockAt === 'function') {
        try { feet = bot.blockAt(p.floored())?.name || '' } catch {}
      }
      const unsafeWater = /water/.test(feet) && lostInv && !hasHighValueDrops(lostInv)
      const inLava = /lava/.test(feet)
      const worthIt = !lostInv || isWorthRecovering(lostInv)
      const willSkipRecovery = inLava || unsafeWater || (lostInv && Object.keys(lostInv).length > 0 && !worthIt)

      if (this.config.announceErrors === false) return
      const now = Date.now()
      if (now - this._lastDeathChatAt < 30000) return
      this._lastDeathChatAt = now
      if (willSkipRecovery) {
        this.saySafe(`Operational failure: I died at ${coords}. Skipping unsafe recovery and restocking at base.`)
      } else {
        this.saySafe(`Operational failure: I died at ${coords}. Initiating item recovery.`)
      }
    }
    this._onRespawn = () => {
      if (!this._awaitingRespawn) return
      this._awaitingRespawn = false
      this._lastInventory = null
      this._suppressToolBreakUntil = Date.now() + 10000
      rememberNearbyBed()
      this.soak?.onRespawn(bot)
      if (!this._running || this.soak || !this.config.autonomousPlay) return
      const needRecover = this._needsManualRecover
      const needRestock = this._needsPostDeathRestock
      this._needsManualRecover = false
      this._needsPostDeathRestock = false
      if (!needRecover && !needRestock) return

      this._idlePausedUntil = 0
      const respawnSeq = this._commandSeq
      if (this._respawnTimer) clearTimeout(this._respawnTimer)
      this._respawnTimer = setTimeout(() => {
        this._respawnTimer = null
        if (!this._running || this.soak || respawnSeq !== this._commandSeq) return
        this._commandQueue = this._commandQueue.then(async () => {
          if (!this._running || this.soak || this._holdPosition || respawnSeq !== this._commandSeq) return
          if (this._taskPromise) await this._taskPromise.catch(() => {})
          if (!this._running || this.soak || this._holdPosition || respawnSeq !== this._commandSeq) return
          await this.runForeground('post-death recovery', 'idle', async (signal) => {
            if (needRecover && typeof this.agent?.recover === 'function' && !this.agent.isRecovering && !this.agent._recovering) {
              this.log('[death] Running item recovery for foreground task death')
              await this.agent.recover().catch(err => this.log(`[death] recover error: ${err.message}`))
            }
            if (needRestock && !signal.aborted && bot?.entity) {
              const hasPick = ['wooden_pickaxe', 'stone_pickaxe', 'copper_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']
                .some(n => inventory.count(bot, n) > 0)
              const hasSword = ['wooden_sword', 'stone_sword', 'copper_sword', 'iron_sword', 'diamond_sword', 'netherite_sword']
                .some(n => inventory.count(bot, n) > 0)
              const homeChest = this.getHomeChest()
              const pos = bot.entity.position
              if ((!hasPick || !hasSword) && homeChest && Math.hypot(homeChest.x - pos.x, homeChest.z - pos.z) <= 96) {
                this.log(`[death] Restocking essentials from home chest at (${homeChest.x}, ${homeChest.y}, ${homeChest.z})`)
                await containerAction(this.agent, {
                  action: 'withdraw',
                  item: 'essentials',
                  x: homeChest.x,
                  y: homeChest.y,
                  z: homeChest.z,
                  signal
                }).catch(() => null)
              }
            }
          }).catch(() => {})
          if (this._running && this.config.autonomousPlay && !this._taskAbort) {
            this.scheduleIdle(1500)
          }
        }).catch(() => {})
      }, 1200)
      this._respawnTimer.unref?.()
    }
    bot.on('death', this._onDeath)
    bot.on('spawn', this._onRespawn)

    this._onAgentEvent = (e) => {
      if (e?.type === 'slept' && !e.shelter && e.at) {
        this.memory?.setLastBed?.({ x: e.at.x, y: e.at.y, z: e.at.z, dimension: bot.game?.dimension || 'overworld' })
        return
      }
      if (e?.type === 'unstick') {
        this.health.unsticks++
        return
      }
      if (e?.type === 'log' && /NoPath/i.test(String(e.msg || e.message || ''))) {
        this.health.noPaths++
        return
      }
      if (e?.type !== 'stuck') return
      this.soak?.recordStuck()
      const now = Date.now()
      this._recentStucks = this._recentStucks.filter(t => now - t < 60000)
      this._recentStucks.push(now)
      if (this._recentStucks.length >= 2) {
        if (this.mode === 'idle') this._mineCooldownUntil = now + 180000
        this.reportFailure(this.activeTaskLabel || 'navigation', `repeatedly stuck near ${e.at ? `(${e.at.x}, ${e.at.y}, ${e.at.z})` : 'obstacles'}`)
      }
    }
    if (typeof this.agent?.on === 'function') this.agent.on('event', this._onAgentEvent)

    this.health.lastPhysicsTickAt = Date.now()
    this._wasInVehicle = Boolean(bot.vehicle)
    this._idleJumpStreak = 0
    this._onPhysicsTick = () => {
      const now = Date.now()
      this.health.physicsTicks++
      if (bot.vehicle || this._wasInVehicle) {
        this._wasInVehicle = Boolean(bot.vehicle)
        this.health.lastPhysicsTickAt = now
        return
      }
      if (this.health.physicsTicks > 1 && this.health.lastPhysicsTickAt > 0) {
        const gap = now - this.health.lastPhysicsTickAt
        if (gap > this.health.maxPhysicsGapMs) this.health.maxPhysicsGapMs = gap
        if (gap >= 2500 && bot.entity?.position) {
          const p = bot.entity.position
          const loaded = Boolean(bot.world?.getColumnAt?.(p))
          this.log(`[physics] RECOVERED after ${gap}ms stall at=(${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}) colLoaded=${loaded}`)
        }
      }
      this.health.lastPhysicsTickAt = now
    }
    this._onChunkRecovery = (info = {}) => {
      this.health.chunkRecoveries++
      if (info.action === 'commit_partial') this.health.chunkPartialCommits++
      else if (info.action === 'retry_pending') this.health.chunkRetries++
      else if (info.action === 'request_missing') this.health.chunkRequests++
      this.log(`[chunk] ensureColumn ${info.action || 'recover'} chunk=(${info.cx},${info.cz}) received=${info.received ?? 0} missing=${info.missing ?? '?'}`)
    }
    this._onChunkNearBotProtected = (info = {}) => {
      const count = Number(info.count) || 1
      this.health.nearBotSaves += count
      const now = Date.now()
      if (now - this._lastNearBotLogAt >= 15000) {
        this._lastNearBotLogAt = now
        this.log(`[chunk] nearBot protected ${count} column(s) around chunk=(${info.cx},${info.cz}) from publisher=(${info.publisher?.x},${info.publisher?.z})`)
      }
    }
    bot.on('physicsTick', this._onPhysicsTick)
    bot.on('chunkRecovery', this._onChunkRecovery)
    bot.on('chunkNearBotProtected', this._onChunkNearBotProtected)
    if (this._watchdogTimer) clearInterval(this._watchdogTimer)
    this._watchdogTimer = setInterval(() => this.checkHealthWatchdog(), 3000)
    this._watchdogTimer.unref?.()

    this._onChat = (username, message) => {
      const isSelf = Boolean(bot.username && username?.toLowerCase() === bot.username.toLowerCase())
      if (isSelf || this._isAllowedChatSender(username)) {
        this.chatHistory.push(`${username}: ${message}`)
        if (this.chatHistory.length > 15) this.chatHistory.shift()
      }
      if (!isSelf && this._isAllowedChatSender(username)) {
        this._maybeRecordChatCoords(username, message)
      }

      const addressed = shouldRespondToChat({
        username,
        message,
        botUsername: bot.username,
        trigger: this.config.botTrigger,
        aliases: this.config.botAliases,
        respondToAll: this.config.respondToAllChat,
        owners: this.config.owners
      })
      if (!addressed) {
        if (bot.username && username?.toLowerCase() !== bot.username.toLowerCase()) {
          this.log(`[chat] <${username}> ${message} (ignored: address as "${bot.username}", "${buildAddressNames({ botUsername: bot.username, aliases: this.config.botAliases }).slice(0, 4).join('", "')}")`)
        }
        return
      }

      this.log(`[chat] Command from ${username}: ${message}`)
      this.handlePlayerCommand(username, message, { fromChatEvent: true })
    }

    this._onWhisper = (username, message) => {
      if (!username || (bot.username && username.toLowerCase() === bot.username.toLowerCase())) return
      if (this.config.owners?.length && !this.config.owners.some(o => o.toLowerCase() === username.toLowerCase())) return
      this.chatHistory.push(`${username} (whisper): ${message}`)
      if (this.chatHistory.length > 15) this.chatHistory.shift()
      this.log(`[whisper] Command from ${username}: ${message}`)
      this.handlePlayerCommand(username, message)
    }

    bot.on('chat', this._onChat)
    bot.on('whisper', this._onWhisper)
    if (this.config.autoLight !== false) {
      setAutoLight(bot, (signal) => maybeAutoPlaceTorch(this.agent, { signal }))
    }
    this.locator = new PlayerLocator({ memory: this.memory, log: this.log })
    this.locator.attach(bot)
    this.quirks = new QuirkMonitor({
      brain: this,
      supplyAlertIntervalMs: this.config.supplyAlertIntervalMs ?? 600000,
      log: this.log
    })
    this.quirks.start()
    this._joinGreeted = false
    if (this.config.idleTestMode || this.config.idleTestBattery) {
      this.soak = new SoakTestController({
        brain: this,
        nextSurvivalStep,
        radius: this.config.idleTestRadius ?? 48,
        logIntervalMs: this.config.idleTestLogMs ?? 60000,
        batteryMode: Boolean(this.config.idleTestBattery),
        log: this.log
      })
      this.soak.start()
    }
    if (this.config.autonomousPlay) {
      const rawStandby = Math.max(this.config.idleDelayMs ?? 8000, this.config.joinStandbyMs ?? 45000)
      const standbyMs = this.config.idleTestBattery
        ? Math.min(rawStandby, 5000)
        : (this.config.idleTestMode ? Math.min(rawStandby, 15000) : rawStandby)
      this._idlePausedUntil = Date.now() + standbyMs
      this.scheduleIdle(standbyMs)
    }
    if (this.config.joinGreeting !== false) {
      this._joinTimer = setTimeout(() => {
        this._joinTimer = null
        this.sendJoinCheckIn()
      }, 3000)
      this._joinTimer.unref?.()
    }
    const callNames = buildAddressNames({ botUsername: bot.username, aliases: this.config.botAliases }).join(', ')
    const soakLabel = this.config.idleTestBattery ? 'BATTERY' : (this.config.idleTestMode ? 'ON' : 'OFF')
    this.log(`[brain] Ready as "${bot.username}" (responds to: ${this.config.botTrigger || callNames}). Autonomous play: ${this.config.autonomousPlay ? 'ON' : 'OFF'}, Soak test: ${soakLabel}, LLM: ${this.llm.configured ? `${this.llm.provider}:${this.llm.model}` : 'fallback-only (no LLM_API_KEY)'}`)
  }

  checkHealthWatchdog (now = Date.now()) {
    return checkHealthWatchdog(this, now)
  }

  sendJoinCheckIn () {
    if (!this._running || this._joinGreeted || this._lastCommandAt > 0) return
    this._joinGreeted = true
    const bot = this.agent?.bot
    const nearest = this.findNearestPlayer()
    let displayName = ''
    if (nearest && nearest.distance <= 32) {
      const nicknames = this.memory?.snapshot?.().nicknames || {}
      displayName = nicknames[nearest.username] || nearest.username
      bot?.lookAt?.(nearest.entity.position.offset(0, 1.5, 0), false)?.catch?.(() => {})
    }
    const line = pickJoinQuestion({ name: displayName })
    this.saySafe(line)
    this.chatHistory.push(`${bot?.username || 'Navy'}: ${line}`)
    if (this.chatHistory.length > 15) this.chatHistory.shift()
    return line
  }

  stop () {
    this._running = false
    this.soak?.stop()
    this.soak = null
    this.locator?.detach()
    this.locator = null
    this.quirks?.stop()
    if (this._idleTimer) clearTimeout(this._idleTimer)
    this._idleTimer = null
    if (this._joinTimer) clearTimeout(this._joinTimer)
    this._joinTimer = null
    if (this._respawnTimer) clearTimeout(this._respawnTimer)
    this._respawnTimer = null
    this._phobiaPending = false
    if (this._watchdogTimer) clearInterval(this._watchdogTimer)
    this._watchdogTimer = null
    if (this._onChat) this.agent.bot?.removeListener('chat', this._onChat)
    if (this._onWhisper) this.agent.bot?.removeListener('whisper', this._onWhisper)
    if (this._onDeath) this.agent.bot?.removeListener('death', this._onDeath)
    if (this._onRespawn) this.agent.bot?.removeListener('spawn', this._onRespawn)
    if (this._onPhysicsTick) this.agent.bot?.removeListener('physicsTick', this._onPhysicsTick)
    if (this._onChunkRecovery) this.agent.bot?.removeListener('chunkRecovery', this._onChunkRecovery)
    if (this._onChunkNearBotProtected) this.agent.bot?.removeListener('chunkNearBotProtected', this._onChunkNearBotProtected)
    if (this._onAgentEvent && typeof this.agent?.removeListener === 'function') this.agent.removeListener('event', this._onAgentEvent)
    setAutoLight(this.agent?.bot, null)
    if (this.agent?.bot && '_autoLight' in this.agent.bot) delete this.agent.bot._autoLight
    this.abortCurrentTask('brain stopped')
  }

  triggerPhobiaEscape (phobia) {
    if (!this._running || this.mode === 'phobia' || this._phobiaPending) return
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
    this._phobiaPending = true
    const fleeSeq = this._commandSeq
    this.abortCurrentTask(`phobia:${phobia.kind}`)
    this._commandQueue = this._commandQueue.then(async () => {
      try {
        if (!this._running || fleeSeq !== this._commandSeq) return
        if (this._taskPromise) await this._taskPromise.catch(() => {})
        if (!this._running || fleeSeq !== this._commandSeq) return
        await this.runForeground(`flee ${phobia.kind}`, 'phobia', (signal) =>
          fleeFromEntity(this.agent, phobia.entity, { safeDistance: 13, signal })
        ).catch(() => {})
        if (this._running && fleeSeq === this._commandSeq && !this._taskAbort) {
          if (!this.activeOrder && this.resumableTask) {
            const taskToResume = this.resumableTask
            const resumeMode = taskToResume.name === 'follow_player' ? 'follow' : taskToResume.name === 'guard' ? 'guard' : 'command'
            this.log(`[brain] Resuming task after phobia escape: ${taskToResume.name}(${JSON.stringify(taskToResume.args)})`)
            this.runForeground(`resumed ${taskToResume.name}`, resumeMode, async (sig) => {
              try {
                await this.executeTool(taskToResume.name, taskToResume.args, { sender: taskToResume.sender || null, signal: sig })
                if (!sig.aborted && this.resumableTask === taskToResume) this.resumableTask = null
              } catch (err) {
                if (!sig.aborted && this.resumableTask === taskToResume) this.resumableTask = null
                throw err
              }
            }).then(() => {
              if (this._running && this.config.autonomousPlay && !this._taskAbort) this.scheduleIdle(2000)
            }).catch(err => {
              if (!/aborted|preempted/i.test(err.message)) this.log(`[${taskToResume.name}] ended: ${err.message}`)
              if (this._running && this.config.autonomousPlay && !this._taskAbort) this.scheduleIdle(3000)
            })
          } else if (!this.activeOrder && this.standingEscort && !this._holdPosition && !this.agent.bot?.vehicle) {
            const escort = this.standingEscort
            const escortMode = escort.name === 'guard' ? 'guard' : 'follow'
            this.log(`[brain] Resuming standing escort after phobia escape: ${escort.name}(${JSON.stringify(escort.args)})`)
            this.runForeground(`escort ${escort.name}`, escortMode, (sig) =>
              this.executeTool(escort.name, escort.args, { sender: escort.sender || null, signal: sig })
            ).catch(err => {
              if (!/aborted|preempted/i.test(err.message)) this.log(`[${escort.name}] ended: ${err.message}`)
            })
          } else if (this.config.autonomousPlay && this.mode === 'idle') {
            this.scheduleIdle(3000)
          }
        }
      } finally {
        this._phobiaPending = false
      }
    }).catch(() => {})
  }

  recordAction (summary) {
    this.recentActions.push(summary)
    if (this.recentActions.length > 12) this.recentActions.shift()
  }

  saySafe (message) {
    let clean = String(message || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!clean) return
    if (clean.startsWith('/')) clean = '.' + clean.slice(1)
    try {
      this.agent.bot?.chat(clean)
      this.log(`[say] ${clean}`)
    } catch (err) {
      this.log(`[chat] send error: ${err.message}`)
    }
  }

  _isAllowedChatSender (username) {
    const bot = this.agent?.bot
    if (!username) return false
    if (bot?.username && username.toLowerCase() === bot.username.toLowerCase()) return false
    if (this.config.owners?.length && !this.config.owners.some(o => o.toLowerCase() === username.toLowerCase())) return false
    return true
  }

  _maybeRecordChatCoords (username, rawMessage) {
    if (!this._isAllowedChatSender(username)) return
    const text = String(rawMessage || '')
    const coords = extractCoordsFromText(text)
    if (!coords) return
    const nonPlayerNouns = /^(?:he|she|it|my|me|here|that|this|base|home|chest|barrel|shulker|bed|spawn|mine|entrance|shaft|zone|area|farm|portal|fortress|village|house|location|spot|coords|coordinates|there)$/i
    const otherMatch = text.match(/\b([a-z0-9_]{3,20})\s+is\s+at\b/i)
    const namedOther = otherMatch && !nonPlayerNouns.test(otherMatch[1]) ? otherMatch[1] : null
    const explicitSelf = /\b(?:i\s*am\s+at|i'?m\s+at|my\s+(?:coords?|coordinates?|location|position|spot)|meet\s+(?:me\s+)?at|come\s+to\s+me\s+at)\b/i.test(text)
    const isStructureOrDest = /\b(?:chest|barrel|shulker|bed|spawn|mine\s*(?:entrance|shaft)|zone|no[\s-]?dig|protect|go\s+to|head\s+to|walk\s+to|travel\s+to|move\s+to|navigate\s+to|row\s+to|flatten|terraform|clear|excavate|tunnel|fill)\b/i.test(text)
    if (isStructureOrDest && !explicitSelf && !namedOther) return
    this.locator?.recordManualCoords(namedOther || username, coords, 'chat')
  }

  abortCurrentTask (reason = 'preempted') {
    if (this._taskAbort && !this._taskAbort.signal.aborted) {
      this._taskAbort.abort(new Error(reason))
    }
    if (typeof this.agent?.cancelTask === 'function') {
      try { this.agent.cancelTask(reason) } catch {}
    } else {
      try { this.agent?._abortTask?.(new Error(reason)) } catch {}
    }
    try { this.agent.bot?.pathfinder?.setGoal(null) } catch {}
    try { this.agent.bot?.clearControlStates() } catch {}
  }

  scheduleIdle (delayMs = this.config.idleDelayMs ?? 8000) {
    if (!this._running || !this.config.autonomousPlay) return
    const waitMs = Math.max(delayMs, this._idlePausedUntil - Date.now())
    if (this._idleTimer) clearTimeout(this._idleTimer)
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null
      this.runIdleCycle().catch(err => this.log(`[idle] error: ${err.message}`))
    }, waitMs)
    this._idleTimer.unref?.()
  }

  setActiveOrder (order) {
    this.activeOrder = order || null
    if (!this.soak) {
      this.memory?.setActiveOrder?.(this.activeOrder)
    }
    return this.activeOrder
  }

  getActivePendingOffer (username = null, now = Date.now()) {
    const offer = this.pendingOffer
    if (!offer) return null
    if (offer.expiresAt && now >= offer.expiresAt) {
      this.pendingOffer = null
      return null
    }
    if (username && offer.requestedBy && offer.requestedBy.toLowerCase() !== String(username).trim().toLowerCase()) {
      return null
    }
    return offer
  }

  startDeliveryWorkOrder (offer) {
    if (!offer || !offer.item) return null
    const mode = offer.strategy === 'strip_mine'
      ? 'strip_mine'
      : (offer.strategy === 'mine_blocks' ? 'mine_blocks' : 'gather_blocks')
    const order = {
      item: String(offer.item),
      ore: offer.ore || null,
      mode,
      targetCount: Math.max(1, Math.min(1024, Math.round(Number(offer.missingCount) || 1))),
      targetY: null,
      depositThreshold: 32,
      depositSurplus: false,
      depositChest: null,
      deliveryTarget: offer.target ? {
        type: offer.target.type === 'chest' ? 'chest' : 'player',
        toPlayer: offer.target.toPlayer || offer.requestedBy || null,
        chestPos: offer.target.chestPos ? { ...offer.target.chestPos } : null,
        landmark: offer.target.landmark || null
      } : {
        type: 'player',
        toPlayer: offer.requestedBy || null,
        chestPos: null,
        landmark: null
      },
      owner: offer.requestedBy || null,
      totalDeposited: 0,
      startedAt: Date.now()
    }
    this._holdPosition = false
    this._idlePausedUntil = 0
    this._lastCommandAt = 0
    const saved = this.setActiveOrder(order)
    if (this._running && this.config.autonomousPlay && !this._taskAbort) {
      this.scheduleIdle(200)
    }
    return saved
  }

  async answerReadOnlyQuery (username, command) {
    const bot = this.agent?.bot
    const lower = String(command || '').toLowerCase()
    const storageMatch = lower.match(/\bwhere\s+(?:is|are)(?:\s+(?:my|the|all|our))?\s+([a-z0-9_ ]+?)\??$/)
    if (storageMatch && this.memory) {
      const itemQuery = storageMatch[1].trim().replace(/\s+/g, '_')
      const found = findInStorage(this.memory, { item: itemQuery, origin: bot?.entity?.position || null })
      if (found?.ok && found.locations?.length) {
        const top = found.locations[0]
        this.saySafe(`${found.totalCount} ${itemQuery.replace(/_/g, ' ')} indexed in ${top.label || top.category || 'storage'} at (${top.at.x}, ${top.at.y}, ${top.at.z}).`)
        return
      }
      if (!this.llm?.configured) {
        this.saySafe(`No ${itemQuery.replace(/_/g, ' ')} found in indexed storage.`)
        return
      }
    }
    if (/\b(?:what|list|show)\b.*\b(?:landmarks?|places?|locations?)\b/.test(lower) && this.memory?.listLandmarks) {
      const dim = bot?.game?.dimension || 'overworld'
      const lms = this.memory.listLandmarks({ dimension: dim, includeBuiltins: true })
      const text = lms.slice(0, 6).map(l => `${l.name} (${l.x},${l.y},${l.z})`).join(', ')
      this.saySafe(text ? `Landmarks: ${text}`.slice(0, 120) : 'No landmarks saved yet.')
      return
    }
    const craftQuery = lower.match(/\bcan\s+(?:we|you)\s+(?:craft|make)\s+(?:(\d+)\s+)?([a-z0-9_ ]+?)\??$/)
    if (craftQuery || /\bwhat\s+can\s+(?:we|you)\s+(?:craft|make)\b/.test(lower)) {
      if (craftQuery) {
        const cnt = craftQuery[1] ? Number(craftQuery[1]) : 1
        const item = craftQuery[2].trim().replace(/\s+/g, '_')
        const res = whatCanICraft(this.agent, { item, count: cnt, includeStorage: true, memory: this.memory })
        if (res.ok) {
          this.saySafe(res.canCraft
            ? `Affirmative. Craftable ${res.item.replace(/_/g, ' ')}: ${res.craftableTotal} total (carried: ${res.craftableCarried}).`
            : `Negative. Can only craft ${res.craftableTotal} ${res.item.replace(/_/g, ' ')} right now.`)
          return
        }
      } else if (!this.llm?.configured) {
        const res = whatCanICraft(this.agent, { includeStorage: true, memory: this.memory })
        const list = (res.craftableWithStorage || []).slice(0, 5).map(e => `${e.item.replace(/_/g, ' ')} x${e.maxCount}`).join(', ')
        this.saySafe(list ? `Craftable: ${list}` : 'Nothing craftable from current inventory or storage.')
        return
      }
    }
    const nearbyBlockMatch = lower.match(/\b(?:is\s+there\s+any|are\s+there\s+any|any)\s+([a-z0-9_ ]+?)\s+(?:around|nearby)\??$/)
    if (nearbyBlockMatch) {
      const q = nearbyBlockMatch[1].trim()
      if (/\bbiome\b/.test(q)) {
        const biomeName = q.replace(/\bbiome\b/g, '').trim()
        const bRes = scanArea(this.agent, { kind: 'biome', query: biomeName, radius: 96, memory: this.memory })
        if (bRes.matched?.length) {
          const m = bRes.matched[0]
          this.saySafe(`Found ${m.name.replace(/_/g, ' ')} ${m.distance}m ${m.direction} at (${m.at.x}, ${m.at.y}, ${m.at.z}).`)
          return
        }
      } else {
        const sRes = scanArea(this.agent, { kind: 'blocks', query: q, radius: 64, memory: this.memory })
        if (sRes.ok && sRes.count > 0 && sRes.nearest) {
          this.saySafe(`Detected ${sRes.count} ${q}; nearest ${sRes.nearest.distance}m ${sRes.nearest.direction} at (${sRes.nearest.x}, ${sRes.nearest.y}, ${sRes.nearest.z}).`)
          return
        }
      }
    }
    if (/\b(?:how\s+much|how\s+many|inventory|what\s+do\s+you\s+have)\b/.test(lower) && bot?.inventory) {
      const counts = inventory.counts(bot)
      const q = this.activeOrder?.mode === 'quarry' ? this.activeOrder.quarry : null
      const orderNote = q
        ? ` Quarry: ${q.layersCompleted}/${this.activeOrder.targetCount} layers (Y=${q.currentY}->${q.targetY}, dug=${q.totalBlocksDug}).`
        : (this.activeOrder
            ? ` Order: ${this.activeOrder.totalDeposited + countOrderItem(bot, this.activeOrder.item)}/${this.activeOrder.targetCount} ${this.activeOrder.item}.`
            : '')
      if (!this.llm?.configured) {
        const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${v} ${k.replace(/_/g, ' ')}`).join(', ')
        this.saySafe(`Carrying: ${top || 'nothing'}.${orderNote}`)
        return
      }
    }
    if (!this.llm?.configured) {
      const p = bot?.entity?.position
      const coords = p ? `(${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})` : 'unknown'
      this.saySafe(`Standing at ${coords}. Active task: ${this.activeTaskLabel || this.mode}.`)
      return
    }
    try {
      const state = buildWorldState(this.agent, {
        mode: this.mode,
        activeTask: this.activeTaskLabel,
        activeOrder: this.activeOrder,
        pendingOffer: this.getActivePendingOffer(),
        standingEscort: this.standingEscort,
        holdPosition: this._holdPosition,
        memory: this.memory.snapshot(),
        storage: this.memory.storageSummary?.(),
        recentActions: this.recentActions,
        recentItemGains: this.recentItemGains
      })
      const sayOnlyTools = TOOL_DEFINITIONS.filter(t => t.name === 'say')
      const reply = await this.llm.complete({
        systemPrompt: COMMAND_SYSTEM_PROMPT,
        messages: [{
          role: 'user',
          content: `Player "${username}" asked a read-only question (do NOT cancel current task; reply honestly and concisely in chat based on recent chat and world state): ${command}\n\nRecent chat:\n${this.chatHistory.slice(-8).join('\n')}\n\nWorld state:\n${JSON.stringify(state)}`
        }],
        tools: sayOnlyTools
      })
      const sayCall = (reply.calls || []).find(c => c.name === 'say' && c.args?.message)
      const text = sayCall?.args?.message || reply.text
      if (text) this.saySafe(text)
    } catch (err) {
      this.log(`[query] read-only answer failed: ${err.message}`)
    }
  }

  handlePlayerCommand (username, rawMessage, { fromChatEvent = false } = {}) {
    if (!fromChatEvent) {
      this._maybeRecordChatCoords(username, rawMessage)
    }
    if (this._joinTimer) {
      clearTimeout(this._joinTimer)
      this._joinTimer = null
      this._joinGreeted = true
    }
    const command = cleanCommandText(rawMessage, {
      botUsername: this.agent.bot?.username,
      trigger: this.config.botTrigger,
      aliases: this.config.botAliases
    })

    const activeOffer = this.getActivePendingOffer(username)
    if (activeOffer) {
      const decision = checkPendingOfferResponse(command, activeOffer)
      if (decision === 'accept') {
        this.pendingOffer = null
        this._lastCommandAt = Date.now()
        this._idlePausedUntil = 0
        if (this._idleTimer) {
          clearTimeout(this._idleTimer)
          this._idleTimer = null
        }
        this.abortCurrentTask(`accepted delivery offer from ${username}`)
        const seq = ++this._commandSeq
        this._commandQueue = this._commandQueue.then(async () => {
          if (!this._running || seq !== this._commandSeq) return
          if (this._taskPromise) await this._taskPromise.catch(() => {})
          if (!this._running || seq !== this._commandSeq) return
          const order = this.startDeliveryWorkOrder(activeOffer)
          if (order) {
            const destLabel = order.deliveryTarget?.type === 'chest'
              ? 'your chest'
              : (order.deliveryTarget?.toPlayer || username)
            this.saySafe(`Affirmative, ${username}. Starting order: ${activeOffer.verb} ${order.targetCount} ${order.item.replace(/_/g, ' ')} for ${destLabel}.`)
          }
        }).catch(err => this.log(`[offer] start error: ${err.message}`))
        return
      }
      if (decision === 'decline') {
        this.pendingOffer = null
        this.saySafe('Understood. Standing by.')
        return
      }
    }

    const ack = checkSocialAck(command, { username })
    if (ack) {
      this.saySafe(ack.reply)
      return
    }

    const status = checkStatusQuery(command, {
      bot: this.agent?.bot,
      agent: this.agent,
      activeTask: this.activeTaskLabel,
      activeOrder: this.activeOrder,
      memory: this.memory
    })
    if (status) {
      this.saySafe(status.reply)
      return
    }

    if (isReadOnlyQuery(command)) {
      this.answerReadOnlyQuery(username, command).catch(() => {})
      return
    }

    this.pendingOffer = null
    this._lastCommandAt = Date.now()

    this._idlePausedUntil = 0
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
    // Preempt immediately so the bot never ignores "stop" or a new request while mining/walking
    this.abortCurrentTask(`new command from ${username}`)

    const seq = ++this._commandSeq
    this._commandQueue = this._commandQueue.then(async () => {
      if (!this._running || seq !== this._commandSeq) return
      if (this._taskPromise) await this._taskPromise.catch(() => {})
      if (!this._running || seq !== this._commandSeq) return
      await this.executeCommand(username, command)
    }).catch(err => {
      this.log(`[command] error: ${err.message}`)
    })
  }

  async executeTool (name, args = {}, ctx = {}) {
    return executeTool(this, name, args, ctx)
  }

  /**
   * Launch a foreground task that can be preempted cleanly by any incoming command.
   */
  runForeground (label, mode, fn) {
    const controller = new AbortController()
    this._taskAbort = controller
    this.mode = mode
    this.activeTaskLabel = label

    const promise = (async () => {
      try {
        return await fn(controller.signal)
      } finally {
        if (this._taskAbort === controller) {
          this._taskAbort = null
          this.mode = 'idle'
          this.activeTaskLabel = null
        }
      }
    })()

    this._taskPromise = promise
    promise.finally(() => {
      if (this._taskPromise === promise) this._taskPromise = null
    })
    return promise
  }

  async _applyFallbackAction (action, username, controller, tag = 'fallback') {
    if (action.name === 'stop_current_task') {
      await this.executeTool('stop_current_task', {}, { sender: username, signal: controller.signal })
      this.saySafe('Stopped. Awaiting instructions.')
      return { ranStopTask: true, pendingContinuous: null }
    }
    if (action.name === 'resume_autonomous') {
      this._holdPosition = false
      this._idlePausedUntil = 0
      this.saySafe('Resuming autonomous operations.')
      return { ranStopTask: false, pendingContinuous: null }
    }
    if (action.name === 'say') {
      this.saySafe(action.args.message)
      return { ranStopTask: false, pendingContinuous: null }
    }
    this._holdPosition = false
    if (!this.preferredFollowTarget || !this.resolveOnlinePlayer(this.preferredFollowTarget)) {
      this.preferredFollowTarget = username
    }
    if (CONTINUOUS_TOOLS.has(action.name)) {
      if (action.name === 'follow_player') this.preferredFollowTarget = action.args?.username || username
      this.standingEscort = { name: action.name, args: { ...(action.args || {}) }, sender: username }
      this.saySafe(`Affirmative. Executing ${action.name.replace(/_/g, ' ')}.`)
      return { ranStopTask: false, pendingContinuous: action }
    }
    this.saySafe(`Affirmative. Executing ${action.name.replace(/_/g, ' ')}.`)
    const res = await this.executeTool(action.name, action.args, { sender: username, signal: controller.signal })
    const summary = tag === 'cmd'
      ? `cmd:${action.name} -> ${JSON.stringify(res).slice(0, 120)}`
      : `${tag}:${action.name} -> ${res?.ok === false ? res.error : 'ok'}`
    this.recordAction(summary)
    if (!controller.signal.aborted) {
      this.saySafe(summarizeFallbackResult(action.name, res))
    }
    return { ranStopTask: false, pendingContinuous: null }
  }

  async executeCommand (username, command) {
    const controller = new AbortController()
    this._taskAbort = controller
    this.mode = 'command'
    this.activeTaskLabel = `command from ${username}: ${command}`

    let pendingContinuous = null
    let ranStopTask = false
    let replacedResumable = false
    let startedResumableInTurn = false
    try {
      if (/\b(?:disregard|ignore|override)\b.*\b(?:dogs?|wolves?|wolf|cats?|ocelots?|phobia|fear)\b/i.test(command)) {
        this.quirks?.pausePhobia?.(60000)
      }
      if (/\b(?:use|take|grab|equip|pick\s*up|have)\s+(?:this|that|my|the)\b/i.test(command) && this.agent.bot?.entity) {
        await dig.pickupNear(this.agent.bot, this.agent.bot.entity.position.clone(), {
          signal: controller.signal,
          radius: 5,
          wait: 300,
          timeout: 2500
        }).catch(() => {})
        await combat.equipForCombat(this.agent.bot, { armor: true, shield: true }).catch(() => {})
      }
      const easterEgg = checkChatEasterEgg(command, { username, bot: this.agent.bot })
      if (easterEgg?.handled) {
        this.saySafe(easterEgg.reply)
        this.recordAction(`easter-egg -> ${easterEgg.reply.slice(0, 60)}`)
        return
      }

      if (!this.llm.configured) {
        const action = parseFallbackCommand(command, username, this.agent.bot)
        if (!action) {
          this.saySafe('Set LLM_API_KEY in .env for full AI chat, or say: come, follow, guard, mine iron, gather wood, build house, sleep, stop.')
          return
        }
        const fbOut = await this._applyFallbackAction(action, username, controller, 'cmd')
        if (fbOut.ranStopTask) ranStopTask = true
        if (fbOut.pendingContinuous) pendingContinuous = fbOut.pendingContinuous
        return
      }

      this.syncInventoryDiff(this.agent.bot)
      const state = buildWorldState(this.agent, {
        mode: this.mode,
        activeTask: this.activeTaskLabel,
        activeOrder: this.activeOrder,
        pendingOffer: this.getActivePendingOffer(),
        standingEscort: this.standingEscort,
        holdPosition: this._holdPosition,
        memory: this.memory.snapshot(),
        storage: this.memory.storageSummary?.(),
        recentActions: this.recentActions,
        recentItemGains: this.recentItemGains
      })

      const messages = [{
        role: 'user',
        content: `World state:\n${JSON.stringify(state)}\n\nRecent chat:\n${this.chatHistory.slice(-6).join('\n')}\n\nPlayer "${username}" says: "${command}"`
      }]

      const cmdStartedAt = Date.now()
      let llmMs = 0
      let toolCount = 0
      let saidSinceLastAction = false
      let saidForStop = false
      for (let step = 0; step < 5 && !controller.signal.aborted; step++) {
        let reply
        try {
          const llmT0 = Date.now()
          reply = await this.llm.complete({
            systemPrompt: COMMAND_SYSTEM_PROMPT,
            messages,
            tools: TOOL_DEFINITIONS,
            signal: controller.signal
          })
          llmMs += Date.now() - llmT0
        } catch (llmErr) {
          if (step === 0 && !controller.signal.aborted) {
            const fallback = parseFallbackCommand(command, username, this.agent.bot)
            if (fallback) {
              this.log(`[command] LLM error (${llmErr.message}), using fallback: ${fallback.name}`)
              const fbOut = await this._applyFallbackAction(fallback, username, controller, 'fallback')
              if (fbOut.ranStopTask) ranStopTask = true
              if (fbOut.pendingContinuous) pendingContinuous = fbOut.pendingContinuous
              return
            }
          }
          throw llmErr
        }

        if (!reply.calls.length) {
          if (reply.text && !saidSinceLastAction) {
            this.saySafe(reply.text)
            saidForStop = true
          } else if (step === 0 && !reply.text && !controller.signal.aborted) {
            const fallback = parseFallbackCommand(command, username, this.agent.bot)
            this.log(`[command] Empty LLM reply${reply.finishReason ? ` (${reply.finishReason})` : ''}${fallback ? `, using fallback: ${fallback.name}` : ''}`)
            if (fallback) {
              const fbOut = await this._applyFallbackAction(fallback, username, controller, 'fallback')
              if (fbOut.ranStopTask) ranStopTask = true
              if (fbOut.pendingContinuous) pendingContinuous = fbOut.pendingContinuous
              return
            }
            this.saySafe('My cognitive relay returned an empty response. Please repeat your instruction.')
          }
          break
        }

        messages.push({ role: 'assistant_calls', text: reply.text, calls: reply.calls })
        const results = []

        let saidSomething = false
        let hadNonSayTool = false
        for (const call of reply.calls) {
          if (controller.signal.aborted) break
          toolCount++
          this.log(`[brain] Tool ${call.name}(${JSON.stringify(call.args)})`)
          if (call.name === 'say') {
            saidSomething = true
            saidSinceLastAction = true
            if (ranStopTask) saidForStop = true
          } else {
            hadNonSayTool = true
            saidSinceLastAction = false
          }
          if (call.name === 'stop_current_task') {
            ranStopTask = true
            replacedResumable = true
            this._holdPosition = true
            this.standingEscort = null
            this.resumableTask = null
            if (reply.calls.some(c => c.name === 'say') || reply.text) saidForStop = true
          } else {
            if (call.name !== 'say' && call.name !== 'remember') {
              this.mode = 'command'
              ranStopTask = false
              this._holdPosition = false
              if (!this.preferredFollowTarget || !this.resolveOnlinePlayer(this.preferredFollowTarget)) {
                this.preferredFollowTarget = username
              }
            }
            if (call.name === 'go_to_player') {
              this.preferredFollowTarget = call.args?.username || username
              if (this.standingEscort?.name === 'follow_player') {
                this.standingEscort = { name: 'follow_player', args: { username: this.preferredFollowTarget }, sender: username }
              }
            }
            if (TASK_REPLACING_TOOLS.has(call.name) || (call.name === 'storage_manage' && ['unload', 'deposit', 'sort', 'file_dump'].includes(String(call.args?.action || '').toLowerCase()))) {
              replacedResumable = true
              this.resumableTask = null
            }
          }

          if (!saidSomething && !reply.text && !reply.calls.some(c => c.name === 'say')) {
            const validGoToPos = call.name === 'go_to_position' &&
              call.args?.x !== undefined && call.args?.x !== null && call.args?.x !== '' && Number.isFinite(Number(call.args.x)) &&
              call.args?.z !== undefined && call.args?.z !== null && call.args?.z !== '' && Number.isFinite(Number(call.args.z))
            if (call.name === 'go_to_player' || validGoToPos) {
              const dest = call.name === 'go_to_player'
                ? (call.args?.username || username)
                : `(${Math.round(Number(call.args.x))}, ${Math.round(Number.isFinite(Number(call.args?.y)) ? Number(call.args.y) : (this.agent?.bot?.entity?.position?.y ?? 64))}, ${Math.round(Number(call.args.z))})`
              this.saySafe(`Affirmative. En route to ${dest}.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'follow_player') {
              this.saySafe(`Affirmative. Following ${call.args?.username || username}.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'guard') {
              this.saySafe(`Affirmative. Guarding ${call.args?.username || 'area'}.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'strip_mine') {
              this.saySafe(`Affirmative. Strip mining ${call.args?.ore || 'ores'}.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'find_spawner') {
              const mobLabel = call.args?.mobType && call.args.mobType !== 'any' ? `${String(call.args.mobType).replace(/_/g, ' ')} ` : ''
              this.saySafe(`Affirmative. Searching for a ${mobLabel}spawner.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'terraform_area') {
              this.saySafe(`Affirmative. Starting ${call.args?.mode || 'excavation'} operation.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'dig_quarry') {
              const qw = call.args?.width || 9
              const ql = call.args?.length || qw
              this.saySafe(`Affirmative. Excavating ${qw}x${ql} quarry down to Y=${call.args?.targetY ?? -58}.`)
              saidSomething = true
              saidSinceLastAction = true
            }
          }

          if (CONTINUOUS_TOOLS.has(call.name)) {
            startedResumableInTurn = true
            if (call.name === 'follow_player') this.preferredFollowTarget = call.args?.username || username
            this.standingEscort = { name: call.name, args: { ...(call.args || {}) }, sender: username }
            this.resumableTask = null
            pendingContinuous = { name: call.name, args: call.args }
            results.push({ id: call.id, name: call.name, output: { ok: true, started: call.name, args: call.args } })
            continue
          }

          if (RESUMABLE_TOOLS.has(call.name)) {
            startedResumableInTurn = true
            this.resumableTask = { name: call.name, args: { ...(call.args || {}) }, sender: username }
          }

          let output
          try {
            output = await this.executeTool(call.name, call.args, { sender: username, signal: controller.signal })
            if (RESUMABLE_TOOLS.has(call.name) && !controller.signal.aborted) {
              this.resumableTask = null
            }
          } catch (err) {
            output = { ok: false, error: err.message }
            if (RESUMABLE_TOOLS.has(call.name) && !controller.signal.aborted) {
              this.resumableTask = null
            }
          }
          saidSinceLastAction = false
          this.recordAction(`${call.name} -> ${output?.ok === false ? output.error : 'ok'}`)
          let toolResultOutput = output
          if (call.name !== 'say' && output && typeof output === 'object' && !Array.isArray(output)) {
            const stateAfter = buildCompactStateDelta(this.agent, { activeOrder: this.activeOrder })
            if (stateAfter) toolResultOutput = { ...output, _stateAfter: stateAfter }
          }
          results.push({ id: call.id, name: call.name, output: toolResultOutput })
        }

        messages.push({ role: 'tool_result', results })
        if (pendingContinuous) {
          if (reply.text && !saidSomething) this.saySafe(reply.text)
          break
        }
        if (hadNonSayTool && saidSomething && results.length && results.every(r => r.output?.ok !== false && (r.name === 'say' || ONE_SHOT_ACK_TOOLS.has(r.name)))) {
          break
        }
        if (!hadNonSayTool && saidSomething) {
          if (step === 0) {
            const saidText = reply.calls.filter(c => c.name === 'say').map(c => c.args?.message || '').join(' ')
            const promisesAction = /\b(?:affirmative|heading|moving|en route|on my way|going to|coming to|walking|navigating|proceeding|delivering|bringing|initiating|obtaining|crafting|following|guarding|starting|mining|gathering|chopping|harvesting|farming|sorting|unloading|depositing|fetching|restocking|withdrawing|registering|saving|recording|acknowledged|halting|stopping|pausing|standing by|holding|searching|scanning|locating|returning|sleeping|resting)\b/i.test(saidText)
            const fbRaw = parseFallbackCommand(command, username, this.agent.bot)
            const fb = (fbRaw?.name === 'stop_current_task' || promisesAction) ? fbRaw : null
            if (fb && fb.name !== 'say') {
              this.log(`[brain] Say-only action promise detected; executing fallback ${fb.name}(${JSON.stringify(fb.args)})`)
              if (fb.name === 'stop_current_task') {
                ranStopTask = true
                replacedResumable = true
                this._holdPosition = true
                this.standingEscort = null
                this.resumableTask = null
                saidForStop = true
                const fbRes = await this.executeTool('stop_current_task', {}, { sender: username, signal: controller.signal })
                this.recordAction(`say-fallback:stop_current_task -> ${fbRes?.ok === false ? fbRes.error : 'ok'}`)
              } else if (fb.name === 'resume_autonomous') {
                this._holdPosition = false
                const fbRes = await this.executeTool('resume_autonomous', {}, { sender: username, signal: controller.signal })
                this.recordAction(`say-fallback:resume_autonomous -> ${fbRes?.ok === false ? fbRes.error : 'ok'}`)
              } else if (CONTINUOUS_TOOLS.has(fb.name)) {
                startedResumableInTurn = true
                if (fb.name === 'follow_player') this.preferredFollowTarget = fb.args?.username || username
                this.standingEscort = { name: fb.name, args: { ...(fb.args || {}) }, sender: username }
                this.resumableTask = null
                pendingContinuous = fb
              } else {
                const fbRes = await this.executeTool(fb.name, fb.args, { sender: username, signal: controller.signal })
                this.recordAction(`say-fallback:${fb.name} -> ${fbRes?.ok === false ? fbRes.error : 'ok'}`)
                if (!controller.signal.aborted && fbRes?.ok === false) {
                  this.saySafe(summarizeFallbackResult(fb.name, fbRes))
                }
              }
            } else if (!fb && promisesAction && !isReadOnlyQuery(command) && this.llm?.configured !== false) {
              this.log('[brain] Say-only action promise without fallback match; prompting LLM for action tool on next step')
              messages.push({
                role: 'user',
                content: 'You sent a chat acknowledgement without calling any action tool. Now invoke the required action tool (deliver_item, work_order, obtain_item, chest_interact, go_to_player, go_to_position, manage_landmarks, strip_mine, gather_blocks, etc.) without repeating say. If no action is needed, reply with plain text and no tool calls.'
              })
              continue
            }
          }
          break
        }
      }
      if (ranStopTask && !saidForStop && !controller.signal.aborted) {
        this.saySafe('Halted. Awaiting instructions.')
      }
      if (!controller.signal.aborted) {
        this.log(`[brain] Command done in ${Date.now() - cmdStartedAt}ms (llm=${llmMs}ms, tools=${toolCount})`)
      }
    } catch (err) {
      if (!controller.signal.aborted && !/aborted|preempted/i.test(err.message)) {
        this.log(`[command] failed: ${err.message}`)
        this.saySafe(formatCommandError(err))
      }
    } finally {
      if (this._taskAbort === controller) {
        this._taskAbort = null
        this.mode = 'idle'
        this.activeTaskLabel = null
      }
      if (this._running && pendingContinuous && !controller.signal.aborted) {
        const cont = pendingContinuous
        this.runForeground(cont.name, cont.name === 'follow_player' ? 'follow' : 'guard', (sig) =>
          this.executeTool(cont.name, cont.args, { sender: username, signal: sig })
        ).catch(err => {
          if (!/aborted|preempted/i.test(err.message)) this.log(`[${cont.name}] ended: ${err.message}`)
        })
      } else if (this._running && !controller.signal.aborted && !this.activeOrder && this.resumableTask && !ranStopTask && !replacedResumable && !startedResumableInTurn) {
        const taskToResume = this.resumableTask
        const resumeMode = taskToResume.name === 'follow_player' ? 'follow' : taskToResume.name === 'guard' ? 'guard' : 'command'
        this.log(`[brain] Resuming interrupted player directive: ${taskToResume.name}(${JSON.stringify(taskToResume.args)})`)
        this.runForeground(`resumed ${taskToResume.name}`, resumeMode, async (sig) => {
          try {
            await this.executeTool(taskToResume.name, taskToResume.args, { sender: taskToResume.sender || username, signal: sig })
            if (!sig.aborted && this.resumableTask === taskToResume) this.resumableTask = null
          } catch (err) {
            if (!sig.aborted && this.resumableTask === taskToResume) this.resumableTask = null
            throw err
          }
        }).then(() => {
          if (this._running && this.config.autonomousPlay && !this._taskAbort) this.scheduleIdle(2000)
        }).catch(err => {
          if (!/aborted|preempted/i.test(err.message)) this.log(`[${taskToResume.name}] ended: ${err.message}`)
          if (this._running && this.config.autonomousPlay && !this._taskAbort) this.scheduleIdle(4000)
        })
      } else if (this._running && !controller.signal.aborted && !this.activeOrder && !ranStopTask && !this._holdPosition && !this.agent.bot?.vehicle) {
        if (this.standingEscort) {
          const escort = this.standingEscort
          const escortMode = escort.name === 'guard' ? 'guard' : 'follow'
          this.log(`[brain] Resuming standing escort: ${escort.name}(${JSON.stringify(escort.args)})`)
          this.runForeground(`escort ${escort.name}`, escortMode, (sig) =>
            this.executeTool(escort.name, escort.args, { sender: escort.sender || username, signal: sig })
          ).catch(err => {
            if (!/aborted|preempted/i.test(err.message)) this.log(`[${escort.name}] ended: ${err.message}`)
          })
        } else if (this.config.autonomousPlay && !this.soak) {
          const escortTarget = this.findEscortTarget(username)
          if (escortTarget) {
            this._idlePausedUntil = 0
            this.log(`[brain] Task complete; returning to escort ${escortTarget}`)
            this.runForeground(`escort ${escortTarget}`, 'follow', (sig) =>
              this.executeTool('follow_player', { username: escortTarget }, { signal: sig })
            ).then(() => {
              if (this._running && this.config.autonomousPlay && !this._taskAbort) this.scheduleIdle(2000)
            }).catch(err => {
              if (!/aborted|preempted/i.test(err.message)) this.log(`[escort] ended: ${err.message}`)
              if (this._running && this.config.autonomousPlay && !this._taskAbort) this.scheduleIdle(4000)
            })
          } else {
            this._idlePausedUntil = Math.max(this._idlePausedUntil, Date.now() + 15000)
            this.scheduleIdle()
          }
        }
      } else if (this._running && !controller.signal.aborted && this.config.autonomousPlay && this.mode === 'idle') {
        if (!this.activeOrder && !this.soak && ranStopTask) {
          this._idlePausedUntil = Math.max(this._idlePausedUntil, Date.now() + 60000)
        }
        this.scheduleIdle()
      }
    }
  }

  async runIdleCycle () {
    if (!this._running || !this.config.autonomousPlay) return
    if (this._taskAbort || this._taskPromise) return
    const waitIdle = !this.activeOrder && Date.now() - this._lastCommandAt < (this.config.idleDelayMs ?? 8000)
    if (waitIdle || Date.now() < this._idlePausedUntil) {
      this.scheduleIdle(2000)
      return
    }
    const bot = this.agent.bot
    if (!bot?.entity || bot.health <= 0) {
      this.scheduleIdle(4000)
      return
    }
    if (bot.vehicle) {
      this.scheduleIdle(5000)
      return
    }
    if (!this.soak && this._holdPosition) {
      this.scheduleIdle(8000)
      return
    }

    let hadIdleWork = false
    await this.runForeground('autonomous survival', 'idle', async (signal) => {
      if (this.config.autoLight !== false) {
        await maybeAutoPlaceTorch(this.agent, { signal }).catch(() => {})
      }
      if (!this.soak) {
        await this.maybeClaimHomeBed(signal).catch(() => {})
      }

      if (this.config.autoSortDump !== false && Date.now() >= this._dumpCheckCooldownUntil && (bot.inventory?.emptySlotCount?.() ?? 2) >= 2) {
        const st = this.memory.getStorage?.()
        const pos = bot.entity.position
        const dumpMeta = st?.dumpChestId ? st.chests?.[st.dumpChestId] : null
        const nearDump = dumpMeta?.at && Math.hypot(dumpMeta.at.x - pos.x, dumpMeta.at.y - pos.y, dumpMeta.at.z - pos.z) <= 20
        const nearRoom = st?.roomCenter && Math.hypot(st.roomCenter.x - pos.x, st.roomCenter.y - pos.y, st.roomCenter.z - pos.z) <= 20
        const nearCopper = !nearDump && !nearRoom && Object.keys(st?.chests || {}).length >= 2 &&
          discoverStorageContainers(bot, { radius: 14 }).some(c => COPPER_CHESTS.includes(c.name))

        if (nearDump || nearRoom || nearCopper) {
          const dumpRes = await fileDumpChest(this.agent, { memory: this.memory, signal }).catch(() => null)
          if (dumpRes?.moved > 0) {
            hadIdleWork = true
            this._dumpCheckCooldownUntil = Date.now() + 15000
            this.recordAction(`idle:file_dump -> moved ${dumpRes.moved} items`)
            this.log(`[idle] Auto-filed ${dumpRes.moved} items from dump chest`)
            return
          }
          this._dumpCheckCooldownUntil = Date.now() + 90000
        } else {
          this._dumpCheckCooldownUntil = Date.now() + 30000
        }
      }

      const freeNow = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
      if (this.activeOrder) {
        const order = this.activeOrder
        if (order.mode === 'quarry' && order.quarry) {
          const finishQuarry = async (reason = 'complete') => {
            if (order.quarry.origin && bot.entity?.position && Math.hypot(order.quarry.origin.x - bot.entity.position.x, order.quarry.origin.z - bot.entity.position.z) > 6) {
              await this.executeTool('go_to_position', { x: order.quarry.origin.x, y: order.quarry.origin.y, z: order.quarry.origin.z, range: 3 }, { signal }).catch(() => null)
            }
            if (order.depositChest) {
              await this.withSuppressedToolBreak(async () => {
                await containerAction(this.agent, {
                  action: 'deposit',
                  item: 'mined_valuables',
                  x: order.depositChest.x,
                  y: order.depositChest.y,
                  z: order.depositChest.z,
                  signal
                }).catch(() => null)
                if (order.depositSurplus) {
                  await containerAction(this.agent, {
                    action: 'deposit',
                    item: 'surplus',
                    x: order.depositChest.x,
                    y: order.depositChest.y,
                    z: order.depositChest.z,
                    signal
                  }).catch(() => null)
                }
              })
            }
            const ql = order.quarry
            this.setActiveOrder(null)
            hadIdleWork = true
            const returnTo = !this.soak ? this.findEscortTarget(order.owner) : null
            const msg = `Quarry ${reason}: ${ql.width}x${ql.length} dug ${ql.totalBlocksDug} blocks across ${ql.layersCompleted} layers down to Y=${ql.targetY}.`
            if (returnTo) {
              this._idlePausedUntil = 0
              this.saySafe(`${msg} Returning to ${returnTo}.`)
            } else {
              this._idlePausedUntil = Date.now() + 120000
              this.saySafe(msg)
            }
          }

          if (order.quarry.currentY < order.quarry.targetY) {
            await finishQuarry('complete')
            return
          }
          if (freeNow <= 3) {
            hadIdleWork = true
            if (order.depositChest) {
              await this.withSuppressedToolBreak(async () => {
                await containerAction(this.agent, {
                  action: 'deposit',
                  item: 'mined_valuables',
                  x: order.depositChest.x,
                  y: order.depositChest.y,
                  z: order.depositChest.z,
                  signal
                }).catch(() => null)
                await containerAction(this.agent, {
                  action: 'deposit',
                  item: 'surplus',
                  x: order.depositChest.x,
                  y: order.depositChest.y,
                  z: order.depositChest.z,
                  signal
                }).catch(() => null)
              })
            } else {
              await this.withSuppressedToolBreak(() => tidyInventory(this.agent, { minFree: 6, signal }).catch(() => null))
            }
            return
          }

          hadIdleWork = true
          this.activeIdleStep = 'dig_quarry'
          try {
            await ensureTaskSupplies(this.agent, {
              needTools: ['pickaxe', 'shovel'],
              minPickaxes: 2,
              needTorches: 16,
              needFood: 6,
              needWood: 8,
              memory: this.memory,
              homeChest: this.getHomeChest(),
              supplyChest: this.soak ? null : this.getMineSupplyChest(),
              signal
            }).catch(() => null)
            const q = order.quarry
            const maxRimRadius = Math.max(18, Math.max(q.width, q.length) + 6)
            if (q.origin && bot.entity?.position && Math.hypot(q.origin.x - bot.entity.position.x, q.origin.z - bot.entity.position.z) > maxRimRadius) {
              await this.executeTool('go_to_position', { x: q.origin.x, y: q.origin.y, z: q.origin.z, range: 3 }, { signal }).catch(() => null)
            }
            const qRes = await digQuarry(this.agent, {
              width: q.width,
              length: q.length,
              x: q.origin.x,
              y: q.origin.y,
              z: q.origin.z,
              topY: q.topY,
              currentY: q.currentY,
              targetY: q.targetY,
              staircase: q.staircase,
              maxBlocks: 160,
              signal
            })
            if (bot.health <= 0) {
              this.setActiveOrder(null)
              return
            }
            q.currentY = qRes.currentY ?? q.currentY
            q.layersCompleted += (qRes.layersCleared || 0)
            q.totalBlocksDug += (qRes.dug || 0)
            order.totalDeposited = q.layersCompleted
            this.setActiveOrder(order)
            this.recordAction(`order:quarry -> y=${q.currentY} dug=${qRes.dug ?? 0} total=${q.totalBlocksDug}`)
            if (qRes.completed) {
              await finishQuarry('complete')
              return
            }
            if (!qRes.ok && !['inventory_full', 'batch_limit', 'timeout'].includes(qRes.stoppedReason)) {
              const needsPick = qRes.stoppedReason === 'pickaxe_depleted'
              const homeChest = this.getHomeChest()
              const pos = bot.entity?.position
              if (needsPick && !order._restockedAfterFail && homeChest && pos && Math.hypot(homeChest.x - pos.x, homeChest.z - pos.z) <= 96) {
                order._restockedAfterFail = true
                const restockRes = await containerAction(this.agent, {
                  action: 'withdraw',
                  item: 'essentials',
                  x: homeChest.x,
                  y: homeChest.y,
                  z: homeChest.z,
                  signal
                }).catch(() => null)
                if (restockRes?.ok) {
                  order.consecutiveFailures = 0
                  return
                }
              }
              order.consecutiveFailures = (order.consecutiveFailures || 0) + 1
              if (order.consecutiveFailures >= 2) {
                this.setActiveOrder(null)
                this._idlePausedUntil = Date.now() + 15000
                this.saySafe(`Quarry paused at Y=${q.currentY}: ${String(qRes.error || qRes.stoppedReason || 'blocked').slice(0, 90)}`)
              }
            } else {
              order.consecutiveFailures = 0
            }
          } catch (err) {
            if (!signal.aborted && !/aborted|preempted/i.test(err.message)) {
              this.log(`[order] quarry step failed: ${err.message}`)
              order.consecutiveFailures = (order.consecutiveFailures || 0) + 1
              if (order.consecutiveFailures >= 2) {
                this.setActiveOrder(null)
                this.saySafe(`Quarry paused: ${String(err.message).slice(0, 90)}`)
              }
            }
          } finally {
            if (this.activeIdleStep === 'dig_quarry') this.activeIdleStep = null
          }
          return
        }
        const carried = countOrderItem(bot, order.item)
        const depositItemKey = order.item === 'log' ? 'wood' : (order.item === 'any' ? 'mined_valuables' : order.item)
        const isDeliveryOrder = Boolean(order.deliveryTarget)
        const progress = order.totalDeposited + carried
        const deliverOrderBatch = async () => {
          const sendQty = countOrderItem(bot, order.item)
          if (sendQty <= 0) return 0
          const dt = order.deliveryTarget
          if (dt?.type === 'chest' && dt.chestPos) {
            const dep = await depositItemToChest(this.agent, dt.chestPos, order.item, sendQty, { signal }).catch(() => null)
            return dep?.moved || 0
          }
          const targetPlayer = dt?.toPlayer || order.owner
          const dropRes = await dropItems(this.agent, { item: order.item, count: sendQty, toPlayer: targetPlayer, signal }).catch(() => null)
          return dropRes?.ok ? (dropRes.count || sendQty) : 0
        }

        if (progress >= order.targetCount) {
          if (isDeliveryOrder && carried > 0) {
            await this.withSuppressedToolBreak(async () => {
              const moved = await deliverOrderBatch()
              if (moved > 0) {
                order.totalDeposited += moved
                this.setActiveOrder(order)
              }
            })
            this.setActiveOrder(null)
            const destDesc = order.deliveryTarget?.type === 'chest'
              ? 'your chest'
              : (order.deliveryTarget?.toPlayer || order.owner || 'you')
            this.saySafe(`Delivery order complete: ${order.totalDeposited}/${order.targetCount} ${order.item.replace(/_/g, ' ')} delivered to ${destDesc}.`)
            return
          }
          if (order.depositChest && carried > 0) {
            await this.withSuppressedToolBreak(async () => {
              const dep = await containerAction(this.agent, {
                action: 'deposit',
                item: depositItemKey,
                x: order.depositChest.x,
                y: order.depositChest.y,
                z: order.depositChest.z,
                signal
              }).catch(() => null)
              const addedDep = sumOrderDeposited(dep?.deposited, order.item)
              if (addedDep > 0) {
                order.totalDeposited += addedDep
                this.setActiveOrder(order)
              }
              if (order.depositSurplus && order.item !== 'any') {
                await containerAction(this.agent, {
                  action: 'deposit',
                  item: 'surplus',
                  x: order.depositChest.x,
                  y: order.depositChest.y,
                  z: order.depositChest.z,
                  signal
                }).catch(() => null)
              }
            })
          }
          this.setActiveOrder(null)
          const returnTo = !this.soak ? this.findEscortTarget(order.owner) : null
          if (returnTo) {
            this._idlePausedUntil = 0
            hadIdleWork = true
            this.saySafe(`Work order complete: ${progress}/${order.targetCount} ${order.item} obtained. Returning to ${returnTo}.`)
          } else {
            this._idlePausedUntil = Date.now() + 120000
            this.saySafe(`Work order complete: ${progress}/${order.targetCount} ${order.item} obtained. Standing by.`)
          }
          return
        }
        if (isDeliveryOrder && freeNow <= 3 && carried >= 16) {
          hadIdleWork = true
          await this.withSuppressedToolBreak(async () => {
            const moved = await deliverOrderBatch()
            if (moved > 0) {
              order.totalDeposited += moved
              this.setActiveOrder(order)
            }
          })
          return
        }
        if (!isDeliveryOrder && order.mode !== 'strip_mine' && freeNow <= 3 && order.depositChest) {
          hadIdleWork = true
          await this.withSuppressedToolBreak(async () => {
            const dep = await containerAction(this.agent, {
              action: 'deposit',
              item: depositItemKey,
              x: order.depositChest.x,
              y: order.depositChest.y,
              z: order.depositChest.z,
              signal
            }).catch(() => null)
            const addedDep = sumOrderDeposited(dep?.deposited, order.item)
            if (addedDep > 0) {
              order.totalDeposited += addedDep
              this.setActiveOrder(order)
            }
            if (order.depositSurplus && order.item !== 'any') {
              await containerAction(this.agent, {
                action: 'deposit',
                item: 'surplus',
                x: order.depositChest.x,
                y: order.depositChest.y,
                z: order.depositChest.z,
                signal
              }).catch(() => null)
            }
          })
          return
        }
        hadIdleWork = true
        const remaining = Math.max(1, order.targetCount - progress)
        this.activeIdleStep = order.mode
        try {
          let res = null
          if (order.mode === 'strip_mine' && order.ore) {
            const orderPosHint = (order.targetY !== null && order.targetY !== undefined && bot.entity?.position)
              ? { x: bot.entity.position.x, y: order.targetY, z: bot.entity.position.z }
              : null
            const supplyChest = !this.soak ? this.getMineSupplyChest(orderPosHint) : null
            await ensureTaskSupplies(this.agent, {
              needTools: ['pickaxe'],
              minPickaxes: 2,
              needTorches: 16,
              needFood: 6,
              needWood: 8,
              memory: this.memory,
              homeChest: this.getHomeChest(),
              supplyChest,
              signal
            }).catch(() => null)
            res = await stripMine(this.agent, {
              ore: order.ore,
              count: Math.min(order.item === 'any' ? 48 : 32, remaining),
              maxLength: order.ore === 'diamond' || order.ore === 'ancient_debris' ? 96 : 80,
              targetY: order.targetY ?? undefined,
              mineEntrance: this.soak ? null : this.memory?.getMineEntrance?.(),
              supplyChest,
              depositThreshold: order.depositThreshold ?? (order.ore === 'diamond' || order.ore === 'ancient_debris' ? 16 : 32),
              depositStone: this.memory?.getRules?.()?.depositStone !== false,
              say: (msg) => this.saySafe(msg),
              signal
            })
            if (res?.deposited) {
              order.totalDeposited += sumOrderDeposited(res.deposited, order.item)
              this.setActiveOrder(order)
            }
            this.recordAction(`order:strip_mine(${order.ore}) -> gained=${res?.gained ?? 0}`)
          } else if (order.mode === 'mine_blocks') {
            await ensureTaskSupplies(this.agent, {
              needTools: ['pickaxe'],
              minPickaxes: 2,
              needTorches: 16,
              needFood: 6,
              needWood: 8,
              memory: this.memory,
              homeChest: this.getHomeChest(),
              supplyChest: this.soak ? null : this.getMineSupplyChest(),
              signal
            }).catch(() => null)
            const scout = scanArea(this.agent, { kind: 'blocks', query: order.item, radius: 64, memory: this.memory })
            if (scout.ok && scout.nearest && scout.nearest.distance > 12) {
              await this.executeTool('go_to_position', { x: scout.nearest.x, y: scout.nearest.y, z: scout.nearest.z, range: 4 }, { signal }).catch(() => null)
            } else if (!scout.count) {
              const entrance = this.soak ? null : this.memory?.getMineEntrance?.()
              if (entrance && bot.entity?.position && Math.hypot(entrance.x - bot.entity.position.x, entrance.z - bot.entity.position.z) > 16) {
                await this.executeTool('go_to_position', { x: entrance.x, y: entrance.y, z: entrance.z, range: 3 }, { signal }).catch(() => null)
              }
            }
            res = await this.executeTool('mine_blocks', { item: order.item, count: Math.min(32, remaining) }, { signal })
          } else {
            res = await this.executeTool('gather_blocks', { item: order.item, count: Math.min(16, remaining) }, { signal })
          }
          if (bot.health <= 0 || res?.stoppedReason === 'died') {
            this.setActiveOrder(null)
            return
          }
          const zeroProgressStop = res?.ok !== false &&
            order.mode === 'strip_mine' &&
            (res?.gained ?? 0) <= 0 &&
            ['blocked', 'blocked_by_hazard', 'inventory_full', 'water_hazard', 'pickaxe_depleted', 'ascent_blocked', 'descent_blocked', 'protected_zone'].includes(res?.stoppedReason)
          if (res?.ok === false || zeroProgressStop) {
            this.log(`[order] step failed: ${res.error || res.stoppedReason || 'failed'}`)
            const needsPick = res.stoppedReason === 'pickaxe_depleted' || /requires at least a .*_pickaxe/i.test(res.error || '')
            const homeChest = this.getHomeChest()
            const pos = bot.entity?.position
            if (needsPick && !order._restockedAfterFail && homeChest && pos && Math.hypot(homeChest.x - pos.x, homeChest.z - pos.z) <= 96) {
              order._restockedAfterFail = true
              const restockRes = await containerAction(this.agent, {
                action: 'withdraw',
                item: 'essentials',
                x: homeChest.x,
                y: homeChest.y,
                z: homeChest.z,
                signal
              }).catch(() => null)
              if (restockRes?.ok) {
                order.consecutiveFailures = 0
                return
              }
            }
            order.consecutiveFailures = (order.consecutiveFailures || 0) + 1
            if (order.consecutiveFailures >= 2) {
              this.setActiveOrder(null)
              this._idlePausedUntil = Date.now() + 15000
              this.saySafe(`Work order paused: ${String(res.error || res.stoppedReason || 'missing required tools').slice(0, 90)}`)
            }
          } else {
            order.consecutiveFailures = 0
          }
        } catch (err) {
          if (!signal.aborted && !/aborted|preempted/i.test(err.message)) {
            this.log(`[order] step failed: ${err.message}`)
            order.consecutiveFailures = (order.consecutiveFailures || 0) + 1
            if (order.consecutiveFailures >= 2) {
              this.setActiveOrder(null)
              this.saySafe(`Work order paused: ${String(err.message).slice(0, 90)}`)
            }
          }
        } finally {
          if (this.activeIdleStep === order.mode) this.activeIdleStep = null
        }
        return
      }

      if (Date.now() >= this._declutterCooldownUntil && freeNow <= 3) {
        this._declutterCooldownUntil = Date.now() + 20000
        const tidy = await this.withSuppressedToolBreak(() => tidyInventory(this.agent, { minFree: 6, signal }).catch(() => null))
        if (tidy && (tidy.after > tidy.before || Object.keys(tidy.tossed || {}).length > 0)) {
          this.health.declutters++
          this.log(`[idle] Tidied inventory (freeSlots ${tidy.before} -> ${tidy.after}, tossed: ${JSON.stringify(tidy.tossed || {})})`)
        }
      }

      let chosen = null
      if (this.llm.configured && this.config.idleUseLlm) {
        try {
          const state = buildWorldState(this.agent, {
            mode: 'idle',
            activeTask: null,
            activeOrder: this.activeOrder,
            pendingOffer: this.getActivePendingOffer(),
            standingEscort: this.standingEscort,
            holdPosition: this._holdPosition,
            memory: this.memory.snapshot(),
            storage: this.memory.storageSummary?.(),
            recentActions: this.recentActions,
            recentItemGains: this.recentItemGains
          })
          const idleTools = TOOL_DEFINITIONS.filter(t => !['say', 'stop_current_task', 'follow_player', 'guard', 'drop_items', 'remember'].includes(t.name))
          const reply = await this.llm.complete({
            systemPrompt: IDLE_SYSTEM_PROMPT,
            messages: [{ role: 'user', content: `World state:\n${JSON.stringify(state)}` }],
            tools: idleTools,
            signal
          })
          if (reply.calls.length) {
            chosen = { name: reply.calls[0].name, args: reply.calls[0].args }
          }
        } catch (err) {
          if (!signal.aborted) this.log(`[idle] LLM fallback (${err.message})`)
        }
      }

      if (!chosen) {
        const survivalOpts = {
          autoSleep: this.config.autoSleep,
          skipSleep: Date.now() < this._sleepCooldownUntil,
          skipFood: Date.now() < this._foodCooldownUntil,
          skipMine: Date.now() < this._mineCooldownUntil,
          skipSmelt: Date.now() < this._smeltCooldownUntil,
          skipWood: Date.now() < this._woodCooldownUntil,
          memory: this.memory
        }
        if (this.soak) {
          chosen = this.soak.pickNextStep(bot, survivalOpts)
        } else {
          const escortTarget = this.findEscortTarget()
          if (escortTarget) {
            const tod = (bot.time?.timeOfDay ?? 0) % 24000
            const trueSleepableNight = (tod >= 13200 && tod <= 23400) || Boolean(bot.isRaining && tod >= 12541)
            const quietSinceCmd = Date.now() - (this._lastCommandAt || 0) >= 30000
            if (survivalOpts.autoSleep && !survivalOpts.skipSleep && trueSleepableNight && quietSinceCmd) {
              if (hasCarriedBed(bot) || restSkill.bedNear(bot, 32)) {
                chosen = { name: 'sleep_or_shelter', args: { shelter: false } }
              } else {
                const lastBed = this.memory?.getLastBed?.()
                const pos = bot.entity?.position
                const curDim = bot.game?.dimension || 'overworld'
                if (lastBed && pos && (lastBed.dimension || 'overworld') === curDim && Math.hypot(lastBed.x - pos.x, lastBed.z - pos.z) <= 48 && pos.y >= 52) {
                  chosen = { name: 'sleep_or_shelter', args: { shelter: false, bedPos: { x: lastBed.x, y: lastBed.y, z: lastBed.z } } }
                }
              }
            }
            if (!chosen && survivalOpts.autoSleep && Date.now() >= this._obtainCooldownUntil) {
              const freeBed = findOpportunisticBedCraft(bot, { allowNearbySheep: false })
              if (freeBed) chosen = { name: 'obtain_item', args: { item: freeBed.bedItem, count: 1 } }
            }
            if (!chosen) {
              chosen = { name: 'follow_player', args: { username: escortTarget, range: 3 } }
            }
          } else {
            const { stayNearPlayers, maxWanderRadius } = this.getProximitySettings()
            const nearest = this.findNearestPlayer()
            if (stayNearPlayers && nearest && nearest.distance > maxWanderRadius) {
              chosen = { name: 'go_to_player', args: { username: nearest.username, range: Math.min(16, Math.max(6, Math.round(maxWanderRadius / 3))) } }
            } else {
              chosen = nextSurvivalStep(bot, survivalOpts)
              if (chosen?.name === 'obtain_item' && Date.now() < this._obtainCooldownUntil) {
                chosen = null
              }
            }
          }
        }
      }
      if (signal.aborted || !chosen) return

      const applyIdleFailureCooldown = (step) => {
        if (!step) return
        if (step.name === 'get_food') this._foodCooldownUntil = Date.now() + 180000
        if (step.name === 'mine_blocks') this._mineCooldownUntil = Date.now() + 180000
        if (step.name === 'smelt_item') this._smeltCooldownUntil = Date.now() + 180000
        if (step.name === 'sleep_or_shelter' || step.name === 'craft_opportunistic_bed') this._sleepCooldownUntil = Date.now() + 180000
        if (step.name === 'gather_blocks' && step.args?.item === 'log') this._woodCooldownUntil = Date.now() + 180000
        if (step.name === 'obtain_item') this._obtainCooldownUntil = Date.now() + 120000
      }

      hadIdleWork = true
      this.activeIdleStep = chosen.name
      this.log(`[idle] Autonomous action: ${chosen.name}(${JSON.stringify(chosen.args)})`)
      const stepStartedAt = Date.now()
      try {
        const res = typeof chosen.run === 'function'
          ? await chosen.run(signal)
          : await this.executeTool(chosen.name, chosen.args, { signal })
        const elapsedMs = Date.now() - stepStartedAt
        this.recordAction(`idle:${chosen.name} -> ${res?.ok === false ? res.error : 'ok'}`)
        if (!this.soak) {
          this.log(`[idle] Done ${chosen.name} ok=${res?.ok !== false} (${elapsedMs}ms)${res?.ok === false ? ` err=${res.error}` : ''}`)
        }
        if (this.soak && chosen.soakKey) {
          this.soak.recordStepOutcome(chosen.soakKey, {
            ok: res?.ok !== false,
            skipped: res?.skipped === true,
            ms: elapsedMs,
            summary: res?.note || (res?.itemsMoved !== undefined ? `moved=${res.itemsMoved}` : res?.status || ''),
            error: res?.ok === false ? res.error : ''
          })
        }
        if (res?.ok === false) {
          applyIdleFailureCooldown(chosen)
          const streak = (this._failureStreak.get(chosen.name) || 0) + 1
          this._failureStreak.set(chosen.name, streak)
          if (!this.soak && streak >= 2) this.reportFailure(chosen.name, res.error)
        } else {
          this._failureStreak.set(chosen.name, 0)
        }
      } catch (err) {
        if (this.soak && chosen.soakKey && !signal.aborted && !/aborted|preempted|soak anchor tether/i.test(err.message)) {
          this.soak.recordStepOutcome(chosen.soakKey, {
            ok: false,
            ms: Date.now() - stepStartedAt,
            error: err.message
          })
        }
        if (!signal.aborted && !/aborted|preempted|proximity tether|soak anchor tether/i.test(err.message)) {
          applyIdleFailureCooldown(chosen)
          this.log(`[idle] ${chosen.name} failed: ${err.message}`)
          this.recordAction(`idle:${chosen.name} failed: ${err.message.slice(0, 60)}`)
          const streak = (this._failureStreak.get(chosen.name) || 0) + 1
          this._failureStreak.set(chosen.name, streak)
          const critical = err?.code === 'NO_PLAN' || err?.code === 'MISSING' || err?.code === 'STUCK'
          if (!this.soak && (streak >= 2 || critical)) {
            this.reportFailure(chosen.name, err.message)
          }
        }
      } finally {
        if (this.activeIdleStep === chosen.name) this.activeIdleStep = null
      }
    }).catch(() => {})

    if (this._running && this.config.autonomousPlay && !this._taskAbort) {
      this.scheduleIdle(hadIdleWork ? 1500 : (this.soak ? 5000 : 8000))
    }
  }
}

module.exports = {
  RealmBrain,
  JOIN_QUESTIONS,
  pickJoinQuestion,
  buildAddressNames,
  shouldRespondToChat,
  cleanCommandText,
  checkSocialAck,
  checkStatusQuery,
  checkPendingOfferResponse,
  isReadOnlyQuery,
  formatCommandError,
  summarizeFallbackResult,
  parseFallbackCommand,
  nextSurvivalStep,
  findOpportunisticBedCraft,
  countOrderItem
}
