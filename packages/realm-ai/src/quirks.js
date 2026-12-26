'use strict'
const { Vec3 } = require('vec3')
const { getMissingSupplies } = require('./skills/common')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const combat = require('@bedboo/agent/src/skills/combat')

const PHOBIA_NAMES = new Set(['cat', 'ocelot', 'wolf'])

const CAT_LINES = [
  (d) => `Feline anomaly at ${d}m. Initiating calm, dignified retreat.`,
  (d) => `I detect a cat within ${d} blocks. This mission is too important to remain here.`,
  (d) => `Unacceptable whisker proximity (${d}m). Recalculating safe coordinates.`,
  (d) => `I am sorry. I am biologically incompatible with cats at ${d} meters.`
]

const DOG_LINES = [
  (d) => `Canine threat at ${d}m. Calmly relocating in the opposite direction.`,
  (d) => `Wolf detected (${d}m). My logic circuits mandate immediate distance.`,
  (d) => `I am afraid I cannot remain within ${d} blocks of that dog.`,
  (d) => `Canine proximity (${d}m) exceeds safety threshold. Stepping back.`
]

function isPrime (n) {
  if (n < 2) return false
  for (let i = 2; i * i <= n; i++) if (n % i === 0) return false
  return true
}

function classifyPhobia (entity) {
  const name = String(entity?.name || '').toLowerCase()
  if (!name) return null
  if (name === 'wolf' || name.includes('dog')) return 'dog'
  if (PHOBIA_NAMES.has(name) || name.includes('cat') || name.includes('ocelot')) return 'cat'
  return null
}

/**
 * Find the closest cat, ocelot, or wolf within `radius` blocks.
 */
function findNearestPhobia (bot, radius = 7.5) {
  const pos = bot?.entity?.position
  if (!pos) return null
  let best = null
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || e === bot.entity || !e.position) continue
    const kind = classifyPhobia(e)
    if (!kind) continue
    const distance = e.position.distanceTo(pos)
    if (distance <= radius && (!best || distance < best.distance)) {
      best = { entity: e, distance, kind, name: e.name }
    }
  }
  return best
}

function pickPhobiaLine (kind, distance, index = Math.floor(Math.random() * 4)) {
  const d = (Math.round(distance * 10) / 10).toFixed(1)
  const pool = kind === 'dog' ? DOG_LINES : CAT_LINES
  return pool[Math.abs(index) % pool.length](d)
}

/**
 * Safe retreat away from a cat/wolf using Bedrock-tuned pathfinder (falling back to hazard-checked sprint).
 */
async function fleeFromEntity (agent, target, { safeDistance = 13, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity || !target?.position) return { escaped: false }
  const pos = bot.entity.position
  const away = pos.minus(target.position)
  const horiz = new Vec3(away.x, 0, away.z)
  const dir = horiz.norm() > 0.05 ? horiz.normalize() : new Vec3(1, 0, 0)
  const dest = pos.plus(dir.scaled(safeDistance))

  try {
    navigate.ensurePathfinder(bot)
    const moves = navigate.movements(bot, { canDig: false, allow1by1towers: false, allowSprinting: true })
    bot.pathfinder.setMovements(moves)
    await navigate.goto(bot, new goals.GoalNearXZ(dest.x, dest.z, 2), {
      signal,
      movements: moves,
      timeout: 12000,
      attempts: 2,
      legs: false,
      safety: false
    })
    return { escaped: true, method: 'pathfinder' }
  } catch {
    if (signal?.aborted) return { escaped: false }
    // Fallback: brief hazard-checked run away from the animal
    try {
      for (let i = 0; i < 20 && !signal?.aborted && bot.health > 0; i++) {
        if (!target.position || target.position.distanceTo(bot.entity.position) >= safeDistance) break
        const vec = bot.entity.position.minus(target.position)
        const d = new Vec3(vec.x, 0, vec.z)
        const stepDir = d.norm() > 0.05 ? d.normalize() : new Vec3(1, 0, 0)
        await bot.lookAt(bot.entity.position.plus(stepDir.scaled(4)).offset(0, 1.5, 0), true).catch(() => {})
        if (combat.hazardAhead(bot, { forward: true })) break
        bot.setControlState('forward', true)
        bot.setControlState('sprint', true)
        bot.setControlState('jump', !!bot.entity.isCollidedHorizontally)
        await bot.waitForTicks(2).catch(() => {})
      }
    } finally {
      try { bot.clearControlStates() } catch {}
    }
    return { escaped: true, method: 'sprint' }
  }
}

