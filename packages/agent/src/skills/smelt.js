'use strict'
/**
 * Smelting with `bot.openFurnace`: a furnace nearby, or the carried one placed next to the bot (taken back afterwards).
 * Furnace recipes and fuel values come from src/data (BDS sends no furnace recipes).
 *
 * The furnace window is only open to load and to unload it: the furnace smelts on its own meanwhile (the bot waits
 * next to it), so a safety behaviour that closes the window (a fight, a meal) costs nothing — the furnace is opened
 * again afterwards. Big batches (≥ 12 items) are split over up to 3 furnaces (extra ones crafted from carried
 * cobblestone when there is enough): 25 raw iron take ~90 s instead of ~250 s.
 *
 * Skill `smelt` — args: { item, count?: 1, input?, fuel?, furnaces?: 3 }   (`item` = the output, e.g. 'iron_ingot';
 *                 `count` more of it)
 *                 result: { smelted: { [item]: n }, input, fuel, furnace: 'nearby'|'placed', furnaces }
 */
const { SkillError, checkAbort, isAbort } = require('../errors')
const { defineSkill, log, progress, sleep, heartbeat, agentOf } = require('../skill')
const inventory = require('../inventory')
const data = require('../data')
const stations = require('../stations')

/** cooking time of one item in a standard furnace (ms); blast_furnace / smoker run at 2x speed */
const ITEM_MS = 10000
const SMELTER_BLOCKS = new Set([
  'furnace', 'lit_furnace',
  'blast_furnace', 'lit_blast_furnace',
  'smoker', 'lit_smoker'
])
const BLAST_INPUT_RE = /^(?:raw_(?:iron|gold|copper)|(?:deepslate_)?(?:iron|gold|copper|coal|lapis|redstone|diamond|emerald)_ore|ancient_debris|nether_gold_ore|nether_quartz_ore)$/
const SMOKER_INPUT_RE = /^(?:beef|porkchop|mutton|chicken|rabbit|cod|salmon|potato|kelp)$/

function preferredSmelterKind (inputName) {
  if (BLAST_INPUT_RE.test(inputName || '')) return 'blast_furnace'
  if (SMOKER_INPUT_RE.test(inputName || '')) return 'smoker'
  return 'furnace'
}

function itemMsForBlock (blockName) {
  return /^(?:lit_)?(?:blast_furnace|smoker)$/.test(blockName || '') ? ITEM_MS / 2 : ITEM_MS
}

/** the fuel to burn: given, else the carried one that smelts the most (never the input itself when short) */
function chooseFuel (bot, { fuel, input, inputCount }) {
  if (fuel) return fuel
  let best = null
  let bestItems = 0
  for (const name of data.FUEL_CANDIDATES) {
    let have = inventory.count(bot, name)
    if (name === input) have -= inputCount
    const items = have * data.itemsPerFuel(name)
    if (have > 0 && items > bestItems) { best = name; bestItems = items }
  }
  return best
}

/**
 * A furnace transfer, retried twice: now and then BDS rejects the stack request of a click into a furnace that was
 * placed a moment ago (it works a few ticks later). A retry recomputes what is still missing (the callback reads the
 * furnace again).
 */
async function retry (bot, fn, signal) {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (err) {
      if (i >= 2 || !/rejected|didn't respond/i.test(err.message)) throw err
      log(bot, `furnace: ${err.message}; retrying`)
      await sleep(600, signal)
    }
  }
}

/**
 * Open the furnace `f.block`, run `fn(furnace)`, close it. The bot walks back within reach first; a safety
 * behaviour that took the controls (and closed the window) in the middle → wait for it, then once more (3 tries).
 */
