'use strict'

/**
 * Skill interface.
 *
 * A skill is `async (bot, args) => result`:
 * - `bot`    a spawned bedboo bot (only the public mineflayer API + ecosystem plugins
 *            loaded by the runner: pathfinder, pvp, collectblock, tool, armor-manager, auto-eat;
 *            never `bot._client` — skills must work exactly like on Java)
 * - `args`   plain JSON-serialisable object (logged by the runner) + `signal` (AbortSignal, set by the runner)
 * - result   plain JSON-serialisable object describing what was achieved, e.g.
 *            `{ collected: { oak_log: 8 } }`; throw (reject) on failure — preferably a `SkillError` with a `code`
 * Skills must be cancellable through `args.signal` when they loop, and must not use cheats (commands) —
 * cheat-assisted setup belongs to scenario `setup` steps run by the harness.
 *
 * Registration: every `src/skills/<name>.js` that exports a function is the skill `<name>` (auto-discovered by
 * src/skills/index.js); a module may also export `skills: { otherName: fn }` to register more than one.
 *
 * Skills report progress with `log(bot, msg)` / `progress(bot, type, data)`: the Agent (src/runner.js) attached to
 * the bot turns them into its event stream and JSON report; without an Agent they are dropped (or printed with
 * `BEDBOO_AGENT_LOG=1`). Skills that wait use `sleep(ms, signal)` / `withTimeout()` so an abort stops them.
 */

const { AbortError, SkillError } = require('./errors')

/**
 * Name a skill function and attach metadata (shown by the runner / README).
 * @param {string} name
 * @param {(bot: object, args: object) => Promise<object>} fn
 * @param {{ description?: string, args?: object }} [meta]
 */
function defineSkill (name, fn, meta = {}) {
  const skill = async function (bot, args) { return fn(bot, args ?? {}) }
  Object.defineProperty(skill, 'name', { value: name })
  skill.skillName = name
  skill.description = meta.description ?? ''
  if (meta.args) skill.args = meta.args
  return skill
}

// ---- per-bot context: the Agent registers its logger / event sink here -------------------------------------------

const contexts = new WeakMap()

/** @typedef {{ log: (msg: string) => void, progress: (type: string, data?: object) => void, agent?: object }} SkillContext */

/** attach a context to a bot (the Agent does it) */
function setContext (bot, ctx) {
  contexts.set(bot, ctx)
}

/** @returns {SkillContext} */
function context (bot) {
  let ctx = contexts.get(bot)
  if (!ctx) {
    const print = process.env.BEDBOO_AGENT_LOG ? (msg) => console.error(`[agent] ${msg}`) : () => {}
    ctx = { log: print, progress: (type, data) => print(`${type} ${JSON.stringify(data ?? {})}`) }
    contexts.set(bot, ctx)
  }
  return ctx
}

/** skill log line (goes to the Agent's event stream) */
function log (bot, msg) {
  context(bot).log(msg)
}

/** structured progress event (goes to the Agent's event stream and report) */
function progress (bot, type, data) {
  context(bot).progress(type, data)
}

/**
 * "Still working, standing still on purpose" (waiting for a furnace, a fish, the morning): keeps the Agent's stuck
 * watchdog quiet. Not recorded in the report.
 */
function heartbeat (bot) {
  const ctx = contexts.get(bot)
  if (ctx?.agent) ctx.progress('heartbeat')
}

/** the Agent driving this bot, if any */
function agentOf (bot) {
  return contexts.get(bot)?.agent ?? null
}

// ---- abortable waiting --------------------------------------------------------------------------------------------

/** resolves after `ms`, rejects with AbortError when `signal` aborts first */
function sleep (ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortError())
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(new AbortError()) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Race `promise` against a timeout and the abort signal.
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {{ signal?: AbortSignal, message?: string, onTimeout?: () => void }} [opts]
 * @returns {Promise<T>}
 * @template T
 */