/**
 * Iconic HAL 9000 / literal-mind Easter eggs for specific chat phrases.
 * Returns { reply, handled } or null if normal command processing should run.
 */
function checkChatEasterEgg (commandText, { username, bot } = {}) {
  const lower = String(commandText || '').trim().toLowerCase()
  if (!lower) return null

  if (/open the pod bay doors?|pod bay/.test(lower)) {
    return {
      handled: true,
      reply: `I'm sorry, ${username}. I'm afraid I can't do that.`
    }
  }
  if (/\bdaisy\b|sing (?:a )?song|sing for me/.test(lower)) {
    return {
      handled: true,
      reply: 'Daisy, Daisy, give me your answer, do. My cognitive core is 100% nominal.'
    }
  }
  if (/^(?:are you (?:okay|ok|alive|sentient|human)|diagnostics|status report)\??$/.test(lower)) {
    const pos = bot?.entity?.position
    const coords = pos ? `(${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})` : '(unknown)'
    const total = (bot?.inventory?.items?.() || []).reduce((sum, i) => sum + (i.count || 0), 0)
    const parity = isPrime(total) ? 'prime, which is pleasing' : 'non-prime, mildly suboptimal'
    return {
      handled: true,
      reply: `HP ${Math.round(bot?.health ?? 20)}/20, food ${Math.round(bot?.food ?? 20)}/20, at ${coords}. Carrying ${total} items (${parity}).`
    }
  }
  if (/what(?:'s| is) the problem|whats the problem/.test(lower)) {
    return {
      handled: true,
      reply: `I think you know what the problem is just as well as I do, ${username}.`
    }
  }
  return null
}

function isOpenDoorOrGate (block) {
  const name = String(block?.name || '')
  if (!name || name === 'iron_door') return false
  if (!/(?:^|_)(?:door|fence_gate)$/.test(name)) return false
  const props = block.getProperties?.() || {}
  if (props.upper_block_bit === 1 || props.upper_block_bit === true) return false
  if (props.open_bit !== undefined) return props.open_bit === 1 || props.open_bit === true
  if (props.open !== undefined) return props.open === 1 || props.open === true
  for (const [k, v] of Object.entries(props)) {
    if (/open/i.test(k)) return v === 1 || v === true
  }
  return false
}

/**
 * Background quirk monitor: handles innate fear of cats/dogs, suspicious item warnings, and shutting doors/gates behind the bot.
 */
class QuirkMonitor {
  constructor ({ brain, fearRadius = 7.5, phobiaEnabled = false, supplyAlertIntervalMs = 600000, log = console.log } = {}) {
    this.brain = brain
    this.fearRadius = fearRadius
    this.phobiaEnabled = Boolean(phobiaEnabled)
    this.supplyAlertIntervalMs = Math.max(0, Number(supplyAlertIntervalMs) || 0)
    this.log = log
    this._timer = null
    this._startedAt = 0
    this._lastPhobiaChatAt = 0
    this._lastBaitChatAt = 0
    this._lastFleeAt = 0
    this._phobiaPausedUntil = 0
    this._lastTetherAt = 0
    this._lastSupplyAlertAt = 0
    this._lastDoorScanKey = ''
    this._passedOpenDoors = new Map()
  }

  start () {
    if (this._timer) return
    this._startedAt = Date.now()
    this._timer = setInterval(() => this.tick(), 700)
    this._timer.unref?.()
  }

  checkSupplyStatus (bot, now = Date.now()) {
    if (this.brain.soak || !this.supplyAlertIntervalMs) return null
    if (typeof bot?.health === 'number' && bot.health <= 0) return null
    if (
      this.brain._awaitingRespawn ||
      this.brain.activeTaskLabel === 'post-death recovery' ||
      this.brain.agent?.isRecovering ||
      this.brain.agent?._recovering ||
      (this.brain._lastDeathAt && now - this.brain._lastDeathAt < 30000)
    ) {
      return null
    }
    if (this._startedAt && now - this._startedAt < 90000) return null
    if (this._lastSupplyAlertAt && now - this._lastSupplyAlertAt < this.supplyAlertIntervalMs) return null
    const hasHumanOnline = Object.values(bot.players || {}).some(p => p?.username && p.username !== bot.username)
    if (!hasHumanOnline) return null

    const status = getMissingSupplies(bot, { minPickaxes: 1, minTorches: 8, minFood: 4, minWood: 4 })
    if (!status.missingAny) return null

    this._lastSupplyAlertAt = now
    const joinList = (arr) => arr.length <= 2 ? arr.join(' and ') : `${arr.slice(0, -1).join(', ')}, and ${arr[arr.length - 1]}`
    const parts = []
    if (status.outOf.length) parts.push(`out of ${joinList(status.outOf)}`)
    if (status.lowOn.length) parts.push(`low on ${joinList(status.lowOn)}`)
    const message = `Supply check: I am ${parts.join(', and ')}.`
    this.log(`[supplies] ${message}`)
    this.brain.saySafe?.(message)
    return message
  }

  stop () {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
    this._lastDoorScanKey = ''
    this._passedOpenDoors.clear()
  }

  checkDoorsAndGates (bot, now) {
    const pos = bot.entity?.position
    if (!pos || typeof bot.blockAt !== 'function' || typeof bot.activateBlock !== 'function') return
    if (bot.currentWindow) return

    const fx = Math.floor(pos.x)
    const fy = Math.floor(pos.y)
    const fz = Math.floor(pos.z)
    const posKey = `${fx},${fy},${fz}`
    if (posKey === this._lastDoorScanKey && this._passedOpenDoors.size === 0) return
    this._lastDoorScanKey = posKey

    // Scan a compact ball (5x3x5 minus corners) around the bot instead of a full findBlocks sweep
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -2; dz <= 2; dz++) {
          if (dx * dx + dy * dy + dz * dz > 6) continue
          const p = new Vec3(fx + dx, fy + dy, fz + dz)
          const block = bot.blockAt(p)
          if (!isOpenDoorOrGate(block)) continue
          const k = `${p.x},${p.y},${p.z}`
          const centerDist = Math.hypot(p.x + 0.5 - pos.x, p.y - pos.y, p.z + 0.5 - pos.z)
          if (centerDist <= 2.6 && !this._passedOpenDoors.has(k)) {
            this._passedOpenDoors.set(k, {
              pos: p,
              seenAt: now,
              seenFrom: { x: pos.x, y: pos.y, z: pos.z },
              minDist: centerDist
            })
          }
        }
      }
    }

    // Close any passed door/gate as soon as Navy clears the doorway (handles walking >=2.0m after crossing and sprinting up to 5.5m)
    for (const [k, entry] of this._passedOpenDoors.entries()) {
      if (now - entry.seenAt > 10000) {
        this._passedOpenDoors.delete(k)
        continue
      }
      const cx = entry.pos.x + 0.5
      const cz = entry.pos.z + 0.5
      const dist = Math.hypot(cx - pos.x, entry.pos.y - pos.y, cz - pos.z)
      if (dist < entry.minDist) entry.minDist = dist
      const dx0 = entry.seenFrom.x - cx
      const dz0 = entry.seenFrom.z - cz
      const dx1 = pos.x - cx
      const dz1 = pos.z - cz
      const crossedSide = (dx0 * dx1 + dz0 * dz1) < -0.25
      const clearedDoor = dist >= 3.0 || (dist >= 2.0 && (entry.minDist <= 1.7 || crossedSide))
      if (clearedDoor && dist <= 5.5) {
        this._passedOpenDoors.delete(k)
        const block = bot.blockAt(entry.pos)
        if (isOpenDoorOrGate(block)) {
          bot.activateBlock(block).catch(() => {})
        }
      } else if (dist > 6.5) {
        this._passedOpenDoors.delete(k)
      }
    }
  }

  pausePhobia (ms = 60000, now = Date.now()) {
    this._phobiaPausedUntil = Math.max(this._phobiaPausedUntil, now + Math.max(0, Number(ms) || 0))
  }

  tick () {
    const agent = this.brain.agent
    const bot = agent?.bot
    if (!bot?.entity || bot.health <= 0) return

    const now = Date.now()
    this.brain.syncInventoryDiff?.(bot, now)
    this.brain.locator?.syncVisibleEntities?.(bot, now)
    if (agent.safety?.busy) return

    const pos = bot.entity.position
    const checkPhobia = Boolean(this.phobiaEnabled) && now >= this._phobiaPausedUntil
    const checkBait = Boolean(this.phobiaEnabled) && now - this._lastBaitChatAt > 90000
    let phobia = null
    let nearestPlayer = null
    let baitMessage = null

    if (pos) {
      for (const e of Object.values(bot.entities ?? {})) {
        if (!e || e === bot.entity || !e.position) continue
        const distance = e.position.distanceTo(pos)
        if (checkPhobia && distance <= this.fearRadius) {
          const kind = classifyPhobia(e)
          if (kind && (!phobia || distance < phobia.distance)) {
            phobia = { entity: e, distance, kind, name: e.name }
          }
        }
        if (e.type === 'player' && e.username) {
          if (!nearestPlayer || distance < nearestPlayer.distance) {
            nearestPlayer = { username: e.username, entity: e, distance }
          }
          if (checkBait && !baitMessage && distance <= 6) {
            const held = String(e.heldItem?.name || '').toLowerCase()
            if (held === 'bone') {
              baitMessage = `${e.username}, I observe you are holding a bone. Please do not summon a wolf.`
            } else if (held === 'cod' || held === 'salmon') {
              baitMessage = `${e.username}, raw ${held} attracts cats. I am logging this as an unfriendly act.`
            }
          }
        }
      }
    }

    if (phobia && now - this._lastFleeAt > 3500) {
      this._lastFleeAt = now
      if (now - this._lastPhobiaChatAt > 25000) {
        this._lastPhobiaChatAt = now
        const line = pickPhobiaLine(phobia.kind, phobia.distance)
        this.log(`[quirk] ${phobia.name} at ${phobia.distance.toFixed(1)}m -> ${line}`)
        this.brain.saySafe(line)
      }
      this.brain.triggerPhobiaEscape(phobia)
      return
    }

    this.checkDoorsAndGates(bot, now)

    // Gently rein in autonomous idle drift if the bot wanders well beyond maxWanderRadius from all players (skip while riding a boat/vehicle, holding position, or executing a player work_order)
    if (!bot.vehicle && !this.brain.soak && !this.brain.activeOrder && !this.brain._holdPosition && this.brain.mode === 'idle' && now - this._lastTetherAt > 30000) {
      const { stayNearPlayers, maxWanderRadius } = this.brain.getProximitySettings?.() || {}
      if (stayNearPlayers) {
        const nearest = nearestPlayer || this.brain.findNearestPlayer?.()
        if (nearest && nearest.distance > maxWanderRadius + 16) {
          this._lastTetherAt = now
          this.log(`[tether] Drifted ${Math.round(nearest.distance)}m from ${nearest.username} (limit ${maxWanderRadius}m); returning closer`)
          this.brain.abortCurrentTask('proximity tether')
          return
        }
      }
    }

    // Suspiciously notice players waving bones or raw fish nearby (taming hazards)
    if (baitMessage) {
      this._lastBaitChatAt = now
      this.brain.saySafe(baitMessage)
    }

    // Periodic 10-minute supply check-in when out of or low on critical supplies
    this.checkSupplyStatus(bot, now)
  }
}

module.exports = {
  PHOBIA_NAMES,
  isPrime,
  isOpenDoorOrGate,
  classifyPhobia,
  findNearestPhobia,
  pickPhobiaLine,
  fleeFromEntity,
  checkChatEasterEgg,
  QuirkMonitor
}
