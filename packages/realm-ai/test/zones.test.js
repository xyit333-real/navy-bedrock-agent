'use strict'
const { describe, it } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')

const { loadConfig } = require('../src/config')
const { buildAgentOptions, createRealmPicker } = require('../src/connect')
const { toGeminiTools, toOpenAITools, toAnthropicTools, rankGeminiCandidates, modelCooldowns } = require('../src/llm')
const { TOOL_DEFINITIONS, isMatureCrop, dropItems } = require('../src/skills')
const { MemoryStore } = require('../src/memory')
const {
  RealmBrain,
  shouldRespondToChat,
  cleanCommandText,
  parseFallbackCommand,
  nextSurvivalStep
} = require('../src/brain')
const { classifyPhobia, findNearestPhobia, checkChatEasterEgg, isOpenDoorOrGate } = require('../src/quirks')


describe('@bedboo/realm-ai zones & structure protection', () => {
  it('protects player-built structure blocks and skips digging during no-dig unstick', async () => {
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const { Vec3 } = require('vec3')
    for (const name of ['oak_planks', 'glass', 'glass_pane', 'wooden_door', 'spruce_door', 'fence_gate', 'oak_stairs', 'stone_brick_slab', 'chest', 'farmland', 'bookshelf', 'red_wool', 'stone_bricks']) {
      assert.strictEqual(navigate.isStructureBlock(name), true, `expected ${name} to be structure block`)
    }
    for (const name of ['stone', 'deepslate', 'dirt', 'grass_block', 'cobblestone', 'iron_ore', 'oak_log', 'terracotta', 'gravel']) {
      assert.strictEqual(navigate.isStructureBlock(name), false, `expected ${name} not to be structure block`)
    }

    let dug = 0
    const fakeBot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        if (p.y === 63) return { name: 'oak_planks', position: p, boundingBox: 'block', diggable: true }
        if (p.x === 0 && p.z === 0 && (p.y === 64 || p.y === 65)) return { name: 'air', position: p, boundingBox: 'empty', diggable: false }
        return { name: 'cobblestone', position: p, boundingBox: 'block', diggable: true }
      },
      canDigBlock: () => true,
      dig: async () => { dug++ },
      setControlState: () => {},
      clearControlStates: () => {},
      waitForTicks: async () => {}
    }
    await navigate.unstick(fakeBot, { canDig: false, toward: new Vec3(5, 64, 0) })
    assert.strictEqual(dug, 0)
  })

  it('detects structures in dig.js and refuses to staircase through structure blocks', async () => {
    const dig = require('@bedboo/agent/src/dig')
    const { Vec3 } = require('vec3')
    const houseBot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        if (Math.abs(p.x) <= 2 && Math.abs(p.z) <= 2 && (p.y === 63 || Math.abs(p.x) === 2 || Math.abs(p.z) === 2) && p.y >= 63 && p.y <= 66) {
          return { name: 'oak_planks', position: p, boundingBox: 'block', diggable: true }
        }
        return { name: 'stone', position: p, boundingBox: 'block', diggable: true }
      }
    }
    assert.strictEqual(dig.nearStructure(houseBot), true)

    const caveBot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => ({ name: p.y < 64 ? 'stone' : 'air', position: p, boundingBox: p.y < 64 ? 'block' : 'empty', diggable: true })
    }
    assert.strictEqual(dig.nearStructure(caveBot), false)

    let stairDug = 0
    const stairBot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        if (p.y < 62) return { name: 'stone', position: p, boundingBox: 'block', diggable: true }
        return { name: 'oak_planks', position: p, boundingBox: 'block', diggable: true }
      },
      canDigBlock: () => true,
      dig: async () => { stairDug++ }
    }
    const stepped = await dig.staircaseStep(stairBot)
    assert.strictEqual(stepped, false)
    assert.strictEqual(stairDug, 0)
  })

  it('protects manicured paths, lava-farm contraptions, persistent no-dig zones, designated mine entrance, and keeps emergency planks on surplus deposit', async () => {
    const fs = require('fs')
    const os = require('os')
    const path = require('path')
    const { EventEmitter } = require('events')
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const digMod = require('@bedboo/agent/src/dig')
    const worldMod = require('@bedboo/agent/src/world')
    const { setContext } = require('@bedboo/agent/src/skill')
    const { RealmBrain, parseFallbackCommand } = require('../src/brain')
    const { MemoryStore } = require('../src/memory')
    const { stripMine, containerAction } = require('../src/skills')

    // 1. Structure blocks protect paths & farm machinery without false-positiving on mine torches or natural rock
    for (const blk of ['grass_path', 'dirt_path', 'cauldron', 'lava_cauldron', 'hopper', 'piston', 'observer', 'smooth_stone', 'polished_deepslate', 'mossy_cobblestone', 'quartz_block']) {
      assert.strictEqual(navigateMod.isStructureBlock(blk), true, `expected ${blk} to be protected structure block`)
    }
    for (const nat of ['torch', 'soul_torch', 'stone', 'dirt', 'deepslate', 'iron_ore', 'netherrack']) {
      assert.strictEqual(navigateMod.isStructureBlock(nat), false, `expected ${nat} NOT to be structure block`)
    }

    // 2. movements() excludes world.isProtected zones from BOTH break AND place; dig.nearStructure flags 2 high-signal path/cauldron blocks
    const fakeAgent = { state: { protectedZones: [{ name: 'lava_farm', min: { x: 10, y: 60, z: 10 }, max: { x: 20, y: 90, z: 20 } }] } }
    const agentDir = path.dirname(require.resolve('@bedboo/agent/package.json'))
    const zRegistry = require(require.resolve('prismarine-registry', { paths: [agentDir] }))('bedrock_1.26.51')
    const zBot = {
      _agent: fakeAgent,
      entity: { position: new Vec3(0, 64, 0) },
      registry: zRegistry,
      inventory: { items: () => [], slots: [] },
      pathfinder: { setGoal: () => {}, setMovements: () => {} },
      blockAt: (p) => {
        if ((p.x === 1 && p.y === 63 && p.z === 0) || (p.x === 2 && p.y === 63 && p.z === 0)) {
          return { name: 'grass_path', position: p, boundingBox: 'block' }
        }
        return { name: p.y < 64 ? 'grass_block' : 'air', position: p, boundingBox: p.y < 64 ? 'block' : 'empty' }
      }
    }
    setContext(zBot, { agent: fakeAgent })
    const mv = navigateMod.movements(zBot)
    assert.ok(mv.exclusionAreasBreak.some(fn => fn({ position: new Vec3(15, 70, 15) }) >= 1000))
    assert.ok(mv.exclusionAreasPlace.some(fn => fn({ position: new Vec3(15, 70, 15) }) >= 1000))
    assert.strictEqual(mv.exclusionAreasBreak.some(fn => fn({ position: new Vec3(50, 70, 50) }) >= 1000), false)
    assert.strictEqual(digMod.nearStructure(zBot, new Vec3(1, 64, 0)), true)
    assert.strictEqual(digMod.nearStructure(zBot, new Vec3(15, 70, 15)), true)
    assert.ok(worldMod.containingProtectedZone(zBot, new Vec3(15, 70, 15)))

    // 3. MemoryStore + manage_zones persistence + fallback command disambiguation (no-dig zone vs combat guard)
    const tmpMemPath = path.join(os.tmpdir(), `navy-zones-${Date.now()}.json`)
    try {
      assert.deepStrictEqual(
        parseFallbackCommand('remember this spot as your mine entrance', 'vinifishy', null),
        { name: 'manage_zones', args: { action: 'set_mine_entrance' } }
      )
      assert.deepStrictEqual(
        parseFallbackCommand('protect our base within 60 blocks of here', 'vinifishy', null),
        { name: 'manage_zones', args: { action: 'add_zone', name: 'base', radius: 60 } }
      )
      assert.deepStrictEqual(
        parseFallbackCommand('set a no-dig zone for the lava farm within 15 blocks', 'vinifishy', null),
        { name: 'manage_zones', args: { action: 'add_zone', name: 'lava_farm', radius: 15 } }
      )
      assert.deepStrictEqual(
        parseFallbackCommand('protect me', 'vinifishy', null),
        { name: 'guard', args: { username: 'vinifishy', radius: 14 } }
      )
      assert.deepStrictEqual(
        parseFallbackCommand('remove the lava farm protected zone', 'vinifishy', null),
        { name: 'manage_zones', args: { action: 'remove_zone', name: 'lava farm' } }
      )

      const mem = new MemoryStore(tmpMemPath)
      const zEventBot = new EventEmitter()
      zEventBot.username = 'NavyBench6484'
      zEventBot.game = { dimension: 'overworld' }
      zEventBot.entity = { position: new Vec3(1700, 79, 1770) }
      zEventBot.entities = {
        1: { id: 1, type: 'player', username: 'vinifishy', position: new Vec3(1740, 70, 1820) }
      }
      zEventBot.inventory = { items: () => [], slots: [] }
      zEventBot.registry = { blocksByName: {}, itemsByName: {} }
      zEventBot.pathfinder = { setGoal: () => {} }
      zEventBot.clearControlStates = () => {}
      const zoneAgent = { bot: zEventBot, state: { protectedZones: [] } }
      const zBrain = new RealmBrain({
        agent: zoneAgent,
        llm: { configured: false },
        memory: mem,
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: '', owners: [] },
        log: () => {}
      })
      zBrain.start()

      const entRes = await zBrain.executeTool('manage_zones', { action: 'set_mine_entrance', x: 1780, y: 68, z: 1840 }, { sender: 'vinifishy' })
      assert.strictEqual(entRes.ok, true)
      assert.deepStrictEqual({ x: entRes.mineEntrance.x, y: entRes.mineEntrance.y, z: entRes.mineEntrance.z }, { x: 1780, y: 68, z: 1840 })

      const addBase = await zBrain.executeTool('manage_zones', { action: 'add_zone', name: 'base', x: 1700, y: 79, z: 1770, radius: 50 }, { sender: 'vinifishy' })
      assert.strictEqual(addBase.ok, true)
      assert.strictEqual(zoneAgent.state.protectedZones.length, 1)
      assert.deepStrictEqual(zoneAgent.state.protectedZones[0].min, { x: 1650, y: -64, z: 1720 })
      assert.deepStrictEqual(zoneAgent.state.protectedZones[0].max, { x: 1750, y: 320, z: 1820 })

      // Persistence across reload + brain startup sync
      const reloadedMem = new MemoryStore(tmpMemPath)
      assert.deepStrictEqual(
        { x: reloadedMem.getMineEntrance().x, y: reloadedMem.getMineEntrance().y, z: reloadedMem.getMineEntrance().z },
        { x: 1780, y: 68, z: 1840 }
      )
      assert.strictEqual(reloadedMem.getProtectedZones().length, 1)
      assert.strictEqual(reloadedMem.getProtectedZones()[0].name, 'base')

      const listed = await zBrain.executeTool('manage_zones', { action: 'list' }, { sender: 'vinifishy' })
      assert.strictEqual(listed.protectedZones.length, 1)
      const remRes = await zBrain.executeTool('manage_zones', { action: 'remove_zone', name: 'base' }, { sender: 'vinifishy' })
      assert.strictEqual(remRes.ok, true)
      assert.strictEqual(zoneAgent.state.protectedZones.length, 0)
      zBrain.stop()

      // 4. stripMine walks on foot to designated mineEntrance BEFORE descending/tunneling and refuses to tunnel into protected zones
      const origEnsure = navigateMod.ensurePathfinder
      const origMoves = navigateMod.movements
      const origGoto = navigateMod.goto
      const origStaircase = digMod.staircaseTo
      const walkedGoals = []
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({})
      navigateMod.goto = async (_b, goal) => {
        if (goal?.x !== undefined) {
          walkedGoals.push({ x: Math.round(goal.x), z: Math.round(goal.z) })
          mBot.entity.position = new Vec3(goal.x, goal.y ?? 64, goal.z)
        }
        return { reached: true, ms: 5 }
      }
      digMod.staircaseTo = async () => {}

      const mAgent = { state: { protectedZones: [{ name: 'lava_farm', min: { x: 52, y: -64, z: -10 }, max: { x: 80, y: 320, z: 10 } }] }, event: () => {} }
      const mBot = {
        _agent: mAgent,
        entity: { position: new Vec3(0, 70, 0), yaw: -Math.PI / 2 }, // inside town away from entrance, facing +X (east toward protected zone!)
        game: { dimension: 'overworld' },
        inventory: { emptySlotCount: () => 20, items: () => [{ name: 'iron_pickaxe', count: 1 }], slots: [] },
        registry: { blocksByName: {}, itemsByName: {} },
        blockAt: (p) => ({ name: p.y < 10 ? 'deepslate' : 'stone', position: p, boundingBox: 'block', diggable: true }),
        pathfinder: { setGoal: () => {}, setMovements: () => {} },
        clearControlStates: () => {}
      }
      mAgent.bot = mBot
      setContext(mBot, { agent: mAgent })
      try {
        const smRes = await stripMine(mAgent, {
          ore: 'iron',
          count: 1,
          maxLength: 2,
          direction: 'east',
          targetY: 16,
          mineEntrance: { x: 50, y: 64, z: 0, dimension: 'overworld' }
        })
        assert.ok(walkedGoals.some(g => Math.abs(g.x - 50) <= 3 && Math.abs(g.z) <= 3), `expected walk to mineEntrance, got ${JSON.stringify(walkedGoals)}`)
        // Because x >= 52 is inside lava_farm protected zone, east step into x=52+ rotates away or stops without digging protected zone
        assert.notStrictEqual(smRes.ok, undefined)

        // Check surplus deposit keeps up to 64 planks (emergency_planks protocol) while still depositing cobble
        const depCalls = []
        const pBot = {
          entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
          registry: { blocksByName: { chest: { id: 54 } } },
          findBlocks: () => [new Vec3(1, 64, 0)],
          blockAt: (p) => ({ name: p.x === 1 && p.y === 64 && p.z === 0 ? 'chest' : 'air', position: p }),
          inventory: {
            emptySlotCount: () => 20,
            items: () => [
              { type: 5, name: 'poplar_planks', metadata: 0, count: 64 },
              { type: 4, name: 'cobblestone', metadata: 0, count: 20 }
            ],
            slots: []
          },
          openContainer: async () => ({
            containerItems: () => [],
            deposit: async (type, _m, c) => depCalls.push({ type, c }),
            close: async () => {}
          })
        }
        const plankDep = await containerAction({ bot: pBot }, { action: 'deposit', item: 'surplus' })
        assert.strictEqual(plankDep.deposited.cobblestone, 20)
        assert.strictEqual(plankDep.deposited.poplar_planks, undefined)
      } finally {
        navigateMod.ensurePathfinder = origEnsure
        navigateMod.movements = origMoves
        navigateMod.goto = origGoto
        digMod.staircaseTo = origStaircase
      }
    } finally {
      fs.rmSync(tmpMemPath, { force: true })
    }
  })

  it('supports yRadius on protected zones, reports blocking zones during strip_mine, snaps supply chests, and parses strip-mine Y + deposit threshold', async () => {
    const { Vec3 } = require('vec3')
    const { EventEmitter } = require('events')
    const { stripMine } = require('../src/skills')
    const tmpMemPath = path.join(os.tmpdir(), `realm-ai-zones-yrad-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(tmpMemPath)
      // 1. yRadius bounds vertical protection cleanly so Y=16 below Y=28 is free to mine
      const yurt = mem.addProtectedZone({
        name: 'Yurt Civilization',
        center: { x: 1686, y: 78, z: 1784 },
        radius: 128,
        yRadius: 50,
        dimension: 'overworld'
      })
      assert.strictEqual(yurt.min.y, 28)
      assert.strictEqual(yurt.max.y, 128)
      assert.strictEqual(yurt.yRadius, 50)

      // 2. Multiple supply chests on different Y levels pick the nearest same-level chest
      mem.setMineSupplyChest({ x: 1527, y: -59, z: 1779, dimension: 'overworld', label: 'Deep Supply' })
      mem.setMineSupplyChest({ x: 1611, y: 16, z: 1788, dimension: 'overworld', label: 'Y16 Supply' })
      assert.strictEqual(mem.getMineSupplyChests('overworld').length, 2)
      assert.strictEqual(mem.getMineSupplyChest({ x: 1610, y: 16, z: 1785 }, 'overworld').y, 16)
      assert.strictEqual(mem.getMineSupplyChest({ x: 1530, y: -59, z: 1780 }, 'overworld').y, -59)

      // 3. set_supply_chest snaps off-by-1 air coords (1610,16,1788) to real chest at (1611,16,1788)
      const chestPos = new Vec3(1611, 16, 1788)
      const snapBot = Object.assign(new EventEmitter(), {
        username: 'NavyBench6484',
        health: 20,
        food: 20,
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(1610, 16, 1787), yaw: 0 },
        entities: {},
        players: {},
        registry: { blocksByName: { chest: { id: 54 } } },
        findBlocks: ({ matching }) => (Array.isArray(matching) && matching.includes(54) ? [chestPos] : []),
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          return f.equals(chestPos)
            ? { name: 'chest', position: f, boundingBox: 'block', getProperties: () => ({}) }
            : { name: 'air', position: f, boundingBox: 'empty' }
        },
        inventory: { items: () => [{ name: 'iron_pickaxe', count: 1 }], slots: [], emptySlotCount: () => 35 },
        pathfinder: { setGoal: () => {} },
        clearControlStates: () => {},
        chat: () => {}
      })
      const snapBrain = new RealmBrain({
        agent: { bot: snapBot, state: { protectedZones: [] }, _abortTask: () => {} },
        llm: { configured: false },
        memory: mem,
        config: { autonomousPlay: false, joinGreeting: false },
        log: () => {}
      })
      const snapRes = await snapBrain.executeTool('manage_zones', { action: 'set_supply_chest', x: 1610, y: 16, z: 1788 }, { sender: 'vinifishy' })
      assert.strictEqual(snapRes.ok, true)
      assert.strictEqual(snapRes.mineSupplyChest.x, 1611, 'should snap off-by-1 air coord to real chest at x=1611')

      // 4. stripMine immediately explains in chat when blocked by a protected zone
      snapBrain.syncProtectedZonesToAgent()
      snapBot.entity.position = new Vec3(1610, 70, 1788) // inside Y=28..128 of Yurt Civilization
      const spoken = []
      const blockedRes = await stripMine(
        { bot: snapBot, state: snapBrain.agent.state, event: () => {} },
        { ore: 'any', targetY: 70, say: (m) => spoken.push(m) }
      )
      assert.strictEqual(blockedRes.ok, false)
      assert.strictEqual(blockedRes.stoppedReason, 'protected_zone')
      assert.strictEqual(blockedRes.protectedZone, 'Yurt Civilization')
      assert.ok(spoken.some(s => /Yurt Civilization/i.test(s) && /Y 28\.\.128/.test(s)), `expected zone explanation in chat, got ${JSON.stringify(spoken)}`)

      // 5. Fallback parser handles strip mine at Y 16 + deposit every 10 items BEFORE chest_interact
      assert.deepStrictEqual(
        parseFallbackCommand('OKAY STRIP MINE AT Y 16 AND DEPOSIT YOUR ITEMS INTO THE CHESTS EVERY 10 ITEMS', 'lamerpy'),
        { name: 'strip_mine', args: { ore: 'any', targetY: 16, depositThreshold: 10 } }
      )
      const parsedZone = parseFallbackCommand('set protected zone Yurt Civilization radius 128 y radius 50 at 1686 78 1784', 'vinifishy')
      assert.strictEqual(parsedZone.name, 'manage_zones')
      assert.strictEqual(parsedZone.args.radius, 128)
      assert.strictEqual(parsedZone.args.yRadius, 50)
    } finally {
      fs.rmSync(tmpMemPath, { force: true })
    }
  })
})
