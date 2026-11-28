'use strict'
const { Vec3 } = require('vec3')
const inventory = require('@bedboo/agent/src/inventory')
const survive = require('@bedboo/agent/src/skills/survive')
const { isNight } = require('@bedboo/agent/src/skills/rest')
const dig = require('@bedboo/agent/src/dig')
const navigate = require('@bedboo/agent/src/skills/navigate')
const world = require('@bedboo/agent/src/world')
const {
  BREED_FOODS,
  walkToPosition,
  underOpenSkyIgnoringTrees,
  isVeryDark,
  tidyInventory,
  scanArea,
  buildSitrep,
  whatCanICraft,
  parseItemQuantity,
  normalizeDeliveryItemName,
  inferGatherStrategy,
  resolveDeliveryChest,
  depositItemToChest
} = require('./skills')
const { LOG_ITEMS, isLogItemName, TOOL_TIER_ORDER: TIER_PREFIX_ORDER } = require('./skills/common')
const { discoverStorageContainers, scanStorageRoom, sortStorageRoom, unloadToStorageRoom } = require('./storage')
const { classifyPhobia } = require('./quirks')

const BATTERY_TESTS = [
  'locator_persistence',
  'stop_and_stillness',
  'scout_sitrep_and_craft',
  'landmark_save_go_cleanup',
  'door_and_protected_transit',
  'delivery_chest_and_stack_math',
  'chunk_border_walk_out',
  'chunk_border_walk_back',
  'inventory_declutter',
  'gather_wood_tree',
  'storage_audit_and_unload',
  'light_and_craft_check',
  'strip_mine_and_pick_guard',
  'surface_and_return'
]

