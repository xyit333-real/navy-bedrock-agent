'use strict'
// lava pools, bounded searches, fight-only retries, the
// dimension-change tick, the nether skill's restart after a death
const { describe, it } = require('node:test')
const assert = require('assert')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const portal = require('../src/skills/portal')
const nether = require('../src/skills/nether')
const u = require('../src/dims/util')

/** blocks by "x,y,z"; default: stone below y 63, grass at 63, air above */
function world (blocks = {}) {
  return (p) => {
    const f = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
    const name = blocks[`${f.x},${f.y},${f.z}`] ?? (f.y < 63 ? 'stone' : f.y === 63 ? 'grass_block' : 'air')
    const liquid = /lava|water/.test(name)
    return {
      name: name.replace(/:flowing$/, ''),
      position: f,
      boundingBox: liquid || name === 'air' ? 'empty' : 'block',
      getProperties: () => liquid ? { liquid_depth: name.endsWith(':flowing') ? 2 : 0 } : {}
    }
  }
}

describe('lava pools', () => {
  it('clusters connected lava blocks (diagonals included) into pools, largest first', () => {
    const a = [new Vec3(0, 62, 0), new Vec3(1, 62, 0), new Vec3(2, 62, 1)] // (1,0) → (2,1) diagonal
    const b = [new Vec3(10, 62, 10), new Vec3(10, 62, 11)]
    const clusters = portal.clusterPositions([...b, ...a])
    assert.strictEqual(clusters.length, 2)
    assert.strictEqual(clusters[0].length, 3)
    assert.strictEqual(clusters[1].length, 2)
  })

  it('a pool: its sources, the ones a bucket reaches (clear above), how many under the open sky', () => {
    const blocks = {}
    const lava = []
    for (let x = 0; x < 3; x++) {
      for (let z = 0; z < 3; z++) {
        blocks[`${x},63,${z}`] = 'lava'
        lava.push(new Vec3(x, 63, z))
      }
    }
    blocks['0,63,0'] = 'lava:flowing' // not a source
    blocks['1,64,1'] = 'stone' // covered: no bucket from above
    blocks['2,70,2'] = 'stone' // a roof high above: reachable, not under the sky
    const [pool] = portal.lavaPools(world(blocks), lava)
    assert.strictEqual(pool.size, 9)
    assert.strictEqual(pool.sources.length, 8)
    assert.strictEqual(pool.reachable.length, 7)
    assert.strictEqual(pool.sky, 6)
    assert.strictEqual(pool.key, '(0, 63, 0)')
  })

  it('a lava bucket is filled from a cell with no lava beside or under it', () => {
    const blocks = {}
    for (let x = 0; x < 4; x++) for (let z = 0; z < 4; z++) blocks[`${x},63,${z}`] = 'lava'
    const bot = { blockAt: world(blocks) }
    const goal = portal.lavaSafeGoal(bot, new Vec3(3, 63, 1), require('mineflayer-pathfinder').goals)
    assert.strictEqual(goal.isEnd(new Vec3(4, 64, 1)), false, 'the rim, next to the source')
    assert.strictEqual(goal.isEnd(new Vec3(5, 64, 1)), true, 'one block back, still in reach')
    assert.strictEqual(goal.isEnd(new Vec3(9, 64, 1)), false, 'out of reach')
    // a bank high above the pool: near the cell over the source, but the eyes are 4.8+ blocks from it (N1M5 #1)
    const bank = { ...blocks }
    for (let x = 5; x < 10; x++) for (let z = 0; z < 4; z++) for (const y of [64, 65]) bank[`${x},${y},${z}`] = 'dirt'
    const bankGoal = portal.lavaSafeGoal({ blockAt: world(bank) }, new Vec3(3, 63, 1), require('mineflayer-pathfinder').goals)
    assert.strictEqual(bankGoal.isEnd(new Vec3(5, 66, 1)), false, 'on a bank 3 blocks up, 2 out: out of reach')
    // a rim (a bank 1 up) over an emptied source's hole, 2 deep: the walk's momentum carried the bot into it (N1 seed 35)
    const rim = { ...blocks }
    for (let x = 5; x < 10; x++) for (let z = 0; z < 4; z++) rim[`${x},64,${z}`] = 'dirt'
    const goals = require('mineflayer-pathfinder').goals
    assert.strictEqual(portal.lavaSafeGoal({ blockAt: world(rim) }, new Vec3(3, 63, 2), goals).isEnd(new Vec3(5, 65, 1)), true, 'the rim, solid ground beside')
    const holed = { ...rim, '4,63,1': 'air' }
    assert.strictEqual(portal.dropBeside({ blockAt: world(holed) }, new Vec3(5, 65, 1)), true)
    assert.strictEqual(portal.lavaSafeGoal({ blockAt: world(holed) }, new Vec3(3, 63, 2), goals).isEnd(new Vec3(5, 65, 1)), false, 'the rim over the hole at (4, 63, 1)')
    // the pool's footprint (a 1-deep hole a taken source left, lava gone from around it): still not a fill spot
    const dry = { '3,63,1': 'air', '3,63,2': 'lava' }
    const avoid = new Set(['(3, 63, 1)', '(3, 63, 2)'])
    const dryGoal = portal.lavaSafeGoal({ blockAt: world(dry) }, new Vec3(3, 63, 2), goals, { avoid })
    assert.strictEqual(dryGoal.isEnd(new Vec3(4, 64, 0)), false, 'next to the dry hole')
    assert.strictEqual(dryGoal.isEnd(new Vec3(5, 64, 1)), true, 'two blocks off the footprint')
  })

  it('ranks open-sky pools first unless a cave pool is far nearer; skips given-up pools and pools with too few sources', () => {
    const pool = (key, x, n, sky) => ({ key, sky, center: new Vec3(x, 62, 0), reachable: Array.from({ length: n }, (_, i) => new Vec3(x + i, 62, 0)), sources: [] })
    const cave = pool('cave', 13, 40, 0) // run 4's pool next to the spawn: 13 blocks, no sky
    const open = pool('open', 58, 40, 20) // the surface pool 58 blocks away
    const from = new Vec3(0, 64, 0)
    assert.deepStrictEqual(portal.rankPools([cave, open], { from, need: 10 }).map((p) => p.key), ['open', 'cave'])
    assert.deepStrictEqual(portal.rankPools([cave, open], { from, need: 10, bad: new Set(['open']) }).map((p) => p.key), ['cave'])
    const tiny = pool('tiny', 2, 1, 1)
    assert.deepStrictEqual(portal.rankPools([tiny, open], { from, need: 10 }).map((p) => p.key), ['open'])
    // one cast left: a one-source pool next to the bot is fine
    assert.deepStrictEqual(portal.rankPools([tiny, open], { from, need: 1 }).map((p) => p.key), ['tiny', 'open'])
    // a deep cave lake / a ravine's lava floor (below y 40, sky or not) is never worth the walk
    const deep = { ...pool('deep', 5, 40, 0), center: new Vec3(5, -55, 0) }
    const ravine = { ...pool('ravine', 5, 200, 15), center: new Vec3(5, -31, 0) }
    assert.deepStrictEqual(portal.rankPools([deep, ravine, open], { from, need: 10 }).map((p) => p.key), ['open'])
  })
})