async function withFurnace (bot, f, fn, signal) {
  const navigate = require('./navigate')
  const { goals } = require('mineflayer-pathfinder')
  const safety = agentOf(bot)?.safety
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    checkAbort(signal)
    await safety?.idle(signal)
    const block = bot.blockAt(f.block.position)
    if (!block || !SMELTER_BLOCKS.has(block.name)) throw new SkillError(`the furnace at ${navigate.fmt(f.block.position)} is gone`, { code: 'FAILED' })
    if (bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0).distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 4.2) {
      await navigate.goto(bot, new goals.GoalLookAtBlock(block.position, bot.world, { reach: 4 }), { signal, timeout: 30000, attempts: 2 })
    }
    let furnace = null
    try {
      furnace = await bot.openFurnace(block)
      const r = await fn(furnace)
      return r
    } catch (err) {
      if (isAbort(err)) throw err
      lastErr = err
      const interrupted = safety?.busy || safety?.recentlyBusy?.(2000) || (furnace && bot.currentWindow !== furnace)
      if (!interrupted && !/rejected|didn't respond|closed|window/i.test(err.message)) throw err
      log(bot, `furnace: ${err.message}${interrupted ? ' (interrupted)' : ''}; opening it again`)
    } finally {
      try { if (furnace && bot.currentWindow === furnace) furnace.close() } catch {}
    }
  }
  throw lastErr
}

/** split `n` items over `k` furnaces as evenly as possible */
function split (n, k) {
  const out = []
  for (let i = 0; i < k; i++) out.push(Math.floor(n / k) + (i < n % k ? 1 : 0))
  return out.filter((x) => x > 0)
}

/** fuel items for `parts` (one entry per furnace) */
function fuelFor (parts, perFuel) {
  return parts.reduce((s, x) => s + Math.ceil(x / perFuel), 0)
}

/**
 * Up to `want` furnaces next to the bot: the first one nearby or placed (stations.ensureStation), more ones placed
 * from the inventory (crafted from cobblestone / cobbled deepslate when 8 spare are carried). @returns {Promise<object[]>}
 */
async function furnacesFor (bot, want, { signal, input, inputCount = 0 }) {
  const prefKind = preferredSmelterKind(input)
  let first = null
  if (prefKind !== 'furnace') {
    const specPos = stations.stationNear(bot, prefKind)
    if (specPos) {
      const specBlock = bot.blockAt(specPos)
      if (specBlock && SMELTER_BLOCKS.has(specBlock.name)) {
        first = { block: specBlock, placed: false, kind: prefKind }
      }
    }
  }
  if (!first) {
    first = await stations.ensureStation(bot, 'furnace', { signal })
  }
  const out = [first]
  for (let k = 1; k < want; k++) {
    try {
      if (!inventory.count(bot, 'furnace')) {
        // never from the stone being smelted; keep a few for pillars and the house
        const stone = ['cobblestone', 'cobbled_deepslate'].map((n) => inventory.count(bot, n) - (n === input ? inputCount : 0))
        if (Math.max(...stone) < 16) break
        await require('./craft').craftItem(bot, 'furnace', 1, { signal })
      }
      const taken = out.map((f) => f.block.position)
      const block = await stations.placeNear(bot, 'furnace', { signal, avoid: (p) => taken.some((q) => q.equals(p)) })
      out.push({ block, placed: true })
    } catch (err) {
      if (isAbort(err)) throw err
      log(bot, `smelt: no extra furnace (${err.message})`)
      break
    }
  }
  return out
}

/**
 * Smelt until the bot has `count` more `item`s (or the input / fuel ran out).
 * @param {object} bot
 * @param {{ item: string, count?: number, input?: string, fuel?: string, signal?: AbortSignal, keepFurnace?: boolean,
 *   furnaces?: number }} opts
 */
