'use strict'
const { describe, it } = require('node:test')
const assert = require('assert')
const { runSkill, runScenario, skills, isWorthRecovering } = require('..')
const { Vec3 } = require('vec3')
const survive = require('../src/skills/survive')

const SKILLS = ['navigate', 'explore', 'gather', 'craft', 'smelt', 'mine', 'build', 'obtain', 'combat', 'portal', 'nether', 'end']

describe('@bedboo/agent runner', () => {
  it('auto-discovers every skill file with the `async (bot, args) => result` shape', () => {
    for (const name of SKILLS) assert.ok(Object.hasOwn(skills, name), `skill ${name} registered`)
    for (const [name, skill] of Object.entries(skills)) {
      assert.strictEqual(typeof skill, 'function', name)
      assert.strictEqual(skill.length, 2, `${name} takes (bot, args)`)
    }
  })

  it('a new file in src/skills registers itself (and `skills: {}` extras)', () => {
    const fs = require('fs')
    const os = require('os')
    const path = require('path')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'))
    try {
      fs.writeFileSync(path.join(dir, 'dance.js'), 'module.exports = async function dance (bot, args) { return { danced: true } }\nmodule.exports.skills = { twirl: async (bot, args) => 1 }\n')
      fs.writeFileSync(path.join(dir, 'helpers.js'), 'module.exports = { notASkill: 1 }\n')
      const found = skills.discover(dir)
      assert.deepStrictEqual(Object.keys(found).sort(), ['dance', 'twirl'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runScenario runs steps in order, passes args + signal, stops at the first failure', async () => {
    const calls = []
    const fake = {
      a: async (bot, args) => { calls.push(['a', args.n, args.signal instanceof AbortSignal]); return { n: args.n } },
      boom: async () => { throw new Error('nope') }
    }
    const report = await runScenario({}, {
      name: 'demo',
      steps: [{ skill: 'a', args: { n: 1 } }, { skill: 'a', args: { n: 2 } }, { skill: 'boom' }, { skill: 'a', args: { n: 3 } }]
    }, { skills: fake })
    assert.strictEqual(report.ok, false)
    assert.deepStrictEqual(calls, [['a', 1, true], ['a', 2, true]])
    assert.deepStrictEqual(report.results.map(r => r.ok), [true, true, false])
    assert.deepStrictEqual(report.results[1].result, { n: 2 })
    assert.match(report.results[2].error.message, /nope/)
  })

  it('runSkill enforces the timeout and aborts the skill signal', async () => {
    let signal
    const slow = (bot, args) => { signal = args.signal; return new Promise(() => {}) }
    await assert.rejects(runSkill({}, 'slow', {}, { skills: { slow }, timeout: 20 }), /timed out/)
    assert.strictEqual(signal.aborted, true)
  })

  it('runSkill rejects unknown skills (including Object.prototype names)', async () => {
    await assert.rejects(runSkill({}, 'fly-to-the-moon'), /Unknown skill/)
    await assert.rejects(runSkill({}, 'constructor'), /Unknown skill/)
    await assert.rejects(runSkill({}, 'toString'), /Unknown skill/)
  })

  it('scenario.timeout bounds the whole scenario', async () => {
    const wait = (bot, args) => new Promise((resolve) => setTimeout(resolve, 30))
    const hang = () => new Promise(() => {})
    const report = await runScenario({}, { name: 't', timeout: 60, steps: [{ skill: 'wait' }, { skill: 'hang' }] }, { skills: { wait, hang } })
    assert.strictEqual(report.ok, false)
    assert.match(report.results[1].error.message, /timed out/)
  })

  it('isWorthRecovering skips trivial junk-only deaths and keeps valuable or large drops', () => {
    assert.strictEqual(isWorthRecovering({}), false)
    assert.strictEqual(isWorthRecovering({ rotten_flesh: 4, stripped_oak_log: 1 }), false)
    assert.strictEqual(isWorthRecovering({ arrow: 1, wheat_seeds: 3, dirt: 8, string: 2, white_wool: 4 }), false)
    assert.strictEqual(isWorthRecovering({ wooden_pickaxe: 1, stick: 3, crafting_table: 1, oak_sapling: 2 }), false)
    assert.strictEqual(isWorthRecovering({ stone_pickaxe: 1, rotten_flesh: 2 }), true)
    assert.strictEqual(isWorthRecovering({ dirt: 40 }), true)
  })

  it('planner uses carried oak_log instead of gathering birch_log when birch recipe is listed first', () => {
    const planner = require('../src/planner')
    const worldModel = {
      inventory: { oak_log: 5 },
      stations: { crafting_table: false, furnace: false },
      fuels: [],
      smelting: () => [],
      mobs: () => [],
      sources: (item) => {
        if (item === 'birch_log') return [{ kind: 'gather', blocks: ['birch_log'], tools: null, yield: 1, cost: 150 }]
        if (item === 'oak_log') return [{ kind: 'gather', blocks: ['oak_log'], tools: null, yield: 1, cost: 150 }]
        return []
      },
      recipes: (item) => {
        if (item === 'birch_planks') return [{ result: { name: 'birch_planks', count: 4 }, ingredients: { birch_log: 1 }, requiresTable: false }]
        if (item === 'oak_planks') return [{ result: { name: 'oak_planks', count: 4 }, ingredients: { oak_log: 1 }, requiresTable: false }]
        if (item === 'stick') {
          return [
            { result: { name: 'stick', count: 4 }, ingredients: { birch_planks: 2 }, requiresTable: false },
            { result: { name: 'stick', count: 4 }, ingredients: { oak_planks: 2 }, requiresTable: false }
          ]
        }
        if (item === 'crafting_table') {
          return [
            { result: { name: 'crafting_table', count: 1 }, ingredients: { birch_planks: 4 }, requiresTable: false },
            { result: { name: 'crafting_table', count: 1 }, ingredients: { oak_planks: 4 }, requiresTable: false }
          ]
        }
        if (item === 'wooden_pickaxe') {
          return [
            { result: { name: 'wooden_pickaxe', count: 1 }, ingredients: { birch_planks: 3, stick: 2 }, requiresTable: true },
            { result: { name: 'wooden_pickaxe', count: 1 }, ingredients: { oak_planks: 3, stick: 2 }, requiresTable: true }
          ]
        }
        return []
      }
    }
    const res = planner.plan({ item: 'wooden_pickaxe', count: 1 }, worldModel)
    assert.strictEqual(res.ok, true)
    assert.strictEqual(res.steps.some((s) => s.item === 'birch_log' || s.item === 'birch_planks'), false, `should never gather birch when oak_log is carried: ${JSON.stringify(res.steps)}`)
    assert.ok(res.steps.some((s) => s.item === 'oak_planks'))
  })

  it('survive.swimToBank steers directly onto a dry shoreline block from water', async () => {
    const bank = new Vec3(4, 63, 0)
    const controls = {}
    const bot = {
      entity: { position: new Vec3(0.5, 62, 0.5), onGround: false, isInWater: true, eyeHeight: 1.62 },
      blockAt: (p) => {
        const x = Math.floor(p.x)
        const y = Math.floor(p.y)
        if (x >= 4 && y <= 62) return { name: 'grass_block', boundingBox: 'block', position: p.floored() }
        if (x < 4 && y === 62) return { name: 'water', boundingBox: 'empty', position: p.floored() }
        if (y < 62) return { name: 'dirt', boundingBox: 'block', position: p.floored() }
        return { name: 'air', boundingBox: 'empty', position: p.floored() }
      },
      lookAt: async () => {},
      setControlState: (k, v) => { controls[k] = v },
      waitForTicks: async () => {
        if (controls.forward) {
          bot.entity.position = bot.entity.position.offset(1, 0, 0)
          if (bot.entity.position.x >= 4) {
            bot.entity.position = new Vec3(4.5, 63, 0.5)
            bot.entity.onGround = true
            bot.entity.isInWater = false
          }
        }
      }
    }
    const ok = await survive.swimToBank(bot, bank, new AbortController().signal, { timeout: 2000 })
    assert.strictEqual(ok, true)
    assert.strictEqual(controls.forward, false)
    assert.strictEqual(controls.jump, false)
  })

  it('dig.reach uses GoalGetToBlock for buried ores and dig.candidates penalizes water-surrounded trunks', async () => {
    const dig = require('../src/dig')
    const navigate = require('../src/skills/navigate')
    const { goals } = require('mineflayer-pathfinder')

    const seenGoals = []
    const origGoto = navigate.goto
    const origHasOpen = navigate.movements
    navigate.movements = () => ({ canDig: true })
    navigate.goto = async (_bot, goal) => {
      seenGoals.push(goal)
      return { reached: true, ms: 5 }
    }
    try {
      const buriedPos = new Vec3(10, 50, 10)
      const reachBot = {
        world: {},
        entity: { position: new Vec3(0, 50, 0) },
        blockAt: (p) => {
          if (p.x === 10 && p.y === 50 && p.z === 10) return { name: 'iron_ore', position: p, boundingBox: 'block', diggable: true }
          if (p.y >= 50 && p.y <= 51 && p.x < 8) return { name: 'air', position: p, boundingBox: 'empty', diggable: false }
          return { name: 'stone', position: p, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => false,
        loadPlugin: () => {},
        pathfinder: { getPathFromTo: () => ({ next: () => ({ value: { result: { status: 'noPath' } } }) }) }
      }
      await dig.reach(reachBot, buriedPos)
      assert.ok(seenGoals.at(-1) instanceof goals.GoalGetToBlock, 'buried ore should use GoalGetToBlock instead of raycast GoalLookAtBlock')

      // Water-surrounded trunk at (3, 63, 0) loses to dry trunk at (12, 63, 0)
      const riverBot = {
        entity: { position: new Vec3(0, 63, 0) },
        registry: { blocksByName: { spruce_log: { id: 17 } } },
        findBlocks: () => [new Vec3(3, 63, 0), new Vec3(12, 63, 0)],
        blockAt: (p) => {
          if ((p.x === 3 || p.x === 12) && p.z === 0 && p.y === 63) {
            return { name: 'spruce_log', position: p, boundingBox: 'block', diggable: true }
          }
          if ((p.x === 3 || p.x === 12) && p.z === 0 && p.y === 64) {
            return { name: 'spruce_leaves', position: p, boundingBox: 'block', diggable: true }
          }
          if (p.y === 62 && Math.hypot(p.x - 3, p.z) >= 1 && Math.hypot(p.x - 3, p.z) <= 2) {
            return { name: 'water', position: p, boundingBox: 'empty', diggable: false }
          }
          if (p.y <= 62) return { name: 'dirt', position: p, boundingBox: 'block', diggable: true }
          return { name: 'air', position: p, boundingBox: 'empty', diggable: false }
        }
      }
      const ranked = dig.candidates(riverBot, ['spruce_log'])
      assert.strictEqual(ranked[0].x, 12)
    } finally {
      navigate.goto = origGoto
      navigate.movements = origHasOpen
    }
  })

  it('finishes high active-trunk logs before distant trees, requires tree leaves, protects stripped logs, surfaces for overhead targets, and swaps off swords', async () => {
    const dig = require('../src/dig')
    const navigate = require('../src/skills/navigate')
    const origUnstick = navigate.unstick
    const origGoto = navigate.goto
    const origSurface = survive.surface
    navigate.unstick = async () => {}
    try {
      // Stripped logs/wood are always treated as player-built structure blocks
      assert.strictEqual(navigate.isStructureBlock('stripped_oak_log'), true)
      assert.strictEqual(navigate.isStructureBlock('stripped_spruce_wood'), true)
      assert.strictEqual(navigate.isStructureBlock('oak_log'), false)

      // High log at (1, 70, 0) on active trunk (distXZ <= 2.8) beats another tree base at (6, 64, 0);
      // bare player-built log pillar at (2, 64, 0) with NO leaves is rejected completely!
      const trunkBot = {
        entity: { position: new Vec3(0.5, 64, 0.5) },
        registry: { blocksByName: { oak_log: { id: 17 } } },
        findBlocks: () => [new Vec3(2, 64, 0), new Vec3(6, 64, 0), new Vec3(1, 70, 0)],
        blockAt: (p) => {
          if (p.x === 2 && p.z === 0 && p.y >= 64 && p.y <= 67) {
            return { name: 'oak_log', position: p, boundingBox: 'block', diggable: true }
          }
          if (p.x === 1 && p.z === 0 && p.y >= 66 && p.y <= 70) {
            return { name: 'oak_log', position: p, boundingBox: 'block', diggable: true }
          }
          if (p.x === 1 && p.z === 0 && p.y === 71) {
            return { name: 'oak_leaves', position: p, boundingBox: 'block', diggable: true }
          }
          if (p.x === 6 && p.z === 0 && p.y >= 64 && p.y <= 68) {
            return { name: 'oak_log', position: p, boundingBox: 'block', diggable: true }
          }
          if (p.x === 6 && p.z === 0 && p.y === 69) {
            return { name: 'oak_leaves', position: p, boundingBox: 'block', diggable: true }
          }
          if (p.y <= 63) return { name: 'dirt', position: p, boundingBox: 'block', diggable: true }
          return { name: 'air', position: p, boundingBox: 'empty', diggable: false }
        }
      }
      assert.strictEqual(dig.hasTreeLeaves(trunkBot, new Vec3(2, 64, 0)), false)
      assert.strictEqual(dig.hasTreeLeaves(trunkBot, new Vec3(1, 70, 0)), true)
      const ranked = dig.candidates(trunkBot, ['oak_log'])
      assert.strictEqual(ranked.some(p => p.x === 2), false, 'bare log without leaves should never be harvested')
      assert.strictEqual(ranked[0].x, 1)
      assert.strictEqual(ranked[0].y, 70)

      // Underground bot reaching an overhead surface log (>= 8 blocks above) calls survive.surface first
      let surfacedFirst = false
      survive.surface = async (b) => {
        surfacedFirst = true
        b.entity.position = new Vec3(0.5, 68, 0.5)
        return { position: { x: 0.5, y: 68, z: 0.5 } }
      }
      navigate.goto = async () => ({ reached: true, ms: 1 })
      const caveBot = {
        world: { raycast: () => null },
        entity: { position: new Vec3(0.5, 42, 0.5) },
        blockAt: (p) => {
          if (p.x === 0 && p.z === 0 && p.y >= 42 && p.y <= 43) return { name: 'air', position: p, boundingBox: 'empty', diggable: false }
          if (p.y >= 68) return { name: 'air', position: p, boundingBox: 'empty', diggable: false }
          return { name: 'stone', position: p, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => false,
        loadPlugin: () => {},
        pathfinder: { getPathFromTo: () => ({ next: () => ({ value: { result: { status: 'noPath' } } }) }) }
      }
      await dig.reach(caveBot, new Vec3(2, 69, 2))
      assert.strictEqual(surfacedFirst, true, 'underground reach to surface target should call survive.surface first')

      // Underground reach to an underground cave ore 10 blocks up (y=13 from y=3) must NOT call survive.surface
      surfacedFirst = false
      const deepCaveBot = {
        world: { raycast: () => null },
        entity: { position: new Vec3(0.5, 3, 0.5) },
        blockAt: (p) => {
          if (p.x === 2 && p.y === 13 && p.z === 2) return { name: 'coal_ore', position: p, boundingBox: 'block', diggable: true }
          if (p.x === 0 && p.z === 0 && p.y >= 3 && p.y <= 4) return { name: 'air', position: p, boundingBox: 'empty', diggable: false }
          return { name: 'stone', position: p, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => false,
        loadPlugin: () => {},
        pathfinder: { getPathFromTo: () => ({ next: () => ({ value: { result: { status: 'noPath' } } }) }) }
      }
      await dig.reach(deepCaveBot, new Vec3(2, 13, 2))
      assert.strictEqual(surfacedFirst, false, 'underground reach to deep cave ore should not surface all the way to sky')

      // Anti-sword digging: swaps to non-weapon item or unequips hand when bestToolFor is null
      let equippedItem = null
      let unequippedHand = false
      const dirtBlock = { name: 'dirt', material: 'dirt', position: new Vec3(1, 64, 0), boundingBox: 'block', diggable: true }
      const swordBot = {
        entity: { position: new Vec3(0, 64, 0), eyeHeight: 1.62 },
        heldItem: { name: 'iron_sword', type: 267 },
        inventory: {
          slots: [],
          items: () => [{ name: 'iron_sword', type: 267, count: 1 }, { name: 'apple', type: 260, count: 2 }]
        },
        blockAt: (p) => (p.x === 1 && p.y === 64 && p.z === 0 ? dirtBlock : { name: 'air', position: p, boundingBox: 'empty', diggable: false }),
        canDigBlock: () => true,
        equip: async (it) => { equippedItem = it; swordBot.heldItem = it },
        unequip: async () => { unequippedHand = true; swordBot.heldItem = null },
        dig: async () => {}
      }
      await dig.digBlock(swordBot, dirtBlock)
      assert.strictEqual(equippedItem?.name, 'apple')
      assert.strictEqual(unequippedHand, false)

      // Only sword in inventory -> unequips hand
      swordBot.heldItem = { name: 'diamond_sword', type: 276 }
      swordBot.inventory.items = () => [{ name: 'diamond_sword', type: 276, count: 1 }]
      equippedItem = null
      await dig.digBlock(swordBot, dirtBlock)
      assert.strictEqual(unequippedHand, true)
      assert.strictEqual(swordBot.heldItem, null)

      // _preserveOrePickaxe prefers stone_pickaxe on plain deepslate so lone iron_pickaxe stays fresh for diamond_ore
      const invMod = require('../src/inventory')
      const pickBot = {
        _preserveOrePickaxe: true,
        entity: { effects: {} },
        registry: { items: { 270: { name: 'stone_pickaxe' }, 257: { name: 'iron_pickaxe' } } },
        inventory: {
          slots: [],
          items: () => [
            { name: 'iron_pickaxe', type: 257, count: 1 },
            { name: 'stone_pickaxe', type: 270, count: 1 }
          ]
        }
      }
      const deepslateBlk = { name: 'deepslate', material: 'mineable/pickaxe', harvestTools: { 270: true, 257: true } }
      const diamondOreBlk = { name: 'deepslate_diamond_ore', material: 'mineable/pickaxe', harvestTools: { 257: true } }
      assert.strictEqual(invMod.bestToolFor(pickBot, deepslateBlk)?.name, 'stone_pickaxe')
      assert.strictEqual(invMod.bestToolFor(pickBot, diamondOreBlk)?.name, 'iron_pickaxe')
      assert.strictEqual(invMod.junk(pickBot).some((j) => j.name === 'stone_pickaxe'), false)

      // staircaseStep throws MISSING instead of bare-hand punching deepslate when pickaxe broke
      const bareBot = {
        entity: { position: new Vec3(0.5, -40, 0.5), onGround: true },
        registry: { items: {} },
        inventory: { slots: [], items: () => [{ name: 'cobblestone', count: 64 }] },
        blockAt: (p) => ({ name: 'deepslate', position: p, boundingBox: 'block', diggable: true }),
        waitForTicks: async () => {}
      }
      await assert.rejects(() => dig.staircaseStep(bareBot), (err) => err?.code === 'MISSING')

      // findDumpDirection aims UP a spiral mine staircase behind the bot (kind='stair_up', pitch=0.42)
      const stairBot = {
        entity: { position: new Vec3(0.5, -58, 0.5) },
        blockAt: (p) => {
          // Open staircase stepping up toward -Z (north): (0, -58+k, -k) and (0, -57+k, -k) are air for k=1..4
          if (p.x === 0 && p.z <= -1 && p.z >= -4 && (p.y === -58 + (-p.z) || p.y === -57 + (-p.z))) {
            return { name: 'air', position: p, boundingBox: 'empty' }
          }
          return { name: 'deepslate', position: p, boundingBox: 'block' }
        }
      }
      const stairAim = invMod.findDumpDirection(stairBot)
      assert.strictEqual(stairAim?.kind, 'stair_up')
      assert.strictEqual(stairAim?.dz, -1)
      assert.ok(stairAim.clear >= 4)
      assert.ok(stairAim.pitch > 0.3)

      // directPushToward never walks into an unloaded chunk border (requests ensureColumn and returns false)
      const unloadedControls = []
      const ensured = []
      const chunkEdgeBot = {
        entity: { position: new Vec3(223.5, 64, 159.5), eyeHeight: 1.62 },
        _bedrock: { world: { ensureColumn: (p) => { ensured.push(p); return false } } },
        blockAt: (p) => (p.x >= 224 || p.z >= 160 ? null : (p.y < 64 ? { name: 'grass_block', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' })),
        lookAt: async () => {},
        setControlState: (c, v) => { unloadedControls.push(`${c}:${v}`) }
      }
      const pushedUnloaded = await navigate.directPushToward(chunkEdgeBot, new Vec3(230, 64, 170))
      assert.strictEqual(pushedUnloaded, false)
      assert.strictEqual(ensured.length, 1)
      assert.deepStrictEqual(unloadedControls, [])

      // directPushToward pushes across loaded safe terrain and always resets controls in finally
      const loadedControls = []
      const loadedTerrainBot = {
        entity: { position: new Vec3(10.5, 64, 10.5), eyeHeight: 1.62 },
        blockAt: (p) => (p.y < 64 ? { name: 'grass_block', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }),
        lookAt: async () => {},
        setControlState: (c, v) => {
          loadedControls.push(`${c}:${v}`)
          if (c === 'jump') loadedTerrainBot.entity.position = loadedTerrainBot.entity.position.offset(0.4, 0, 0.4)
        }
      }
      const pushedLoaded = await navigate.directPushToward(loadedTerrainBot, new Vec3(20, 64, 20), undefined, { ticks: 5 })
      assert.strictEqual(pushedLoaded, true)
      assert.ok(loadedControls.includes('forward:true'))
      assert.ok(loadedControls.includes('forward:false'))
      assert.ok(loadedControls.includes('jump:false'))
    } finally {
      navigate.unstick = origUnstick
      navigate.goto = origGoto
      survive.surface = origSurface
    }
  })
})