describe('bounded waits', () => {
  function guardLike ({ safety } = {}) {
    const g = new EventEmitter()
    g.busy = false
    if (safety) g.safety = { busy: null }
    g.idle = () => Promise.resolve()
    g.bot = new EventEmitter()
    return g
  }

  it('busyKind: the Agent safety\'s auto-eat claim is "eat", anything else (and combat.defend\'s guard) is "fight"', () => {
    const s = guardLike({ safety: true })
    assert.strictEqual(u.busyKind(s), null)
    s.busy = true
    s.safety.busy = { type: 'eat' }
    assert.strictEqual(u.busyKind(s), 'eat')
    s.safety.busy = { type: 'fight' }
    assert.strictEqual(u.busyKind(s), 'fight')
    const g = guardLike()
    g.busy = true
    assert.strictEqual(u.busyKind(g), 'fight')
    assert.strictEqual(u.busyKind(null), null)
  })

  it('fightGuarded runs an action again after a fight, not after an auto-eat claim (chain run 4\'s endless loop)', async () => {
    const g = guardLike({ safety: true })
    let calls = 0
    const r = await u.fightGuarded(g, async () => {
      if (++calls === 1) {
        g.busy = true; g.safety.busy = { type: 'fight' }; g.emit('busy', 'fight')
        g.busy = false; g.safety.busy = null
        throw new Error('path stopped')
      }
      return 'done'
    })
    assert.strictEqual(r, 'done')
    assert.strictEqual(calls, 2)
    calls = 0
    await assert.rejects(u.fightGuarded(g, async () => {
      calls++
      g.busy = true; g.safety.busy = { type: 'eat' }; g.emit('busy', 'eat')
      g.busy = false; g.safety.busy = null
      throw new Error('goto timed out')
    }), /goto timed out/)
    assert.strictEqual(calls, 1)
    // bounded by `retries`
    calls = 0
    await assert.rejects(u.fightGuarded(g, async () => {
      calls++
      g.busy = true; g.safety.busy = { type: 'fight' }; g.emit('busy', 'fight')
      g.busy = false; g.safety.busy = null
      throw new Error('again')
    }, { retries: 2 }), /again/)
    assert.strictEqual(calls, 3)
  })

  it('deadlineSignal aborts after its time (and with its parent), done() clears it', async () => {
    const d = u.deadlineSignal(undefined, 30)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.ok(d.signal.aborted)
    assert.ok(d.timedOut)
    const parent = new AbortController()
    const e = u.deadlineSignal(parent.signal, 10000)
    parent.abort()
    assert.ok(e.signal.aborted)
    assert.ok(!e.timedOut)
    e.done()
  })

  it('tick() ends on the lifecycle\'s dimension switch when no physics tick comes, and never rejects', async () => {
    const bot = new EventEmitter()
    bot.waitForTicks = () => new Promise(() => {}) // physics paused (changing dimension)
    const t0 = Date.now()
    const p = u.tick(bot, { ms: 5000 })
    setTimeout(() => bot.emit('game'), 20)
    await p
    assert.ok(Date.now() - t0 < 1000)
    assert.strictEqual(bot.listenerCount('game'), 0)
    const bot2 = new EventEmitter()
    bot2.waitForTicks = () => Promise.reject(new Error('Timeout waiting for 1 ticks'))
    await u.tick(bot2)
  })

  it('fillBucket gives up after `tries` walks with what it tried (chain run 2: 20 walks to unreachable water)', async () => {
    const bot = new EventEmitter()
    const blocks = {}
    for (let x = 0; x < 30; x++) blocks[`${x},63,20`] = 'water'
    const at = world(blocks)
    bot.blockAt = at
    bot.entity = { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 }
    bot.game = { dimension: 'overworld' }
    bot.registry = { blocksByName: { water: { id: 1 }, flowing_water: { id: 2 }, fire: { id: 3 } } }
    bot.findBlocks = () => []
    let walks = 0
    bot.pathfinder = {
      goto: async () => { walks++; const e = new Error('No path to the goal!'); e.name = 'NoPath'; throw e },
      stop () {},
      setGoal () {},
      setMovements () {}
    }
    const sources = Object.keys(blocks).map((k) => new Vec3(...k.split(',').map(Number)))
    // no registry on this fake: the pathfinder's Movements are not built
    const ensure = u.ensurePathfinder
    u.ensurePathfinder = () => ({ goals: require('mineflayer-pathfinder').goals, movements: {} })
    try {
      await assert.rejects(portal.fillBucket(bot, 'water', { sources, tries: 3, timeout: 60000 }), /could not fill a bucket with water \(3 sources tried/)
    } finally {
      u.ensurePathfinder = ensure
    }
    assert.ok(walks >= 3 && walks <= 6, `walks ${walks}`)
  })

  it('feed: eats while standing still until auto-eat would stop (food ≥ its minHunger)', async () => {
    const bot = new EventEmitter()
    bot.food = 4
    let stopped = 0
    bot.pathfinder = { stop () { stopped++ }, setGoal () {} }
    bot.clearControlStates = () => {}
    bot.inventory = { items: () => [{ name: 'rotten_flesh', count: 9 }] }
    let meals = 0
    bot.autoEat = {
      opts: { minHunger: 16, priority: 'saturation' },
      isEating: false,
      findBestChoices: (items) => items.filter((i) => i.name === 'rotten_flesh'),
      eat: async () => { meals++; bot.food += 4 }
    }
    await portal.feed(bot)
    assert.strictEqual(meals, 3)
    assert.ok(bot.food >= 16)
    assert.ok(stopped >= 3, 'the pathfinder stops before each meal')
    // nothing auto-eat may eat: no meal, no wait
    bot.food = 4
    bot.inventory = { items: () => [] }
    await portal.feed(bot)
    assert.strictEqual(meals, 3)
  })
})

describe('nether skill restarts', () => {
  function overworldBot (items = []) {
    const bot = new EventEmitter()
    bot.game = { dimension: 'overworld' }
    bot.entity = { position: new Vec3(0, 64, 0) }
    bot.inventory = { items: () => items }
    return bot
  }

  it('back in the overworld with nothing to mine (a death in the Nether respawned it there): home already', async () => {
    const r = await nether(overworldBot(), { targets: {}, returnHome: true })
    assert.strictEqual(r.returned, true)
    assert.strictEqual(r.already, 'overworld')
  })

  it('ores to mine but the pickaxe was lost: a clear error, not a trip into the Nether', async () => {
    await assert.rejects(nether(overworldBot([{ name: 'stone_sword', count: 1 }]), { targets: { quartz_ore: 3 } }), /no pickaxe for quartz_ore/)
    await assert.rejects(nether(overworldBot([{ name: 'iron_pickaxe', count: 1 }]), { targets: { ancient_debris: 1 } }), /no pickaxe for ancient_debris/)
  })
})

describe('night ahead', () => {
  const shelter = require('../src/dims/shelter')
  const at = (timeOfDay, armor = []) => ({ time: { timeOfDay, doDaylightCycle: true }, inventory: { slots: Object.assign(new Array(46).fill(null), armor) } })

  it('ticks to nightfall, 0 at night, no night without a daylight cycle', () => {
    assert.strictEqual(shelter.ticksToNight(at(9000)), 3800)
    assert.strictEqual(shelter.ticksToNight(at(15000)), 0)
    assert.strictEqual(shelter.ticksToNight(at(23500)), 0, 'dawn: the night\'s mobs are still out')
    assert.strictEqual(shelter.ticksToNight(at(100)), 12700)
    assert.strictEqual(shelter.ticksToNight({ time: { timeOfDay: 9000, doDaylightCycle: false } }), Infinity)
    assert.strictEqual(shelter.ticksToNight({}), Infinity)
  })

  it('the work ahead runs into the night only for an unarmored bot (M3\'s snapshot: ≈ 200 s of day left)', () => {
    assert.strictEqual(shelter.nightAhead(at(9000 + 1360), 5 * 60 * 1000), true)
    assert.strictEqual(shelter.nightAhead(at(1000), 5 * 60 * 1000), false)
    const armor = []
    armor[6] = { name: 'iron_chestplate' }
    armor[8] = { name: 'iron_boots' }
    assert.strictEqual(shelter.nightAhead(at(15000, armor), 5 * 60 * 1000), false)
  })
})

describe('retaliation next to the Agent\'s safety', () => {
  const { retaliate } = require('../src/dims/retaliate')

  function setup ({ mob = 'enderman', distance = 2, food = 20 } = {}) {
    const bot = new EventEmitter()
    bot.entity = { id: 0, position: new Vec3(0.5, 64, 0.5), onGround: true, height: 1.8, width: 0.6, type: 'player' }
    const enemy = { id: 1, name: mob, type: 'mob', position: new Vec3(0.5 + distance, 64, 0.5), height: 2.9, width: 0.6 }
    bot.entities = { 0: bot.entity, 1: enemy }
    bot.health = 20
    bot.food = food
    bot.blockAt = (p) => ({ name: p.y < 64 ? 'end_stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty', position: p.floored() })
    const runs = []
    const safety = { busy: null, enabled: true, run: (type, fn, target) => runs.push({ type, target }), fight: async () => 'killed' }
    const guard = { delegated: true, safety }
    return { bot, enemy, safety, guard, runs }
  }
  const hurt = async (bot) => { bot.emit('entityHurt', bot.entity); await new Promise((resolve) => setImmediate(resolve)) }

  it('a neutral mob in reach that hurt the bot is fought through the safety (Bedrock endermen send no swing)', async () => {
    const { bot, enemy, guard, runs } = setup()
    const stop = retaliate(bot, guard)
    await hurt(bot)
    assert.strictEqual(runs.length, 1)
    assert.strictEqual(runs[0].type, 'fight')
    assert.strictEqual(runs[0].target, enemy)
    stop()
    await hurt(bot)
    assert.strictEqual(runs.length, 1, 'stopped')
  })

  it('no blame for a fall, starving, a busy / paused safety, or combat.defend\'s own guard', async () => {
    let s = setup({ food: 0 })
    let stop = retaliate(s.bot, s.guard)
    await hurt(s.bot)
    assert.strictEqual(s.runs.length, 0, 'starving')
    stop()
    s = setup()
    stop = retaliate(s.bot, s.guard)
    s.bot.entity.onGround = false
    s.bot.entity.position = new Vec3(0.5, 70, 0.5)
    s.bot.emit('move')
    s.bot.entity.onGround = true
    s.bot.entity.position = new Vec3(0.5, 64, 0.5)
    s.bot.emit('move')
    await hurt(s.bot)
    assert.strictEqual(s.runs.length, 0, 'a 6-block fall')
    stop()
    s = setup()
    stop = retaliate(s.bot, s.guard)
    s.safety.enabled = false // a hunt paused the guard: it fights itself
    await hurt(s.bot)
    s.safety.enabled = true
    s.safety.busy = { type: 'fight' }
    await hurt(s.bot)
    assert.strictEqual(s.runs.length, 0)
    stop()
    s = setup()
    assert.strictEqual(typeof retaliate(s.bot, { delegated: false, busy: false }), 'function')
    await hurt(s.bot)
    assert.strictEqual(s.runs.length, 0)
  })

  it('the nether skill can walk back to a far portal (portal.travelTo is exported)', () => {
    assert.strictEqual(typeof portal.travelTo, 'function')
  })
})

describe('end skill: a death ends the phase', () => {
  it('endWatch aborts on the death / a spawn in another dimension, with the reason', () => {
    const end = require('../src/skills/end')
    const bot = new EventEmitter()
    bot.game = { dimension: 'the_end' }
    bot.entity = { position: new Vec3(95, -41, -3) }
    const w = end.endWatch(bot)
    bot.emit('spawn') // still in the End: nothing
    assert.ok(!w.signal.aborted)
    bot.emit('death')
    assert.ok(w.signal.aborted)
    assert.match(w.reason, /died in The End/)
    w.done()
    assert.strictEqual(bot.listenerCount('death'), 0)
    const w2 = end.endWatch(bot)
    bot.game.dimension = 'overworld'
    bot.emit('spawn')
    assert.match(w2.reason, /no longer in The End \(overworld\)/)
    w2.done()
  })
})

describe('phase 1 safety and world hardening', () => {
  const worldMod = require('../src/world')
  const navigate = require('../src/skills/navigate')
  const combat = require('../src/skills/combat')
  const { Safety } = require('../src/safety')
  const { setContext } = require('../src/skill')
  const { retaliate } = require('../src/dims/retaliate')

  it('world hazards and protected zones block passability, standing, and digging', () => {
    for (const h of ['fire', 'soul_fire', 'powder_snow', 'sweet_berry_bush', 'cobweb', 'portal']) {
      assert.strictEqual(worldMod.isPassable({ name: h, boundingBox: 'empty' }), false, `expected ${h} not passable`)
    }
    assert.strictEqual(worldMod.isPassable({ name: 'tall_grass', boundingBox: 'empty' }), true)

    for (const p of ['chest', 'ender_chest', 'shulker_box', 'undyed_shulker_box', 'cyan_shulker_box']) {
      assert.strictEqual(worldMod.isProtectedBlock(p), true, `expected ${p} protected`)
    }

    const blocks = {
      '0,63,0': 'magma',
      '1,63,0': 'stone',
      '5,64,5': 'torch',
      '6,64,5': 'red_shulker_box'
    }
    const bot = {
      game: { dimension: 'overworld' },
      blockAt: (pos) => {
        const f = pos.floored()
        const name = blocks[`${f.x},${f.y},${f.z}`] ?? (f.y < 63 ? 'stone' : 'air')
        const empty = name === 'air' || name === 'torch'
        return { name, position: f, boundingBox: empty ? 'empty' : 'block', diggable: name !== 'air' }
      }
    }
    setContext(bot, {
      agent: {
        state: {
          protectedZones: [{ name: 'home', dimension: 'overworld', min: { x: 4, y: 60, z: 4 }, max: { x: 8, y: 70, z: 8 } }]
        }
      }
    })
    assert.strictEqual(worldMod.standable(bot, new Vec3(0, 64, 0)), false, 'magma floor is not standable')
    assert.strictEqual(worldMod.standable(bot, new Vec3(1, 64, 0)), true, 'stone floor is standable')
    assert.strictEqual(worldMod.safeToDig(bot, new Vec3(5, 64, 5)), false, 'passable torch inside protected zone is not safeToDig')
    assert.strictEqual(worldMod.safeToDig(bot, new Vec3(6, 64, 5)), false, 'shulker box is never safeToDig')
  })

  it('throughDoor activates lower half on Bedrock upper doors, and digSafe enforces allowProtected', async () => {
    const activated = []
    let lowerOpen = 0
    const bot = {
      game: { dimension: 'overworld' },
      entity: { position: new Vec3(0.5, 65, 0.5), onGround: true, eyeHeight: 1.62 },
      inventory: { items: () => [], slots: [] },
      registry: { itemsByName: {}, blocksByName: {} },
      blockAt: (pos) => {
        const f = pos.floored()
        if (f.x === 1 && f.y === 65 && f.z === 0) {
          return { name: 'oak_door', position: f, boundingBox: 'block', diggable: true, getProperties: () => ({ upper_block_bit: 1, open_bit: 0 }) }
        }
        if (f.x === 1 && f.y === 64 && f.z === 0) {
          return { name: 'oak_door', position: f, boundingBox: 'block', diggable: true, getProperties: () => ({ upper_block_bit: 0, open_bit: lowerOpen }) }
        }
        const solid = f.y <= 64
        return { name: solid ? 'stone' : 'air', position: f, boundingBox: solid ? 'block' : 'empty', diggable: solid }
      },
      activateBlock: async (blk) => {
        activated.push(blk.position)
        if (blk.position.y === 64) lowerOpen = 1
      },
      lookAt: async () => {},
      setControlState: (ctrl, val) => {
        if (ctrl === 'forward' && val) {
          bot.entity.position = bot.entity.position.offset(1, 0, 0)
        }
      },
      waitForTicks: async () => {},
      dig: async () => {}
    }
    setContext(bot, {
      agent: {
        state: {
          protectedZones: [{ name: 'build', dimension: 'overworld', min: { x: 10, y: 60, z: 10 }, max: { x: 15, y: 70, z: 15 } }]
        }
      },
      log: () => {}
    })

    const opened = await navigate.throughDoor(bot, new Vec3(0, 65, 0))
    assert.strictEqual(opened, true)
    assert.strictEqual(activated.length, 1)
    assert.deepStrictEqual({ x: activated[0].x, y: activated[0].y, z: activated[0].z }, { x: 1, y: 64, z: 0 })

    const protStone = { name: 'stone', position: new Vec3(12, 63, 12), boundingBox: 'block', diggable: true }
    const origBlockAt = bot.blockAt
    bot.blockAt = (p) => p.floored().equals(protStone.position) ? protStone : origBlockAt(p)
    await assert.rejects(() => navigate.digSafe(bot, protStone), /refusing to dig protected block/)
    await navigate.digSafe(bot, protStone, undefined, { allowProtected: true })
  })

  it('Safety#digUp equips best pickaxe before checking digTime and refuses structure ceilings', async () => {
    const pick = { name: 'iron_pickaxe', type: 257, slot: 36 }
    let ceiling = 'stone'
    const bot = new EventEmitter()
    bot.health = 20
    bot.oxygenLevel = 4
    bot.heldItem = null
    bot.entity = { position: new Vec3(0.5, 60, 0.5), eyeHeight: 1.62 }
    bot.inventory = { items: () => [pick], slots: [] }
    bot.registry = {
      items: { 257: { id: 257, name: 'iron_pickaxe', harvestTools: {} } },
      blocksByName: { stone: { id: 1, harvestTools: { 257: true }, material: 'mineable/pickaxe' } }
    }
    bot.equip = async (item) => { bot.heldItem = item }
    bot.digTime = () => (bot.heldItem?.name === 'iron_pickaxe' ? 900 : 15000)
    bot.dig = async () => { ceiling = 'air' }
    bot.setControlState = () => {}
    bot.waitForTicks = async () => {
      if (ceiling === 'air') bot.entity.position = new Vec3(0.5, 62, 0.5)
    }
    bot.blockAt = (p) => {
      const f = p.floored()
      if (f.y === 62) {
        return {
          name: ceiling,
          type: 1,
          material: 'mineable/pickaxe',
          harvestTools: { 257: true },
          position: f,
          boundingBox: ceiling === 'air' ? 'empty' : 'block',
          diggable: ceiling !== 'air'
        }
      }
      if (f.y >= 63) return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
      return { name: 'water', position: f, boundingBox: 'empty', diggable: false }
    }

    const safety = new Safety(bot)
    // Structure ceiling (oak_planks) is refused
    ceiling = 'oak_planks'
    assert.strictEqual(await safety.digUp(), false)

    // Natural stone ceiling equips pickaxe BEFORE digTime check (900ms <= 6000ms) and digs out
    ceiling = 'stone'
    bot.heldItem = null
    assert.strictEqual(await safety.digUp(), true)
    assert.strictEqual(bot.heldItem?.name, 'iron_pickaxe')
  })

  it('Safety#runExclusive serializes external fights with token release and retaliate respects combatPaused', async () => {
    const bot = new EventEmitter()
    bot.entity = { id: 0, position: new Vec3(0.5, 64, 0.5), onGround: true, height: 1.8, width: 0.6, type: 'player' }
    const enderman = { id: 2, name: 'enderman', type: 'mob', position: new Vec3(2.0, 64, 0.5), height: 2.9, width: 0.6 }
    bot.entities = { 0: bot.entity, 2: enderman }
    bot.health = 20
    bot.food = 20
    bot.blockAt = (p) => ({ name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty', position: p.floored() })

    const safety = new Safety(bot)
    safety.enabled = true
    let ConcurrentRan = false
    const res = await safety.runExclusive('fight', async () => {
      assert.strictEqual(safety.busy?.type, 'fight')
      // Stale token cannot release active fight lock
      safety.release('fight', 999999)
      assert.strictEqual(safety.busy?.type, 'fight')
      const nested = await safety.runExclusive('fight', async () => { ConcurrentRan = true; return 'nested' })
      assert.strictEqual(nested, null)
      return 'won'
    })
    assert.strictEqual(res, 'won')
    assert.strictEqual(ConcurrentRan, false)
    assert.strictEqual(safety.busy, null)

    // retaliate does not trigger when safety.combatPaused is true
    let retaliated = 0
    safety.run = () => { retaliated++ }
    safety.fight = async () => 'killed'
    safety.combatPaused = true
    const stop = retaliate(bot, { delegated: true, safety })
    bot.emit('entityHurt', bot.entity)
    await new Promise((resolve) => setImmediate(resolve))
    assert.strictEqual(retaliated, 0)
    stop()
  })

  it('combat.fight does not deadlock in finally if an in-flight eat promise hangs', async () => {
    const origEat = u.eatIfNeeded
    let deactivated = 0
    u.eatIfNeeded = () => new Promise(() => {}) // hangs forever
    try {
      const bot = new EventEmitter()
      bot.health = 4
      bot.food = 10
      bot.controlState = {}
      bot.heldItem = { name: 'iron_sword' }
      bot.entity = { id: 0, position: new Vec3(0, 64, 0), eyeHeight: 1.62, onGround: true, isCollidedHorizontally: false, height: 1.8, width: 0.6 }
      const zombie = { id: 5, name: 'zombie', type: 'hostile', position: new Vec3(8, 64, 0), height: 1.95, width: 0.6 }
      bot.entities = { 0: bot.entity, 5: zombie }
      bot.inventory = { items: () => [{ name: 'iron_sword' }], slots: new Array(46).fill(null) }
      bot.blockAt = (p) => ({ name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty', position: p.floored() })
      bot.lookAt = async () => {}
      bot.setControlState = () => {}
      bot.clearControlStates = () => {}
      bot.deactivateItem = () => { deactivated++ }
      let ticks = 0
      bot.waitForTicks = async () => {
        if (++ticks >= 2) bot.emit('entityDead', zombie)
      }

      const t0 = Date.now()
      const res = await combat.fight(bot, zombie, { eat: true, retreatHealth: 8, safe: false, timeout: 5000 })
      assert.strictEqual(res.outcome, 'killed')
      assert.ok(deactivated >= 1, 'deactivateItem called to cancel hung meal')
      assert.ok(Date.now() - t0 < 2500, 'fight resolved promptly without hanging')
    } finally {
      u.eatIfNeeded = origEat
    }
  })
})

describe('phase 2 speed and caching optimizations', () => {
  const path = require('path')
  const worldMod = require('../src/world')
  const navigate = require('../src/skills/navigate')
  const digMod = require('../src/dig')
  const survive = require('../src/skills/survive')
  const { Safety } = require('../src/safety')
  const { Planner } = require('../src/planner')
  const knowledge = require('../src/knowledge')

  it('navigate.movements clones baseMovements on overrides without mutating base', () => {
    const { Movements } = require('mineflayer-pathfinder')
    const registry = require('prismarine-registry')('bedrock_1.26.51')
    const bot = Object.assign(new EventEmitter(), {
      registry,
      version: 'bedrock_1.26.51',
      entity: { position: new Vec3(0, 64, 0) },
      inventory: Object.assign(new EventEmitter(), { items: () => [], slots: [] }),
      pathfinder: { setGoal: () => {}, setMovements: () => {}, bestHarvestTool: () => null },
      loadPlugin: () => {},
      world: {}
    })
    const base = navigate.movements(bot)
    assert.ok(base instanceof Movements)
    assert.strictEqual(navigate.movements(bot), base)
    const custom = navigate.movements(bot, { canDig: false, exclusionAreasBreak: [() => 500] })
    assert.ok(custom instanceof Movements)
    assert.notStrictEqual(custom, base)
    assert.strictEqual(base.canDig, true)
    assert.strictEqual(custom.canDig, false)
    assert.strictEqual(custom.exclusionAreasBreak.length, base.exclusionAreasBreak.length + 1)
  })

  it('world.findBlocks early-exits filter once count is satisfied', () => {
    let filterCalls = 0
    const bot = {
      registry: { blocksByName: { stone: { id: 1 } } },
      findBlocks: () => Array.from({ length: 50 }, (_, i) => new Vec3(i, 64, 0))
    }
    const found = worldMod.findBlocks(bot, ['stone'], {
      count: 3,
      filter: () => { filterCalls++; return true }
    })
    assert.strictEqual(found.length, 3)
    assert.strictEqual(filterCalls, 3)
  })

  it('dig.nearStructure caches spatial scans on evented bots and invalidates on blockUpdate', () => {
    let reads = 0
    let blockName = 'stone'
    const bot = Object.assign(new EventEmitter(), {
      game: { dimension: 'overworld' },
      entity: { position: new Vec3(0, 64, 0) },
      registry: { blocksByName: {} },
      blockAt: (pos) => {
        reads++
        return { name: blockName, position: pos.floored(), boundingBox: 'block' }
      }
    })
    assert.strictEqual(digMod.nearStructure(bot, new Vec3(0, 64, 0)), false)
    const firstReads = reads
    assert.strictEqual(digMod.nearStructure(bot, new Vec3(0, 64, 0)), false)
    assert.strictEqual(reads, firstReads, 'repeat scan should hit TTL cache')

    blockName = 'chest'
    bot.emit('blockUpdate')
    assert.strictEqual(digMod.nearStructure(bot, new Vec3(0, 64, 0)), true)
    assert.ok(reads > firstReads, 'blockUpdate should invalidate cache')
  })

  it('Safety#airPocket and survive.dryColumn stop early on close concentric rings', () => {
    let airReads = 0
    const airBot = new EventEmitter()
    airBot.entity = { position: new Vec3(0.5, 60, 0.5) }
    airBot.blockAt = (pos) => {
      airReads++
      const f = pos.floored()
      if (f.x === 1 && f.z === 0 && f.y === 60) return { name: 'air', boundingBox: 'empty', position: f }
      if (f.x === 1 && f.z === 0 && f.y === 61) return { name: 'air', boundingBox: 'empty', position: f }
      if (f.x === 1 && f.z === 0 && f.y === 59) return { name: 'stone', boundingBox: 'block', position: f }
      return { name: 'water', boundingBox: 'empty', position: f }
    }
    const pocket = new Safety(airBot).airPocket(12)
    assert.deepStrictEqual({ x: pocket.x, y: pocket.y, z: pocket.z }, { x: 1, y: 60, z: 0 })
    assert.ok(airReads < 300, `expected concentric early exit (<300 reads), got ${airReads}`)

    let dryReads = 0
    const dryBot = {
      blockAt: (pos) => {
        dryReads++
        return { name: 'stone', boundingBox: 'block', position: pos.floored() }
      }
    }
    const dry = survive.dryColumn(dryBot, new Vec3(0, 62, 0), 16)
    assert.strictEqual(dry.x * dry.x + dry.z * dry.z, 1)
    assert.ok(dryReads < 4500, `expected concentric ring early exit for dryColumn, got ${dryReads}`)
  })

  it('planner.reachable omits furnace/fuels for non-smelted items and knowledge.recipesFor caches per bot', () => {
    const planner = new Planner({
      inventory: {},
      fuels: [{ name: 'coal', perItem: 8 }],
      recipes: (item) => item === 'stick'
        ? [{ result: { name: 'stick', count: 4 }, ingredients: { oak_planks: 2 }, requiresTable: false }]
        : item === 'oak_planks'
          ? [{ result: { name: 'oak_planks', count: 4 }, ingredients: { oak_log: 1 }, requiresTable: false }]
          : [],
      smelting: (item) => item === 'iron_ingot' ? [{ input: 'raw_iron', count: 1 }] : [],
      sources: () => [],
      mobs: () => [],
      stations: {}
    })
    const stickReach = planner.reachable('stick')
    assert.strictEqual(stickReach.has('furnace'), false)
    assert.strictEqual(stickReach.has('coal'), false)
    assert.strictEqual(stickReach.has('crafting_table'), false)
    const ironReach = planner.reachable('iron_ingot')
    assert.strictEqual(ironReach.has('furnace'), true)
    assert.strictEqual(ironReach.has('coal'), true)

    let recipeLookups = 0
    const reg = require('prismarine-registry')('bedrock_1.26.51')
    const rBot = {
      registry: reg,
      recipesAll: () => {
        recipeLookups++
        return []
      }
    }
    knowledge.recipesFor(rBot, 'stick')
    knowledge.recipesFor(rBot, 'stick')
    assert.strictEqual(recipeLookups, 1)
  })

  it('smeltItem reserves fuel when fuel equals input (2 oak_log -> charcoal) and dig.mineAt handles refilled falling sand', async () => {
    const stations = require('../src/stations')
    const smeltSkill = require('../src/skills/smelt')

    const origEnsureStation = stations.ensureStation
    const origPickUp = stations.pickUp
    const origGoto = navigate.goto
    const origIdle = u
    void origIdle
    try {
      const furnacePos = new Vec3(2, 64, 0)
      const fBlock = { name: 'furnace', position: furnacePos, boundingBox: 'block' }
      stations.ensureStation = async () => ({ block: fBlock, placed: false })
      stations.pickUp = async () => {}
      navigate.goto = async () => {}

      const bag = [{ type: 17, name: 'oak_log', count: 2 }]
      let inSlot = null
      let fuelSlot = null
      let outSlot = null
      const reg = {
        itemsByName: { oak_log: { id: 17 }, charcoal: { id: 263 } },
        blocksByName: { furnace: { id: 61 } }
      }
      const smeltBot = Object.assign(new EventEmitter(), {
        registry: reg,
        entity: { position: new Vec3(0, 64, 0), eyeHeight: 1.62 },
        currentWindow: null,
        blockAt: (p) => (p.floored().equals(furnacePos) ? fBlock : { name: 'stone', position: p.floored(), boundingBox: 'block' }),
        inventory: { items: () => bag, slots: [], emptySlotCount: () => 34 },
        openFurnace: async () => {
          if (inSlot && fuelSlot && !outSlot) {
            inSlot = null
            fuelSlot = null
            outSlot = { type: 263, name: 'charcoal', count: 1 }
          }
          const win = {
            fuel: 0,
            inputItem: () => inSlot,
            fuelItem: () => fuelSlot,
            outputItem: () => outSlot,
            putInput: async (_id, _meta, count) => {
              const stack = bag.find(s => s.name === 'oak_log')
              stack.count -= count
              inSlot = { type: 17, name: 'oak_log', count }
            },
            putFuel: async (_id, _meta, count) => {
              const stack = bag.find(s => s.name === 'oak_log')
              stack.count -= count
              fuelSlot = { type: 17, name: 'oak_log', count }
            },
            takeOutput: async () => {
              if (outSlot) {
                bag.push({ ...outSlot })
                outSlot = null
              }
            },
            takeInput: async () => {},
            takeFuel: async () => {},
            close: () => { smeltBot.currentWindow = null }
          }
          smeltBot.currentWindow = win
          return win
        }
      })

      const smeltedRes = await smeltSkill.smeltItem(smeltBot, { item: 'charcoal', count: 1 })
      assert.strictEqual(smeltedRes.smelted.charcoal, 1)
      assert.strictEqual(smeltedRes.fuel, 'oak_log')
    } finally {
      stations.ensureStation = origEnsureStation
      stations.pickUp = origPickUp
      navigate.goto = origGoto
    }

    // dig.mineAt should return true when falling sand immediately refills the target block
    const sandPos = new Vec3(1, 64, 0)
    let dugCalled = 0
    const sandBot = Object.assign(new EventEmitter(), {
      entity: { position: new Vec3(0, 64, 0), eyeHeight: 1.62 },
      entities: {},
      registry: { itemsByName: { sand: { id: 12 } } },
      inventory: { items: () => [], slots: [], emptySlotCount: () => 35 },
      blockAt: (p) => {
        const f = p.floored()
        if (f.x === 1 && (f.y === 64 || f.y === 65) && f.z === 0) {
          return { name: 'sand', position: f, boundingBox: 'block', diggable: true }
        }
        return { name: f.y < 64 ? 'stone' : 'air', position: f, boundingBox: f.y < 64 ? 'block' : 'empty', diggable: true }
      },
      canDigBlock: () => true,
      dig: async () => { dugCalled++ },
      waitForTicks: async () => {}
    })
    const minedOk = await digMod.mineAt(sandBot, sandPos, { pickup: false })
    assert.strictEqual(dugCalled, 1)
    assert.strictEqual(minedOk, true)
  })
})

describe('Phase 4 lifecycle caps, cancellation, and WeakMap hooks', () => {
  it('cleans up bot/safety listeners on stop(), enforces task/death/intervention caps, and tracks startedAtMs', async () => {
    const { Agent } = require('../src/runner')
    const { Safety } = require('../src/safety')
    const navigateMod = require('../src/skills/navigate')
    const origMovements = navigateMod.movements
    navigateMod.movements = () => ({})
    try {
      const bot = Object.assign(new EventEmitter(), {
        username: 'CapBot',
        health: 20,
        food: 20,
        oxygenLevel: 20,
        entity: { position: new Vec3(0, 64, 0) },
        entities: {},
        game: { gameMode: 'survival', dimension: 'overworld' },
        inventory: { items: () => [], slots: [] },
        registry: { blocksByName: {}, itemsByName: {} },
        blockAt: () => ({ name: 'stone' }),
        waitForChunksToLoad: async () => {},
        waitForTicks: async () => {},
        clearControlStates: () => {},
        loadPlugin: () => {},
        pathfinder: { setGoal: () => {}, setMovements: () => {} },
        tool: {},
        collectBlock: {},
        armorManager: {},
        pvp: {}
      })

      const agent = new Agent({
        bot,
        autoEat: false,
        safety: { maxInterventions: 2 },
        maxTasks: 2,
        maxDeaths: 2,
        skills: { noop: async () => 'done' }
      })
      await agent.start()
      assert.ok(bot.listenerCount('death') >= 1)
      assert.ok(bot.listenerCount('health') >= 1)
      assert.ok(bot.listenerCount('blockUpdate') >= 1)
      assert.strictEqual(agent.safety.listenerCount('intervention'), 1)

      await agent.run('noop')
      await agent.run('noop')
      await agent.run('noop')
      assert.strictEqual(agent.tasks.length, 2)

      agent.onDeath()
      agent.onDeath()
      agent.onDeath()
      assert.strictEqual(agent.deaths.length, 2)

      agent.event('mine', { block: 'iron_ore', at: { x: 1, y: 2, z: 3 } })
      assert.strictEqual(agent._mined.size, 1)

      await agent.stop()
      assert.strictEqual(bot.listenerCount('death'), 0)
      assert.strictEqual(bot.listenerCount('health'), 0)
      assert.strictEqual(bot.listenerCount('blockUpdate'), 0)
      assert.strictEqual(agent.safety.listenerCount('intervention'), 0)
      assert.strictEqual(agent._mined.size, 0)

      // Safety intervention cap & numeric startedAtMs
      const saf = new Safety(bot, { maxInterventions: 2 })
      saf.run('fight', async () => 'ok')
      await saf.idle()
      saf.run('fight', async () => 'ok')
      await saf.idle()
      saf.run('fight', async () => 'ok')
      await saf.idle()
      assert.strictEqual(saf.interventions.length, 2)
      assert.strictEqual(saf.interventionCount, 3)
      assert.strictEqual(typeof saf.interventions[0].startedAtMs, 'number')
    } finally {
      navigateMod.movements = origMovements
    }
  })

  it('supports Agent#run({ signal }), cancelTask, isRunning/isRecovering, submodule exports, and WeakMap hooks', async () => {
    const pkg = require('../index')
    const skillMod = require('../src/skill')

    for (const key of ['Agent', 'dig', 'stations', 'safety', 'combat', 'navigate', 'survive', 'rest']) {
      assert.ok(pkg[key] !== undefined, `missing package export: ${key}`)
    }

    const hookBot = {}
    const lightFn = () => true
    skillMod.setAutoLight(hookBot, lightFn)
    skillMod.setPreserveOrePickaxe(hookBot, true)
    assert.strictEqual(skillMod.getAutoLight(hookBot), lightFn)
    assert.strictEqual(skillMod.isPreserveOrePickaxe(hookBot), true)
    assert.strictEqual('_autoLight' in hookBot, false)
    assert.strictEqual('_preserveOrePickaxe' in hookBot, false)
    skillMod.setAutoLight(hookBot, null)
    skillMod.setPreserveOrePickaxe(hookBot, false)
    assert.strictEqual(skillMod.getAutoLight(hookBot), null)
    assert.strictEqual(skillMod.isPreserveOrePickaxe(hookBot), false)

    const bot = {
      pathfinder: { setGoal: () => {} },
      clearControlStates: () => {},
      inventory: { items: () => [], slots: [] }
    }
    const agent = new pkg.Agent({
      bot,
      safety: false,
      skills: {
        waitAbort: async (_b, { signal }) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true })
        })
      }
    })
    assert.strictEqual(agent.isRunning, false)
    assert.strictEqual(agent.isRecovering, false)

    const ac = new AbortController()
    const p1 = agent.run('waitAbort', {}, { signal: ac.signal, retries: 0 })
    assert.strictEqual(agent.isRunning, true)
    ac.abort(new Error('external cancel'))
    await assert.rejects(() => p1, /external cancel/)
    assert.strictEqual(agent.isRunning, false)

    const p2 = agent.run('waitAbort', {}, { retries: 0 })
    assert.strictEqual(agent.isRunning, true)
    agent.cancelTask('manual cancel')
    await assert.rejects(() => p2, /manual cancel/)
    assert.strictEqual(agent.isRunning, false)
  })

  it('registers custom add-on doors (poplar_door) in movements.openable and toggles throughDoor on unknown open state', async () => {
    const navigateMod = require('../src/skills/navigate')
    const registry = require('prismarine-registry')('bedrock_1.26.51')
    const customBlocks = {
      ...registry.blocksByName,
      poplar_door: { id: 9876, name: 'poplar_door', boundingBox: 'block' }
    }
    const movBot = Object.assign(new EventEmitter(), {
      registry: { ...registry, blocksByName: customBlocks },
      version: 'bedrock_1.26.51',
      entity: { position: new Vec3(0, 64, 0) },
      inventory: Object.assign(new EventEmitter(), { items: () => [], slots: [] }),
      pathfinder: { setGoal: () => {}, setMovements: () => {}, bestHarvestTool: () => null },
      loadPlugin: () => {},
      world: {}
    })
    const moves = navigateMod.movements(movBot)
    assert.strictEqual(moves.openable.has(9876), true, 'custom poplar_door must be registered in movements.openable')
    assert.strictEqual(moves.blocksCantBreak.has(9876), true, 'custom poplar_door must remain unbreakable')

    // Custom poplar_door omits open_bit: first click closes an already-open door, second toggle re-opens it
    let doorOpen = true
    let activateCalls = 0
    const doorPos = new Vec3(1, 64, 0)
    const doorBot = {
      entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62, onGround: true },
      blockAt: (p) => {
        const f = p.floored()
        if (f.y < 64) return { name: 'stone', position: f, boundingBox: 'block' }
        if (f.x === 1 && f.z === 0 && (f.y === 64 || f.y === 65)) {
          return {
            name: 'poplar_door',
            position: f,
            boundingBox: 'block',
            getProperties: () => ({ upper_block_bit: f.y === 65 ? 1 : 0 }) // no open_bit!
          }
        }
        return { name: 'air', position: f, boundingBox: 'empty' }
      },
      activateBlock: async () => {
        activateCalls++
        doorOpen = !doorOpen
      },
      lookAt: async () => {},
      setControlState: (ctrl, val) => {
        if (ctrl === 'forward' && val && doorOpen) {
          doorBot.entity.position = doorBot.entity.position.offset(1, 0, 0)
        }
      },
      waitForTicks: async () => {}
    }
    const passed = await navigateMod.throughDoor(doorBot, new Vec3(0, 64, 0), undefined, new Vec3(5, 64, 0))
    assert.strictEqual(passed, true)
    assert.strictEqual(activateCalls, 2, 'should toggle custom door a second time after first click closed it')
    assert.strictEqual(doorBot.entity.position.floored().x, 2)
  })

  it('dig.pickupNear breaks blocking tree leaves for dropped logs and gather(log) counts collected inventory logs', async () => {
    const digMod = require('../src/dig')
    const navigateMod = require('../src/skills/navigate')
    const gatherSkill = require('../src/skills/gather')

    const origGoto = navigateMod.goto
    const origStepTo = navigateMod.stepTo
    const origDigSafe = navigateMod.digSafe
    const origMoves = navigateMod.movements
    const origCollect = digMod.collectBlocks
    try {
      navigateMod.movements = () => ({})
      const dugLeaves = []
      const dropPos = new Vec3(2.5, 64, 0.5)
      const leafPos = new Vec3(1, 64, 0)
      let leafCleared = false
      const pickupBot = {
        entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 },
        entities: {
          77: { id: 77, name: 'item_entity', position: dropPos, getDroppedItem: () => ({ name: 'oak_log' }) }
        },
        inventory: { items: () => [], slots: [] },
        blockAt: (p) => {
          const f = p.floored()
          if (f.equals(leafPos) && !leafCleared) {
            return { name: 'oak_leaves', position: f, boundingBox: 'block', diggable: true }
          }
          if (f.y < 64) return { name: 'grass_block', position: f, boundingBox: 'block', diggable: true }
          return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
        },
        canDigBlock: () => true,
        waitForTicks: async () => {}
      }
      navigateMod.goto = async () => {
        if (!leafCleared) throw Object.assign(new Error('No path'), { code: 'NO_PATH' })
        delete pickupBot.entities[77]
      }
      navigateMod.digSafe = async (_b, blk) => {
        dugLeaves.push(blk.name)
        leafCleared = true
      }
      navigateMod.stepTo = async (b, cell) => {
        b.entity.position = cell.offset(0.5, 0, 0.5)
        delete b.entities[77]
        return true
      }
      await digMod.pickupNear(pickupBot, dropPos, { item: 'oak_log', radius: 4, wait: 100, timeout: 3000 })
      assert.deepStrictEqual(dugLeaves, ['oak_leaves'], 'pickupNear must dig blocking oak_leaves to reach dropped log')
      assert.strictEqual(pickupBot.entities[77], undefined, 'drop should be collected after clearing leaves')

      // gather({ item: 'log' }) passes itemMatch predicate to collectBlocks so dug-but-uncollected logs do not satisfy count
      let capturedOpts = null
      digMod.collectBlocks = async (_b, opts) => {
        capturedOpts = opts
        return { mined: { oak_log: 2 }, collected: { oak_log: 2 }, ms: 1 }
      }
      const gBot = {
        registry: { blocksByName: { oak_log: { id: 17, harvestTools: null } } },
        inventory: { items: () => [], slots: [] }
      }
      await gatherSkill.run(gBot, { item: 'log', count: 2, obtainTool: false }, 'gather')
      assert.strictEqual(capturedOpts.item, null)
      assert.strictEqual(typeof capturedOpts.itemMatch, 'function')
      assert.strictEqual(capturedOpts.itemMatch('oak_log'), true)
      assert.strictEqual(capturedOpts.itemMatch('poplar_log'), true)
      assert.strictEqual(capturedOpts.itemMatch('stripped_oak_log'), false)
      assert.strictEqual(capturedOpts.itemMatch('oak_planks'), false)
    } finally {
      navigateMod.goto = origGoto
      navigateMod.stepTo = origStepTo
      navigateMod.digSafe = origDigSafe
      navigateMod.movements = origMoves
      digMod.collectBlocks = origCollect
    }
  })

  it('survive.surface refuses bare-handed stone digging and refuses vertical shafts under overhead protected zones', async () => {
    const surviveMod = require('../src/skills/survive')
    const navigateMod = require('../src/skills/navigate')
    const { setContext } = require('../src/skill')
    const origGoto = navigateMod.goto
    const origMoves = navigateMod.movements
    let dugCount = 0
    try {
      navigateMod.movements = () => ({ canDig: false })
      navigateMod.goto = async () => { throw new Error('NoPath') }

      const makeCaveBot = (invItems, zones = []) => {
        const b = {
          game: { dimension: 'overworld' },
          entity: { position: new Vec3(1613.5, 16, 1786.5), eyeHeight: 1.62, onGround: true, isInWater: false },
          registry: { blocksByName: {}, itemsByName: {} },
          inventory: { items: () => invItems, slots: [] },
          blockAt: (p) => {
            const f = p.floored()
            if (f.y >= 75) return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
            if (f.x === 1613 && f.z === 1786 && (f.y === 16 || f.y === 17)) {
              return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
            }
            return { name: 'deepslate', position: f, boundingBox: 'block', diggable: true }
          },
          dig: async () => { dugCount++ },
          setControlState: () => {},
          clearControlStates: () => {},
          waitForTicks: async () => {}
        }
        setContext(b, { agent: { state: { protectedZones: zones } }, log: () => {}, progress: () => {} })
        return b
      }

      // 1. Bare-handed bot under deepslate: refuses to punch rock with fists (MISSING)
      const bareBot = makeCaveBot([{ name: 'cobblestone', count: 32 }], [])
      await assert.rejects(() => surviveMod.surface(bareBot, { timeout: 5000 }), (err) => err.code === 'MISSING' && /without a pickaxe/i.test(err.message))
      assert.strictEqual(dugCount, 0, 'must not dig deepslate bare-handed')

      // 2. Pickaxe-equipped bot at Y=16 directly under Yurt Civilization (Y=28..128): refuses vertical shaft (UNSAFE)
      const zones = [{ name: 'Yurt Civilization', dimension: 'overworld', min: { x: 1558, y: 28, z: 1656 }, max: { x: 1814, y: 128, z: 1912 } }]
      const pickBot = makeCaveBot([{ name: 'iron_pickaxe', count: 1 }, { name: 'cobblestone', count: 32 }], zones)
      assert.strictEqual(surviveMod.columnProtected(pickBot, 1613, 1786, 16), true)
      await assert.rejects(() => surviveMod.surface(pickBot, { timeout: 5000 }), (err) => err.code === 'UNSAFE' && /protected zone overhead/i.test(err.message))
      assert.strictEqual(dugCount, 0, 'must not dig vertical shaft underneath a protected zone')
    } finally {
      navigateMod.goto = origGoto
      navigateMod.movements = origMoves
    }
  })

  it('throughDoor escapes when trapped inside a closed custom add-on door cell (e.g. poplar_door at feet)', async () => {
    const navigateMod = require('../src/skills/navigate')
    const { setContext } = require('../src/skill')

    const makeDoorBot = ({ initiallyOpen = false, invertToggle = false } = {}) => {
      let doorOpen = initiallyOpen
      let activations = 0
      const pos = new Vec3(1676.6, 74, 1793.5)
      let lookTarget = null
      let forward = false

      const b = {
        entity: { position: pos, eyeHeight: 1.62, onGround: true },
        blockAt: (p) => {
          const f = p.floored()
          if (f.y < 74) return { name: 'smooth_stone', position: f, boundingBox: 'block', diggable: true }
          if (f.x === 1676 && f.z === 1793 && (f.y === 74 || f.y === 75)) {
            return {
              name: 'poplar_door',
              position: f,
              boundingBox: doorOpen ? 'empty' : 'block',
              getProperties: () => ({ upper_block_bit: f.y === 75 }) // omits open_bit like custom add-on doors
            }
          }
          if ((f.x === 1675 || f.x === 1677) && f.z === 1793 && f.y >= 74 && f.y <= 75) {
            return { name: 'deepslate_tiles', position: f, boundingBox: 'block', diggable: true }
          }
          return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
        },
        activateBlock: async () => {
          activations++
          if (invertToggle) {
            // 1st toggle fails to open (or closes if initially open), 2nd toggle opens
            doorOpen = activations >= 2
          } else {
            doorOpen = !doorOpen
          }
        },
        lookAt: async (t) => { lookTarget = t },
        setControlState: (ctrl, val) => {
          if (ctrl === 'forward') forward = val
        },
        waitForTicks: async () => {
          if (forward && doorOpen && lookTarget) {
            const dx = lookTarget.x - b.entity.position.x
            const dz = lookTarget.z - b.entity.position.z
            const len = Math.hypot(dx, dz) || 1
            b.entity.position = b.entity.position.offset((dx / len) * 0.45, 0, (dz / len) * 0.45)
          }
        }
      }
      setContext(b, { agent: {}, log: () => {}, progress: () => {} })
      return { bot: b, getActivations: () => activations }
    }

    // 1. Standard closed custom door at feet: 1 activate opens it and steps North toward vinifishy (1691, 79, 1769)
    const { bot: bot1, getActivations: act1 } = makeDoorBot({ initiallyOpen: false, invertToggle: false })
    const toward = new Vec3(1691, 79, 1769)
    const ok1 = await navigateMod.throughDoor(bot1, bot1.entity.position.floored(), undefined, toward)
    assert.strictEqual(ok1, true)
    assert.strictEqual(act1(), 1)
    assert.deepStrictEqual(bot1.entity.position.floored(), new Vec3(1676, 74, 1792), 'must exit North toward vinifishy')

    // 2. Inverted/initially-open custom door without open_bit: first toggle closes it, retry toggle re-opens and exits North
    const { bot: bot2, getActivations: act2 } = makeDoorBot({ initiallyOpen: true, invertToggle: true })
    const ok2 = await navigateMod.throughDoor(bot2, bot2.entity.position.floored(), undefined, toward)
    assert.strictEqual(ok2, true)
    assert.strictEqual(act2(), 2)
    assert.deepStrictEqual(bot2.entity.position.floored(), new Vec3(1676, 74, 1792))
  })

  it('ignores player chat messages in Agent death-message detector while recording real death messages', async () => {
    const { Agent } = require('../src/runner')
    const navigateMod = require('../src/skills/navigate')
    const origMovements = navigateMod.movements
    navigateMod.movements = () => ({})
    const bot = Object.assign(new EventEmitter(), {
      username: 'NavyBench6484',
      health: 20,
      food: 20,
      oxygenLevel: 20,
      entity: { position: new Vec3(0, 64, 0) },
      entities: {},
      game: { gameMode: 'survival', dimension: 'overworld' },
      inventory: { items: () => [], slots: [] },
      registry: { blocksByName: {}, itemsByName: {} },
      blockAt: () => ({ name: 'stone' }),
      waitForChunksToLoad: async () => {},
      waitForTicks: async () => {},
      clearControlStates: () => {},
      loadPlugin: () => {},
      pathfinder: { setGoal: () => {}, setMovements: () => {} },
      tool: {},
      collectBlock: {},
      armorManager: {},
      pvp: {}
    })
    const agent = new Agent({ bot, autoEat: false, safety: false })
    try {
      await agent.start()
      bot.emit('messagestr', '<NavyBench6484> Affirmative. Delivering a lava bucket to jank.')
      bot.emit('messagestr', '<vinifishy> NavyBench6484 fell off?')
      assert.strictEqual(agent.events.filter((e) => e.type === 'death-message').length, 0)

      bot.emit('messagestr', 'NavyBench6484 tried to swim in lava')
      const deathMsgs = agent.events.filter((e) => e.type === 'death-message')
      assert.strictEqual(deathMsgs.length, 1)
      assert.strictEqual(deathMsgs[0].msg, 'NavyBench6484 tried to swim in lava')
    } finally {
      await agent.stop().catch(() => {})
      navigateMod.movements = origMovements
    }
  })

  it('v1.8.1: treats zombie villagers as non-hostile, conserves iron pickaxes with copper/stone, never mines placed torches, and allows mining near deep supply chests', () => {
    const combat = require('../src/skills/combat')
    const inv = require('../src/inventory')
    const { setPreserveOrePickaxe } = require('../src/skill')
    const knowledge = require('../src/knowledge')
    const dig = require('../src/dig')

    // 1. Zombie villagers are strictly non-hostile (even when marked Hostile mobs)
    assert.strictEqual(combat.isHostile({ name: 'zombie_villager', kind: 'Hostile mobs', type: 'hostile' }), false)
    assert.strictEqual(combat.isHostile({ name: 'zombie_villager_v2', kind: 'Hostile mobs', type: 'hostile' }), false)
    assert.strictEqual(combat.isHostile({ name: 'zombie', kind: 'Hostile mobs', type: 'hostile' }), true)

    // 2. Iron pickaxe conservation works with >1 iron pickaxe and prefers copper_pickaxe -> stone_pickaxe on workhorse rock
    const mockPickRegistry = {
      items: {
        1: { name: 'stone_pickaxe' },
        2: { name: 'copper_pickaxe' },
        3: { name: 'iron_pickaxe' },
        4: { name: 'diamond_pickaxe' }
      }
    }
    const makePickBot = (items) => ({
      registry: mockPickRegistry,
      inventory: { items: () => items }
    })
    const pickBlock = (name, harvestTools) => ({ name, material: 'mineable/pickaxe', harvestTools })
    const twoIronPlusCopper = makePickBot([
      { name: 'iron_pickaxe', count: 1 },
      { name: 'iron_pickaxe', count: 1 },
      { name: 'copper_pickaxe', count: 1 },
      { name: 'stone_pickaxe', count: 1 }
    ])
    setPreserveOrePickaxe(twoIronPlusCopper, true)
    try {
      assert.strictEqual(inv.bestToolFor(twoIronPlusCopper, pickBlock('deepslate'))?.name, 'copper_pickaxe')
      assert.strictEqual(inv.bestToolFor(twoIronPlusCopper, pickBlock('stone'))?.name, 'copper_pickaxe')
      assert.strictEqual(inv.bestToolFor(twoIronPlusCopper, pickBlock('deepslate_iron_ore', { 1: true, 2: true, 3: true, 4: true }))?.name, 'copper_pickaxe')
      assert.strictEqual(inv.bestToolFor(twoIronPlusCopper, pickBlock('coal_ore'))?.name, 'copper_pickaxe')
      assert.strictEqual(inv.bestToolFor(twoIronPlusCopper, pickBlock('deepslate_diamond_ore', { 3: true, 4: true }))?.name, 'iron_pickaxe')
      assert.strictEqual(inv.bestToolFor(twoIronPlusCopper, pickBlock('deepslate_gold_ore', { 3: true, 4: true }))?.name, 'iron_pickaxe')
      assert.strictEqual(inv.bestToolFor(twoIronPlusCopper, pickBlock('deepslate_redstone_ore', { 3: true, 4: true }))?.name, 'iron_pickaxe')
    } finally {
      setPreserveOrePickaxe(twoIronPlusCopper, false)
    }

    const twoIronPlusStone = makePickBot([
      { name: 'iron_pickaxe', count: 1 },
      { name: 'iron_pickaxe', count: 1 },
      { name: 'stone_pickaxe', count: 1 }
    ])
    setPreserveOrePickaxe(twoIronPlusStone, true)
    try {
      assert.strictEqual(inv.bestToolFor(twoIronPlusStone, pickBlock('deepslate'))?.name, 'stone_pickaxe')
      assert.strictEqual(inv.bestToolFor(twoIronPlusStone, pickBlock('deepslate_iron_ore', { 1: true, 2: true, 3: true, 4: true }))?.name, 'stone_pickaxe')
      assert.strictEqual(inv.bestToolFor(twoIronPlusStone, pickBlock('deepslate_diamond_ore', { 3: true, 4: true }))?.name, 'iron_pickaxe')
    } finally {
      setPreserveOrePickaxe(twoIronPlusStone, false)
    }

    // 3. Placed torches / workstations are never returned as harvestable blocks for obtain('torch')
    const blocksByName = {
      torch: { id: 50, name: 'torch', diggable: true, hardness: 0, drops: [50] },
      wall_torch: { id: 51, name: 'wall_torch', diggable: true, hardness: 0, drops: [50] },
      coal_ore: { id: 16, name: 'coal_ore', diggable: true, hardness: 3, material: 'mineable/pickaxe', drops: [263] }
    }
    const mockRegistry = {
      items: { 50: { id: 50, name: 'torch' }, 263: { id: 263, name: 'coal' } },
      itemsByName: { torch: { id: 50, name: 'torch' }, coal: { id: 263, name: 'coal' } },
      blocksByName,
      blocksArray: Object.values(blocksByName)
    }
    assert.deepStrictEqual(knowledge.blocksDropping(mockRegistry, 'torch'), [])
    assert.deepStrictEqual(knowledge.blocksDropping(mockRegistry, 'coal').map(b => b.block), ['coal_ore'])

    // 4. Deep underground supply camp (double chest + crafting table at y=-59) is not flagged as a house structure
    const makeWorldBot = (overrides) => ({
      blockAt: (p) => {
        const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
        return { name: overrides[key] || 'deepslate' }
      }
    })
    const deepCampBot = makeWorldBot({
      '1527,-59,1779': 'chest',
      '1528,-59,1779': 'chest',
      '1526,-59,1779': 'crafting_table'
    })
    assert.strictEqual(dig.nearStructure(deepCampBot, new Vec3(1527, -59, 1781)), false)

    // Surface chests or deep structures with >=2 architectural blocks still refuse digging
    const surfaceChestBot = makeWorldBot({
      '1527,64,1779': 'chest',
      '1528,64,1779': 'chest'
    })
    assert.strictEqual(dig.nearStructure(surfaceChestBot, new Vec3(1527, 64, 1781)), true)

    const deepHouseBot = makeWorldBot({
      '1527,-59,1779': 'chest',
      '1528,-59,1779': 'oak_planks',
      '1529,-59,1779': 'oak_planks'
    })
    assert.strictEqual(dig.nearStructure(deepHouseBot, new Vec3(1527, -59, 1781)), true)
  })

  it('v1.8.2: dig.pickupNear drops ceiling-ledge ore items by digging the single support rock below them', async () => {
    const dig = require('../src/dig')
    const navigateMod = require('../src/skills/navigate')
    const origDigSafe = navigateMod.digSafe
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const dugSupports = []
    let collectedCount = 0
    const dropEntity = {
      id: 901,
      name: 'item',
      position: new Vec3(10.5, 18.2, 10.5),
      getDroppedItem: () => ({ name: 'raw_iron' })
    }
    const ledgeBot = {
      entity: { position: new Vec3(10.5, 16, 9.5) },
      entities: { 901: dropEntity },
      inventory: {
        items: () => collectedCount > 0 ? [{ name: 'raw_iron', count: collectedCount }] : [],
        slots: new Array(46).fill(null)
      },
      registry: { items: {}, blocksByName: {} },
      blockAt: (p) => {
        const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
        if (f.x === 10 && f.y === 17 && f.z === 10 && !dugSupports.length) {
          return { name: 'stone', position: f, boundingBox: 'block', diggable: true, material: 'mineable/pickaxe' }
        }
        return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
      },
      canDigBlock: () => true,
      waitForTicks: async () => {
        if (dugSupports.length && ledgeBot.entities[901]) {
          // Support block was dug -> ore falls to floor and gets picked up
          dropEntity.position = new Vec3(10.5, 16.2, 10.2)
          delete ledgeBot.entities[901]
          collectedCount = 1
        }
      }
    }
    navigateMod.movements = () => ({})
    navigateMod.goto = async () => ({ reached: true })
    navigateMod.digSafe = async (_b, blk) => {
      dugSupports.push(`${blk.position.x},${blk.position.y},${blk.position.z}`)
      return true
    }
    try {
      const ok = await dig.pickupNear(ledgeBot, new Vec3(10.5, 16, 9.5), { radius: 4, item: 'raw_iron', wait: 200, timeout: 3000 })
      assert.strictEqual(ok, true)
      assert.deepStrictEqual(dugSupports, ['10,17,10'], 'must dig the single support stone beneath ceiling-ledge ore drop')
    } finally {
      navigateMod.digSafe = origDigSafe
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
    }
  })
})