async function smeltItem (bot, { item, count = 1, input, fuel, signal, keepFurnace = false, furnaces: maxFurnaces = 3 }) {
  const sources = data.smeltingSources(item)
  if (!sources.length) throw new SkillError(`${item} is not a furnace product`, { code: 'NO_PLAN' })
  const source = input ? sources.find((s) => s.input === input) : sources.slice().sort((a, b) => inventory.count(bot, b.input) - inventory.count(bot, a.input))[0]
  if (!source || inventory.count(bot, source.input) === 0) throw new SkillError(`nothing to smelt into ${item} (needs ${sources.map((s) => s.input).join(' / ')})`, { code: 'MISSING' })
  let n = Math.min(Math.ceil(count / source.count), inventory.count(bot, source.input))
  let fuelName = chooseFuel(bot, { fuel, input: source.input, inputCount: n })
  if ((!fuelName && data.FUEL_CANDIDATES.includes(source.input)) || fuelName === source.input) {
    const have = inventory.count(bot, source.input)
    const per = data.itemsPerFuel(source.input)
    if (have >= 2 && have - n <= 0) {
      fuelName = source.input
      n = Math.min(n, Math.max(1, Math.floor((have * per) / (per + 1))))
    }
  }
  if (!fuelName || inventory.count(bot, fuelName) === 0) throw new SkillError(`no fuel to smelt ${source.input}`, { code: 'MISSING' })
  const perFuel = data.itemsPerFuel(fuelName)
  const reg = bot.registry
  const start = inventory.count(bot, item)
  const fuelCarried = inventory.count(bot, fuelName) - (fuelName === source.input ? n : 0)
  // how many furnaces: ~8 items each, and the fuel must cover every furnace's share
  let want = n >= 12 ? Math.min(maxFurnaces, Math.ceil(n / 8)) : 1
  while (want > 1 && fuelFor(split(n, want), perFuel) > fuelCarried) want--
  const list = await furnacesFor(bot, want, { signal, input: source.input, inputCount: n })
  const parts = split(n, list.length)
  const placed = list.filter((f) => f.placed)
  const triedPositions = list.map((f) => f.block.position)
  const findReplacementFurnace = async () => {
    const prefKind = preferredSmelterKind(source.input)
    const kinds = prefKind !== 'furnace' ? [prefKind, 'furnace'] : ['furnace']
    for (const k of kinds) {
      const candidates = stations.stationsNear(bot, k, { count: 6, avoid: (p) => triedPositions.some((q) => q.equals(p)) })
      for (const candPos of candidates) {
        const blk = bot.blockAt(candPos)
        if (blk && SMELTER_BLOCKS.has(blk.name)) {
          triedPositions.push(candPos)
          return { block: blk, placed: false, kind: k }
        }
      }
    }
    let hasPortable = inventory.count(bot, 'furnace') > 0
    if (!hasPortable) {
      const stone = ['cobblestone', 'cobbled_deepslate'].map((sName) => inventory.count(bot, sName) - (sName === source.input ? n : 0))
      if (Math.max(...stone) >= 16) {
        try {
          await require('./craft').craftItem(bot, 'furnace', 1, { signal })
          hasPortable = inventory.count(bot, 'furnace') > 0
        } catch (err) {
          if (isAbort(err)) throw err
        }
      }
    }
    if (hasPortable) {
      try {
        const blk = await stations.placeNear(bot, 'furnace', { signal, avoid: (p) => triedPositions.some((q) => q.equals(p)) })
        triedPositions.push(blk.position)
        const repl = { block: blk, placed: true }
        placed.push(repl)
        return repl
      } catch (err) {
        if (isAbort(err)) throw err
      }
    }
    return null
  }

  let fuelPut = 0
  let unallocated = 0
  try {
    // load every furnace (leaving foreign items untouched in shared player furnaces, falling back to another/portable furnace)
    for (let i = 0; i < list.length; i++) {
      let share = (parts[i] ?? 0) + unallocated
      unallocated = 0
      for (let replTry = 0; replTry < 4; replTry++) {
        list[i].share = share
        await withFurnace(bot, list[i], async (furnace) => {
          const curOut = furnace.outputItem()
          const curIn = furnace.inputItem()
          const curFuel = furnace.fuelItem()
          if (!list[i].placed) {
            const foreignIn = curIn && curIn.name !== source.input
            const foreignOut = curOut && curOut.name !== item
            if (foreignIn || foreignOut) {
              log(bot, `smelt: leaving shared furnace at ${list[i].block.position} untouched (contains ${curIn?.name || curOut?.name})`)
              list[i].skippedForeign = true
              return
            }
            if (curOut && curOut.name === item) await retry(bot, () => furnace.outputItem() ? furnace.takeOutput() : null, signal)
          } else {
            if (curOut) await retry(bot, () => furnace.outputItem() ? furnace.takeOutput() : null, signal)
            if (curIn && curIn.name !== source.input) await retry(bot, () => furnace.inputItem() ? furnace.takeInput() : null, signal)
            if (curFuel && curFuel.name !== fuelName) await retry(bot, () => furnace.fuelItem() ? furnace.takeFuel() : null, signal)
          }
          const wantLoad = () => Math.min(Math.max(0, share - (furnace.inputItem()?.count ?? 0)), inventory.count(bot, source.input))
          if (wantLoad() > 0) {
            await retry(bot, () => wantLoad() > 0 ? furnace.putInput(reg.itemsByName[source.input].id, null, wantLoad()) : null, signal)
            list[i].loaded = true
          }
          const inside = furnace.inputItem()?.count ?? 0
          const fuelNeed = () => Math.max(0, Math.ceil(inside / perFuel) - (furnace.fuelItem()?.count ?? 0))
          // the inputs are in the furnace already: what is left of the fuel item is all fuel (also when fuel = input)
          const put = () => Math.min(fuelNeed(), inventory.count(bot, fuelName))
          if (put() > 0 && (!furnace.fuelItem() || furnace.fuelItem().name === fuelName)) {
            const k = put()
            await retry(bot, () => put() > 0 ? furnace.putFuel(reg.itemsByName[fuelName].id, null, put()) : null, signal)
            fuelPut += k
          }
        }, signal)
        if (!list[i].skippedForeign) break
        const repl = await findReplacementFurnace()
        if (repl) {
          list[i] = repl
          continue
        }
        unallocated += share
        break
      }
    }
    const activeList = list.filter((f) => !f.skippedForeign)
    if (!activeList.length) {
      throw new SkillError('nearby furnace is in use with foreign items; left untouched', { code: 'FAILED' })
    }
    if (unallocated > 0 && activeList.length > 0 && inventory.count(bot, source.input) > 0) {
      const targetF = activeList[activeList.length - 1]
      await withFurnace(bot, targetF, async (furnace) => {
        const extra = Math.min(unallocated, inventory.count(bot, source.input))
        if (extra > 0) {
          await retry(bot, () => furnace.putInput(reg.itemsByName[source.input].id, null, extra), signal)
          targetF.loaded = true
        }
        const inside = furnace.inputItem()?.count ?? 0
        const fuelNeed = Math.max(0, Math.ceil(inside / perFuel) - (furnace.fuelItem()?.count ?? 0))
        const putExtra = Math.min(fuelNeed, inventory.count(bot, fuelName))
        if (putExtra > 0 && (!furnace.fuelItem() || furnace.fuelItem().name === fuelName)) {
          await retry(bot, () => furnace.putFuel(reg.itemsByName[fuelName].id, null, putExtra), signal)
          fuelPut += putExtra
        }
      }, signal)
    }
    const maxShare = Math.max(...activeList.map((f) => f.share || 1), Math.ceil(n / activeList.length))
    const maxItemMs = Math.max(...activeList.map((f) => itemMsForBlock(f.block?.name)))
    log(bot, `smelting ${n} ${source.input} → ${item} with ${fuelPut} ${fuelName} in ${activeList.length} furnace(s) (${placed.length} placed)`)
    // wait next to the furnaces, unload them when they should be done; again while input is left
    const deadline = Date.now() + maxShare * maxItemMs + 40000
    let doneAt = Date.now() + maxShare * maxItemMs + 1000
    for (;;) {
      checkAbort(signal)
      if (Date.now() < doneAt && Date.now() < deadline) {
        heartbeat(bot)
        await sleep(1000, signal)
        continue
      }
      // the longest queue still burning; furnaces out of fuel with input left get any fuel carried
      let left = 0
      for (const f of activeList) {
        await withFurnace(bot, f, async (furnace) => {
          const outIt = furnace.outputItem()
          if (outIt && (f.placed || outIt.name === item)) await retry(bot, () => furnace.outputItem() ? furnace.takeOutput() : null, signal)
          const inside = furnace.inputItem()?.count ?? 0
          if (inside && !furnace.fuelItem() && !furnace.fuel) {
            const more = chooseFuel(bot, { input: source.input, inputCount: 0 })
            if (!more) return // stalled: nothing left to burn
            await retry(bot, () => furnace.putFuel(reg.itemsByName[more].id, null, Math.min(inventory.count(bot, more), Math.ceil(inside / data.itemsPerFuel(more)))), signal)
          }
          left = Math.max(left, inside)
        }, signal).catch((err) => {
          if (isAbort(err)) throw err
          log(bot, `smelt: ${err.message}`)
        })
      }
      if (!left || Date.now() >= deadline) break
      doneAt = Date.now() + left * maxItemMs + 1000
    }
    // leave nothing behind in a furnace we take with us; never take foreign items from shared furnaces
    for (const f of activeList) {
      if (keepFurnace && !f.placed) continue
      await withFurnace(bot, f, async (furnace) => {
        const outIt = furnace.outputItem()
        if (outIt && (f.placed || outIt.name === item)) await furnace.takeOutput().catch(() => {})
        const inIt = furnace.inputItem()
        if (inIt && (f.placed || inIt.name === source.input)) await furnace.takeInput().catch(() => {})
        if (f.placed && furnace.fuelItem()) await furnace.takeFuel().catch(() => {})
        f.emptied = !furnace.inputItem()
      }, signal).catch((err) => { if (isAbort(err)) throw err })
    }
  } finally {
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch {}
    // an aborted / timed-out smelt leaves loaded furnaces intact and records their coordinates for recovery
    if (signal?.aborted && placed.length) {
      const state = agentOf(bot)?.state
      const bucket = state ? (state.placedFurnaces ||= []) : (bot._placedFurnaces ||= [])
      for (const f of placed) {
        const p = f.block?.position
        if (p && !bucket.some(e => e.x === p.x && e.y === p.y && e.z === p.z)) {
          bucket.push({ x: p.x, y: p.y, z: p.z, item, at: Date.now() })
        }
      }
    }
    if (!keepFurnace && !signal?.aborted) {
      for (const f of placed) {
        if (!f.loaded || f.emptied === true) {
          await stations.pickUp(bot, f.block, { signal }).catch(() => {})
        }
      }
    }
  }
  const smelted = inventory.count(bot, item) - start
  if (smelted <= 0) throw new SkillError(`the furnace produced no ${item}`, { code: 'FAILED' })
  const finalFurnaces = list.filter((f) => !f.skippedForeign)
  progress(bot, 'smelt', { item, count: smelted, input: source.input, fuel: fuelName, furnaces: finalFurnaces.length || list.length })
  return { smelted: { [item]: smelted }, input: source.input, fuel: fuelName, furnace: (finalFurnaces[0] || list[0])?.placed ? 'placed' : 'nearby', furnaces: finalFurnaces.length || list.length }
}

const smelt = defineSkill('smelt', async (bot, args) => {
  if (!args.item) throw new SkillError('smelt needs args.item (the output)', { code: 'FAILED' })
  return smeltItem(bot, { ...args, count: args.count ?? 1 })
}, { description: 'smelt items in a furnace (placing the carried one if none is nearby)' })

module.exports = Object.assign(smelt, { smeltItem, chooseFuel, split, fuelFor, preferredSmelterKind, itemMsForBlock })