function sleepMs (ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'))
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    t.unref?.()
    function onAbort () {
      clearTimeout(t)
      reject(new Error('aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

const SOAK_DIRECTIVES = [
  'gather_wood',
  'restock_food',
  'mine_resources',
  'light_area',
  'farm_crops',
  'tend_animals',
  'storage_check',
  'patrol_anchor',
  'diamond_pickaxe_goal',
  'strip_mine_ore',
  'craft_upgrade',
  'unload_storage'
]

const SOAK_STRIP_ORES = ['iron', 'coal', 'copper']

const FARM_ANIMALS = new Set([
  'cow', 'mooshroom', 'sheep', 'goat', 'pig',
  'chicken', 'rabbit', 'horse', 'donkey', 'llama'
])

const READY_FOOD_RE = /^(?:cooked_.*|bread|apple|baked_potato|golden_carrot)$/
const RAW_MEAT_ITEMS = ['beef', 'porkchop', 'mutton', 'chicken', 'rabbit']
const CROP_BLOCKS = ['wheat', 'carrots', 'potatoes', 'beetroot']
const SEED_ITEMS = ['wheat_seeds', 'carrot', 'potato', 'beetroot_seeds']

function distXZ (a, b) {
  return Math.hypot((a.x ?? 0) - (b.x ?? 0), (a.z ?? 0) - (b.z ?? 0))
}

function emptySlotCountOf (bot) {
  if (typeof bot?.inventory?.emptySlotCount === 'function') return bot.inventory.emptySlotCount()
  if (Array.isArray(bot?.inventory?.items?.())) {
    return Math.max(0, 36 - bot.inventory.items().length)
  }
  return 10
}

function highestTier (counts, suffix) {
  for (const tier of TIER_PREFIX_ORDER) {
    if ((counts[`${tier}_${suffix}`] || 0) > 0) return tier
  }
  return 'none'
}

/**
 * Summarize carried tool/armor/shield readiness for soak-test logs.
 */
function summarizeGearKit (bot) {
  const counts = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
  const kit = {
    pick: highestTier(counts, 'pickaxe'),
    sword: highestTier(counts, 'sword'),
    axe: highestTier(counts, 'axe'),
    shovel: highestTier(counts, 'shovel'),
    hoe: highestTier(counts, 'hoe'),
    chest: highestTier(counts, 'chestplate'),
    shield: (counts.shield || 0) > 0 ? 'yes' : 'no'
  }
  const text = Object.entries(kit).map(([k, v]) => `${k}:${v}`).join(',')
  return { ...kit, text }
}

/**
 * Compact terrain snapshot around the bot for diagnosing path blocks in navy.log.
 */
function describeSurroundings (bot) {
  const p = bot?.entity?.position
  if (!p || typeof bot?.blockAt !== 'function') return 'unknown'
  const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  const nameAt = (dx, dy, dz) => bot.blockAt(f.offset(dx, dy, dz))?.name || '?'
  const below = nameAt(0, -1, 0)
  const cardinals = [
    `N:${nameAt(0, 0, -1)}/${nameAt(0, 1, -1)}`,
    `S:${nameAt(0, 0, 1)}/${nameAt(0, 1, 1)}`,
    `E:${nameAt(1, 0, 0)}/${nameAt(1, 1, 0)}`,
    `W:${nameAt(-1, 0, 0)}/${nameAt(-1, 1, 0)}`
  ].join(' ')
  return `at=(${f.x},${f.y},${f.z}) below=${below} cardinals=[${cardinals}]`
}

/**
 * Format a compact single-line [soak] telemetry snapshot for navy.log.
 */
function formatSoakTelemetry ({ bot, anchor, startedAt, mode = 'idle', activeTask = null, stats = {}, health = null, batterySummary = '', now = Date.now() }) {
  const uptimeMin = Math.max(0, Math.round((now - startedAt) / 60000))
  const pos = bot?.entity?.position
  const coords = pos ? `(${Math.round(pos.x)},${Math.round(pos.y)},${Math.round(pos.z)})` : '(?)'
  const anchorDist = (pos && anchor) ? `${Math.round(distXZ(pos, anchor))}m` : '?'

  let sky = 'yes'
  if (pos && typeof bot?.blockAt === 'function') {
    try { sky = underOpenSkyIgnoringTrees(bot) ? 'yes' : 'no' } catch {}
  }
  let dark = 'no'
  if (pos && typeof bot?.blockAt === 'function') {
    try { dark = isVeryDark(bot, { includeNightSurface: true }) ? 'yes' : 'no' } catch {}
  }

  const hp = bot?.health !== undefined
    ? (bot.health > 0 && bot.health < 0.05 ? 0.1 : Math.round(bot.health * 10) / 10)
    : '?'
  const food = bot?.food !== undefined ? Math.round(bot.food * 10) / 10 : '?'
  const freeSlots = emptySlotCountOf(bot)
  const kit = summarizeGearKit(bot)
  const counts = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
  const logs = LOG_ITEMS.reduce((s, n) => s + (counts[n] || 0), 0)
  const cookedFood = Object.entries(counts)
    .filter(([k]) => READY_FOOD_RE.test(k))
    .reduce((s, [, v]) => s + v, 0)

  const keyInv = {
    torch: counts.torch || 0,
    logs,
    coal: counts.coal || 0,
    raw_iron: counts.raw_iron || 0,
    iron_ingot: counts.iron_ingot || 0,
    diamond: counts.diamond || 0,
    cobble: counts.cobblestone || 0,
    food: cookedFood
  }
  const invStr = Object.entries(keyInv).map(([k, v]) => `${k}:${v}`).join(',')
  const st = `ok:${stats.ok || 0},fail:${stats.fail || 0},skip:${stats.skip || 0},deaths:${stats.deaths || 0},stucks:${stats.stucks || 0}`

  const extras = []
  if (pos) {
    const cx = Math.floor(pos.x) >> 4
    const cz = Math.floor(pos.z) >> 4
    const loadedCols = bot?.world?.async?.columns ? Object.keys(bot.world.async.columns).length : '?'
    const pendingCols = bot?._bedrock?.world?.pendingColumns?.size ?? 0
    extras.push(`chunk=(${cx},${cz}) cols=${loadedCols}/${pendingCols} jumpQ=${bot?.jumpQueued ? 1 : 0}`)
  }
  if (health) {
    const physGap = health.physicsTicks > 0 && health.lastPhysicsTickAt > 0
      ? `${Math.max(0, now - health.lastPhysicsTickAt)}ms`
      : 'n/a'
    extras.push(`physGap=${physGap} health={chunkRec:${health.chunkRecoveries || 0},nearBot:${health.nearBotSaves || 0},physStalls:${health.physicsStalls || 0},maxGap:${health.maxPhysicsGapMs || 0}ms,jumpAlerts:${health.stuckJumpAlerts || 0},noPath:${health.noPaths || 0},unsticks:${health.unsticks || 0},declutters:${health.declutters || 0}}`)
  }
  if (batterySummary) extras.push(`battery=${batterySummary}`)

  const tail = extras.length ? ` ${extras.join(' ')}` : ''
  return `[soak] uptime=${uptimeMin}m pos=${coords} anchorDist=${anchorDist} sky=${sky} dark=${dark} hp=${hp} food=${food} freeSlots=${freeSlots} kit=[${kit.text}] mode=${mode} task="${activeTask || 'none'}" stats={${st}} inv={${invStr}}${tail}`
}

function isMatureCropBlock (block) {
  if (!block || !CROP_BLOCKS.includes(block.name)) return false
  const props = block.getProperties?.()
  if (props && typeof props.growth === 'number') return props.growth >= 7
  return Number(block.metadata) >= 7
}

/**
 * Unattended soak-test controller enabled only when IDLE_TEST_MODE=true.
 */
class SoakTestController {
  constructor ({ brain, nextSurvivalStep, radius = 48, logIntervalMs = 60000, batteryMode = false, log = console.log } = {}) {
    this.brain = brain
    this.nextSurvivalStep = nextSurvivalStep
    this.radius = Math.max(16, Number(radius) || 48)
    this.logIntervalMs = Math.max(10000, Number(logIntervalMs) || 60000)
    this.batteryMode = Boolean(batteryMode)
    this.log = log
    this.startedAt = Date.now()
    this.anchor = null
    this._cursor = 0
    this._patrolStep = 0
    this._stripStep = 0
    this._diamondMilestoneLogged = false
    this._batteryIndex = 0
    this._batteryCompleted = false
    this.batteryResults = new Map()
    this._cooldowns = new Map()
    this._timer = null
    this._lastTelemetryAt = 0
    this._lastTetherAt = 0
    this.stats = {
      ok: 0,
      fail: 0,
      skip: 0,
      deaths: 0,
      stucks: 0,
      byStep: {}
    }
  }

  captureAnchor (bot = this.brain?.agent?.bot) {
    if (this.anchor) return this.anchor
    const p = bot?.entity?.position
    if (!p) return null
    this.anchor = { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) }
    this.log(`[soak] Anchor locked at (${this.anchor.x}, ${this.anchor.y}, ${this.anchor.z}) (radius=${this.radius}m)`)
    return this.anchor
  }

  setAnchor (pos, reason = 'command') {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return null
    this.anchor = { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) }
    this.log(`[soak] Re-anchored to (${this.anchor.x}, ${this.anchor.y}, ${this.anchor.z}) (${reason})`)
    return this.anchor
  }

  formatBatterySummary () {
    if (!this.batteryMode) return ''
    let pass = 0
    let fail = 0
    let skip = 0
    for (const r of this.batteryResults.values()) {
      if (r.status === 'pass') pass++
      else if (r.status === 'fail') fail++
      else skip++
    }
    return `${this.batteryResults.size}/${BATTERY_TESTS.length}(pass:${pass},fail:${fail},skip:${skip})`
  }

  logBatteryScorecard (reason = 'complete') {
    const summary = this.formatBatterySummary()
    this.log(`=== [battery] SCORECARD (${reason}) ${summary} ===`)
    for (const name of BATTERY_TESTS) {
      const r = this.batteryResults.get(name)
      if (!r) {
        this.log(`  [PENDING] ${name}`)
      } else {
        this.log(`  [${r.status.toUpperCase().padEnd(4)}] ${name} (${r.ms}ms) -> ${r.detail}`)
      }
    }
    if (this.brain?.health) {
      this.log(`  [HEALTH] ${JSON.stringify(this.brain.health)}`)
    }
    this.log('==============================================')
  }

  start () {
    this.startedAt = Date.now()
    this.captureAnchor()
    this.log(`[soak] Temporary soak-test mode ACTIVE (radius=${this.radius}m, telemetry every ${Math.round(this.logIntervalMs / 1000)}s${this.batteryMode ? ', BATTERY=ON' : ''})`)
    if (this.batteryMode) {
      this.log(`[battery] Armed ${BATTERY_TESTS.length}-test autonomous verification battery: ${BATTERY_TESTS.join(', ')}`)
    }
    this.emitTelemetry()
    if (this._timer) clearInterval(this._timer)
    const tickMs = Math.min(this.logIntervalMs, 15000)
    this._timer = setInterval(() => this.tick(), tickMs)
    this._timer.unref?.()
  }

  stop () {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
    this.emitTelemetry(Date.now(), true)
    if (this.batteryMode && this.batteryResults.size > 0 && !this._batteryCompleted) {
      this.logBatteryScorecard('shutdown')
    }
    this.log(`[soak] Summary: ${JSON.stringify(this.stats)}`)
  }

  emitTelemetry (now = Date.now(), force = false) {
    if (!force && now - this._lastTelemetryAt < this.logIntervalMs) return null
    this._lastTelemetryAt = now
    const bot = this.brain?.agent?.bot
    if (!bot?.entity) return null
    const line = formatSoakTelemetry({
      bot,
      anchor: this.anchor,
      startedAt: this.startedAt,
      mode: this.brain?.mode || 'idle',
      activeTask: this.brain?.activeTaskLabel || null,
      stats: this.stats,
      health: this.brain?.health || null,
      batterySummary: this.formatBatterySummary(),
      now
    })
    this.log(line)
    return line
  }

  onRespawn (bot = this.brain?.agent?.bot) {
    if (!this.anchor || !bot?.entity?.position) return null
    if (distXZ(bot.entity.position, this.anchor) > Math.max(128, this.radius * 2.5)) {
      return this.setAnchor(bot.entity.position, 'respawn')
    }
    return this.anchor
  }

  tick (now = Date.now()) {
    const bot = this.brain?.agent?.bot
    if (!bot?.entity || bot.health <= 0) return
    this.captureAnchor(bot)

    if (this.brain?.mode === 'idle' &&
      this.brain?.activeIdleStep !== 'soak_return_anchor' &&
      this.brain?.activeIdleStep !== 'strip_mine' &&
      !String(this.brain?.activeIdleStep || '').startsWith('battery:') &&
      !this.brain?.agent?._recovering &&
      this.anchor &&
      now - this._lastTetherAt > 30000) {
      const dist = distXZ(bot.entity.position, this.anchor)
      const isRangingForSupplies = this.brain?.activeIdleStep === 'gather_blocks' || this.brain?.activeIdleStep === 'get_food'
      const maxDrift = isRangingForSupplies ? Math.max(128, this.radius * 2.2) : (this.radius + 16)
      if (dist > maxDrift) {
        this._lastTetherAt = now
        this.log(`[soak] Drifted ${Math.round(dist)}m from anchor (${this.anchor.x}, ${this.anchor.z}); returning`)
        this.brain.abortCurrentTask?.('soak anchor tether')
        return
      }
    }

    this.emitTelemetry(now)
  }

  recordDeath () {
    this.stats.deaths++
  }

  recordStuck () {
    this.stats.stucks++
  }

  recordStepOutcome (stepKey, { ok = true, skipped = false, ms = 0, summary = '', error = '' } = {}, now = Date.now()) {
    if (!stepKey) return
    const entry = this.stats.byStep[stepKey] || { ok: 0, fail: 0, skip: 0 }
    if (skipped) {
      this.stats.skip++
      entry.skip++
      this._cooldowns.set(stepKey, now + 300000)
      this.log(`[soak] step=${stepKey} skipped (${ms}ms) -> ${summary || 'unavailable'}`)
    } else if (ok) {
      this.stats.ok++
      entry.ok++
      const okCooldown = stepKey === 'diamond_pickaxe_goal'
        ? 10000
        : stepKey === 'strip_mine_ore'
          ? 480000
          : stepKey === 'storage_check'
            ? 360000
            : stepKey === 'unload_storage'
              ? 240000
              : 180000
      this._cooldowns.set(stepKey, now + okCooldown)
      this.log(`[soak] step=${stepKey} ok (${ms}ms)${summary ? ` -> ${summary}` : ''}`)
    } else {
      this.stats.fail++
      entry.fail++
      this._cooldowns.set(stepKey, now + (stepKey === 'diamond_pickaxe_goal' ? 45000 : 300000))
      this.log(`[soak] step=${stepKey} fail (${ms}ms) -> ${error || 'failed'}`)
    }
    this.stats.byStep[stepKey] = entry
  }

  _noteSkip (stepKey, reason, cooldownMs = 300000, now = Date.now()) {
    this.stats.skip++
    const entry = this.stats.byStep[stepKey] || { ok: 0, fail: 0, skip: 0 }
    entry.skip++
    this.stats.byStep[stepKey] = entry
    this._cooldowns.set(stepKey, now + cooldownMs)
    this.log(`[soak] skip ${stepKey} (${reason})`)
  }

  _hasNearbyCropOrFarmland (bot) {
    if (typeof bot?.findBlocks !== 'function') return false
    const blockIds = CROP_BLOCKS.map(n => bot.registry?.blocksByName?.[n]?.id).filter(Boolean)
    if (blockIds.length) {
      const crops = bot.findBlocks({ matching: blockIds, maxDistance: 24, count: 24 })
      if (crops.some((p) => {
        const b = bot.blockAt?.(p)
        return b && isMatureCropBlock(b)
      })) return true
    }
    const counts = inventory.counts(bot)
    const hasSeeds = SEED_ITEMS.some(s => (counts[s] || 0) > 0)
    const farmId = bot.registry?.blocksByName?.farmland?.id
    if (hasSeeds && farmId) {
      const empties = bot.findBlocks({ matching: farmId, maxDistance: 24, count: 24 })
      if (empties.some((p) => bot.blockAt?.(p.offset(0, 1, 0))?.name === 'air')) return true
    }
    return false
  }

  _hasNearbyTendableAnimal (bot) {
    const pos = bot?.entity?.position
    if (!pos) return false
    const counts = inventory.counts(bot)
    const hasShears = (counts.shears || 0) > 0
    const hasBucket = (counts.bucket || 0) > 0

    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === bot.entity || !e.position) continue
      if (e.health !== undefined && e.health <= 0) continue
      if (classifyPhobia(e) || !FARM_ANIMALS.has(e.name)) continue
      if (e.position.distanceTo(pos) > 24) continue
      const speciesFoods = BREED_FOODS[e.name] || []
      if (speciesFoods.some(f => (counts[f] || 0) > 0)) return true
      if (hasShears && (e.name === 'sheep' || e.name === 'mooshroom')) return true
      if (hasBucket && (e.name === 'cow' || e.name === 'mooshroom' || e.name === 'goat')) return true
    }
    return false
  }

  _pickOpenWalkTarget (bot, anchor, targetDist = 42) {
    const pos = bot.entity.position
    const dirs = [
      [1, 0], [0.707, 0.707], [0, 1], [-0.707, 0.707],
      [-1, 0], [-0.707, -0.707], [0, -1], [0.707, -0.707]
    ]
    let best = { x: Math.round(anchor.x + targetDist), y: anchor.y, z: Math.round(anchor.z), score: -999 }
    for (const [dx, dz] of dirs) {
      let score = 0
      for (const step of [3, 8, 16]) {
        const sx = Math.floor(pos.x + dx * step)
        const sz = Math.floor(pos.z + dz * step)
        const feet = bot.blockAt?.(new Vec3(sx, Math.floor(pos.y), sz))
        const below = bot.blockAt?.(new Vec3(sx, Math.floor(pos.y) - 1, sz))
        if (!feet || !below) { score -= 1; continue }
        const nm = `${feet.name} ${below.name}`
        if (/lava|fire|magma|cactus/.test(nm)) score -= 50
        else if (/water/.test(nm)) score -= 12
        else if (feet.boundingBox === 'empty' && below.boundingBox === 'block') score += 6
        else score += 1
      }
      if (score > best.score) {
        best = {
          x: Math.round(anchor.x + dx * targetDist),
          y: anchor.y,
          z: Math.round(anchor.z + dz * targetDist),
          score
        }
      }
    }
    return best
  }

  async _runBatteryTest (testName, bot, signal) {
    const t0 = Date.now()
    const h0 = { ...(this.brain?.health || {}) }
    const anchor = this.captureAnchor(bot) || {
      x: Math.round(bot.entity.position.x),
      y: Math.round(bot.entity.position.y),
      z: Math.round(bot.entity.position.z)
    }
    const delta = (k) => (this.brain?.health?.[k] || 0) - (h0[k] || 0)
    const record = (status, detail, extra = {}) => {
      const ms = Date.now() - t0
      this.batteryResults.set(testName, { status, ms, detail })
      this.log(`[battery] ${status.toUpperCase()} ${testName} (${ms}ms) -> ${detail}`)
      if (this._batteryIndex >= BATTERY_TESTS.length && !this._batteryCompleted) {
        this._batteryCompleted = true
        this.logBatteryScorecard('complete')
      }
      return {
        ok: status !== 'fail',
        skipped: status === 'skip',
        note: detail,
        ...extra
      }
    }

    this.log(`[battery] START ${testName} at=(${Math.round(bot.entity.position.x)},${Math.round(bot.entity.position.y)},${Math.round(bot.entity.position.z)}) freeSlots=${emptySlotCountOf(bot)}`)
    try {
      if (testName === 'locator_persistence') {
        const memLocs = this.brain?.memory?.getAllPlayerLocations?.() || {}
        const liveEntries = this.brain?.locator?.locations ? [...this.brain.locator.locations.values()] : []
        const liveSummary = liveEntries.map((e) => `${e.username}@(${Math.round(e.x)},${Math.round(e.y)},${Math.round(e.z)}):${e.source}`).join(', ') || 'none'
        const memKeys = Object.keys(memLocs)
        const prefixCheck = memKeys.length > 0
          ? Boolean(this.brain?.locator?.getLocation?.(memKeys[0].slice(0, Math.min(4, memKeys[0].length)) + 's'))
          : true
        const detail = `live=[${liveSummary}] savedCount=${memKeys.length} prefixMatch=${prefixCheck}`
        return record(prefixCheck ? 'pass' : 'fail', detail)
      }

      if (testName === 'stop_and_stillness') {
        const p0 = bot.entity.position.clone()
        const ticks0 = this.brain?.health?.physicsTicks || 0
        try {
          bot.setControlState?.('jump', true)
          bot.setControlState?.('jump', false)
          bot.clearControlStates?.()
        } catch {}
        const jqImmediate = Boolean(bot.jumpQueued)
        let cjImmediate = false
        try { cjImmediate = Boolean(bot.getControlState?.('jump')) } catch {}
        await sleepMs(1200, signal)
        const p1 = bot.entity.position.clone()
        const ticks1 = this.brain?.health?.physicsTicks || 0
        const dy = Math.abs(p1.y - p0.y)
        const dxz = distXZ(p0, p1)
        const jqEnd = Boolean(bot.jumpQueued)
        let cjEnd = false
        try { cjEnd = Boolean(bot.getControlState?.('jump')) } catch {}
        const pass = !jqImmediate && !cjImmediate && !jqEnd && !cjEnd && dy < 0.35 && dxz < 0.45
        const detail = `jumpQ=${jqImmediate}->${jqEnd} ctrlJump=${cjImmediate}->${cjEnd} dy=${dy.toFixed(2)}m dxz=${dxz.toFixed(2)}m physTicks=+${ticks1 - ticks0}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      if (testName === 'scout_sitrep_and_craft') {
        const mem = this.brain?.memory
        const scan = scanArea(this.brain.agent, { kind: 'summary', radius: 48, memory: mem })
        const sitrep = buildSitrep(this.brain.agent, { activeTask: 'battery scout', memory: mem })
        const craft = whatCanICraft(this.brain.agent, { item: 'torch', count: 4, includeStorage: true, memory: mem })
        const stalls = delta('physicsStalls')
        const sitrepText = typeof sitrep === 'string' ? sitrep : (sitrep?.reply || '')
        const pass = Boolean(scan?.ok && sitrep?.ok && sitrepText.length > 0 && craft?.ok) && stalls === 0
        const detail = `biome=${scan?.currentBiome || sitrep?.biome || '?'} creatures=${scan?.totalCreatures ?? sitrep?.creatures ?? 0} sitrepLen=${sitrepText.length} canCraftTorch=${Boolean(craft?.canCraft)} stalls=${stalls}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      if (testName === 'landmark_save_go_cleanup') {
        const testNameKey = '_battery_camp'
        const wpTarget = this._pickOpenWalkTarget(bot, anchor, 18)
        let saved = null
        let wentOk = false
        let goErr = ''
        let distTarget = 999
        try {
          const saveRes = await this.brain.executeTool('manage_landmarks', {
            action: 'save',
            name: testNameKey,
            kind: 'landmark',
            x: wpTarget.x,
            y: wpTarget.y,
            z: wpTarget.z
          }, { signal })
          saved = this.brain?.memory?.getLandmark?.(testNameKey, { dimension: bot.game?.dimension || 'overworld' })
          if (saveRes?.ok && saved) {
            const goRes = await this.brain.executeTool('manage_landmarks', {
              action: 'go',
              name: testNameKey
            }, { signal }).catch((err) => {
              if (signal?.aborted) throw err
              goErr = err.message
              return { ok: false }
            })
            wentOk = Boolean(goRes?.ok)
            distTarget = bot.entity?.position ? distXZ(bot.entity.position, wpTarget) : 999
          }
        } finally {
          await this.brain.executeTool('manage_landmarks', { action: 'remove', name: testNameKey }, { signal }).catch(() => {
            this.brain?.memory?.removeLandmark?.(testNameKey)
          })
          await walkToPosition(this.brain.agent, anchor, { range: 5, goal: 'xz', timeout: 30000, signal, allowDigFallback: false }).catch(() => {})
        }
        const pass = Boolean(saved && wentOk) && distTarget <= 12 && delta('physicsStalls') === 0
        const detail = `saved=${Boolean(saved)} wentOk=${wentOk} distTarget=${distTarget.toFixed(1)}m removedAfter=${!this.brain?.memory?.getLandmark?.(testNameKey)}${goErr ? ` err="${goErr.slice(0, 50)}"` : ''}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      if (testName === 'door_and_protected_transit') {
        const poplarRecognized = navigate.isDoorName('poplar_door') && navigate.isDoorName('oak_door') && !navigate.isDoorName('iron_door')
        let moves = null
        try {
          if (bot.registry?.blocksByName?.water && bot.registry?.blocksByName?.lava) {
            moves = navigate.movements(bot)
          }
        } catch {}
        const blocksByName = bot.registry?.blocksByName || {}
        const doorEntries = Object.values(blocksByName).filter((b) => b && navigate.isDoorName(b.name))
        const allOpenable = !doorEntries.length || !moves?.openable || doorEntries.every((b) => moves.openable.has(b.id))
        const inProtectedZone = Boolean(world.isProtected(bot, bot.entity.position.floored()))
        let nearbyDoorCount = 0
        if (doorEntries.length && typeof bot.findBlocks === 'function') {
          nearbyDoorCount = bot.findBlocks({ matching: doorEntries.map((d) => d.id), maxDistance: 12, count: 16 }).length
        }
        const pass = poplarRecognized && allOpenable
        const detail = `poplarDoor=${poplarRecognized} regDoors=${doorEntries.length} openableOk=${allOpenable} nearbyDoors=${nearbyDoorCount} inProtectedZone=${inProtectedZone}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      if (testName === 'delivery_chest_and_stack_math') {
        const qGranite = parseItemQuantity('4 stacks of granite', 'granite', bot)?.count
        const qHalf = parseItemQuantity('half a stack of torches', 'torch', bot)?.count
        const qPearl = parseItemQuantity('2 stacks of ender_pearl', 'ender_pearl', bot)?.count
        const normLog = normalizeDeliveryItemName(bot, 'logs')
        const stratGranite = inferGatherStrategy(bot, 'granite')?.mode
        const mathOk = qGranite === 256 && qHalf === 32 && qPearl === 32 && normLog === 'log' && stratGranite === 'mine_blocks'

        let liveNote = 'mathOnly'
        let chestOk = true
        const nearbyChests = discoverStorageContainers(bot, { radius: 12 })
        if (nearbyChests.length > 0 && typeof bot.openContainer === 'function') {
          const safeStack = (bot.inventory?.items?.() || []).find((it) => it && it.count >= 2 && (it.name === 'cobblestone' || it.name === 'dirt' || (isLogItemName(it.name) && !/^stripped_/.test(it.name))))
          if (safeStack) {
            const target = resolveDeliveryChest(bot, { memory: this.brain.memory, radius: 12 })
            if (target?.ok && target.pos) {
              const dep = await depositItemToChest(this.brain.agent, target.pos, safeStack.name, 2, { signal }).catch((e) => ({ ok: false, error: e.message }))
              chestOk = Boolean(dep?.ok && dep.moved === 2)
              liveNote = `deposit2_${safeStack.name}=${dep?.moved ?? 0}@(${target.pos.x},${target.pos.y},${target.pos.z})`
            } else {
              liveNote = 'noResolvedChest'
            }
          } else {
            liveNote = `chests=${nearbyChests.length}_no2SafeItem`
          }
        } else {
          liveNote = 'noChestWithin12m'
        }
        const pass = mathOk && chestOk
        const detail = `math=${mathOk} (4st=${qGranite},half=${qHalf},pearl=${qPearl},logs=${normLog},strat=${stratGranite}) live=${liveNote}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      if (testName === 'chunk_border_walk_out') {
        let openSkyStart = true
        try { openSkyStart = underOpenSkyIgnoringTrees(bot) } catch {}
        if (!openSkyStart) {
          await this.brain.executeTool('surface', {}, { signal }).catch((err) => {
            if (signal?.aborted) throw err
          })
          if (bot.entity?.position) this.setAnchor(bot.entity.position, 'battery-surface')
        }
        const activeAnchor = this.anchor || anchor
        const startPos = bot.entity.position.clone()
        const cx0 = Math.floor(startPos.x) >> 4
        const cz0 = Math.floor(startPos.z) >> 4
        const walkDist = Math.min(44, Math.max(34, this.radius - 6))
        const target = this._pickOpenWalkTarget(bot, activeAnchor, walkDist)
        let walkErr = ''
        try {
          await walkToPosition(this.brain.agent, target, {
            range: 4,
            goal: 'xz',
            timeout: 75000,
            signal,
            allowDigFallback: false
          })
        } catch (err) {
          if (signal?.aborted) throw err
          walkErr = err.message
          if (!dig.nearStructure(bot)) {
            await walkToPosition(this.brain.agent, target, {
              range: 5,
              goal: 'xz',
              timeout: 45000,
              signal,
              allowDigFallback: true
            }).catch((e2) => { walkErr = e2.message })
          }
        } finally {
          try { bot.clearControlStates?.() } catch {}
        }
        const endPos = bot.entity.position.clone()
        const cx1 = Math.floor(endPos.x) >> 4
        const cz1 = Math.floor(endPos.z) >> 4
        const moved = distXZ(startPos, endPos)
        const chunksCrossed = Math.abs(cx1 - cx0) + Math.abs(cz1 - cz0)
        const stalls = delta('physicsStalls')
        const recov = delta('chunkRecoveries')
        const nearSaves = delta('nearBotSaves')
        const noPaths = delta('noPaths')
        const unsticks = delta('unsticks')
        const jq = Boolean(bot.jumpQueued)
        const pass = moved >= 22 && chunksCrossed >= 2 && stalls === 0 && !jq
        const detail = `moved=${moved.toFixed(1)}m chunks=(${cx0},${cz0})->(${cx1},${cz1})[+${chunksCrossed}] chunkRec=${recov} nearBot=${nearSaves} stalls=${stalls} noPath=${noPaths} unsticks=${unsticks} jumpQ=${jq}${walkErr ? ` note="${walkErr.slice(0, 60)}"` : ''}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      if (testName === 'chunk_border_walk_back') {
        const startPos = bot.entity.position.clone()
        let walkErr = ''
        try {
          await walkToPosition(this.brain.agent, anchor, {
            range: 4,
            goal: 'xz',
            timeout: 75000,
            signal,
            allowDigFallback: !dig.nearStructure(bot)
          })
        } catch (err) {
          if (signal?.aborted) throw err
          walkErr = err.message
        } finally {
          try { bot.clearControlStates?.() } catch {}
        }
        const arrivedPos = bot.entity.position.clone()
        await sleepMs(1000, signal)
        const settledPos = bot.entity.position.clone()
        const distAnchor = distXZ(settledPos, anchor)
        const dySettle = Math.abs(settledPos.y - arrivedPos.y)
        const stalls = delta('physicsStalls')
        const recov = delta('chunkRecoveries')
        const jq = Boolean(bot.jumpQueued)
        const pass = distAnchor <= 10 && stalls === 0 && !jq && dySettle < 0.35
        const detail = `walked=${distXZ(startPos, settledPos).toFixed(1)}m distFromAnchor=${distAnchor.toFixed(1)}m settleDy=${dySettle.toFixed(2)}m chunkRec=${recov} stalls=${stalls} jumpQ=${jq}${walkErr ? ` err="${walkErr.slice(0, 60)}"` : ''}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      if (testName === 'inventory_declutter') {
        const before = emptySlotCountOf(bot)
        const aim = typeof inventory.findDumpDirection === 'function' ? inventory.findDumpDirection(bot) : null
        this.brain._suppressToolBreakUntil = Date.now() + 5000
        let tidyRes
        try {
          tidyRes = await tidyInventory(this.brain.agent, { minFree: 8, signal })
        } finally {
          this.brain._suppressToolBreakUntil = Date.now() + 3000
        }
        const after = tidyRes?.after ?? emptySlotCountOf(bot)
        const aimStr = aim ? `${aim.kind}(clear=${aim.clear},pitch=${aim.pitch.toFixed(2)})` : 'none'
        const tossedStr = JSON.stringify(tidyRes?.tossed || {})
        const equippedStr = JSON.stringify(tidyRes?.equipped || [])
        const elapsed = Date.now() - t0
        const pass = tidyRes?.ok !== false && elapsed < 25000
        const detail = `freeSlots=${before}->${after} aim=${aimStr} equipped=${equippedStr} tossed=${tossedStr}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      if (testName === 'gather_wood_tree') {
        let openSky = true
        try { openSky = underOpenSkyIgnoringTrees(bot) } catch {}
        if (!openSky) return record('skip', 'underground (not under open sky)')
        const countLogs = () => {
          const c = inventory.counts(bot)
          return Object.entries(c).reduce((s, [n, cnt]) => s + ((isLogItemName(n) && !/^stripped_/.test(n)) ? cnt : 0), 0)
        }
        const logsBefore = countLogs()
        let gatherErr = ''
        try {
          await this.brain.executeTool('gather_blocks', { item: 'log', count: 6 }, { signal })
        } catch (err) {
          if (signal?.aborted) throw err
          gatherErr = err.message
        }
        const logsAfter = countLogs()
        const gained = logsAfter - logsBefore
        const detail = `logs=${logsBefore}->${logsAfter}(+${gained}) noPath=${delta('noPaths')} unsticks=${delta('unsticks')}${gatherErr ? ` err="${gatherErr.slice(0, 60)}"` : ''}`
        return record(gained >= 1 ? 'pass' : 'fail', detail)
      }

      if (testName === 'storage_audit_and_unload') {
        const memory = this.brain.memory
        let found = discoverStorageContainers(bot, { radius: 16 })
        const roomCenter = memory?.getStorage?.()?.roomCenter
        if (!found.length && roomCenter && distXZ(bot.entity.position, roomCenter) <= 64) {
          await walkToPosition(this.brain.agent, roomCenter, {
            range: 3,
            timeout: 35000,
            signal,
            allowDigFallback: !dig.nearStructure(bot)
          }).catch(() => {})
          found = discoverStorageContainers(bot, { radius: 16 })
        }
        if (!found.length) return record('skip', 'no storage chests within 64m')
        const scanRes = await scanStorageRoom(this.brain.agent, { memory, radius: 14, signal })
        this.brain._suppressToolBreakUntil = Date.now() + 5000
        let unloadRes
        try {
          unloadRes = await unloadToStorageRoom(this.brain.agent, { memory, radius: 14, signal })
        } finally {
          this.brain._suppressToolBreakUntil = Date.now() + 3000
        }
        const kitAfter = summarizeGearKit(bot)
        const detail = `chests=${scanRes?.chestsScanned ?? found.length} moved=${unloadRes?.moved ?? 0} chestsUsed=${unloadRes?.chestsUsed ?? 0} kitAfter=[${kitAfter.text}]`
        return record(scanRes?.ok !== false && unloadRes?.ok !== false ? 'pass' : 'fail', detail)
      }

      if (testName === 'light_and_craft_check') {
        const counts = inventory.counts(bot)
        const notes = []
        let dark = false
        try { dark = isVeryDark(bot, { includeNightSurface: true }) } catch {}
        if (dark && (counts.torch || 0) > 0) {
          const lit = await this.brain.executeTool('place_torches', { count: 3, spacing: 7, radius: 12 }, { signal }).catch((e) => ({ ok: false, error: e.message }))
          notes.push(`torches=${lit?.placed ?? (lit?.ok ? 'ok' : lit?.error)}`)
        } else {
          notes.push(`dark=${dark}`)
        }
        const totalLogs = LOG_ITEMS.reduce((s, n) => s + (counts[n] || 0), 0)
        if ((counts.raw_iron || 0) >= 4 && ((counts.coal || 0) + (counts.charcoal || 0)) >= 1) {
          const sm = await this.brain.executeTool('smelt_item', { item: 'iron_ingot', count: Math.min(4, counts.raw_iron) }, { signal }).catch((e) => ({ ok: false, error: e.message }))
          notes.push(`smelt=${sm?.ok !== false ? 'ok' : sm?.error}`)
        } else if ((counts.torch || 0) < 16 && ((counts.coal || 0) + (counts.charcoal || 0)) >= 1 && (totalLogs >= 1 || (counts.stick || 0) >= 2)) {
          const cr = await this.brain.executeTool('obtain_item', { item: 'torch', count: 8 }, { signal }).catch((e) => ({ ok: false, error: e.message }))
          notes.push(`craftTorch=${cr?.ok !== false ? 'ok' : cr?.error}`)
        } else {
          notes.push(`kit=[${summarizeGearKit(bot).text}] torch=${counts.torch || 0}`)
        }
        return record('pass', notes.join(' '))
      }

      if (testName === 'strip_mine_and_pick_guard') {
        const counts0 = inventory.counts(bot)
        const kit0 = summarizeGearKit(bot)
        if (!['netherite', 'diamond', 'iron', 'copper', 'stone'].includes(kit0.pick)) {
          return record('skip', `pick=${kit0.pick} (need stone+ pickaxe)`)
        }
        if (typeof bot.blockAt === 'function' && dig.nearStructure(bot)) {
          const clearSpot = this._pickOpenWalkTarget(bot, bot.entity.position, 22)
          await walkToPosition(this.brain.agent, clearSpot, {
            range: 4,
            goal: 'xz',
            timeout: 30000,
            signal,
            allowDigFallback: false
          }).catch(() => {})
          if (dig.nearStructure(bot)) {
            return record('skip', 'still near player structure after stepping clear')
          }
        }
        const y0 = Math.round(bot.entity.position.y)
        const free0 = emptySlotCountOf(bot)
        const hadIronPick = (counts0.iron_pickaxe || 0) > 0
        const targetOre = hadIronPick ? 'iron' : 'coal'
        let res = null
        let mineErr = ''
        try {
          res = await this.brain.executeTool('strip_mine', { ore: targetOre, count: 2, maxLength: 14, direction: 'forward' }, { signal })
        } catch (err) {
          if (signal?.aborted) throw err
          mineErr = err.message
        }
        const counts1 = inventory.counts(bot)
        const y1 = Math.round(bot.entity.position.y)
        const free1 = emptySlotCountOf(bot)
        const ironPickStillPresent = !hadIronPick || (counts1.iron_pickaxe || 0) > 0
        const pass = res?.ok !== false && !mineErr && (res?.dug > 0 || res?.oresMined > 0 || y1 < y0 - 2)
        const detail = `ore=${targetOre} y=${y0}->${y1} dug=${res?.dug ?? 0} ores=${res?.oresMined ?? 0} gained=${res?.gained ?? 0} ironPickIntact=${ironPickStillPresent} stonePicks=${counts1.stone_pickaxe || 0} freeSlots=${free0}->${free1} declutters=+${delta('declutters')}${mineErr ? ` err="${mineErr.slice(0, 60)}"` : ''}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      if (testName === 'surface_and_return') {
        const y0 = Math.round(bot.entity.position.y)
        let openSkyBefore = true
        try { openSkyBefore = underOpenSkyIgnoringTrees(bot) } catch {}
        let surfErr = ''
        if (!openSkyBefore || y0 < anchor.y - 5) {
          try {
            await this.brain.executeTool('surface', {}, { signal })
          } catch (err) {
            if (signal?.aborted) throw err
            surfErr = err.message
          }
        }
        const ySurf = Math.round(bot.entity.position.y)
        await walkToPosition(this.brain.agent, anchor, {
          range: 6,
          goal: 'xz',
          timeout: 60000,
          signal,
          allowDigFallback: !dig.nearStructure(bot)
        }).catch((err) => {
          if (!signal?.aborted) surfErr = surfErr || err.message
        })
        let openSkyAfter = true
        try { openSkyAfter = underOpenSkyIgnoringTrees(bot) } catch {}
        const distAnchor = distXZ(bot.entity.position, anchor)
        const pass = openSkyAfter && distAnchor <= 14 && !bot.jumpQueued
        const detail = `y=${y0}->${ySurf}->${Math.round(bot.entity.position.y)} openSky=${openSkyBefore}->${openSkyAfter} distAnchor=${distAnchor.toFixed(1)}m noPath=+${delta('noPaths')} unsticks=+${delta('unsticks')}${surfErr ? ` err="${surfErr.slice(0, 60)}"` : ''}`
        return record(pass ? 'pass' : 'fail', detail)
      }

      return record('skip', 'unknown battery test')
    } catch (err) {
      if (signal?.aborted || /aborted|preempted/i.test(err.message)) {
        this._batteryIndex = Math.max(0, this._batteryIndex - 1)
        throw err
      }
      return record('fail', `exception: ${err.message}`)
    }
  }

  pickNextStep (bot, survivalOpts = {}, now = Date.now()) {
    if (!bot?.entity) return null
    const anchor = this.captureAnchor(bot)
    const pos = bot.entity.position

    if (this.batteryMode && !this._batteryCompleted) {
      if (this._batteryIndex < BATTERY_TESTS.length) {
        const testName = BATTERY_TESTS[this._batteryIndex++]
        return {
          soakKey: `battery:${testName}`,
          name: `battery:${testName}`,
          args: {},
          run: async (signal) => this._runBatteryTest(testName, bot, signal)
        }
      }
      this._batteryCompleted = true
      this.logBatteryScorecard('complete')
    }

    if (anchor && distXZ(pos, anchor) > this.radius) {
      const kit = summarizeGearKit(bot)
      if (distXZ(pos, anchor) > Math.max(128, this.radius * 2.5) && kit.pick === 'none' && kit.sword === 'none') {
        this.setAnchor(pos, 'far-respawn')
      } else {
        return {
          soakKey: 'return_anchor',
          name: 'soak_return_anchor',
          args: { x: anchor.x, y: anchor.y, z: anchor.z, goal: 'xz' },
          run: async (signal) => walkToPosition(
            this.brain.agent,
            { x: anchor.x, y: anchor.y, z: anchor.z },
            { range: 6, goal: 'xz', timeout: 60000, signal, allowDigFallback: !dig.nearStructure(bot) }
          )
        }
      }
    }

    if (typeof this.nextSurvivalStep === 'function') {
      const base = this.nextSurvivalStep(bot, survivalOpts)
      if (base && !(base.name === 'mine_blocks' && base.args?.item === 'raw_iron')) {
        return { soakKey: `survival:${base.name}`, ...base }
      }
    }

    const counts = inventory.counts(bot)
    const totalLogs = LOG_ITEMS.reduce((s, n) => s + (counts[n] || 0), 0)
    const freeSlots = emptySlotCountOf(bot)
    const currentPick = highestTier(counts, 'pickaxe')
    if (!this._diamondMilestoneLogged && (currentPick === 'diamond' || currentPick === 'netherite')) {
      this._diamondMilestoneLogged = true
      this.log(`[soak] MILESTONE ACHIEVED: ${currentPick}_pickaxe obtained!`)
    }
    if (currentPick !== 'diamond' && currentPick !== 'netherite' && (counts.diamond || 0) >= 3) {
      const hasSticksOrWood = totalLogs >= 1 || (counts.stick || 0) >= 2 || (counts.oak_planks || 0) >= 2
      return hasSticksOrWood
        ? { soakKey: 'diamond_pickaxe_goal', name: 'obtain_item', args: { item: 'diamond_pickaxe', count: 1 } }
        : { soakKey: 'diamond_pickaxe_goal', name: 'gather_blocks', args: { item: 'log', count: 4 } }
    }
    let openSky = true
    if (typeof bot.blockAt === 'function') {
      try { openSky = underOpenSkyIgnoringTrees(bot) } catch {}
    }

    for (let offset = 0; offset < SOAK_DIRECTIVES.length; offset++) {
      const idx = (this._cursor + offset) % SOAK_DIRECTIVES.length
      const dir = SOAK_DIRECTIVES[idx]
      if (now < (this._cooldowns.get(dir) || 0)) continue

      if (dir === 'gather_wood') {
        const unarmoredAtNight = isNight(bot) && summarizeGearKit(bot).chest === 'none' && summarizeGearKit(bot).sword === 'none'
        if (!unarmoredAtNight && !survivalOpts.skipWood && openSky && totalLogs < 48 && freeSlots >= 2) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return {
            soakKey: dir,
            name: 'gather_blocks',
            args: { item: 'log', count: 10 },
            run: async (signal) => {
              const res = await this.brain.executeTool('gather_blocks', { item: 'log', count: 10 }, { signal })
              // If anchor was deforested and Navy had to trek > radius to find a grove, shift anchor to the new grove
              if (this.anchor && bot.entity?.position && distXZ(bot.entity.position, this.anchor) > this.radius) {
                this.setAnchor(bot.entity.position, 'wood-grove')
              }
              return res
            }
          }
        }
        const reason = unarmoredAtNight
          ? 'nighttime surface hazard while unarmored'
          : survivalOpts.skipWood
            ? 'wood cooldown'
            : !openSky
              ? 'underground'
              : totalLogs >= 48
                ? 'enough logs carried'
                : 'low inventory space'
        this._noteSkip(dir, reason, 120000, now)
        continue
      }

      if (dir === 'mine_resources') {
        if (!survivalOpts.skipSmelt && (counts.raw_iron || 0) >= 4 && (counts.coal || 0) >= 1) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'smelt_item', args: { item: 'iron_ingot', count: Math.min(8, counts.raw_iron) } }
        }
        if (pos.y <= 0 && currentPick === 'iron' && (counts.diamond || 0) < 3 && ((counts.coal || 0) + (counts.torch || 0)) >= 8) {
          this._noteSkip(dir, 'deep underground — prioritizing diamond layer', 120000, now)
          continue
        }
        if (!survivalOpts.skipMine && (counts.coal || 0) < 16 && freeSlots >= 2) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'mine_blocks', args: { item: 'coal', count: 6 } }
        }
        if (!survivalOpts.skipMine && freeSlots >= 3) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'mine_blocks', args: { item: 'raw_iron', count: 4 } }
        }
        this._noteSkip(dir, 'mine cooldown or inventory full', 180000, now)
        continue
      }

      if (dir === 'restock_food') {
        const cookedFood = Object.entries(counts)
          .filter(([k]) => READY_FOOD_RE.test(k))
          .reduce((s, [, v]) => s + v, 0)
        const rawMeat = RAW_MEAT_ITEMS.reduce((s, n) => s + (counts[n] || 0), 0)
        const canCookHere = rawMeat >= 2 && (counts.coal || 0) >= 1
        if (isNight(bot) && (bot.food ?? 20) > 8 && !canCookHere) {
          this._noteSkip(dir, 'nighttime surface hazard', 120000, now)
          continue
        }
        if (!survivalOpts.skipFood && freeSlots >= 2 && (cookedFood < 6 || canCookHere)) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'get_food', args: { min: 16 } }
        }
        this._noteSkip(dir, survivalOpts.skipFood ? 'food cooldown' : 'sufficient cooked food carried', 300000, now)
        continue
      }

      if (dir === 'light_area') {
        const hasTorches = (counts.torch || 0) + (counts.soul_torch || 0) > 0
        let dark = false
        if (hasTorches && typeof bot.blockAt === 'function') {
          try { dark = isVeryDark(bot, { includeNightSurface: true }) } catch {}
        }
        if (hasTorches && dark) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'place_torches', args: { count: 4, spacing: 7, radius: 14 } }
        }
        this._noteSkip(dir, !hasTorches ? 'no torches carried' : 'area already lit', 120000, now)
        continue
      }

      if (dir === 'farm_crops') {
        if (this._hasNearbyCropOrFarmland(bot)) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'farm_crops', args: { crop: 'any', mode: 'both', count: 12, replant: true } }
        }
        this._noteSkip(dir, 'no mature crops or plantable farmland within 24m', 300000, now)
        continue
      }

      if (dir === 'tend_animals') {
        if (this._hasNearbyTendableAnimal(bot)) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'tend_animals', args: { action: 'all', animal: 'any', count: 6, radius: 24 } }
        }
        this._noteSkip(dir, 'no matching farm animals or supplies within 24m', 300000, now)
        continue
      }

      if (dir === 'storage_check') {
        this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
        return {
          soakKey: dir,
          name: 'soak_storage_check',
          args: {},
          run: async (signal) => {
            const agent = this.brain.agent
            const memory = this.brain.memory
            let found = discoverStorageContainers(bot, { radius: 14 })
            if (found.length < 2) {
              const roomCenter = memory?.getStorage?.()?.roomCenter
              if (roomCenter && distXZ(bot.entity.position, roomCenter) <= 40) {
                try {
                  await walkToPosition(agent, roomCenter, {
                    range: 3,
                    timeout: 25000,
                    signal,
                    allowDigFallback: false
                  })
                } catch {
                  return { ok: true, skipped: true, note: 'roomCenter not reachable via walk-only path' }
                }
                found = discoverStorageContainers(bot, { radius: 14 })
              }
            }
            if (found.length < 2) {
              return { ok: true, skipped: true, note: 'fewer than 2 chests reachable nearby' }
            }
            if (emptySlotCountOf(bot) < 2) {
              return { ok: true, skipped: true, note: 'fewer than 2 free slots for safe sort' }
            }
            return sortStorageRoom(agent, { memory, radius: 12, labelSigns: false, signal })
          }
        }
      }

      if (dir === 'patrol_anchor' && anchor) {
        if (!openSky) {
          this._noteSkip(dir, 'underground', 120000, now)
          continue
        }
        this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
        const angle = (this._patrolStep++ * Math.PI) / 2
        const patrolDist = Math.min(14, Math.max(8, Math.floor(this.radius * 0.3)))
        const tx = Math.round(anchor.x + Math.cos(angle) * patrolDist)
        const tz = Math.round(anchor.z + Math.sin(angle) * patrolDist)
        const ty = anchor.y
        return {
          soakKey: dir,
          name: 'soak_patrol',
          args: { x: tx, y: ty, z: tz, goal: 'xz' },
          run: async (signal) => {
            try {
              return await walkToPosition(
                this.brain.agent,
                { x: tx, y: ty, z: tz },
                { range: 3, goal: 'xz', timeout: 30000, signal, allowDigFallback: !dig.nearStructure(bot) }
              )
            } catch (err) {
              this.log(`[soak] patrol blocked ${describeSurroundings(bot)} -> ${err.message}`)
              throw err
            }
          }
        }
      }

      if (dir === 'diamond_pickaxe_goal') {
        const kit = summarizeGearKit(bot)
        if (kit.pick === 'diamond' || kit.pick === 'netherite') {
          this._noteSkip(dir, 'diamond pickaxe already obtained', 600000, now)
          continue
        }
        if ((counts.diamond || 0) >= 3) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          const hasSticksOrWood = totalLogs >= 1 || (counts.stick || 0) >= 2 || (counts.oak_planks || 0) >= 2
          return hasSticksOrWood
            ? { soakKey: dir, name: 'obtain_item', args: { item: 'diamond_pickaxe', count: 1 } }
            : { soakKey: dir, name: 'gather_blocks', args: { item: 'log', count: 4 } }
        }
        if (!['iron', 'diamond', 'netherite'].includes(kit.pick)) {
          this._noteSkip(dir, 'awaiting iron_pickaxe before diamond strip mine', 120000, now)
          continue
        }
        const totalPlanks = Object.entries(counts).filter(([k]) => /_planks$/.test(k)).reduce((s, [, v]) => s + v, 0)
        if (totalLogs < 2 && (counts.stick || 0) < 6 && totalPlanks < 4) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'gather_blocks', args: { item: 'log', count: 6 } }
        }
        if (!(counts.crafting_table > 0) && (totalLogs >= 1 || totalPlanks >= 4)) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'obtain_item', args: { item: 'crafting_table', count: 1 } }
        }
        const hasSpareStonePick = (counts.stone_pickaxe || 0) + (counts.copper_pickaxe || 0) > 0
        const hasStoneMat = (counts.cobblestone || 0) + (counts.cobbled_deepslate || 0) >= 3
        if (!hasSpareStonePick && hasStoneMat && (totalLogs >= 1 || totalPlanks >= 2 || (counts.stick || 0) >= 2)) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'obtain_item', args: { item: 'stone_pickaxe', count: 1 } }
        }
        const hasFuel = (counts.coal || 0) + (counts.charcoal || 0) >= 2
        if ((counts.torch || 0) < 12 && hasFuel && (totalLogs >= 1 || totalPlanks >= 2 || (counts.stick || 0) >= 2)) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'obtain_item', args: { item: 'torch', count: 16 } }
        }
        const nearBaseStruct = typeof bot.blockAt === 'function' && dig.nearStructure(bot)
        if (!survivalOpts.skipMine && freeSlots >= 4 && !nearBaseStruct) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return {
            soakKey: dir,
            name: 'strip_mine',
            args: {
              ore: 'diamond',
              count: Math.max(1, 3 - (counts.diamond || 0)),
              maxLength: 36,
              direction: 'forward'
            }
          }
        }
        const reason = survivalOpts.skipMine
          ? 'mine cooldown'
          : nearBaseStruct
            ? 'near player structure'
            : 'low inventory space'
        this._noteSkip(dir, reason, 120000, now)
        continue
      }

      if (dir === 'strip_mine_ore') {
        if (pos.y <= 0 && currentPick === 'iron' && (counts.diamond || 0) < 3) {
          this._noteSkip(dir, 'deep underground — prioritizing diamond pickaxe goal', 120000, now)
          continue
        }
        const kit = summarizeGearKit(bot)
        const hasStoneOrBetter = ['netherite', 'diamond', 'iron', 'copper', 'stone'].includes(kit.pick)
        const hasLightFuel = (counts.torch || 0) >= 4 || (counts.coal || 0) >= 1
        const nearBaseStruct = typeof bot.blockAt === 'function' && dig.nearStructure(bot)
        if (!survivalOpts.skipMine && freeSlots >= 4 && hasStoneOrBetter && hasLightFuel && !nearBaseStruct) {
          const ore = SOAK_STRIP_ORES[this._stripStep++ % SOAK_STRIP_ORES.length]
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return {
            soakKey: dir,
            name: 'strip_mine',
            args: { ore, count: ore === 'coal' ? 6 : 4, maxLength: 20, direction: 'forward' }
          }
        }
        const reason = survivalOpts.skipMine
          ? 'mine cooldown'
          : !hasStoneOrBetter
            ? 'need stone+ pickaxe'
            : !hasLightFuel
              ? 'need torches or coal'
              : nearBaseStruct
                ? 'near player structure'
                : 'low inventory space'
        this._noteSkip(dir, reason, 240000, now)
        continue
      }

      if (dir === 'craft_upgrade') {
        const kit = summarizeGearKit(bot)
        const ironIngots = counts.iron_ingot || 0
        const hasFuel = (counts.coal || 0) + (counts.charcoal || 0) >= 1
        if (!survivalOpts.skipSmelt && (counts.raw_iron || 0) >= 4 && hasFuel) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'smelt_item', args: { item: 'iron_ingot', count: Math.min(8, counts.raw_iron) } }
        }
        const ironNeeds = [
          { check: kit.pick === 'none' || kit.pick === 'wooden' || kit.pick === 'stone', item: 'iron_pickaxe', need: 3 },
          { check: kit.sword === 'none' || kit.sword === 'wooden' || kit.sword === 'stone', item: 'iron_sword', need: 2 },
          { check: kit.axe === 'none' || kit.axe === 'wooden' || kit.axe === 'stone', item: 'iron_axe', need: 3 },
          { check: kit.shovel === 'none' || kit.shovel === 'wooden' || kit.shovel === 'stone', item: 'iron_shovel', need: 1 },
          { check: kit.hoe === 'none' || kit.hoe === 'wooden' || kit.hoe === 'stone', item: 'iron_hoe', need: 2 },
          { check: kit.shield === 'no' && totalLogs >= 2, item: 'shield', need: 1 },
          { check: kit.chest === 'none', item: 'iron_chestplate', need: 8 },
          { check: highestTier(counts, 'helmet') === 'none', item: 'iron_helmet', need: 5 },
          { check: highestTier(counts, 'boots') === 'none', item: 'iron_boots', need: 4 },
          { check: highestTier(counts, 'leggings') === 'none', item: 'iron_leggings', need: 7 }
        ]
        const nextUpgrade = ironNeeds.find(u => u.check && ironIngots >= u.need)
        if (nextUpgrade) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'obtain_item', args: { item: nextUpgrade.item, count: 1 } }
        }
        if ((counts.torch || 0) < 16 && hasFuel && (totalLogs >= 1 || (counts.stick || 0) >= 2)) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return { soakKey: dir, name: 'obtain_item', args: { item: 'torch', count: 16 } }
        }
        this._noteSkip(dir, 'gear kit and torches stocked (or awaiting ingots/fuel)', 240000, now)
        continue
      }

      if (dir === 'unload_storage') {
        const hasSurplus = totalLogs >= 12 || (counts.cobblestone || 0) >= 32 || (counts.raw_iron || 0) >= 4 || (counts.raw_copper || 0) >= 4 || (counts.coal || 0) >= 16 || freeSlots <= 8
        const roomCenter = this.brain?.memory?.getStorage?.()?.roomCenter || null
        const canReachRoom = Boolean(roomCenter && distXZ(pos, roomCenter) <= 80)
        const hasNearbyChest = discoverStorageContainers(bot, { radius: 14 }).length > 0
        if (hasSurplus && (hasNearbyChest || canReachRoom)) {
          this._cursor = (idx + 1) % SOAK_DIRECTIVES.length
          return {
            soakKey: dir,
            name: 'soak_unload_storage',
            args: {},
            run: async (signal) => {
              const agent = this.brain.agent
              const memory = this.brain.memory
              let found = discoverStorageContainers(bot, { radius: 14 })
              if (!found.length && roomCenter && distXZ(bot.entity.position, roomCenter) <= 80) {
                try {
                  await walkToPosition(agent, roomCenter, {
                    range: 3,
                    timeout: 45000,
                    signal,
                    allowDigFallback: !dig.nearStructure(bot)
                  })
                } catch {
                  return { ok: true, skipped: true, note: 'roomCenter not reachable for unload' }
                }
                found = discoverStorageContainers(bot, { radius: 14 })
              }
              if (!found.length) {
                return { ok: true, skipped: true, note: 'no storage chests reachable for unload' }
              }
              this.brain._suppressToolBreakUntil = Date.now() + 5000
              try {
                return await unloadToStorageRoom(agent, { memory, radius: 14, signal })
              } finally {
                this.brain._suppressToolBreakUntil = Date.now() + 3000
              }
            }
          }
        }
        this._noteSkip(dir, !hasSurplus ? 'no surplus resources to unload' : 'no known chest room within 80m', 180000, now)
        continue
      }
    }

    return null
  }
}

module.exports = {
  SOAK_DIRECTIVES,
  BATTERY_TESTS,
  summarizeGearKit,
  formatSoakTelemetry,
  describeSurroundings,
  SoakTestController
}