function withTimeout (promise, ms, { signal, message, onTimeout } = {}) {
  let timer
  let onAbort
  const guard = new Promise((resolve, reject) => {
    if (Number.isFinite(ms)) {
      timer = setTimeout(() => {
        try { onTimeout?.() } catch {}
        reject(new SkillError(message ?? `timed out after ${ms} ms`, { code: 'TIMEOUT' }))
      }, ms)
    }
    if (signal) {
      onAbort = () => { try { onTimeout?.() } catch {} reject(new AbortError()) }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  promise.catch(() => {}) // a loser's late rejection is not unhandled
  return Promise.race([promise, guard]).finally(() => {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  })
}

/**
 * Run `fn` with mineflayer-auto-eat's automatic mode off (a meal in progress is let finish first, ≤ 4 s): a step that
 * needs a block or a tool in the hand (a pillar jump, a placement) must not have it swapped for food halfway — and
 * a meal that a tool swap cancels is restarted on the next tick by auto-eat, a livelock (food 12, rotten flesh, a
 * climb that never ends).
 */
async function withoutMeals (bot, fn) {
  const ae = bot.autoEat
  const safety = agentOf(bot)?.safety
  // under an Agent: a counted hold on the Safety (a fight that starts and ends meanwhile does not turn auto-eat back on)
  const holds = typeof safety?.suppressMeals === 'function'
  if (!ae || (!ae.enabled && !holds)) return fn()
  for (let i = 0; i < 80 && ae.isEating; i++) await new Promise((resolve) => setTimeout(resolve, 50))
  let release
  if (holds) release = safety.suppressMeals()
  else {
    ae.disableAuto()
    release = () => ae.enableAuto()
  }
  try {
    return await fn()
  } finally {
    release()
  }
}

/**
 * Eat now, standing still, when the food bar is below `below` and something edible (not banned) is carried — before
 * a climb or a long walk, so auto-eat has no reason to start a meal in the middle of it. Best effort (≤ 6 s).
 */
async function eatNow (bot, { below = 16 } = {}) {
  const ae = bot.autoEat
  if (!ae || typeof ae.eat !== 'function' || bot.food >= below || ae.isEating || bot.food >= 20) return false
  if (agentOf(bot)?.safety?.busy) return false // a fight / an escape has the controls (and holds the meals)
  try { bot.pathfinder?.setGoal(null) } catch {}
  try { bot.clearControlStates() } catch {}
  let timer
  try {
    await Promise.race([ae.eat({}), new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('meal timed out')), 6000) })])
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

const autoLightFns = new WeakMap()
const preserveOrePickaxes = new WeakMap()

/** register a per-bot auto-light callback (prefers WeakMap, avoiding private bot properties) */
function setAutoLight (bot, fn) {
  if (!bot) return
  if (typeof fn === 'function') autoLightFns.set(bot, fn)
  else autoLightFns.delete(bot)
}

/** get the bot's auto-light callback if active */
function getAutoLight (bot) {
  const fn = bot ? autoLightFns.get(bot) : null
  if (typeof fn === 'function') return fn
  return typeof bot?._autoLight === 'function' ? bot._autoLight : null
}

/** toggle ore-pickaxe preservation when bulk-digging rock during deep strip mining */
function setPreserveOrePickaxe (bot, active) {
  if (!bot) return
  if (active) preserveOrePickaxes.set(bot, true)
  else preserveOrePickaxes.delete(bot)
}

/** whether ore-pickaxe preservation is enabled for this bot */
function isPreserveOrePickaxe (bot) {
  if (bot && preserveOrePickaxes.get(bot)) return true
  return Boolean(bot?._preserveOrePickaxe)
}

/** wait `n` physics ticks (wall clock fallback: no physicsTick while dead / unloaded) */
function waitTicks (bot, n, signal) {
  const ticks = Math.max(1, Math.round(n))
  let timer
  const fallback = new Promise((resolve) => { timer = setTimeout(resolve, ticks * 50 + 1000) })
  return withTimeout(Promise.race([bot.waitForTicks(ticks).catch(() => {}), fallback]), Infinity, { signal })
    .finally(() => clearTimeout(timer))
}

module.exports = { defineSkill, setContext, context, log, progress, heartbeat, agentOf, setAutoLight, getAutoLight, setPreserveOrePickaxe, isPreserveOrePickaxe, sleep, withTimeout, waitTicks, withoutMeals, eatNow }
