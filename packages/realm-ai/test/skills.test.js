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


describe('@bedboo/realm-ai skills & containers', () => {
  it('checks mature crops, open doors/gates, and persists nicknames/notes in MemoryStore', () => {
    assert.strictEqual(isMatureCrop({ name: 'wheat', metadata: 7 }), true)
    assert.strictEqual(isMatureCrop({ name: 'wheat', metadata: 4 }), false)
    assert.strictEqual(isMatureCrop({ name: 'carrots', getProperties: () => ({ growth: 7 }) }), true)
    assert.strictEqual(isMatureCrop({ name: 'grass_block', metadata: 7 }), false)

    assert.strictEqual(isOpenDoorOrGate({ name: 'wooden_door', getProperties: () => ({ open_bit: 1, upper_block_bit: 0 }) }), true)
    assert.strictEqual(isOpenDoorOrGate({ name: 'wooden_door', getProperties: () => ({ open_bit: 1, upper_block_bit: 1 }) }), false)
    assert.strictEqual(isOpenDoorOrGate({ name: 'fence_gate', getProperties: () => ({ open_bit: 1 }) }), true)
    assert.strictEqual(isOpenDoorOrGate({ name: 'fence_gate', getProperties: () => ({ open_bit: 0 }) }), false)
    assert.strictEqual(isOpenDoorOrGate({ name: 'iron_door', getProperties: () => ({ open_bit: 1, upper_block_bit: 0 }) }), false)

    const tmpFile = path.join(os.tmpdir(), `realm-ai-test-mem-${Date.now()}.json`)
    try {
      const store = new MemoryStore(tmpFile)
      store.setNickname('jankboteko1153', 'Jank')
      store.setNote('base', '-10, 70, 6')
      store.setRule('maxWanderRadius', 32)
      const reloaded = new MemoryStore(tmpFile)
      const snap = reloaded.snapshot()
      assert.deepStrictEqual(snap.nicknames, { jankboteko1153: 'Jank' })
      assert.strictEqual(snap.notes.base, '-10, 70, 6')
      assert.ok(snap.notes.proximity_protocol)
      assert.deepStrictEqual(snap.rules, {
        stayNearPlayers: true,
        maxWanderRadius: 32,
        depositStone: true,
        noHandMining: true,
        custom: {}
      })
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  })

  it('auto-lights dark caves, parses new fallback commands, terraforms safely, and tends farm animals', async () => {
    const { isVeryDark, maybeAutoPlaceTorch, terraformArea, tendAnimals } = require('../src/skills')
    const { Vec3 } = require('vec3')

    assert.deepStrictEqual(parseFallbackCommand('light up this cave', 'Alex'), {
      name: 'place_torches',
      args: { count: 6 }
    })
    assert.deepStrictEqual(parseFallbackCommand('flatten this area', 'Alex'), {
      name: 'terraform_area',
      args: { mode: 'flatten', width: 5, length: 5, height: 3 }
    })
    assert.deepStrictEqual(parseFallbackCommand('dig a tunnel', 'Alex'), {
      name: 'terraform_area',
      args: { mode: 'tunnel', width: 2, height: 3, length: 8 }
    })
    assert.deepStrictEqual(parseFallbackCommand('breed the cows', 'Alex'), {
      name: 'tend_animals',
      args: { action: 'breed', animal: 'cows' }
    })
    assert.deepStrictEqual(parseFallbackCommand('shear sheep', 'Alex'), {
      name: 'tend_animals',
      args: { action: 'shear', animal: 'sheep' }
    })
    assert.deepStrictEqual(parseFallbackCommand('milk cow', 'Alex'), {
      name: 'tend_animals',
      args: { action: 'milk', animal: 'cow' }
    })

    // 1. Darkness detection & auto-torch placement
    const caveBlocks = new Map()
    const keyOf = (p) => `${p.x},${p.y},${p.z}`
    const mkBlock = (pos, name) => ({
      position: new Vec3(pos.x, pos.y, pos.z),
      name,
      boundingBox: name === 'air' || name === 'torch' ? 'empty' : 'block',
      diggable: name !== 'air'
    })
    const makeCaveBot = ({ hasRoof = true } = {}) => ({
      health: 20,
      food: 20,
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
      inventory: {
        items: () => [{ type: 50, name: 'torch', count: 8 }],
        slots: []
      },
      registry: { blocksByName: {}, itemsByName: {} },
      blockAt: (p) => {
        const k = keyOf(p)
        if (caveBlocks.has(k)) return mkBlock(p, caveBlocks.get(k))
        if (p.y < 64) return mkBlock(p, 'stone')
        if (hasRoof && p.y >= 67) return mkBlock(p, 'stone')
        return mkBlock(p, 'air')
      },
      equip: async () => {},
      placeBlock: async (ref, face) => {
        const dst = ref.position.plus(face)
        caveBlocks.set(keyOf(dst), 'torch')
      }
    })

    const surfaceBot = makeCaveBot({ hasRoof: false })
    assert.strictEqual(isVeryDark(surfaceBot), false)

    const caveBot = makeCaveBot({ hasRoof: true })
    assert.strictEqual(isVeryDark(caveBot), true)
    const torchRes = await maybeAutoPlaceTorch({ bot: caveBot, event: () => {} })
    assert.strictEqual(torchRes.ok, true)
    assert.strictEqual(torchRes.placed, true)
    assert.strictEqual(isVeryDark(caveBot), false)

    const cooldownRes = await maybeAutoPlaceTorch({ bot: caveBot })
    assert.strictEqual(cooldownRes.placed, false)
    assert.strictEqual(cooldownRes.reason, 'cooldown')

    // 2. Terraform: clear/flatten skips oak_planks, digs stone, and fills floor hole
    const tfMap = new Map()
    tfMap.set('1,64,0', 'stone')
    tfMap.set('-1,64,0', 'oak_planks')
    tfMap.set('0,63,1', 'air')
    const tfBot = {
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
      inventory: {
        items: () => [{ type: 3, name: 'dirt', count: 16 }],
        slots: [],
        emptySlotCount: () => 20
      },
      registry: { blocksByName: {}, itemsByName: {} },
      loadPlugin: () => {},
      pathfinder: { bestHarvestTool: () => null, setMovements: () => {}, setGoal: () => {}, goto: async () => {} },
      blockAt: (p) => {
        const k = keyOf(p)
        const name = tfMap.get(k) ?? (p.y < 64 ? 'stone' : 'air')
        return mkBlock(p, name)
      },
      canDigBlock: () => true,
      equip: async () => {},
      dig: async (b) => { tfMap.set(keyOf(b.position), 'air') },
      placeBlock: async (ref, face) => {
        const dst = ref.position.plus(face)
        tfMap.set(keyOf(dst), 'dirt')
      }
    }
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    navigate.movements = () => ({})
    try {
      const flatRes = await terraformArea({ bot: tfBot }, { mode: 'flatten', width: 3, length: 3, height: 2 })
      assert.strictEqual(flatRes.ok, true)
      assert.strictEqual(flatRes.dug, 1)
      assert.strictEqual(flatRes.placed, 1)
      assert.ok(flatRes.skippedStructure >= 1)
      assert.strictEqual(tfMap.get('1,64,0'), 'air')
      assert.strictEqual(tfMap.get('-1,64,0'), 'oak_planks')
      assert.strictEqual(tfMap.get('0,63,1'), 'dirt')

      tfMap.set('0,64,-1', 'stone')
      const tunnelRes = await terraformArea({ bot: tfBot }, { mode: 'tunnel', direction: 'north', width: 1, height: 2, length: 1 })
      assert.strictEqual(tunnelRes.ok, true)
      assert.strictEqual(tunnelRes.dug, 1)
      assert.strictEqual(tunnelRes.get ? tunnelRes.get('0,64,-1') : tfMap.get('0,64,-1'), 'air')

      // 3. Animal care: breed cows, shear sheep, milk cow, refuse phobia animals
      const activated = []
      const animalBot = {
        entity: { position: new Vec3(0, 64, 0) },
        entities: {
          1: { id: 1, name: 'cow', health: 10, position: new Vec3(1, 64, 0) },
          2: { id: 2, name: 'cow', health: 10, position: new Vec3(2, 64, 0) },
          3: { id: 3, name: 'sheep', health: 8, position: new Vec3(0, 64, 2) },
          4: { id: 4, name: 'cat', health: 10, position: new Vec3(1, 64, 1) }
        },
        inventory: {
          items: () => [
            { type: 296, name: 'wheat', count: 4 },
            { type: 359, name: 'shears', count: 1 },
            { type: 325, name: 'bucket', count: 1 }
          ],
          slots: []
        },
        registry: { blocksByName: {}, itemsByName: {} },
        loadPlugin: () => {},
        pathfinder: { bestHarvestTool: () => null, setMovements: () => {}, setGoal: () => {}, goto: async () => {} },
        equip: async () => {},
        activateEntity: async (e) => { activated.push(e.name) }
      }
      const breedRes = await tendAnimals({ bot: animalBot }, { action: 'breed', animal: 'cow' })
      assert.strictEqual(breedRes.ok, true)
      assert.deepStrictEqual(breedRes.fed, { cow: 2 })

      const shearRes = await tendAnimals({ bot: animalBot }, { action: 'shear' })
      assert.strictEqual(shearRes.ok, true)
      assert.strictEqual(shearRes.sheared, 1)

      const milkRes = await tendAnimals({ bot: animalBot }, { action: 'milk', animal: 'cow' })
      assert.strictEqual(milkRes.ok, true)
      assert.strictEqual(milkRes.milked, 1)

      const catRefusal = await tendAnimals({ bot: animalBot }, { action: 'breed', animal: 'cat' })
      assert.strictEqual(catRefusal.ok, false)
      assert.match(catRefusal.error, /phobia/i)
      assert.ok(!activated.includes('cat'))
    } finally {
      navigate.movements = origMovements
    }
  })

  it('keeps cooked food on surplus chest deposit, closes windows async, ignores non-surface "up" phrases, and respects netherite/diamond armor', async () => {
    const { containerAction, terraformArea } = require('../src/skills')
    const { Vec3 } = require('vec3')
    const navigate = require('@bedboo/agent/src/skills/navigate')

    // 1. parseFallbackCommand surface check
    assert.strictEqual(parseFallbackCommand('clean up', 'Alex'), null)
    assert.strictEqual(parseFallbackCommand('pick up', 'Alex'), null)
    assert.deepStrictEqual(parseFallbackCommand('go up', 'Alex'), { name: 'surface', args: {} })
    assert.deepStrictEqual(parseFallbackCommand('surface', 'Alex'), { name: 'surface', args: {} })

    // 2. nextSurvivalStep respects netherite tools & diamond/netherite chestplate
    const netheriteBot = {
      food: 20,
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(0, 70, 0) },
      inventory: {
        items: () => [
          { name: 'netherite_pickaxe', count: 1 },
          { name: 'netherite_sword', count: 1 },
          { name: 'diamond_chestplate', count: 1 },
          { name: 'shield', count: 1 },
          { name: 'coal', count: 8 },
          { name: 'torch', count: 16 },
          { name: 'iron_ingot', count: 30 },
          { name: 'iron_axe', count: 1 },
          { name: 'iron_shovel', count: 1 },
          { name: 'iron_hoe', count: 1 },
          { name: 'oak_log', count: 16 }
        ],
        slots: []
      }
    }
    assert.strictEqual(nextSurvivalStep(netheriteBot), null)

    // 3. containerAction surplus keeps cooked_beef, deposits cobblestone, awaits async close()
    const origMovements = navigate.movements
    const origGoto = navigate.goto
    navigate.movements = () => ({})
    navigate.goto = async () => ({ reached: true })
    try {
      const deposited = []
      let closedAsync = false
      const cBot = {
        entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
        registry: { blocksByName: { chest: { id: 54 } } },
        loadPlugin: () => {},
        pathfinder: { bestHarvestTool: () => null, setMovements: () => {}, setGoal: () => {}, goto: async () => {} },
        findBlocks: () => [new Vec3(1, 64, 0)],
        blockAt: (p) => ({ name: p.x === 1 && p.y === 64 && p.z === 0 ? 'chest' : 'air', position: p }),
        inventory: {
          items: () => [
            { type: 364, name: 'cooked_beef', metadata: 0, count: 8 },
            { type: 4, name: 'cobblestone', metadata: 0, count: 32 }
          ],
          slots: []
        },
        openContainer: async () => ({
          containerItems: () => [],
          deposit: async (type, _meta, count) => { deposited.push({ type, count }) },
          close: async () => {
            await new Promise(resolve => setTimeout(resolve, 20))
            closedAsync = true
          }
        })
      }
      const depRes = await containerAction({ bot: cBot }, { action: 'deposit', item: 'surplus' })
      assert.strictEqual(depRes.ok, true)
      assert.deepStrictEqual(depRes.deposited, { cobblestone: 32 })
      assert.deepStrictEqual(deposited, [{ type: 4, count: 32 }])
      assert.strictEqual(closedAsync, true)

      // 4. terraformArea tunnel scouting does not inflate skippedStructure when structure sits behind/aside
      const sMap = new Map()
      sMap.set('0,64,1', 'oak_planks') // behind (south)
      sMap.set('0,64,-1', 'stone') // ahead target (north)
      sMap.set('0,65,-1', 'stone')
      const sBot = {
        entity: { position: new Vec3(0.5, 64, 0.5), yaw: Math.PI }, // facing south (air/oak_planks), mountain is north
        inventory: { items: () => [], slots: [], emptySlotCount: () => 20 },
        registry: { blocksByName: {}, itemsByName: {} },
        loadPlugin: () => {},
        pathfinder: { bestHarvestTool: () => null, setMovements: () => {}, setGoal: () => {}, goto: async () => {} },
        blockAt: (p) => {
          const k = `${p.x},${p.y},${p.z}`
          const name = sMap.get(k) ?? (p.y < 64 ? 'stone' : 'air')
          return { position: new Vec3(p.x, p.y, p.z), name, boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air' }
        },
        canDigBlock: () => true,
        equip: async () => {},
        dig: async (b) => { sMap.set(`${b.position.x},${b.position.y},${b.position.z}`, 'air') }
      }
      const tunnelRes = await terraformArea({ bot: sBot }, { mode: 'tunnel', direction: 'forward', width: 1, height: 2, length: 1 })
      assert.strictEqual(tunnelRes.ok, true)
      assert.strictEqual(tunnelRes.skippedStructure, 0)
    } finally {
      navigate.movements = origMovements
      navigate.goto = origGoto
    }
  })

  it('supports multi-species log quotas, essentials chest kit, tunnel face advance, room unload, and task resumption', async () => {
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const { containerAction, terraformArea } = require('../src/skills')
    const { unloadToStorageRoom } = require('../src/storage')
    const { countOrderItem } = require('../src/brain')

    // 1. Multi-species log counting for work_order
    const logBot = {
      inventory: {
        slots: [],
        items: () => [
          { name: 'oak_log', count: 24 },
          { name: 'birch_log', count: 20 },
          { name: 'spruce_log', count: 20 },
          { name: 'cobblestone', count: 15 }
        ]
      }
    }
    assert.strictEqual(countOrderItem(logBot, 'log'), 64)

    const origEnsure = navigateMod.ensurePathfinder
    const origGoto = navigateMod.goto
    const origMoves = navigateMod.movements
    navigateMod.ensurePathfinder = () => {}
    navigateMod.movements = () => ({})
    navigateMod.goto = async (b, goal) => {
      if (Number.isFinite(goal?.x) && Number.isFinite(goal?.y) && Number.isFinite(goal?.z) && b?.entity) {
        b.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
      }
      return { reached: true, ms: 1 }
    }

    const tmpMemPath = path.join(os.tmpdir(), `realm-ai-v1-${Date.now()}.json`)
    try {
      // 2. chest_interact withdraw with item="essentials"
      const chestPos = new Vec3(2, 45, 0)
      const chestStacks = [
        { name: 'stone_pickaxe', type: 10, count: 1 },
        { name: 'iron_pickaxe', type: 11, count: 1 },
        { name: 'iron_sword', type: 12, count: 1 },
        { name: 'torch', type: 13, count: 64 },
        { name: 'cooked_beef', type: 14, count: 32 },
        { name: 'rotten_flesh', type: 15, count: 40 }
      ]
      const kitCarried = []
      const kitBot = {
        entity: { position: new Vec3(0.5, 45, 0.5) },
        registry: { blocksByName: { chest: { id: 54 } } },
        findBlocks: () => [chestPos],
        blockAt: (p) => (p.x === 2 && p.y === 45 && p.z === 0
          ? { name: 'chest', position: chestPos, boundingBox: 'block' }
          : { name: 'air', position: p, boundingBox: 'empty' }),
        inventory: {
          slots: [],
          emptySlotCount: () => 27 - kitCarried.length,
          items: () => kitCarried
        },
        equip: async () => {},
        openContainer: async () => ({
          containerItems: () => chestStacks.filter(s => s.count > 0),
          withdraw: async (type, _meta, amount) => {
            const st = chestStacks.find(s => s.type === type)
            st.count -= amount
            kitCarried.push({ name: st.name, type: st.type, count: amount })
          },
          close: () => {}
        })
      }
      const kitRes = await containerAction({ bot: kitBot }, { action: 'withdraw', item: 'essentials' })
      assert.strictEqual(kitRes.ok, true)
      assert.strictEqual(kitRes.mode, 'essentials')
      assert.strictEqual(kitRes.withdrew.iron_pickaxe, 1)
      assert.strictEqual(kitRes.withdrew.stone_pickaxe, undefined)
      assert.strictEqual(kitRes.withdrew.iron_sword, 1)
      assert.strictEqual(kitRes.withdrew.torch, 32)
      assert.strictEqual(kitRes.withdrew.cooked_beef, 16)
      assert.strictEqual(kitRes.withdrew.rotten_flesh, undefined)

      // 3. terraformArea mode="tunnel" advances past cleared entrance air to dig the rock face
      const dugCoords = []
      const tunMap = new Map()
      const tunBot = {
        entity: { position: new Vec3(0.5, 45, 0.5), yaw: -Math.PI / 2, eyeHeight: 1.62 },
        heldItem: { name: 'iron_pickaxe', type: 11 },
        inventory: {
          slots: [],
          items: () => [{ name: 'iron_pickaxe', type: 11, count: 1 }]
        },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          const k = `${f.x},${f.y},${f.z}`
          if (tunMap.has(k)) {
            const nm = tunMap.get(k)
            return { name: nm, position: f, boundingBox: nm === 'air' ? 'empty' : 'block', diggable: nm !== 'air' }
          }
          const inClearedEntrance = f.x >= 0 && f.x <= 4 && f.y >= 45 && f.y <= 47 && f.z >= -1 && f.z <= 1
          const nm = inClearedEntrance ? 'air' : 'stone'
          return { name: nm, position: f, boundingBox: nm === 'air' ? 'empty' : 'block', diggable: nm !== 'air' }
        },
        canDigBlock: () => true,
        equip: async () => {},
        unequip: async () => {},
        dig: async (blk) => {
          dugCoords.push(blk.position.x)
          tunMap.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, 'air')
        },
        waitForTicks: async () => {},
        entities: {}
      }
      const tunRes = await terraformArea({ bot: tunBot }, { mode: 'tunnel', width: 3, height: 3, length: 2, direction: 'east' })
      assert.strictEqual(tunRes.ok, true)
      assert.ok(tunRes.dug >= 9)
      assert.ok(dugCoords.every(x => x >= 5), `expected tunnel to advance to rock face x>=5, got ${JSON.stringify(dugCoords)}`)

      // 4. unloadToStorageRoom deposits non-gear resources into sorted room chests while keeping tools/cooked food
      const unloadMem = new MemoryStore(tmpMemPath)
      unloadMem.updateStorage({
        schemaVersion: 2,
        roomCenter: { x: 2, y: 45, z: 0 },
        radius: 10,
        chests: {
          '2,45,0': { id: '2,45,0', pos: { x: 2, y: 45, z: 0 }, role: 'group', categories: ['stone', 'wood'], label: 'Blocks', manual: true, fromSign: false },
          '4,45,0': { id: '4,45,0', pos: { x: 4, y: 45, z: 0 }, role: 'group', categories: ['ores', 'tools'], label: 'Ores & Gear', manual: true, fromSign: false }
        }
      })
      const chestBins = { '2,45,0': [], '4,45,0': [] }
      let unloadInv = [
        { name: 'oak_log', type: 17, metadata: 0, count: 32 },
        { name: 'raw_iron', type: 18, metadata: 0, count: 16 },
        { name: 'iron_pickaxe', type: 11, metadata: 0, count: 1 },
        { name: 'cooked_beef', type: 14, metadata: 0, count: 8 }
      ]
      const unloadBot = {
        entity: { position: new Vec3(0.5, 45, 0.5) },
        registry: { blocksByName: { chest: { id: 54 } } },
        findBlocks: () => [new Vec3(2, 45, 0), new Vec3(4, 45, 0)],
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if ((f.x === 2 || f.x === 4) && f.y === 45 && f.z === 0) {
            return { name: 'chest', position: f, boundingBox: 'block', getProperties: () => ({}) }
          }
          return { name: 'air', position: f, boundingBox: 'empty' }
        },
        inventory: {
          slots: [],
          emptySlotCount: () => 27 - unloadInv.length,
          items: () => unloadInv
        },
        openContainer: async (blk) => {
          const cid = `${blk.position.x},${blk.position.y},${blk.position.z}`
          return {
            slots: new Array(27).fill(null),
            inventoryStart: 27,
            containerItems: () => chestBins[cid],
            deposit: async (type, _meta, amount) => {
              const idx = unloadInv.findIndex(i => i.type === type)
              const it = unloadInv[idx]
              chestBins[cid].push({ name: it.name, type: it.type, count: amount })
              unloadInv.splice(idx, 1)
            },
            close: () => {}
          }
        }
      }
      const unloadRes = await unloadToStorageRoom({ bot: unloadBot }, { memory: unloadMem, radius: 10 })
      assert.strictEqual(unloadRes.ok, true)
      assert.strictEqual(unloadRes.deposited.oak_log, 32)
      assert.strictEqual(unloadRes.deposited.raw_iron, 16)
      assert.strictEqual(chestBins['2,45,0'][0]?.name, 'oak_log')
      assert.strictEqual(chestBins['4,45,0'][0]?.name, 'raw_iron')
      assert.deepStrictEqual(unloadInv.map(i => i.name).sort(), ['cooked_beef', 'iron_pickaxe'])

      // 5. Resumable directive persists across mid-task question + sends immediate Affirmative
      const spoken = []
      let stripMineRuns = 0
      let firstRunStarted
      const firstRunReady = new Promise(resolve => { firstRunStarted = resolve })
      let llmTurn = 0
      const rBot = Object.assign(new EventEmitter(), {
        username: 'NavyBench6484',
        health: 20,
        food: 20,
        isRaining: false,
        game: { dimension: 'overworld', difficulty: 'normal' },
        time: { timeOfDay: 1000 },
        heldItem: { name: 'iron_pickaxe', count: 1 },
        entity: { position: new Vec3(0, 45, 0) },
        registry: { blocksByName: {} },
        findBlocks: () => [],
        players: { vinifishy: { username: 'vinifishy', entity: { position: new Vec3(2, 45, 0) } } },
        entities: {},
        inventory: { slots: [], emptySlotCount: () => 30, items: () => [{ name: 'iron_pickaxe', count: 1 }] },
        blockAt: () => ({ name: 'stone' }),
        chat: (msg) => spoken.push(msg)
      })
      const rBrain = new RealmBrain({
        agent: { bot: rBot, _abortTask: () => {} },
        llm: {
          configured: true,
          complete: async () => {
            llmTurn++
            if (llmTurn === 1) {
              return { text: '', calls: [{ id: 'c1', name: 'strip_mine', args: { ore: 'diamond', count: 8 } }] }
            }
            if (llmTurn === 2) {
              return { text: '', calls: [{ id: 'c2', name: 'say', args: { message: 'Coal and copper are most plentiful.' } }] }
            }
            return { text: 'Strip mining complete.', calls: [] }
          }
        },
        memory: new MemoryStore(tmpMemPath),
        config: {
          autonomousPlay: false,
          joinGreeting: false,
          botTrigger: 'navy',
          respondToAllChat: false,
          owners: []
        },
        log: () => {}
      })
      const origExec = rBrain.executeTool.bind(rBrain)
      rBrain.executeTool = async (name, args, ctx) => {
        if (name === 'strip_mine') {
          stripMineRuns++
          if (stripMineRuns === 1) {
            firstRunStarted()
            await new Promise((resolve) => {
              ctx.signal.addEventListener('abort', resolve, { once: true })
            })
            throw new Error('aborted')
          }
          return { ok: true, ore: args.ore, gained: 8 }
        }
        return origExec(name, args, ctx)
      }
      rBrain._running = true
      rBrain.handlePlayerCommand('vinifishy', 'navy strip mine diamonds')
      await firstRunReady
      assert.ok(spoken.some(s => /Affirmative\. Strip mining diamond/i.test(s)), `expected Affirmative, got ${JSON.stringify(spoken)}`)
      assert.strictEqual(rBrain.resumableTask?.name, 'strip_mine')

      // 1) Read-only question answers WITHOUT aborting the active strip_mine!
      rBrain.handlePlayerCommand('vinifishy', 'navy what ore is most plentiful?')
      await new Promise(r => setTimeout(r, 25))
      assert.ok(spoken.some(s => /Coal and copper are most plentiful/i.test(s)))
      assert.strictEqual(stripMineRuns, 1, 'read-only question must not abort active strip_mine')

      // 2) An actual interrupting command (e.g. remember) preempts strip_mine #1 and resumes strip_mine #2 automatically!
      llmTurn = 1
      rBrain.handlePlayerCommand('vinifishy', 'navy remember camp is at 10 64 10')
      await rBrain._commandQueue
      if (rBrain._taskPromise) await rBrain._taskPromise.catch(() => {})
      assert.strictEqual(stripMineRuns, 2)
      rBrain.stop()

      // 6. Extended solo soak directives: strip_mine_ore, craft_upgrade, and unload_storage
      const { SoakTestController, SOAK_DIRECTIVES } = require('../src/soak')
      const soakLogs = []
      const soakMem2 = new MemoryStore(tmpMemPath)
      soakMem2.updateStorage({
        schemaVersion: 2,
        roomCenter: { x: 10, y: 64, z: 0 },
        radius: 12,
        chests: {}
      })
      const soakCtrl = new SoakTestController({
        brain: { agent: { bot: null }, memory: soakMem2, mode: 'idle' },
        nextSurvivalStep: () => null,
        radius: 48,
        log: (m) => soakLogs.push(m)
      })
      const sBot = {
        entity: { position: new Vec3(0, 64, 0) },
        registry: { blocksByName: { chest: { id: 54 } } },
        findBlocks: () => [],
        blockAt: (p) => (p.y < 64 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }),
        inventory: {
          slots: [],
          emptySlotCount: () => 20,
          items: () => [
            { name: 'iron_pickaxe', count: 1 },
            { name: 'iron_sword', count: 1 },
            { name: 'iron_axe', count: 1 },
            { name: 'iron_shovel', count: 1 },
            { name: 'iron_hoe', count: 1 },
            { name: 'iron_chestplate', count: 1 },
            { name: 'shield', count: 1 },
            { name: 'iron_ingot', count: 6 },
            { name: 'torch', count: 8 },
            { name: 'oak_log', count: 16 },
            { name: 'coal', count: 4 }
          ]
        }
      }
      soakCtrl.brain.agent.bot = sBot
      soakCtrl._cursor = SOAK_DIRECTIVES.indexOf('diamond_pickaxe_goal')
      // Readiness step 1: crafts a portable crafting_table before descending when none is carried
      const prepTable = soakCtrl.pickNextStep(sBot, {}, 200)
      assert.strictEqual(prepTable?.soakKey, 'diamond_pickaxe_goal')
      assert.strictEqual(prepTable?.name, 'obtain_item')
      assert.strictEqual(prepTable?.args?.item, 'crafting_table')

      // With crafting_table, spare stone_pickaxe, and >=12 torches ready -> launches diamond strip_mine!
      const baseItems = sBot.inventory.items()
      sBot.inventory.items = () => [
        ...baseItems.map((i) => i.name === 'torch' ? { ...i, count: 14 } : i),
        { name: 'crafting_table', count: 1 },
        { name: 'stone_pickaxe', count: 1 },
        { name: 'cobblestone', count: 32 }
      ]
      soakCtrl._cursor = SOAK_DIRECTIVES.indexOf('diamond_pickaxe_goal')
      const diaDir = soakCtrl.pickNextStep(sBot, {}, 500)
      assert.strictEqual(diaDir?.soakKey, 'diamond_pickaxe_goal')
      assert.strictEqual(diaDir?.name, 'strip_mine')
      assert.strictEqual(diaDir?.args?.ore, 'diamond')
      assert.strictEqual(diaDir?.args?.count, 3)

      const smDir = soakCtrl.pickNextStep(sBot, {}, 1000)
      assert.strictEqual(smDir?.soakKey, 'strip_mine_ore')
      assert.strictEqual(smDir?.name, 'strip_mine')
      assert.strictEqual(smDir?.args?.ore, 'iron')

      const upDir = soakCtrl.pickNextStep(sBot, {}, 2000)
      assert.strictEqual(upDir?.soakKey, 'craft_upgrade')
      assert.strictEqual(upDir?.name, 'obtain_item')
      assert.strictEqual(upDir?.args?.item, 'iron_helmet')

      const unDir = soakCtrl.pickNextStep(sBot, {}, 3000)
      assert.strictEqual(unDir?.soakKey, 'unload_storage')
      assert.strictEqual(unDir?.name, 'soak_unload_storage')

      // Once 3 diamonds are carried, immediately crafts diamond_pickaxe!
      const origSBotItems = sBot.inventory.items
      sBot.inventory.items = () => [...origSBotItems(), { name: 'diamond', count: 3 }]
      const craftDia = soakCtrl.pickNextStep(sBot, {}, 4000)
      assert.strictEqual(craftDia?.soakKey, 'diamond_pickaxe_goal')
      assert.strictEqual(craftDia?.name, 'obtain_item')
      assert.strictEqual(craftDia?.args?.item, 'diamond_pickaxe')

      // Underground without a pickaxe and food=13 crafts stone_pickaxe BEFORE attempting to surface for food
      const deepNoPickBot = {
        food: 13,
        time: { timeOfDay: 1000 },
        entity: { position: new Vec3(18, -52, 32) },
        inventory: {
          slots: [],
          items: () => [{ name: 'oak_log', count: 4 }, { name: 'cobblestone', count: 64 }]
        }
      }
      const deepStep = nextSurvivalStep(deepNoPickBot)
      assert.strictEqual(deepStep?.name, 'obtain_item')
      assert.strictEqual(deepStep?.args?.item, 'stone_pickaxe')

      // Boxed-in tidyInventory carves a 2-deep side trash cubby, tosses excess rock via KEEP_TIGHT, and plugs the mouth
      const { tidyInventory } = require('../src/skills')
      const cubbyDug = []
      const cubbyPlaced = []
      const cubbyTossed = []
      const cubbyMap = new Map()
      let cubbyInv = [
        { name: 'iron_pickaxe', id: 257, type: 257, count: 1 },
        { name: 'cobblestone', id: 4, type: 4, count: 128 },
        { name: 'granite', id: 5, type: 5, count: 16 },
        { name: 'diorite', id: 6, type: 6, count: 16 },
        { name: 'andesite', id: 7, type: 7, count: 16 },
        { name: 'tuff', id: 8, type: 8, count: 16 }
      ]
      const cubbyBot = {
        health: 20,
        entity: { position: new Vec3(0.5, -58, 0.5), eyeHeight: 1.62 },
        heldItem: { name: 'iron_pickaxe', type: 257 },
        registry: {
          items: { 257: { name: 'iron_pickaxe' } },
          itemsByName: {
            cobblestone: { id: 4 },
            granite: { id: 5 },
            diorite: { id: 6 },
            andesite: { id: 7 },
            tuff: { id: 8 }
          }
        },
        inventory: {
          slots: [],
          emptySlotCount: () => Math.max(0, 7 - cubbyInv.length),
          items: () => cubbyInv
        },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          const k = `${f.x},${f.y},${f.z}`
          if (cubbyMap.has(k)) {
            const nm = cubbyMap.get(k)
            return { name: nm, position: f, boundingBox: nm === 'air' ? 'empty' : 'block', diggable: nm !== 'air' }
          }
          if (f.x === 0 && f.z === 0 && (f.y === -58 || f.y === -57)) {
            return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
          }
          return { name: 'deepslate', position: f, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => true,
        dig: async (b) => {
          cubbyDug.push(`${b.position.x},${b.position.y},${b.position.z}`)
          cubbyMap.set(`${b.position.x},${b.position.y},${b.position.z}`, 'air')
        },
        equip: async () => {},
        look: async () => {},
        toss: async (id, _m, n) => {
          cubbyTossed.push({ id, n })
          const idx = cubbyInv.findIndex((i) => i.id === id)
          if (idx >= 0) {
            cubbyInv[idx].count -= n
            if (cubbyInv[idx].count <= 0) cubbyInv.splice(idx, 1)
          }
        },
        placeBlock: async (ref, face) => {
          cubbyPlaced.push(ref.position.plus(face))
        }
      }
      const tidyBoxRes = await tidyInventory({ bot: cubbyBot }, { minFree: 5 })
      assert.strictEqual(tidyBoxRes.ok, true)
      assert.strictEqual(cubbyDug.length, 3, `expected 3-deep trash cubby dug outside pickup radius, got ${JSON.stringify(cubbyDug)}`)
      assert.ok(cubbyTossed.length >= 3, 'KEEP_TIGHT second pass should shed granite/diorite/andesite/tuff')
      assert.strictEqual(cubbyPlaced.length, 1, 'trash cubby mouth should be sealed with 1 filler block')

      // stripMine direction="forward" turns away from an already-cleared air corridor into fresh solid deepslate
      const { stripMine } = require('../src/skills')
      const origStepTo = navigateMod.stepTo
      const branchDug = []
      const branchMap = new Map()
      const branchBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(0.5, -58, 0.5), yaw: Math.PI, eyeHeight: 1.62 }, // yaw=PI faces south (+Z)
        heldItem: { name: 'iron_pickaxe', type: 257 },
        registry: { items: { 257: { name: 'iron_pickaxe' } }, itemsByName: {} },
        inventory: {
          slots: [],
          emptySlotCount: () => 10,
          items: () => [{ name: 'iron_pickaxe', type: 257, count: 1 }]
        },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          const k = `${f.x},${f.y},${f.z}`
          if (branchMap.has(k)) {
            const nm = branchMap.get(k)
            return { name: nm, position: f, boundingBox: nm === 'air' ? 'empty' : 'block', diggable: nm !== 'air' }
          }
          // South (+Z) and North (-Z) are already-mined empty air tunnels; East (+X) and West (-X) are fresh deepslate
          const inOldTunnel = f.x === 0 && f.z >= -6 && f.z <= 6 && (f.y === -58 || f.y === -57)
          const nm = inOldTunnel ? 'air' : 'deepslate'
          return { name: nm, position: f, boundingBox: nm === 'air' ? 'empty' : 'block', diggable: nm !== 'air' }
        },
        canDigBlock: () => true,
        equip: async () => {},
        dig: async (blk) => {
          branchDug.push({ x: blk.position.x, z: blk.position.z })
          branchMap.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, 'air')
        },
        waitForTicks: async () => {},
        entities: {}
      }
      navigateMod.stepTo = async (b, dest) => {
        b.entity.position = new Vec3(dest.x + 0.5, dest.y, dest.z + 0.5)
        return true
      }
      try {
        const bRes = await stripMine({ bot: branchBot }, { ore: 'diamond', count: 3, maxLength: 4, direction: 'forward' })
        assert.strictEqual(bRes.ok, true)
        assert.ok(branchDug.length >= 4, 'expected fresh rock dug instead of walking down old air tunnel')
        assert.ok(branchDug.every((c) => c.x !== 0), `expected branch into East/West fresh rock, got ${JSON.stringify(branchDug)}`)
      } finally {
        navigateMod.stepTo = origStepTo
      }

      // Prefix/possessive player matching in PlayerLocator ("janks" -> "jankboteko1153") + coord fallback + persistence
      const { PlayerLocator } = require('../src/locator')
      const persistMem = new MemoryStore(tmpMemPath)
      const pLoc = new PlayerLocator({ memory: persistMem, log: () => {} })
      pLoc._setLocation('jankboteko1153', { x: 653, y: 64, z: 466, source: 'locator_bar', now: 100_000 })
      const foundJank = pLoc.getLocation('janks', { now: 100_000 })
      assert.strictEqual(foundJank?.username, 'jankboteko1153')
      assert.strictEqual(foundJank?.x, 653)
      // Reloaded MemoryStore + new PlayerLocator remembers jankboteko1153 across restarts
      const reloadedMem = new MemoryStore(tmpMemPath)
      const pLoc2 = new PlayerLocator({ memory: reloadedMem, log: () => {} })
      pLoc2.attach(new EventEmitter())
      const recalledJank = pLoc2.getLocation('janks')
      assert.strictEqual(recalledJank?.username, 'jankboteko1153')
      assert.strictEqual(recalledJank?.x, 653)
      const coordFb = parseFallbackCommand('jank is at 653 64 466, go to her location', 'vinifishy', branchBot)
      assert.deepStrictEqual(coordFb, { name: 'go_to_position', args: { x: 653, y: 64, z: 466 } })

      // Health watchdog telemetry, boat tether skip, and 10-test autonomous battery execution
      const { BATTERY_TESTS, SoakTestController: BatSoakController, formatSoakTelemetry: fmtBatTele } = require('../src/soak')
      const { QuirkMonitor: BatQuirkMonitor } = require('../src/quirks')
      const batCfg = loadConfig({ IDLE_TEST_BATTERY: 'true' })
      assert.strictEqual(batCfg.idleTestMode, true)
      assert.strictEqual(batCfg.idleTestBattery, true)
      assert.strictEqual(batCfg.idleTestLogMs, 30000)

      // Boat riding skips proximity tether abort
      let boatTetherAborted = false
      const boatQm = new BatQuirkMonitor({
        brain: {
          agent: { bot: { health: 20, vehicle: { id: 77 }, entity: { position: new Vec3(0, 64, 0) }, entities: {} } },
          soak: null,
          mode: 'idle',
          getProximitySettings: () => ({ stayNearPlayers: true, maxWanderRadius: 10 }),
          findNearestPlayer: () => ({ username: 'vinifishy', distance: 99 }),
          abortCurrentTask: () => { boatTetherAborted = true },
          syncInventoryDiff: () => {}
        },
        log: () => {}
      })
      boatQm.tick()
      assert.strictEqual(boatTetherAborted, false)

      // Watchdog catches chunkRecovery, nearBotProtected, physics stall, and stuck idle jump
      const wLogs = []
      const wBot = new EventEmitter()
      wBot.username = 'NavyBench6484'
      wBot.health = 20
      wBot.food = 20
      wBot.entity = { position: new Vec3(100, 64, 100) }
      wBot.entities = {}
      wBot.world = { getColumnAt: () => null, async: { columns: {} } }
      wBot._bedrock = { world: { pendingColumns: new Map() } }
      wBot.inventory = { items: () => [], slots: [], emptySlotCount: () => 25 }
      wBot.registry = { blocksByName: {} }
      wBot.pathfinder = { setGoal: () => {} }
      wBot.jumpQueued = false
      let clearedInWatchdog = 0
      wBot.getControlState = () => false
      wBot.setControlState = (c, v) => { if (c === 'jump' && v) wBot.jumpQueued = true }
      wBot.clearControlStates = () => { clearedInWatchdog++; wBot.jumpQueued = false }
      const wBrain = new RealmBrain({
        agent: { bot: wBot, _abortTask: () => {} },
        llm: { configured: false },
        memory: reloadedMem,
        config: { autonomousPlay: false, idleTestBattery: true, joinGreeting: false, botTrigger: '', owners: [] },
        log: (m) => wLogs.push(m)
      })
      wBrain.start()
      wBot.emit('chunkRecovery', { action: 'commit_partial', cx: 6, cz: 6, received: 22, missing: 2 })
      wBot.emit('chunkNearBotProtected', { count: 4, cx: 6, cz: 6, publisher: { x: 500, z: 500 } })
      wBot.emit('physicsTick')
      wBrain.health.lastPhysicsTickAt = Date.now() - 4500
      wBot.jumpQueued = true
      wBrain.checkHealthWatchdog(Date.now())
      wBrain.checkHealthWatchdog(Date.now() + 100)
      assert.strictEqual(wBrain.health.chunkRecoveries, 1)
      assert.strictEqual(wBrain.health.nearBotSaves, 4)
      assert.strictEqual(wBrain.health.physicsStalls, 1)
      assert.strictEqual(wBrain.health.stuckJumpAlerts, 1)
      assert.ok(clearedInWatchdog >= 1)
      assert.strictEqual(wBot.jumpQueued, false)
      assert.ok(wLogs.some((l) => l.includes('[chunk] ensureColumn commit_partial')))
      assert.ok(wLogs.some((l) => l.includes('[physics] STALL')))
      assert.ok(wLogs.some((l) => l.includes('[physics] WARN jump active while idle')))

      // Battery runs locator_persistence and stop_and_stillness in order and formats health telemetry
      assert.strictEqual(BATTERY_TESTS.length, 14)
      const batCtrl = new BatSoakController({
        brain: wBrain,
        nextSurvivalStep,
        radius: 64,
        batteryMode: true,
        log: (m) => wLogs.push(m)
      })
      const b1 = batCtrl.pickNextStep(wBot)
      assert.strictEqual(b1.name, 'battery:locator_persistence')
      const r1 = await b1.run(new AbortController().signal)
      assert.strictEqual(r1.ok, true)
      const b2 = batCtrl.pickNextStep(wBot)
      assert.strictEqual(b2.name, 'battery:stop_and_stillness')
      const r2 = await b2.run(new AbortController().signal)
      assert.strictEqual(r2.ok, true)
      const teleWithHealth = fmtBatTele({
        bot: wBot,
        anchor: batCtrl.anchor,
        startedAt: Date.now() - 60000,
        stats: batCtrl.stats,
        health: wBrain.health,
        batterySummary: batCtrl.formatBatterySummary()
      })
      assert.match(teleWithHealth, /chunk=\(6,6\)/)
      assert.match(teleWithHealth, /health=\{chunkRec:1,nearBot:4,physStalls:1/)
      assert.match(teleWithHealth, /battery=2\/14\(pass:2,fail:0,skip:0\)/)

      // Fractional low HP (>0 and <0.05) displays as hp=0.1 instead of hp=0, and agent log e.msg increments noPaths
      wBot.health = 0.03
      const tinyHpTele = fmtBatTele({ bot: wBot, anchor: batCtrl.anchor, startedAt: Date.now(), stats: batCtrl.stats })
      assert.match(tinyHpTele, /\bhp=0\.1\b/)
      wBrain._onAgentEvent({ type: 'log', msg: 'goto: NoPath No path to the goal! (failure 1)' })
      assert.strictEqual(wBrain.health.noPaths, 1)

      // Bed-seeking base instinct & opportunistic bed crafting (without going out of the way for wool)
      const { findOpportunisticBedCraft } = require('../src/brain')
      reloadedMem.setLastBed({ x: 741, y: 67, z: 862, dimension: 'overworld' })
      const nightRememberedBot = {
        food: 18,
        game: { dimension: 'overworld' },
        time: { timeOfDay: 14000 },
        entity: { position: new Vec3(760, 68, 870) },
        registry: { blocksByName: {}, itemsByName: { bed: { id: 355 } } },
        inventory: { items: () => [{ name: 'iron_pickaxe', count: 1 }, { name: 'iron_sword', count: 1 }], slots: [] }
      }
      assert.deepStrictEqual(
        nextSurvivalStep(nightRememberedBot, { memory: reloadedMem }),
        { name: 'sleep_or_shelter', args: { shelter: false, bedPos: { x: 741, y: 67, z: 862 } } }
      )
      reloadedMem.setLastBed(null)

      // Carrying 3 matching wool + 1 log opportunistically crafts a pocket bed even in daytime
      const woolReadyBot = {
        food: 18,
        time: { timeOfDay: 4000 },
        registry: { blocksByName: {}, itemsByName: { bed: { id: 355 } } },
        inventory: { items: () => [{ name: 'white_wool', count: 3 }, { name: 'oak_log', count: 2 }], slots: [] }
      }
      assert.deepStrictEqual(nextSurvivalStep(woolReadyBot), { name: 'obtain_item', args: { item: 'bed', count: 1 } })

      // Sheep far away (40m) does NOT trigger a wool expedition; sheep right nearby (12m) at night DOES craft & sleep
      const sheepNightBot = {
        food: 18,
        game: { dimension: 'overworld' },
        time: { timeOfDay: 14000 },
        entity: { position: new Vec3(0, 64, 0) },
        entities: {
          1: { id: 1, name: 'sheep', health: 8, position: new Vec3(40, 64, 0) },
          2: { id: 2, name: 'sheep', health: 8, position: new Vec3(42, 64, 0) }
        },
        registry: { blocksByName: {}, itemsByName: { bed: { id: 355 } } },
        inventory: { items: () => [{ name: 'white_wool', count: 1 }, { name: 'oak_log', count: 2 }, { name: 'stone_pickaxe', count: 1 }], slots: [] }
      }
      assert.strictEqual(findOpportunisticBedCraft(sheepNightBot, { allowNearbySheep: true }), null)
      sheepNightBot.entities = {
        1: { id: 1, name: 'sheep', health: 8, position: new Vec3(10, 64, 0) },
        2: { id: 2, name: 'sheep', health: 8, position: new Vec3(14, 64, 0) }
      }
      assert.deepStrictEqual(nextSurvivalStep(sheepNightBot), {
        name: 'craft_opportunistic_bed',
        args: { woolColor: 'white', bedItem: 'bed', sheepNeeded: 2, sleepAfter: true }
      })

      // Unarmed & without a pickaxe on the open surface at night shelters instead of marching naked into skeletons
      const nakedNightSurfaceBot = {
        food: 18,
        game: { dimension: 'overworld' },
        time: { timeOfDay: 15000 },
        entity: { position: new Vec3(0, 64, 0) },
        entities: {},
        blockAt: (p) => ({ name: p.y < 64 ? 'grass_block' : 'air', position: p, boundingBox: p.y < 64 ? 'block' : 'empty' }),
        registry: { blocksByName: {}, itemsByName: {} },
        inventory: { items: () => [], slots: [] }
      }
      assert.deepStrictEqual(nextSurvivalStep(nakedNightSurfaceBot), { name: 'sleep_or_shelter', args: { shelter: true } })
      wBrain.stop()
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.goto = origGoto
      navigateMod.movements = origMoves
      fs.rmSync(tmpMemPath, { force: true })
    }
  })

  it('hardens Phase 3 dropItems, containerAction NBT/upgrades/armor, boat follow dead-zone, ensureTaskSupplies, and stripMine guards', async () => {
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const combatMod = require('@bedboo/agent/src/skills/combat')
    const digMod = require('@bedboo/agent/src/dig')
    const {
      containerAction,
      followPlayer,
      ensureTaskSupplies,
      stripMine
    } = require('../src/skills')

    // 1. dropItems skips worn armor (slot 6) & offhand (slot 45) even if returned by items()
    const tossed = []
    const dropBot = {
      entity: { position: new Vec3(0, 64, 0) },
      inventory: {
        items: () => [
          { type: 307, name: 'iron_chestplate', slot: 6, count: 1 },
          { type: 442, name: 'shield', slot: 45, count: 1 },
          { type: 4, name: 'cobblestone', slot: 9, count: 12 }
        ]
      },
      toss: async (type, _meta, count) => { tossed.push({ type, count }) }
    }
    assert.strictEqual((await dropItems({ bot: dropBot }, { item: 'iron_chestplate' })).ok, false)
    assert.strictEqual((await dropItems({ bot: dropBot }, { item: 'shield' })).ok, false)
    const cobbleDrop = await dropItems({ bot: dropBot }, { item: 'cobblestone', count: 5 })
    assert.strictEqual(cobbleDrop.ok, true)
    assert.deepStrictEqual(tossed, [{ type: 4, count: 5 }])

    // 2. containerAction passes NBT, upgrades lower-tier gear on essentials, and deposits surplus armor if better/equal is worn
    const origNavMoves = navigateMod.movements
    const origNavGoto = navigateMod.goto
    const origEquipCombat = combatMod.equipForCombat
    navigateMod.movements = () => ({})
    navigateMod.goto = async () => {}
    combatMod.equipForCombat = async () => {}
    try {
      const nbtTag = { ench: [{ id: 32, lvl: 3 }] }
      const withdrawnNbt = []
      const depositedItems = []
      let chestStacks = [
        { type: 257, name: 'iron_pickaxe', metadata: 0, count: 1, nbt: nbtTag }
      ]
      let botItems = [
        { type: 274, name: 'stone_pickaxe', metadata: 0, count: 1 },
        { type: 306, name: 'iron_helmet', metadata: 0, count: 1 },
        { type: 442, name: 'shield', metadata: 0, count: 1 }
      ]
      const slots = new Array(46).fill(null)
      slots[5] = { type: 310, name: 'diamond_helmet', count: 1 }
      slots[45] = { type: 442, name: 'shield', count: 1 }
      const contBot = {
        entity: { position: new Vec3(0, 64, 0) },
        loadPlugin: () => {},
        pathfinder: { setGoal: () => {}, setMovements: () => {} },
        blockAt: (p) => ({ name: p.x === 2 ? 'chest' : 'air', position: p }),
        inventory: {
          items: () => botItems,
          slots,
          emptySlotCount: () => 20
        },
        openContainer: async () => ({
          containerItems: () => chestStacks,
          withdraw: async (type, _meta, count, nbt) => {
            withdrawnNbt.push({ type, count, nbt })
            chestStacks = chestStacks.filter(s => s.type !== type)
            botItems.push({ type, name: 'iron_pickaxe', metadata: 0, count, nbt })
          },
          deposit: async (type, _meta, count, nbt) => {
            const found = botItems.find(s => s.type === type)
            depositedItems.push({ name: found?.name, count, nbt })
            botItems = botItems.filter(s => s.type !== type)
          },
          close: async () => {}
        })
      }
      const upRes = await containerAction({ bot: contBot }, { action: 'withdraw', item: 'essentials', x: 2, y: 64, z: 0 })
      assert.strictEqual(upRes.withdrew.iron_pickaxe, 1)
      assert.deepStrictEqual(withdrawnNbt[0]?.nbt, nbtTag)

      const depRes = await containerAction({ bot: contBot }, { action: 'deposit', item: 'surplus', x: 2, y: 64, z: 0 })
      assert.strictEqual(depRes.deposited.iron_helmet, 1)
      assert.strictEqual(depRes.deposited.shield, 1)
      assert.strictEqual(depRes.deposited.iron_pickaxe, undefined)

      // 3. ensureTaskSupplies checks homeChest only once and avoids findBlocks on storage miss
      let openCalls = 0
      let findBlockCalls = 0
      const supplyBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(0, 64, 0) },
        loadPlugin: () => {},
        pathfinder: { setGoal: () => {}, setMovements: () => {} },
        blockAt: () => ({ name: 'chest', position: new Vec3(2, 64, 0) }),
        findBlocks: () => { findBlockCalls++; return [] },
        inventory: { items: () => [], slots: [], emptySlotCount: () => 30 },
        openContainer: async () => {
          openCalls++
          return { containerItems: () => [], close: async () => {} }
        }
      }
      const tmpMem = new MemoryStore(path.join(os.tmpdir(), `realm-ai-sup-${Date.now()}.json`))
      await ensureTaskSupplies(
        { bot: supplyBot },
        { needTools: ['pickaxe', 'axe', 'shovel'], needScaffold: 4, memory: tmpMem, homeChest: { x: 2, y: 64, z: 0 } }
      )
      assert.strictEqual(openCalls, 1)
      assert.strictEqual(findBlockCalls, 0)
      fs.rmSync(tmpMem.filePath, { force: true })
    } finally {
      navigateMod.movements = origNavMoves
      navigateMod.goto = origNavGoto
      combatMod.equipForCombat = origEquipCombat
    }

    // 4. followPlayer boat: stays seated at 6m, dismounts at 10m; ignores item_frame objects
    const origPickupNear = digMod.pickupNear
    const origBoatMoves = navigateMod.movements
    const origBoatEnsure = navigateMod.ensurePathfinder
    let pickupCalls = 0
    digMod.pickupNear = async () => { pickupCalls++ }
    navigateMod.movements = () => ({})
    navigateMod.ensurePathfinder = () => {}
    try {
      let dismountCalls = 0
      let setGoalCalls = 0
      const pEnt = { id: 1, type: 'player', username: 'vinifishy', position: new Vec3(6, 64, 0) }
      const boatBot = Object.assign(new EventEmitter(), {
        username: 'NavyBench6484',
        health: 20,
        food: 8,
        vehicle: { name: 'oak_boat' },
        entity: { position: new Vec3(0, 64, 0) },
        entities: {
          1: pEnt,
          2: { id: 2, type: 'object', name: 'item_frame', position: new Vec3(1, 64, 0) }
        },
        players: { vinifishy: { username: 'vinifishy', entity: pEnt } },
        inventory: { items: () => [], slots: [] },
        registry: { blocksByName: {}, itemsByName: {} },
        loadPlugin: () => {},
        pathfinder: { setGoal: (g) => { if (g !== null) setGoalCalls++ }, setMovements: () => {} },
        clearControlStates: () => {},
        dismount: () => { dismountCalls++; boatBot.vehicle = null },
        moveVehicle: () => {}
      })
      const ac1 = new AbortController()
      setTimeout(() => ac1.abort(), 80)
      await followPlayer({ bot: boatBot }, { username: 'vinifishy', protect: false, autoSleep: false, signal: ac1.signal })
      assert.strictEqual(dismountCalls, 0)
      assert.strictEqual(setGoalCalls, 0)

      pEnt.position = new Vec3(10, 64, 0)
      const ac2 = new AbortController()
      setTimeout(() => ac2.abort(), 80)
      await followPlayer({ bot: boatBot }, { username: 'vinifishy', protect: false, autoSleep: false, signal: ac2.signal })
      assert.ok(dismountCalls >= 1)

      // Disembarked at <=6m with item_frame nearby -> hungry pickup ignores item_frame
      boatBot.vehicle = null
      pEnt.position = new Vec3(3, 64, 0)
      const ac3 = new AbortController()
      setTimeout(() => ac3.abort(), 80)
      await followPlayer({ bot: boatBot }, { username: 'vinifishy', protect: false, autoSleep: false, signal: ac3.signal })
      assert.strictEqual(pickupCalls, 0)
    } finally {
      digMod.pickupNear = origPickupNear
      navigateMod.movements = origBoatMoves
      navigateMod.ensurePathfinder = origBoatEnsure
    }

    // 5. stripMine enforces descent depth check and mineAdjacentVein never digs block under feet
    const origStair = digMod.staircaseTo
    const origNearStr = digMod.nearStructure
    const origDigBlock = digMod.digBlock
    const origStepTo = navigateMod.stepTo
    const origMakeRoom = require('@bedboo/agent/src/inventory').makeRoom
    digMod.pickupNear = async () => {}
    try {
      digMod.nearStructure = () => false
      digMod.staircaseTo = async (bot) => { bot.entity.position = new Vec3(0, 50, 0) }
      const blockedBot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(0, 64, 0), yaw: 0 },
        inventory: { items: () => [{ name: 'iron_pickaxe', count: 1 }], slots: [], emptySlotCount: () => 20 },
        blockAt: () => ({ name: 'stone', boundingBox: 'block', diggable: true })
      }
      const blockedRes = await stripMine({ bot: blockedBot }, { ore: 'diamond', count: 4 })
      assert.strictEqual(blockedRes.ok, false)
      assert.strictEqual(blockedRes.stoppedReason, 'descent_blocked')

      const dugCoords = []
      digMod.digBlock = async (_bot, block) => {
        dugCoords.push(`${block.position.x},${block.position.y},${block.position.z}`)
        return true
      }
      navigateMod.stepTo = async () => true
      require('@bedboo/agent/src/inventory').makeRoom = async () => {}
      const veinBot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(0, -58, 0), yaw: 0 },
        inventory: {
          items: () => [{ name: 'iron_pickaxe', count: 1 }],
          slots: [],
          emptySlotCount: () => 20
        },
        blockAt: (p) => {
          const f = p.floored()
          if (f.x === 0 && f.y === -59 && f.z === 0) return { name: 'diamond_ore', position: f, boundingBox: 'block', diggable: true }
          if (f.x === 0 && f.y === -57 && f.z === 1) return { name: 'diamond_ore', position: f, boundingBox: 'block', diggable: true }
          if (f.x === 1 && (f.y === -58 || f.y === -57) && f.z === 0) return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
          return { name: 'stone', position: f, boundingBox: 'block', diggable: true }
        }
      }
      await stripMine({ bot: veinBot }, { ore: 'diamond', count: 1, maxLength: 1, direction: 'east' })
      assert.ok(!dugCoords.includes('0,-59,0'), 'must never dig block directly under bot feet')
      assert.ok(dugCoords.includes('0,-57,1'), 'should still mine adjacent safe vein block')
    } finally {
      digMod.staircaseTo = origStair
      digMod.nearStructure = origNearStr
      digMod.digBlock = origDigBlock
      digMod.pickupNear = origPickupNear
      navigateMod.stepTo = origStepTo
      require('@bedboo/agent/src/inventory').makeRoom = origMakeRoom
    }
  })

  it('persists mineSupplyChest on scan, restocks planks/sticks/pickaxe/food/torches, and deposits mined ores/gems every 16 items', async () => {
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const combatMod = require('@bedboo/agent/src/skills/combat')
    const digMod = require('@bedboo/agent/src/dig')
    const { containerAction, stripMine } = require('../src/skills')
    const { scanStorageRoom } = require('../src/storage')

    const tmpMem = path.join(os.tmpdir(), `realm-ai-supply-${Date.now()}.json`)
    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const origStepTo = navigateMod.stepTo
    const origNearStr = digMod.nearStructure
    const origDigBlock = digMod.digBlock
    const origPickup = digMod.pickupNear
    const origEquipCombat = combatMod.equipForCombat
    const origMakeRoom = require('@bedboo/agent/src/inventory').makeRoom

    try {
      // 1. MemoryStore persists mineSupplyChest and scanStorageRoom auto-registers "Navy Supply\nChest"
      const mem = new MemoryStore(tmpMem)
      assert.strictEqual(mem.getMineSupplyChest(), null)
      const chestPos = new Vec3(1527, -59, 1779)
      const signPos = new Vec3(1526, -59, 1779)
      const supplyStacks = [
        { type: 257, name: 'iron_pickaxe', metadata: 0, count: 4 },
        { type: 364, name: 'cooked_beef', metadata: 0, count: 16 },
        { type: 50, name: 'torch', metadata: 0, count: 64 },
        { type: 5, name: 'cherry_planks', metadata: 0, count: 32 },
        { type: 280, name: 'stick', metadata: 0, count: 16 }
      ]
      let botInv = []
      const walkedGoals = []

      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({})
      navigateMod.goto = async (b, goal) => {
        if (Number.isFinite(goal?.x) && Number.isFinite(goal?.z) && b?.entity) {
          walkedGoals.push({ x: Math.round(goal.x), y: Math.round(goal.y ?? b.entity.position.y), z: Math.round(goal.z) })
          b.entity.position = new Vec3(goal.x + 0.5, goal.y ?? b.entity.position.y, goal.z + 0.5)
        }
        return { reached: true, ms: 1 }
      }
      navigateMod.stepTo = async (b, dest) => {
        b.entity.position = new Vec3(dest.x + 0.5, dest.y, dest.z + 0.5)
        return true
      }
      combatMod.equipForCombat = async () => {}
      digMod.nearStructure = () => false
      digMod.pickupNear = async () => {}
      require('@bedboo/agent/src/inventory').makeRoom = async () => {}

      const tunnelOreMap = new Map()
      // Step 1 east at (1528, -59, 1779) right past supply chest: yields 16 raw_iron -> auto-deposits!
      tunnelOreMap.set('1528,-59,1779', 'iron_ore')
      tunnelOreMap.set('1529,-59,1779', 'diamond_ore')

      digMod.digBlock = async (_b, blk) => {
        tunnelOreMap.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, 'air')
        if (blk.name === 'iron_ore') {
          const existing = botInv.find(i => i.name === 'raw_iron')
          if (existing) existing.count += 16
          else botInv.push({ type: 18, name: 'raw_iron', metadata: 0, count: 16 })
        } else if (blk.name === 'diamond_ore') {
          botInv.push({ type: 264, name: 'diamond', metadata: 0, count: 2 })
        }
        return true
      }

      const mineBot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(1540.5, -59, 1779.5), yaw: -Math.PI / 2 },
        registry: { blocksByName: { chest: { id: 54 }, oak_wall_sign: { id: 68 } }, itemsByName: {} },
        findBlocks: ({ matching }) => {
          if (matching.includes(54)) return [chestPos]
          return []
        },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(chestPos)) return { name: 'chest', position: f, boundingBox: 'block', getProperties: () => ({}) }
          if (f.equals(signPos)) {
            return {
              name: 'oak_wall_sign',
              position: f,
              boundingBox: 'empty',
              getSignText: () => ['Navy Supply\nChest', ''],
              getProperties: () => ({ facing: 4 })
            }
          }
          const k = `${f.x},${f.y},${f.z}`
          if (tunnelOreMap.has(k)) {
            const nm = tunnelOreMap.get(k)
            return { name: nm, position: f, boundingBox: nm === 'air' ? 'empty' : 'block', diggable: nm !== 'air' }
          }
          if (f.x === 1527 && f.z === 1779 && f.y === -58) {
            return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
          }
          return { name: 'deepslate', position: f, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => true,
        equip: async () => {},
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => Math.max(0, 36 - botInv.length),
          items: () => botInv
        },
        openContainer: async () => ({
          slots: new Array(27).fill(null),
          inventoryStart: 27,
          containerItems: () => supplyStacks.filter(s => s.count > 0),
          withdraw: async (type, _meta, count, nbt) => {
            const src = supplyStacks.find(s => s.type === type)
            if (src) src.count -= count
            const existing = botInv.find(i => i.type === type && i.name === (src?.name || ''))
            if (existing) existing.count += count
            else botInv.push({ type, name: src?.name, metadata: 0, count, nbt })
          },
          deposit: async (type, _meta, count, nbt) => {
            const idx = botInv.findIndex(i => i.type === type)
            if (idx < 0) return
            const item = botInv[idx]
            const existing = supplyStacks.find(s => s.name === item.name)
            if (existing) existing.count += count
            else supplyStacks.push({ type, name: item.name, metadata: 0, count, nbt })
            item.count -= count
            if (item.count <= 0) botInv.splice(idx, 1)
          },
          close: async () => {}
        })
      }

      const scanRes = await scanStorageRoom({ bot: mineBot }, { memory: mem, radius: 16 })
      assert.strictEqual(scanRes.ok, true)
      const savedSupply = mem.getMineSupplyChest()
      assert.deepStrictEqual({ x: savedSupply.x, y: savedSupply.y, z: savedSupply.z }, { x: 1527, y: -59, z: 1779 })
      assert.strictEqual(new MemoryStore(tmpMem).snapshot().mineSupplyChest.label, 'Navy Supply Chest')

      // 2. containerAction deposit with item='mined_valuables' keeps planks/cobble/pickaxes/food/torches while depositing ores/gems
      botInv.push(
        { type: 4, name: 'cobblestone', metadata: 0, count: 20 },
        { type: 264, name: 'diamond', metadata: 0, count: 3 }
      )
      const valDep = await containerAction({ bot: mineBot }, { action: 'deposit', item: 'mined_valuables', x: 1527, y: -59, z: 1779 })
      assert.strictEqual(valDep.ok, true)
      assert.deepStrictEqual(valDep.deposited, { diamond: 3 })
      assert.ok(botInv.some(i => i.name === 'cobblestone' && i.count === 20))
      botInv = botInv.filter(i => i.name !== 'diamond' && i.name !== 'cobblestone')

      // 3. stripMine({ ore: 'any', supplyChest }) starts with empty inv, restocks iron pickaxe/food/torches/planks,
      //    mines 16 raw_iron, auto-deposits them to supplyChest, and resumes!
      mineBot.entity.position = new Vec3(1540.5, -59, 1779.5)
      const smRes = await stripMine({ bot: mineBot }, {
        ore: 'any',
        count: 32,
        maxLength: 3,
        direction: 'east',
        supplyChest: savedSupply,
        depositThreshold: 16
      })
      const { isPreserveOrePickaxe, setPreserveOrePickaxe } = require('@bedboo/agent/src/skill')
      const agentInv = require('@bedboo/agent/src/inventory')
      assert.strictEqual(smRes.ok, true)
      assert.ok(smRes.depositTrips >= 1, `expected >= 1 deposit trip, got ${smRes.depositTrips}`)
      assert.strictEqual(smRes.deposited.raw_iron, 16)
      const ironPickCount = botInv.filter(i => i.name === 'iron_pickaxe').reduce((s, i) => s + (i.count || 1), 0)
      assert.strictEqual(ironPickCount, 2, 'expected mining_kit to carry 2 iron_pickaxes from supply chest')
      assert.strictEqual(isPreserveOrePickaxe(mineBot), false, 'stripMine must restore preserveOrePickaxe flag on exit')
      botInv.push({ type: 274, name: 'stone_pickaxe', metadata: 0, count: 1 })
      setPreserveOrePickaxe(mineBot, true)
      try {
        assert.strictEqual(agentInv.bestToolFor(mineBot, { name: 'deepslate', material: 'mineable/pickaxe' })?.name, 'stone_pickaxe', 'must conserve iron_pickaxe on deepslate even when carrying 2 iron_pickaxes')
        assert.strictEqual(agentInv.bestToolFor(mineBot, { name: 'deepslate_diamond_ore', material: 'mineable/pickaxe' })?.name, 'iron_pickaxe', 'must use iron_pickaxe on diamond ore')
      } finally {
        setPreserveOrePickaxe(mineBot, false)
      }
      assert.ok(botInv.some(i => i.name === 'cherry_planks'), 'expected planks restocked from supply chest')
      assert.ok(botInv.some(i => i.name === 'torch'), 'expected torches restocked from supply chest')
      assert.ok(walkedGoals.some(g => g.x === 1527 && g.z === 1779), 'expected walk to Navy supply chest')

      // 4. Already geared bot 35m down at Y=-59 in an empty air tunnel does NOT walk back to supplyChest/mineEntrance
      //    and branches sideways into fresh solid deepslate instead of aimlessly walking air
      walkedGoals.length = 0
      const branchDug = []
      const airCorridorBot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(1560.5, -59, 1779.5), yaw: -Math.PI / 2 }, // facing east along open air corridor
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => 25,
          items: () => [
            { name: 'iron_pickaxe', count: 2 },
            { name: 'torch', count: 32 },
            { name: 'cooked_beef', count: 10 },
            { name: 'cherry_planks', count: 16 }
          ]
        },
        registry: { blocksByName: {}, itemsByName: {} },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          // East-west corridor at z=1779 is open air for x=1558..1564 (only 4m ahead -> airWalkSteps reaches >=2 before wall, with fresh deepslate on north/south)
          if (f.z === 1779 && f.x >= 1558 && f.x <= 1564 && (f.y === -59 || f.y === -58)) {
            return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
          }
          if (f.y < -59) return { name: 'deepslate', position: f, boundingBox: 'block', diggable: true }
          return { name: 'deepslate', position: f, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => true,
        equip: async () => {}
      }
      digMod.digBlock = async (_b, blk) => {
        branchDug.push({ x: blk.position.x, y: blk.position.y, z: blk.position.z })
        return true
      }
      const brRes = await stripMine({ bot: airCorridorBot }, {
        ore: 'any',
        count: 16,
        maxLength: 3,
        direction: 'forward',
        mineEntrance: { x: 1530, y: -59, z: 1779, dimension: 'overworld' },
        supplyChest: { x: 1527, y: -59, z: 1779, dimension: 'overworld' }
      })
      assert.strictEqual(brRes.ok, true)
      assert.strictEqual(walkedGoals.some(g => g.x === 1527 || g.x === 1530), false, `expected no ping-pong back to chest/entrance, got ${JSON.stringify(walkedGoals)}`)
      assert.ok(branchDug.some(b => b.z !== 1779), `expected side branch into solid deepslate wall, got ${JSON.stringify(branchDug)}`)
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
      navigateMod.stepTo = origStepTo
      digMod.nearStructure = origNearStr
      digMod.digBlock = origDigBlock
      digMod.pickupNear = origPickup
      combatMod.equipForCombat = origEquipCombat
      require('@bedboo/agent/src/inventory').makeRoom = origMakeRoom
      fs.rmSync(tmpMem, { force: true })
    }
  })

  it('detects Bedrock/Java spawner NBT, filters by mobType, notes other spawners, and reports back', async () => {
    const { Vec3 } = require('vec3')
    const {
      normalizeSpawnerMobType,
      readSpawnerMobType,
      scanNearbySpawners,
      findSpawner
    } = require('../src/skills')

    assert.strictEqual(normalizeSpawnerMobType('minecraft:skeleton'), 'skeleton')
    assert.strictEqual(normalizeSpawnerMobType('skelton'), 'skeleton')
    assert.strictEqual(normalizeSpawnerMobType('cave spider'), 'cave_spider')
    assert.strictEqual(normalizeSpawnerMobType('monster'), 'any')

    assert.strictEqual(readSpawnerMobType({ blockEntity: { EntityIdentifier: 'minecraft:skeleton' } }), 'skeleton')
    assert.strictEqual(readSpawnerMobType({ entity: { value: { EntityIdentifier: { value: 'minecraft:zombie' } } } }), 'zombie')
    assert.strictEqual(readSpawnerMobType({ blockEntity: { SpawnData: { id: 'minecraft:cave_spider' } } }), 'cave_spider')
    assert.strictEqual(readSpawnerMobType({ name: 'mob_spawner' }), 'unknown')

    const tmpMem = path.join(os.tmpdir(), `realm-ai-spawner-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(tmpMem)
      const zombiePos = new Vec3(1510, -40, 1770)
      const skelPos = new Vec3(1520, -42, 1765)
      const bot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(1530, -59, 1779), yaw: 0 },
        players: {
          lamerpy: { username: 'lamerpy', entity: { position: new Vec3(1531, -59, 1779) } }
        },
        entities: {},
        registry: { blocksByName: { mob_spawner: { id: 52 } } },
        findBlocks: ({ matching }) => (Array.isArray(matching) && matching.includes(52) ? [zombiePos, skelPos] : []),
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(zombiePos)) return { name: 'mob_spawner', position: f, blockEntity: { EntityIdentifier: 'minecraft:zombie' } }
          if (f.equals(skelPos)) return { name: 'mob_spawner', position: f, blockEntity: { EntityIdentifier: 'minecraft:skeleton' } }
          return { name: 'deepslate', position: f }
        },
        pathfinder: { setGoal: () => {} },
        clearControlStates: () => {}
      }

      const scan = scanNearbySpawners(bot, { maxDistance: 56, mobType: 'skeleton' })
      assert.strictEqual(scan.all.length, 2)
      assert.strictEqual(scan.matches.length, 1)
      assert.strictEqual(scan.matches[0].mobType, 'skeleton')
      assert.deepStrictEqual(scan.matches[0].pos, { x: 1520, y: -42, z: 1765 })

      const spoken = []
      const res = await findSpawner({ bot, event: () => {} }, {
        mobType: 'skeleton',
        maxDistance: 56,
        reportTo: 'lamerpy',
        returnToPlayer: false,
        memory: mem,
        say: (msg) => spoken.push(msg)
      })
      assert.strictEqual(res.ok, true)
      assert.strictEqual(res.found, true)
      assert.strictEqual(res.spawner.mobType, 'skeleton')
      assert.deepStrictEqual(res.spawner.pos, { x: 1520, y: -42, z: 1765 })
      assert.strictEqual(res.otherSpawners.length, 1)
      assert.strictEqual(res.otherSpawners[0].mobType, 'zombie')
      assert.ok(spoken.some(s => /skeleton spawner at \(1520, -42, 1765\)/i.test(s)), `expected announcement, got ${JSON.stringify(spoken)}`)
      assert.ok(mem.snapshot().notes['spawner_1520_-42_1765'], 'skeleton spawner should be saved to memory notes')
      assert.ok(mem.snapshot().notes['spawner_1510_-40_1770'], 'zombie spawner should also be noted in memory')
    } finally {
      fs.rmSync(tmpMem, { force: true })
    }
  })

  it('does not surface when both bot and target player are underground, but still surfaces for surface players', async () => {
    const { Vec3 } = require('vec3')
    const { surfaceIfNeededFor } = require('../src/skills/navigation')
    const survive = require('@bedboo/agent/src/skills/survive')
    const origUnderOpenSky = survive.underOpenSky
    survive.underOpenSky = () => false
    try {
      let surfaceCalls = 0
      const makeAgent = (pos) => ({
        bot: { entity: { position: pos } },
        run: async (taskName) => {
          if (taskName === 'surface') surfaceCalls++
          return { ok: true }
        }
      })

      // Both underground (e.g. bot at y=-36, player at y=-59, 69 blocks away horizontally) -> must NOT surface
      await surfaceIfNeededFor(makeAgent(new Vec3(1446, -36, 1823)), new Vec3(1508, -59, 1792))
      assert.strictEqual(surfaceCalls, 0, 'must not surface when both bot and target are underground')

      // Bot mid-shaft (y=54), target deep underground (y=-59, 65 blocks away) -> must NOT surface up to 86
      await surfaceIfNeededFor(makeAgent(new Vec3(1446, 54, 1823)), new Vec3(1496, -59, 1781))
      assert.strictEqual(surfaceCalls, 0, 'must not surface when target is below underground')

      // Bot underground (y=-58), target on surface (y=74) -> MUST surface
      await surfaceIfNeededFor(makeAgent(new Vec3(1595, -58, 1769)), new Vec3(1663, 74, 1785))
      assert.strictEqual(surfaceCalls, 1, 'must surface when target is high above on the surface')
    } finally {
      survive.underOpenSky = origUnderOpenSky
    }
  })

  it('checks live nearby chests, falls back to self-crafting when no chests exist, and runs 10-minute supply check-ins', async () => {
    const { Vec3 } = require('vec3')
    const { ensureTaskSupplies, getMissingSupplies } = require('../src/skills')
    const { QuirkMonitor } = require('../src/quirks')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigateMod.movements
    const origGoto = navigateMod.goto
    navigateMod.movements = () => ({})
    navigateMod.goto = async () => ({ reached: true })

    try {
      // 1. Live unindexed nearby chest provides pickaxe, torches, food, and planks
      const chestPos = new Vec3(1662, 74, 1785)
      const chestStacks = [
        { type: 257, name: 'iron_pickaxe', metadata: 0, count: 1 },
        { type: 50, name: 'torch', metadata: 0, count: 24 },
        { type: 364, name: 'cooked_beef', metadata: 0, count: 10 },
        { type: 5, name: 'oak_planks', metadata: 0, count: 16 }
      ]
      const botInv = []
      const liveBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(1660.5, 74, 1785.5) },
        loadPlugin: () => {},
        pathfinder: { setGoal: () => {}, setMovements: () => {} },
        registry: { blocksByName: { chest: { id: 54 } } },
        findBlocks: ({ matching }) => (Array.isArray(matching) && matching.includes(54) ? [chestPos] : []),
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(chestPos)) return { name: 'chest', position: f, boundingBox: 'block', getProperties: () => ({}) }
          return { name: 'air', position: f, boundingBox: 'empty' }
        },
        inventory: { items: () => botInv, slots: [], emptySlotCount: () => 36 - botInv.length },
        openContainer: async () => ({
          slots: new Array(27).fill(null),
          inventoryStart: 27,
          containerItems: () => chestStacks.filter(s => s.count > 0),
          withdraw: async (type, _meta, count) => {
            const src = chestStacks.find(s => s.type === type && s.count > 0)
            if (!src) throw new Error('missing')
            const take = Math.min(count, src.count)
            src.count -= take
            const dst = botInv.find(i => i.type === type)
            if (dst) dst.count += take
            else botInv.push({ type: src.type, name: src.name, metadata: 0, count: take })
          },
          close: () => {}
        })
      }
      const resChest = await ensureTaskSupplies({ bot: liveBot }, {
        needTools: ['pickaxe'],
        minPickaxes: 1,
        needTorches: 16,
        needFood: 6,
        needWood: 8,
        // Deep underground supply chest 133 blocks below must be ignored
        supplyChest: { x: 1527, y: -59, z: 1779, dimension: 'overworld' }
      })
      assert.strictEqual(resChest.ok, true)
      assert.ok(botInv.some(i => i.name === 'iron_pickaxe' && i.count === 1), 'should pull iron_pickaxe from live nearby chest')
      assert.strictEqual(botInv.find(i => i.name === 'torch')?.count, 16)
      assert.strictEqual(botInv.find(i => i.name === 'cooked_beef')?.count, 6)
      assert.strictEqual(botInv.find(i => i.name === 'oak_planks')?.count, 8)
      assert.strictEqual(resChest.readiness.missingAny, false)

      // 2. When NO chests are nearby, falls back to self-crafting pickaxe & gathering logs/torches
      const craftInv = [{ type: 263, name: 'coal', metadata: 0, count: 4 }]
      const runCalls = []
      const wildBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(200, 70, 200) },
        registry: { blocksByName: { chest: { id: 54 } } },
        findBlocks: () => [],
        blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
        inventory: { items: () => craftInv, slots: [], emptySlotCount: () => 36 - craftInv.length }
      }
      const wildAgent = {
        bot: wildBot,
        run: async (skillName, args) => {
          runCalls.push({ skillName, args })
          if (skillName === 'obtain' && args.item === 'stone_pickaxe') {
            craftInv.push({ type: 274, name: 'stone_pickaxe', metadata: 0, count: 1 })
          } else if (skillName === 'gather' && args.item === 'log') {
            craftInv.push({ type: 17, name: 'oak_log', metadata: 0, count: 2 })
          } else if (skillName === 'obtain' && args.item === 'torch') {
            craftInv.push({ type: 50, name: 'torch', metadata: 0, count: 16 })
          }
          return { ok: true }
        }
      }
      const resWild = await ensureTaskSupplies(wildAgent, {
        needTools: ['pickaxe'],
        minPickaxes: 1,
        needTorches: 16,
        needWood: 8
      })
      assert.strictEqual(resWild.ok, true)
      assert.ok(runCalls.some(c => c.skillName === 'obtain' && c.args.item === 'stone_pickaxe'), 'must self-craft pickaxe when no chests nearby')
      assert.ok(runCalls.some(c => c.skillName === 'gather' && c.args.item === 'log'), 'must gather logs when no wood in chests')
      assert.ok(runCalls.some(c => c.skillName === 'obtain' && c.args.item === 'torch'), 'must craft torches from coal + wood')

      // 3. Automated 10-minute supply status check-in via QuirkMonitor
      const alertLines = []
      const alertBot = {
        username: 'NavyBench6484',
        players: { vinifishy: { username: 'vinifishy' }, NavyBench6484: { username: 'NavyBench6484' } },
        inventory: { items: () => [{ name: 'cooked_beef', count: 2 }, { name: 'oak_planks', count: 8 }] }
      }
      assert.deepStrictEqual(getMissingSupplies(alertBot).outOf, ['pickaxes', 'torches'])
      assert.deepStrictEqual(getMissingSupplies(alertBot).lowOn, ['food'])

      const qm = new QuirkMonitor({
        brain: { soak: null, saySafe: (m) => alertLines.push(m) },
        supplyAlertIntervalMs: 600000,
        log: () => {}
      })
      const t0 = 1_000_000
      qm._startedAt = t0
      // Within 90s join grace -> silent
      assert.strictEqual(qm.checkSupplyStatus(alertBot, t0 + 30000), null)
      // Past 90s grace -> announces once
      const firstMsg = qm.checkSupplyStatus(alertBot, t0 + 100000)
      assert.ok(firstMsg && /out of pickaxes and torches/i.test(firstMsg) && /low on food/i.test(firstMsg), `unexpected message: ${firstMsg}`)
      assert.strictEqual(alertLines.length, 1)
      // 5 minutes later -> throttled
      assert.strictEqual(qm.checkSupplyStatus(alertBot, t0 + 100000 + 300000), null)
      // 10 minutes later -> announces again
      assert.ok(qm.checkSupplyStatus(alertBot, t0 + 100000 + 600000))
      assert.strictEqual(alertLines.length, 2)

      // Suppressed during death / respawn / post-death recovery
      assert.strictEqual(qm.checkSupplyStatus({ ...alertBot, health: 0 }, t0 + 2_000_000), null)
      qm.brain._awaitingRespawn = true
      assert.strictEqual(qm.checkSupplyStatus({ ...alertBot, health: 20 }, t0 + 2_000_000), null)
      qm.brain._awaitingRespawn = false
      qm.brain.activeTaskLabel = 'post-death recovery'
      assert.strictEqual(qm.checkSupplyStatus({ ...alertBot, health: 20 }, t0 + 2_000_000), null)
      qm.brain.activeTaskLabel = null
      qm.brain._lastDeathAt = t0 + 1_990_000
      assert.strictEqual(qm.checkSupplyStatus({ ...alertBot, health: 20 }, t0 + 2_000_000), null)
    } finally {
      navigateMod.movements = origMovements
      navigateMod.goto = origGoto
    }
  })

  it('overflows surplus stone into adjacent chests, withdraws 2 copper pickaxes, focuses on requested ore, and rotates away from water pits', async () => {
    const { Vec3 } = require('vec3')
    const { stripMine } = require('../src/skills')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const digMod = require('@bedboo/agent/src/dig')
    const combatMod = require('@bedboo/agent/src/skills/combat')
    const agentInv = require('@bedboo/agent/src/inventory')

    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const origStepTo = navigateMod.stepTo
    const origNearStr = digMod.nearStructure
    const origDigBlock = digMod.digBlock
    const origPickup = digMod.pickupNear
    const origEquipCombat = combatMod.equipForCombat
    const origMakeRoom = agentInv.makeRoom

    try {
      const supplyPos = new Vec3(1611, 16, 1788)
      const overflowPos = new Vec3(1611, 16, 1790)

      // Primary supply chest has 23 stacks occupied (only 4 free slots < 6) and holds copper pickaxes + supplies
      const primaryStacks = [
        { type: 901, name: 'copper_pickaxe', metadata: 0, count: 1 },
        { type: 901, name: 'copper_pickaxe', metadata: 0, count: 1 },
        { type: 901, name: 'copper_pickaxe', metadata: 0, count: 1 },
        { type: 50, name: 'torch', metadata: 0, count: 32 },
        { type: 364, name: 'cooked_beef', metadata: 0, count: 16 },
        { type: 5, name: 'oak_planks', metadata: 0, count: 32 },
        ...Array.from({ length: 17 }, (_, idx) => ({ type: 1000 + idx, name: `saved_ore_${idx}`, metadata: 0, count: 64 }))
      ]
      const overflowStacks = []
      let makeRoomCalls = 0

      // Start with 96 cobblestone + 20 diorite and only 2 free inventory slots
      const botInv = [
        { type: 4, name: 'cobblestone', metadata: 0, count: 64 },
        { type: 4, name: 'cobblestone', metadata: 0, count: 32 },
        { type: 1, name: 'diorite', metadata: 0, count: 20 }
      ]
      let forceLowFreeSlots = true

      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({ exclusionAreasBreak: [] })
      navigateMod.goto = async (b, goal) => {
        if (Number.isFinite(goal?.x) && Number.isFinite(goal?.z) && b?.entity) {
          b.entity.position = new Vec3(goal.x + 0.5, goal.y ?? b.entity.position.y, goal.z + 0.5)
        }
        return { reached: true, ms: 1 }
      }
      const steppedPositions = []
      navigateMod.stepTo = async (b, dest) => {
        steppedPositions.push({ x: dest.x, y: dest.y, z: dest.z })
        b.entity.position = new Vec3(dest.x + 0.5, dest.y, dest.z + 0.5)
        return true
      }
      combatMod.equipForCombat = async () => {}
      digMod.nearStructure = () => false
      digMod.pickupNear = async () => {}
      agentInv.makeRoom = async () => { makeRoomCalls++ }

      const blockMap = new Map()
      // Tunnel starts east from supplyPos (1611, 16, 1788) -> step 1 at (1612, 16, 1788):
      // - Adjacent coal_ore at (1612, 16, 1787) SHOULD be mined opportunistically even when ore='iron'
      // - Adjacent copper_ore at (1612, 17, 1787) should NOT be mined when ore='iron'
      // - Adjacent iron_ore at (1612, 16, 1789) -> (1612, 15, 1789) SHOULD be mined, while (1612, 14, 1789) at Y < goalY - 1 must NOT be dug!
      // - Water pit floor at (1613, 15, 1788) with air above (1613, 16..17, 1788) -> must rotate instead of stepping onto (1613, 16, 1788)!
      blockMap.set('1612,16,1787', 'coal_ore')
      blockMap.set('1612,17,1787', 'copper_ore')
      blockMap.set('1612,16,1789', 'iron_ore')
      blockMap.set('1612,15,1789', 'iron_ore')
      blockMap.set('1612,14,1789', 'iron_ore')
      blockMap.set('1613,15,1788', 'water')
      blockMap.set('1613,16,1788', 'air')
      blockMap.set('1613,17,1788', 'air')

      const dugBlocks = []
      const dugCoords = []
      digMod.digBlock = async (_b, blk) => {
        dugBlocks.push(blk.name)
        dugCoords.push({ x: blk.position.x, y: blk.position.y, z: blk.position.z })
        blockMap.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, 'air')
        if (blk.name === 'iron_ore') {
          botInv.push({ type: 18, name: 'raw_iron', metadata: 0, count: 4 })
        }
        return true
      }

      const makeWindowFor = (stacks) => ({
        inventoryStart: 27,
        containerItems: () => stacks.filter(s => s.count > 0),
        withdraw: async (type, _meta, count, nbt) => {
          const src = stacks.find(s => s.type === type && s.count > 0)
          if (!src) return
          const take = Math.min(src.count, count)
          src.count -= take
          if (src.name.endsWith('_pickaxe')) {
            botInv.push({ type, name: src.name, metadata: 0, count: take, nbt })
          } else {
            const dst = botInv.find(i => i.name === src.name)
            if (dst) dst.count += take
            else botInv.push({ type, name: src.name, metadata: 0, count: take, nbt })
          }
        },
        deposit: async (type, _meta, count, nbt) => {
          const idx = botInv.findIndex(i => i.type === type && i.count > 0)
          if (idx < 0) return
          const item = botInv[idx]
          const put = Math.min(item.count, count)
          const dst = stacks.find(s => s.name === item.name && s.count + put <= 64)
          if (dst) dst.count += put
          else stacks.push({ type, name: item.name, metadata: 0, count: put, nbt })
          item.count -= put
          if (item.count <= 0) botInv.splice(idx, 1)
          forceLowFreeSlots = false
        },
        close: async () => {}
      })

      const bot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(1620.5, 16, 1788.5), yaw: -Math.PI / 2 },
        registry: { blocksByName: { chest: { id: 54 } }, itemsByName: {} },
        findBlocks: ({ matching }) => (Array.isArray(matching) && matching.includes(54) ? [supplyPos, overflowPos] : []),
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(supplyPos) || f.equals(overflowPos)) {
            return { name: 'chest', position: f, boundingBox: 'block', getProperties: () => ({}) }
          }
          const k = `${f.x},${f.y},${f.z}`
          if (blockMap.has(k)) {
            const nm = blockMap.get(k)
            if (nm === 'water') return { name: 'water', position: f, boundingBox: 'empty', diggable: false }
            if (nm === 'air') return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
            return { name: nm, position: f, boundingBox: 'block', diggable: true }
          }
          return { name: 'stone', position: f, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => true,
        equip: async () => {},
        placeBlock: async () => {},
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => (forceLowFreeSlots ? 2 : Math.max(8, 36 - botInv.length)),
          items: () => botInv
        },
        openContainer: async (block) => {
          if (block.position.equals(overflowPos)) return makeWindowFor(overflowStacks)
          return makeWindowFor(primaryStacks)
        }
      }

      const res = await stripMine({ bot }, {
        ore: 'iron',
        count: 16,
        maxLength: 3,
        direction: 'east',
        // Distant deep mineEntrance at Y=-59 must NOT override Y=16!
        mineEntrance: { x: 1527, y: -59, z: 1779, dimension: 'overworld' },
        supplyChest: { x: 1611, y: 16, z: 1788, dimension: 'overworld' },
        depositThreshold: 16
      })

      assert.strictEqual(res.ok, true)
      assert.strictEqual(res.targetY, 16)
      // 2 copper pickaxes withdrawn from supply chest
      const copperPicks = botInv.filter(i => i.name === 'copper_pickaxe').reduce((s, i) => s + (i.count || 1), 0)
      assert.strictEqual(copperPicks, 2, 'mining_kit should restock 2 copper_pickaxes')
      // Surplus stone overflowed into adjacent chest while keeping 32 cobblestone reserve and 0 tosses
      const keptCobble = botInv.filter(i => i.name === 'cobblestone').reduce((s, i) => s + i.count, 0)
      assert.strictEqual(keptCobble, 32, 'should keep 32-block cobblestone reserve')
      assert.strictEqual(overflowStacks.find(s => s.name === 'cobblestone')?.count, 64, '64 surplus cobblestone should overflow into adjacent chest')
      assert.strictEqual(overflowStacks.find(s => s.name === 'diorite')?.count, 20, '20 diorite should overflow into adjacent chest')
      assert.strictEqual(primaryStacks.some(s => s.name === 'cobblestone'), false, 'primary chest with <6 free slots must reserve space for ores/tools')
      assert.strictEqual(makeRoomCalls, 0, 'must unload stone into chest instead of tossing')
      // Focused on iron_ore, always mines opportunistic coal_ore, skips copper_ore, and never digs Y<15 vein pits
      assert.ok(dugBlocks.includes('iron_ore'), 'should mine adjacent iron_ore')
      assert.ok(dugBlocks.includes('coal_ore'), 'must always mine opportunistic coal_ore in Overworld')
      assert.strictEqual(dugBlocks.includes('copper_ore'), false, 'focused iron mining must skip adjacent copper_ore veins')
      assert.strictEqual(dugCoords.some(c => c.y < 15), false, 'mineAdjacentVein must clamp below goalY - 1 instead of digging deep Y=14 pit traps')
      // Must NOT step onto (1613, 16, 1788) over water pit at (1613, 15, 1788)
      assert.strictEqual(steppedPositions.some(p => p.x === 1613 && p.z === 1788), false, 'must rotate away from water pit instead of stepping over water')
      assert.ok(res.turns >= 1, 'expected at least 1 turn away from water pit')
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
      navigateMod.stepTo = origStepTo
      digMod.nearStructure = origNearStr
      digMod.digBlock = origDigBlock
      digMod.pickupNear = origPickup
      combatMod.equipForCombat = origEquipCombat
      agentInv.makeRoom = origMakeRoom
    }
  })

  it('travels up from diamond level (Y=-59) to the Y=16 supply chest or climbs up instead of mining iron at Y=-59', async () => {
    const { Vec3 } = require('vec3')
    const { stripMine } = require('../src/skills')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const surviveMod = require('@bedboo/agent/src/skills/survive')
    const digMod = require('@bedboo/agent/src/dig')
    const agentInv = require('@bedboo/agent/src/inventory')

    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const origStepTo = navigateMod.stepTo
    const origClimbUp = surviveMod.climbUp
    const origNearStr = digMod.nearStructure
    const origDigBlock = digMod.digBlock
    const origPickup = digMod.pickupNear
    const origMakeRoom = agentInv.makeRoom

    try {
      const walkedTo = []
      const dugYs = []
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({ exclusionAreasBreak: [] })
      navigateMod.goto = async (b, goal) => {
        walkedTo.push({ x: Math.round(goal.x), y: Math.round(goal.y ?? b.entity.position.y), z: Math.round(goal.z) })
        b.entity.position = new Vec3(goal.x + 0.5, goal.y ?? b.entity.position.y, goal.z + 0.5)
        return { reached: true, ms: 1 }
      }
      navigateMod.stepTo = async (b, dest) => {
        b.entity.position = new Vec3(dest.x + 0.5, dest.y, dest.z + 0.5)
        return true
      }
      digMod.nearStructure = () => false
      digMod.pickupNear = async () => {}
      digMod.digBlock = async (_b, blk) => {
        dugYs.push(blk.position.y)
        return true
      }
      agentInv.makeRoom = async () => {}

      const makeBot = () => ({
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(1524.5, -59, 1760.7), yaw: 0 },
        registry: { blocksByName: { chest: { id: 54 } }, itemsByName: {} },
        findBlocks: () => [],
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          return { name: 'stone', position: f, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => true,
        equip: async () => {},
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => 20,
          items: () => [
            { type: 901, name: 'copper_pickaxe', count: 2 },
            { type: 50, name: 'torch', count: 24 },
            { type: 364, name: 'cooked_beef', count: 12 },
            { type: 5, name: 'oak_planks', count: 16 }
          ]
        }
      })

      // 1. With a Y=16 supply chest, bot at Y=-59 walks up to (1611, 16, 1788) and mines at Y=16 (never at Y=-59)
      const res1 = await stripMine({ bot: makeBot() }, {
        ore: 'iron',
        count: 16,
        maxLength: 2,
        targetY: 16,
        direction: 'east',
        supplyChest: { x: 1611, y: 16, z: 1788, dimension: 'overworld' },
        restockFromSupply: false
      })
      assert.strictEqual(res1.ok, true)
      assert.ok(walkedTo.some(g => g.x === 1611 && g.y === 16 && g.z === 1788), `expected walk up to Y=16 supply chest, got ${JSON.stringify(walkedTo)}`)
      assert.ok(dugYs.length > 0 && dugYs.every(y => y >= 16), `expected all digging at Y>=16, got ${JSON.stringify(dugYs)}`)

      // 2. Without a supply chest, if climbUp fails to ascend from Y=-59 to Y=16, aborts cleanly with ascent_blocked instead of mining at -59
      dugYs.length = 0
      let climbCalled = false
      const spoken = []
      surviveMod.climbUp = async () => { climbCalled = true }
      const res2 = await stripMine({ bot: makeBot() }, {
        ore: 'iron',
        count: 16,
        maxLength: 2,
        targetY: 16,
        say: (m) => spoken.push(m)
      })
      assert.strictEqual(climbCalled, true, 'expected survive.climbUp attempt when starting below goalY')
      assert.strictEqual(res2.ok, false)
      assert.strictEqual(res2.stoppedReason, 'ascent_blocked')
      assert.strictEqual(dugYs.length, 0, 'must not mine iron at Y=-59 when ascent to Y=16 fails')
      assert.ok(spoken.some(s => /Y=16/i.test(s)), `expected player chat explanation, got ${JSON.stringify(spoken)}`)
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
      navigateMod.stepTo = origStepTo
      surviveMod.climbUp = origClimbUp
      digMod.nearStructure = origNearStr
      digMod.digBlock = origDigBlock
      digMod.pickupNear = origPickup
      agentInv.makeRoom = origMakeRoom
    }
  })

  it('chunks multi-stack dropItems via findPlayer, keeps 16-coal reserve, requests total supply obtain counts, and retries supply chest walk with dig-out', async () => {
    const { Vec3 } = require('vec3')
    const { dropItems, containerAction, ensureTaskSupplies, stripMine } = require('../src/skills')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const digMod = require('@bedboo/agent/src/dig')
    const agentInv = require('@bedboo/agent/src/inventory')

    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const origStepTo = navigateMod.stepTo
    const origNearStr = digMod.nearStructure
    const origDigBlock = digMod.digBlock
    const origPickup = digMod.pickupNear
    const origMakeRoom = agentInv.makeRoom

    try {
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = (b, opts) => ({ ...(opts || {}), exclusionAreasBreak: [] })
      navigateMod.goto = async () => ({ reached: true, ms: 1 })

      // 1. dropItems with toPlayer and count=-1 on 131 tuff resolves findPlayer and tosses [64, 64, 3]
      const tossChunks = []
      const dropBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(10, 64, 10) },
        players: {
          vinifishy: { username: 'vinifishy', entity: { position: new Vec3(11, 64, 10) } }
        },
        entities: {},
        registry: { blocksByName: {}, itemsByName: {} },
        blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
        inventory: {
          slots: new Array(46).fill(null),
          items: () => [
            { type: 101, name: 'tuff', count: 64, slot: 10 },
            { type: 101, name: 'tuff', count: 64, slot: 11 },
            { type: 101, name: 'tuff', count: 3, slot: 12 }
          ]
        },
        lookAt: async () => {},
        toss: async (_type, _meta, count) => { tossChunks.push(count) }
      }
      const dropRes = await dropItems({ bot: dropBot }, { item: 'tuff', count: -1, toPlayer: 'vinifishy' })
      assert.strictEqual(dropRes.ok, true)
      assert.deepStrictEqual(tossChunks, [64, 64, 3])
      assert.strictEqual(dropRes.dropped.tuff, 131)

      // 2. containerAction deposit 'mined_valuables' keeps 16 coal reserve and deposits surplus 9 coal + all raw_iron
      const valChestPos = new Vec3(12, 64, 10)
      const valChestStacks = []
      const depInv = [
        { type: 263, name: 'coal', metadata: 0, count: 25 },
        { type: 18, name: 'raw_iron', metadata: 0, count: 10 }
      ]
      const depBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(10, 64, 10) },
        registry: { blocksByName: { chest: { id: 54 } } },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(valChestPos)) return { name: 'chest', position: f, boundingBox: 'block', getProperties: () => ({}) }
          return { name: 'air', position: f, boundingBox: 'empty' }
        },
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => 20,
          items: () => depInv
        },
        openContainer: async () => ({
          inventoryStart: 27,
          containerItems: () => valChestStacks,
          deposit: async (type, _meta, count) => {
            const idx = depInv.findIndex(i => i.type === type && i.count > 0)
            if (idx < 0) return
            const item = depInv[idx]
            const put = Math.min(item.count, count)
            valChestStacks.push({ type, name: item.name, count: put })
            item.count -= put
            if (item.count <= 0) depInv.splice(idx, 1)
          },
          close: async () => {}
        })
      }
      const depRes = await containerAction({ bot: depBot }, { action: 'deposit', item: 'mined_valuables', x: 12, y: 64, z: 10 })
      assert.strictEqual(depRes.ok, true)
      assert.deepStrictEqual(depRes.deposited, { coal: 9, raw_iron: 10 })
      assert.strictEqual(depInv.find(i => i.name === 'coal')?.count, 16, 'must keep 16 coal reserve for torches')

      // 3. ensureTaskSupplies with 1 stone_pickaxe & 11 torches asks obtain for total counts (2 pickaxes, 16 torches)
      const supInv = [
        { type: 274, name: 'stone_pickaxe', count: 1 },
        { type: 50, name: 'torch', count: 11 },
        { type: 263, name: 'coal', count: 16 },
        { type: 5, name: 'oak_planks', count: 16 },
        { type: 364, name: 'cooked_beef', count: 8 }
      ]
      const obtainCalls = []
      const supAgent = {
        bot: {
          game: { dimension: 'overworld' },
          entity: { position: new Vec3(10, 16, 10) },
          registry: { blocksByName: {} },
          findBlocks: () => [],
          blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
          inventory: { items: () => supInv, slots: [], emptySlotCount: () => 25 }
        },
        run: async (skillName, args) => {
          obtainCalls.push({ skillName, args })
          if (skillName === 'obtain' && args.item === 'stone_pickaxe') {
            supInv.push({ type: 274, name: 'stone_pickaxe', count: 1 })
          } else if (skillName === 'obtain' && args.item === 'torch') {
            const t = supInv.find(i => i.name === 'torch')
            t.count = args.count
          }
          return { ok: true }
        }
      }
      await ensureTaskSupplies(supAgent, {
        needTools: ['pickaxe'],
        minPickaxes: 2,
        needTorches: 16,
        needFood: 6,
        needWood: 8,
        scanLiveChests: false
      })
      assert.deepStrictEqual(
        obtainCalls.find(c => c.args.item === 'stone_pickaxe')?.args,
        { item: 'stone_pickaxe', count: 2 },
        'must request total carried stone_pickaxe count=2 rather than 1'
      )
      assert.deepStrictEqual(
        obtainCalls.find(c => c.args.item === 'torch')?.args,
        { item: 'torch', count: 16 },
        'must request total carried torch count=16 rather than delta 5'
      )

      // 4. visitSupplyChest retries with allowDigFallback: true when walk-only navigation fails inside unprotected tunnel
      let walkOnlyThrows = 0
      let digNavRuns = 0
      navigateMod.goto = async () => {
        walkOnlyThrows++
        throw new Error('NoPath')
      }
      navigateMod.stepTo = async (b, dest) => {
        b.entity.position = new Vec3(dest.x + 0.5, dest.y, dest.z + 0.5)
        return true
      }
      digMod.nearStructure = () => false
      digMod.pickupNear = async () => {}
      digMod.digBlock = async () => true
      agentInv.makeRoom = async () => {}

      const stuckChestPos = new Vec3(1611, 16, 1788)
      const stuckInv = [
        { type: 901, name: 'copper_pickaxe', count: 2 },
        { type: 50, name: 'torch', count: 4 },
        { type: 364, name: 'cooked_beef', count: 10 },
        { type: 5, name: 'oak_planks', count: 16 },
        { type: 18, name: 'raw_iron', count: 20 }
      ]
      const stuckBot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(1643.5, 13, 1777.5), yaw: 0 },
        registry: { blocksByName: { chest: { id: 54 } }, itemsByName: {} },
        findBlocks: () => [],
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(stuckChestPos)) return { name: 'chest', position: f, boundingBox: 'block', getProperties: () => ({}) }
          return { name: 'stone', position: f, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => true,
        equip: async () => {},
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => (stuckInv.some(i => i.name === 'raw_iron') ? 2 : 20),
          items: () => stuckInv
        },
        openContainer: async () => ({
          inventoryStart: 27,
          containerItems: () => [],
          deposit: async (type, _meta, count) => {
            const idx = stuckInv.findIndex(i => i.type === type && i.count > 0)
            if (idx >= 0) stuckInv.splice(idx, 1)
          },
          close: async () => {}
        })
      }
      await stripMine({
        bot: stuckBot,
        run: async (skill, args) => {
          if (skill === 'navigate') {
            digNavRuns++
            const p = args.position
            stuckBot.entity.position = new Vec3(p.x + 0.5, p.y, p.z + 0.5)
            return { reached: true }
          }
          return { ok: true }
        }
      }, {
        ore: 'iron',
        count: 16,
        maxLength: 2,
        targetY: 16,
        direction: 'east',
        supplyChest: { x: 1611, y: 16, z: 1788, dimension: 'overworld' },
        depositThreshold: 16
      })
      assert.ok(walkOnlyThrows >= 1, 'should try walk-only navigation first')
      assert.ok(digNavRuns >= 1, 'should fall back to dig-enabled navigate skill when stuck in unprotected tunnel')
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
      navigateMod.stepTo = origStepTo
      digMod.nearStructure = origNearStr
      digMod.digBlock = origDigBlock
      digMod.pickupNear = origPickup
      agentInv.makeRoom = origMakeRoom
    }
  })

  it('v1.5.7 field-test fixes: unified storage resupply, storage-aware obtain_item, no axe pre-craft on small logs, go_to_position surfacing, and persisted food-ask cooldown', async () => {
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const combatMod = require('@bedboo/agent/src/skills/combat')
    const { executeTool } = require('../src/tool_executor')
    const { followPlayer } = require('../src/skills')
    const { recordOpenedChest } = require('../src/storage')

    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const origEquipCombat = combatMod.equipForCombat
    const tmpMemPath = path.join(os.tmpdir(), `realm-ai-v157-${Date.now()}.json`)
    try {
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({})
      navigateMod.goto = async (b, goal) => {
        if (b?.entity && Number.isFinite(goal?.x) && Number.isFinite(goal?.z)) {
          b.entity.position = new Vec3(goal.x + 0.5, goal.y ?? b.entity.position.y, goal.z + 0.5)
        }
        return { reached: true, ms: 1 }
      }
      combatMod.equipForCombat = async () => {}

      const mem = new MemoryStore(tmpMemPath)
      const supplyPos = new Vec3(1676, 74, 1785)
      const storagePos = new Vec3(1680, 74, 1785)
      const chests = {
        '1676,74,1785': [{ type: 263, name: 'coal', metadata: 0, count: 2 }],
        '1680,74,1785': [
          { type: 257, name: 'iron_pickaxe', metadata: 0, count: 1 },
          { type: 50, name: 'torch', metadata: 0, count: 24 },
          { type: 364, name: 'cooked_beef', metadata: 0, count: 12 },
          { type: 5, name: 'oak_planks', metadata: 0, count: 16 },
          { type: 4, name: 'cobblestone', metadata: 0, count: 32 }
        ]
      }
      const inv = []
      const ranSkills = []
      const bot = {
        game: { dimension: 'overworld' },
        health: 20,
        food: 6,
        entity: { position: new Vec3(1675.5, 74, 1785.5), yaw: 0 },
        entities: {},
        players: {},
        registry: { blocksByName: { chest: { id: 54 }, oak_log: { id: 17 } }, itemsByName: {} },
        findBlocks: () => [],
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          const k = `${f.x},${f.y},${f.z}`
          if (chests[k]) return { name: 'chest', position: f, boundingBox: 'block' }
          // Solid roof when testing underground go_to_position
          if (bot.entity.position.y < 60 && f.y >= 61 && f.y <= 63) {
            return { name: 'stone', position: f, boundingBox: 'block' }
          }
          return { name: f.y < 74 ? 'stone' : 'air', position: f, boundingBox: f.y < 74 ? 'block' : 'empty' }
        },
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => Math.max(0, 36 - inv.length),
          items: () => inv
        },
        openContainer: async (block) => {
          const k = `${block.position.x},${block.position.y},${block.position.z}`
          const stacks = chests[k] || []
          return {
            inventoryStart: 27,
            slots: new Array(63).fill(null),
            containerItems: () => stacks.filter(s => s.count > 0),
            withdraw: async (type, _meta, count) => {
              const st = stacks.find(s => s.type === type && s.count > 0)
              if (!st) throw new Error('missing')
              const take = Math.min(st.count, count)
              st.count -= take
              const ex = inv.find(i => i.name === st.name)
              if (ex) ex.count += take
              else inv.push({ type: st.type, name: st.name, metadata: 0, count: take })
            },
            close: async () => {}
          }
        }
      }
      const agent = {
        bot,
        _memory: mem,
        run: async (skill, args) => {
          ranSkills.push({ skill, args })
          return { ok: true, skill, args }
        }
      }
      const brain = {
        agent,
        memory: mem,
        soak: null,
        getMineSupplyChest: () => ({ x: supplyPos.x, y: supplyPos.y, z: supplyPos.z, dimension: 'overworld' }),
        getHomeChest: () => null,
        withSuppressedToolBreak: (fn) => fn(),
        executeTool: (n, a, o) => executeTool(brain, n, a, o)
      }

      // Index main storage chest in memory
      recordOpenedChest(mem, bot, { name: 'chest', position: storagePos }, chests['1680,74,1785'])

      // 1. chest_interact resupply tops up from indexed storage chests when supply chest only has 2 coal
      const resupply = await executeTool(brain, 'chest_interact', { chest: 'supply', item: 'essentials', action: 'withdraw' })
      assert.strictEqual(resupply.ok, true)
      assert.strictEqual(resupply.restockedFromStorage, true)
      assert.ok(inv.some(i => i.name === 'iron_pickaxe'), 'should pull iron_pickaxe from main storage')
      assert.ok(inv.some(i => i.name === 'torch' && i.count >= 16), 'should pull torches from main storage')
      assert.ok(inv.some(i => i.name === 'cooked_beef' && i.count >= 8), 'should pull food from main storage')
      assert.ok(inv.some(i => i.name === 'oak_planks' && i.count >= 8), 'should pull wood from main storage')
      assert.strictEqual(ranSkills.length, 0, 'resupply must never trigger wild crafting/gathering')

      // 2. obtain_item(stone_pickaxe) pulls missing planks + cobblestone from indexed storage BEFORE running obtain
      inv.length = 0
      chests['1680,74,1785'] = [
        { type: 5, name: 'oak_planks', metadata: 0, count: 16 },
        { type: 4, name: 'cobblestone', metadata: 0, count: 32 },
        { type: 257, name: 'iron_pickaxe', metadata: 0, count: 1 }
      ]
      recordOpenedChest(mem, bot, { name: 'chest', position: storagePos }, chests['1680,74,1785'])
      await executeTool(brain, 'obtain_item', { item: 'stone_pickaxe', count: 1 })
      assert.ok(inv.some(i => i.name === 'oak_planks' && i.count >= 2), 'must pull planks from indexed storage before obtain(stone_pickaxe)')
      assert.ok(inv.some(i => i.name === 'cobblestone' && i.count >= 3), 'must pull cobblestone from indexed storage before obtain(stone_pickaxe)')
      assert.strictEqual(ranSkills.at(-1)?.skill, 'obtain')
      assert.strictEqual(ranSkills.at(-1)?.args?.item, 'stone_pickaxe')

      // Direct storage hit on obtain_item(iron_pickaxe) satisfies immediately without invoking obtain skill
      const beforeObtainLen = ranSkills.length
      const directRes = await executeTool(brain, 'obtain_item', { item: 'iron_pickaxe', count: 1 })
      assert.strictEqual(directRes.ok, true)
      assert.strictEqual(directRes.via, 'storage')
      assert.strictEqual(ranSkills.length, beforeObtainLen, 'direct storage hit must skip obtain skill completely')

      // 3. gather_blocks({ item: 'log', count: 2 }) skips axe pre-crafting (no 105s obtain stone_axe/wooden_axe)
      inv.length = 0
      ranSkills.length = 0
      await executeTool(brain, 'gather_blocks', { item: 'log', count: 2 })
      assert.strictEqual(ranSkills.some(r => r.skill === 'obtain'), false, 'must not try to craft an axe for 2 logs')
      assert.strictEqual(ranSkills.some(r => r.skill === 'gather'), true)

      // gather_blocks({ item: 'log', count: 8 }) with 0 wood also never calls obtain(stone_axe/wooden_axe)
      ranSkills.length = 0
      await executeTool(brain, 'gather_blocks', { item: 'log', count: 8 })
      assert.strictEqual(ranSkills.some(r => r.skill === 'obtain'), false, 'must not hunt trees to craft an axe when carrying 0 wood')

      // 4. go_to_position surfaces first when trapped underground far from surface goal
      ranSkills.length = 0
      bot.entity.position = new Vec3(1901, 59, 1852)
      await executeTool(brain, 'go_to_position', { x: 1702, y: 79, z: 1769 })
      assert.strictEqual(ranSkills[0]?.skill, 'surface', 'go_to_position must surface first when underground far from surface target')

      // 5. followPlayer persists agent._lastFoodAskAt across restarts so hungry chat prompt does not spam
      const pEnt = { id: 1, type: 'player', username: 'vinifishy', position: new Vec3(1705, 79, 1769) }
      bot.entity.position = new Vec3(1702, 79, 1769)
      bot.entities = { 1: pEnt }
      bot.players = { vinifishy: { username: 'vinifishy', entity: pEnt } }
      bot.pathfinder = { setGoal: () => {}, setMovements: () => {} }
      bot.clearControlStates = () => {}
      bot.lookAt = async () => {}
      let foodAskCount = 0
      const onRequestFood = () => { foodAskCount++ }
      for (let run = 0; run < 2; run++) {
        const ac = new AbortController()
        setTimeout(() => ac.abort(), 80)
        await followPlayer(agent, { username: 'vinifishy', protect: false, autoSleep: false, onRequestFood, signal: ac.signal })
      }
      assert.strictEqual(foodAskCount, 1, 'persisted agent._lastFoodAskAt must prevent duplicate food ask on follow restart')
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
      combatMod.equipForCombat = origEquipCombat
      fs.rmSync(tmpMemPath, { force: true })
    }
  })

  it('v1.5.8 hotfix: chest_interact resupply stays in chest room instead of descending to Y=16 supply chest, and get_food uses storage/stairs/no-hand guard', async () => {
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const combatMod = require('@bedboo/agent/src/skills/combat')
    const { executeTool } = require('../src/tool_executor')
    const { recordOpenedChest } = require('../src/storage')

    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const origEquipCombat = combatMod.equipForCombat
    const tmpMemPath = path.join(os.tmpdir(), `realm-ai-v158-${Date.now()}.json`)
    try {
      let visitedY16 = false
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({})
      navigateMod.goto = async (b, goal) => {
        if (b?.entity && Number.isFinite(goal?.x) && Number.isFinite(goal?.z)) {
          const gy = goal.y ?? b.entity.position.y
          if (gy <= 20) visitedY16 = true
          b.entity.position = new Vec3(goal.x + 0.5, gy, goal.z + 0.5)
        }
        return { reached: true, ms: 1 }
      }
      combatMod.equipForCombat = async () => {}

      const mem = new MemoryStore(tmpMemPath)
      const y16SupplyPos = new Vec3(1611, 16, 1788)
      const y74StoragePos = new Vec3(1670, 74, 1785)
      const chests = {
        '1611,16,1788': [{ type: 4, name: 'cobblestone', metadata: 0, count: 64 }],
        '1670,74,1785': [
          { type: 257, name: 'iron_pickaxe', metadata: 0, count: 1 },
          { type: 50, name: 'torch', metadata: 0, count: 24 },
          { type: 364, name: 'cooked_beef', metadata: 0, count: 12 },
          { type: 5, name: 'oak_planks', metadata: 0, count: 16 }
        ]
      }
      const inv = []
      const ranSkills = []
      const bot = {
        game: { dimension: 'overworld' },
        health: 20,
        food: 6,
        entity: { position: new Vec3(1667.5, 74, 1785.5), yaw: 0 },
        entities: {},
        players: {},
        registry: { blocksByName: { chest: { id: 54 } }, itemsByName: {}, foodsByName: { cooked_beef: { foodPoints: 8 } } },
        findBlocks: () => [],
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          const k = `${f.x},${f.y},${f.z}`
          if (chests[k]) return { name: 'chest', position: f, boundingBox: 'block' }
          if (bot.entity.position.y < 40 && f.y >= 20 && f.y <= 70) {
            return { name: 'deepslate', position: f, boundingBox: 'block' }
          }
          return { name: f.y < 74 ? 'stone' : 'air', position: f, boundingBox: f.y < 74 ? 'block' : 'empty' }
        },
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => Math.max(0, 36 - inv.length),
          items: () => inv
        },
        openContainer: async (block) => {
          const k = `${block.position.x},${block.position.y},${block.position.z}`
          const stacks = chests[k] || []
          return {
            inventoryStart: 27,
            slots: new Array(63).fill(null),
            containerItems: () => stacks.filter(s => s.count > 0),
            withdraw: async (type, _meta, count) => {
              const st = stacks.find(s => s.type === type && s.count > 0)
              if (!st) throw new Error('missing')
              const take = Math.min(st.count, count)
              st.count -= take
              const ex = inv.find(i => i.name === st.name)
              if (ex) ex.count += take
              else inv.push({ type: st.type, name: st.name, metadata: 0, count: take })
            },
            close: async () => {}
          }
        }
      }
      const agent = {
        bot,
        _memory: mem,
        run: async (skill, args) => {
          ranSkills.push({ skill, args })
          return { ok: true, skill, args }
        }
      }
      const brain = {
        agent,
        memory: mem,
        soak: null,
        getMineSupplyChest: () => ({ x: y16SupplyPos.x, y: y16SupplyPos.y, z: y16SupplyPos.z, dimension: 'overworld' }),
        getHomeChest: () => null,
        getProximitySettings: () => ({ stayNearPlayers: false, maxWanderRadius: 48 }),
        findNearestPlayer: () => null,
        withSuppressedToolBreak: (fn) => fn(),
        executeTool: (n, a, o) => executeTool(brain, n, a, o)
      }

      recordOpenedChest(mem, bot, { name: 'chest', position: y74StoragePos }, chests['1670,74,1785'])

      // 1. Standing at Y=74 chest room: resupply("supply") MUST NOT march down to Y=16 mine chest
      const resupply = await executeTool(brain, 'chest_interact', { chest: 'supply', item: 'essentials', action: 'withdraw' })
      assert.strictEqual(resupply.ok, true)
      assert.strictEqual(resupply.restockedFromStorage, true)
      assert.strictEqual(visitedY16, false, 'must stay in Y=74 chest room instead of walking 58m down to Y=16 mine chest')
      assert.ok(inv.some(i => i.name === 'iron_pickaxe'))
      assert.ok(inv.some(i => i.name === 'cooked_beef'))

      // 2. get_food at Y=16 with food in indexed storage withdraws from storage instead of calling food/surface
      inv.length = 0
      chests['1670,74,1785'] = [{ type: 364, name: 'cooked_beef', metadata: 0, count: 10 }]
      recordOpenedChest(mem, bot, { name: 'chest', position: y74StoragePos }, chests['1670,74,1785'])
      bot.entity.position = new Vec3(1613.5, 16, 1786.5)
      const foodFromStorage = await executeTool(brain, 'get_food', { min: 16 })
      assert.strictEqual(foodFromStorage.ok, true)
      assert.strictEqual(foodFromStorage.via, 'storage')
      assert.strictEqual(ranSkills.length, 0, 'get_food satisfied from storage must not invoke food skill')

      // 3. get_food at Y=16 with 0 pickaxes, 0 food in storage, and no waypoint stairs refuses bare-handed underground surfacing
      inv.length = 0
      chests['1670,74,1785'] = []
      recordOpenedChest(mem, bot, { name: 'chest', position: y74StoragePos }, [])
      bot.entity.position = new Vec3(1613.5, 16, 1786.5)
      const bareFood = await executeTool(brain, 'get_food', { min: 16 })
      assert.strictEqual(bareFood.ok, false)
      assert.match(bareFood.error, /bare-handed stone mining is disabled/i)
      assert.strictEqual(ranSkills.length, 0, 'must not let food skill call bare-handed survive.surface')

      // 4. With connected 3D staircase waypoints from Y=16 -> Y=74, surface tool climbs stairs instead of digging!
      const wBottom = mem.recordWaypoint({ x: 1613, y: 16, z: 1786, dimension: 'overworld', kind: 'stair' })
      const wMid = mem.recordWaypoint({ x: 1640, y: 45, z: 1786, dimension: 'overworld', kind: 'stair', connectFromId: wBottom.id })
      mem.recordWaypoint({ x: 1667, y: 74, z: 1786, dimension: 'overworld', kind: 'home', label: 'chest_room', connectFromId: wMid.id })
      bot.entity.position = new Vec3(1613.5, 16, 1786.5)
      const stairSurf = await executeTool(brain, 'surface', {})
      assert.strictEqual(stairSurf.ok, true)
      assert.strictEqual(stairSurf.via, 'waypoints')
      assert.ok(bot.entity.position.y >= 70, 'expected waypoint stairs to bring bot to Y=74 surface')
      assert.strictEqual(ranSkills.length, 0, 'surface via waypoint stairs must not dig a vertical shaft')
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
      combatMod.equipForCombat = origEquipCombat
      fs.rmSync(tmpMemPath, { force: true })
    }
  })

  it('v1.6.1 Good Roommate Protocol: door-closing sprint/custom-prop polish and communal diamond/netherite gear etiquette', async () => {
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const { QuirkMonitor } = require('../src/quirks')
    const { buildMiningKitPlan } = require('../src/skills/containers')
    const { ensureTaskSupplies, pullMaterialsForObtain } = require('../src/skills')
    const { recordOpenedChest } = require('../src/storage')

    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const tmpMemPath = path.join(os.tmpdir(), `realm-ai-v161-${Date.now()}.json`)

    try {
      // 1. isOpenDoorOrGate handles custom add-on open properties (e.g. poplar_door)
      assert.strictEqual(isOpenDoorOrGate({ name: 'poplar_door', getProperties: () => ({ 'poplar:open': true, upper_block_bit: 0 }) }), true)
      assert.strictEqual(isOpenDoorOrGate({ name: 'poplar_door', getProperties: () => ({ 'poplar:open': false, upper_block_bit: 0 }) }), false)
      assert.strictEqual(isOpenDoorOrGate({ name: 'poplar_door', getProperties: () => ({ 'poplar:open': true, upper_block_bit: 1 }) }), false)

      // 2. QuirkMonitor#checkDoorsAndGates closes door once crossed even at 2.3m (sprint safety) and skips when chest window is open
      const doorPos = new Vec3(10, 64, 10)
      let doorOpen = true
      let activateCalls = 0
      const doorBot = {
        entity: { position: new Vec3(10.5, 64, 8.3) }, // 2.2m south of door center (10.5, 64, 10.5)
        currentWindow: null,
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(doorPos)) {
            return {
              name: 'poplar_door',
              position: f,
              getProperties: () => ({ 'poplar:open': doorOpen, upper_block_bit: 0 })
            }
          }
          return { name: 'air', position: f, getProperties: () => ({}) }
        },
        activateBlock: async (blk) => {
          if (blk.position.equals(doorPos)) {
            activateCalls++
            doorOpen = !doorOpen
          }
        }
      }
      const qm = new QuirkMonitor({ brain: { agent: { bot: doorBot } }, log: () => {} })

      // Approaching on same side at 2.2m -> tracks door, does NOT shut it in Navy's face
      qm.checkDoorsAndGates(doorBot, 1000)
      assert.strictEqual(activateCalls, 0, 'must not close door while still approaching at 2.2m')

      // Stepping into doorway (minDist <= 1.7), then crossing to 2.3m on north side while currentWindow open -> skipped
      doorBot.entity.position = new Vec3(10.5, 64, 10.5)
      qm.checkDoorsAndGates(doorBot, 1700)
      doorBot.entity.position = new Vec3(10.5, 64, 12.8)
      doorBot.currentWindow = { id: 1 }
      qm.checkDoorsAndGates(doorBot, 2400)
      assert.strictEqual(activateCalls, 0, 'must skip door closing while chest window is open')

      // Once window closes at 2.3m beyond the door -> closes cleanly without needing >=3.0m
      doorBot.currentWindow = null
      qm.checkDoorsAndGates(doorBot, 3100)
      assert.strictEqual(activateCalls, 1, 'must close crossed door at 2.3m without sprinting past 5.5m')
      assert.strictEqual(doorOpen, false)

      // 3. buildMiningKitPlan leaves diamond/netherite gear untouched in chests & counts carried self-crafted diamond pickaxe
      const chestContents = [
        { type: 278, name: 'diamond_pickaxe', count: 1 },
        { type: 279, name: 'diamond_axe', count: 1 },
        { type: 743, name: 'netherite_sword', count: 1 },
        { type: 311, name: 'diamond_chestplate', count: 1 },
        { type: 901, name: 'copper_pickaxe', count: 1 },
        { type: 257, name: 'iron_pickaxe', count: 2 },
        { type: 258, name: 'iron_axe', count: 1 }
      ]
      const emptyKitBot = { inventory: { slots: new Array(46).fill(null), items: () => [] } }
      const essentialsPlan = buildMiningKitPlan(emptyKitBot, chestContents, { mode: 'essentials' }).map(d => d.stack.name)
      assert.strictEqual(essentialsPlan.includes('diamond_pickaxe'), false, 'must leave communal diamond_pickaxe')
      assert.strictEqual(essentialsPlan.includes('diamond_axe'), false, 'must leave communal diamond_axe')
      assert.strictEqual(essentialsPlan.includes('netherite_sword'), false, 'must leave communal netherite_sword')
      assert.strictEqual(essentialsPlan.includes('diamond_chestplate'), false, 'must leave communal diamond_chestplate')
      assert.strictEqual(essentialsPlan.includes('iron_pickaxe'), true, 'should pick iron_pickaxe instead')
      assert.strictEqual(essentialsPlan.includes('iron_axe'), true, 'should pick iron_axe instead')

      const selfDiaBot = {
        inventory: {
          slots: new Array(46).fill(null),
          items: () => [{ type: 278, name: 'diamond_pickaxe', count: 1 }]
        }
      }
      const miningPlan = buildMiningKitPlan(selfDiaBot, chestContents, { mode: 'mining_kit' }).map(d => d.stack.name)
      assert.strictEqual(miningPlan.filter(n => n.endsWith('_pickaxe')).length, 1, 'carried self-crafted diamond_pickaxe counts toward 2-pickaxe quota (adds only 1 backup pickaxe)')
      assert.strictEqual(miningPlan.includes('diamond_pickaxe'), false, 'must still not take second diamond_pickaxe from chest')

      // 4. ensureTaskSupplies & pullMaterialsForObtain skip communal diamond gear/diamonds, while crafting from carried self-mined diamonds still pulls planks
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({})
      navigateMod.goto = async () => {}

      const mem = new MemoryStore(tmpMemPath)
      const storagePos = new Vec3(10, 64, 10)
      let chestStacks = [
        { type: 278, name: 'diamond_pickaxe', metadata: 0, count: 1 },
        { type: 279, name: 'diamond_axe', metadata: 0, count: 1 },
        { type: 901, name: 'copper_pickaxe', metadata: 0, count: 1 },
        { type: 264, name: 'diamond', metadata: 0, count: 12 },
        { type: 5, name: 'oak_planks', metadata: 0, count: 16 }
      ]
      let botInv = []
      const supBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(8.5, 64, 10.5), yaw: 0 },
        registry: { blocksByName: { chest: { id: 54 } }, itemsByName: {} },
        findBlocks: () => [],
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(storagePos)) return { name: 'chest', position: f, boundingBox: 'block' }
          return { name: 'air', position: f, boundingBox: 'empty' }
        },
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => Math.max(0, 36 - botInv.length),
          items: () => botInv
        },
        openContainer: async () => ({
          inventoryStart: 27,
          slots: new Array(63).fill(null),
          containerItems: () => chestStacks.filter(s => s.count > 0),
          withdraw: async (type, _m, count) => {
            const st = chestStacks.find(s => s.type === type && s.count > 0)
            if (!st) throw new Error('missing')
            const take = Math.min(st.count, count)
            st.count -= take
            const ex = botInv.find(i => i.name === st.name)
            if (ex) ex.count += take
            else botInv.push({ type: st.type, name: st.name, metadata: 0, count: take })
          },
          close: async () => {}
        })
      }
      recordOpenedChest(mem, supBot, { name: 'chest', position: storagePos }, chestStacks)

      await ensureTaskSupplies({ bot: supBot }, {
        needTools: ['pickaxe', 'axe'],
        minPickaxes: 1,
        allowCraft: false,
        scanLiveChests: false,
        memory: mem
      })
      assert.strictEqual(botInv.some(i => i.name === 'copper_pickaxe'), true, 'ensureTaskSupplies must pick copper_pickaxe over communal diamond_pickaxe')
      assert.strictEqual(botInv.some(i => i.name === 'diamond_pickaxe'), false, 'ensureTaskSupplies must leave communal diamond_pickaxe in chest')
      assert.strictEqual(botInv.some(i => i.name === 'diamond_axe'), false, 'ensureTaskSupplies must leave communal diamond_axe in chest')

      // pullMaterialsForObtain('diamond_pickaxe') refuses communal diamond_pickaxe and communal diamonds,
      // but pulls oak_planks for sticks when Navy carries 3 self-mined diamonds
      botInv = [{ type: 264, name: 'diamond', metadata: 0, count: 3 }]
      const pullRes = await pullMaterialsForObtain({ bot: supBot }, { item: 'diamond_pickaxe', count: 1, memory: mem })
      assert.strictEqual(pullRes.fetchedDirect, 0, 'must not steal communal diamond_pickaxe')
      assert.strictEqual(botInv.some(i => i.name === 'diamond_pickaxe'), false)
      assert.strictEqual(botInv.find(i => i.name === 'diamond')?.count, 3, 'must not withdraw communal diamonds from chest')
      assert.ok(botInv.some(i => i.name === 'oak_planks' && i.count >= 2), 'must still pull oak_planks to craft sticks for self-mined diamond_pickaxe')
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
      fs.rmSync(tmpMemPath, { force: true })
    }
  })

  it('excavates downward quarries with walkable spiral perimeter stairs, refuses protected footprints, and waits briefly for fresh locator fixes', async () => {
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const digMod = require('@bedboo/agent/src/dig')
    const invMod = require('@bedboo/agent/src/inventory')
    const { buildQuarryPerimeter, digQuarry, goToPlayer } = require('../src/skills')

    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const origDigBlock = digMod.digBlock
    const origMakeRoom = invMod.makeRoom

    try {
      const ring = buildQuarryPerimeter(-2, 2, -2, 2)
      assert.strictEqual(ring.length, 16)
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i]
        const b = ring[(i + 1) % ring.length]
        assert.strictEqual(Math.abs(a.x - b.x) + Math.abs(a.z - b.z), 1, 'perimeter staircase cells must be orthogonally adjacent')
      }

      const blocks = new Map()
      const key = (x, y, z) => `${x},${y},${z}`
      for (let x = -4; x <= 4; x++) {
        for (let z = -4; z <= 4; z++) {
          for (let y = 65; y <= 70; y++) {
            blocks.set(key(x, y, z), y === 65 ? 'bedrock' : 'stone')
          }
          for (let y = 71; y <= 75; y++) {
            blocks.set(key(x, y, z), 'air')
          }
        }
      }

      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({})
      navigateMod.goto = async (b, goal) => {
        if (Number.isFinite(goal?.x) && Number.isFinite(goal?.z) && b?.entity) {
          b.entity.position = new Vec3(goal.x + 0.5, goal.y ?? b.entity.position.y, goal.z + 0.5)
        }
        return { reached: true, ms: 1 }
      }
      invMod.makeRoom = async () => {}
      digMod.digBlock = async (_b, blk) => {
        blocks.set(key(blk.position.x, blk.position.y, blk.position.z), 'air')
        return true
      }

      const qBot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(0.5, 71, 0.5), yaw: 0 },
        inventory: {
          items: () => [{ name: 'iron_pickaxe', count: 1 }],
          slots: new Array(46).fill(null),
          emptySlotCount: () => 25
        },
        registry: { blocksByName: {}, itemsByName: {} },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          const nm = blocks.get(key(f.x, f.y, f.z)) || 'air'
          return { name: nm, position: f, boundingBox: nm === 'air' ? 'empty' : 'block', diggable: nm !== 'air' && nm !== 'bedrock' }
        },
        canDigBlock: () => true,
        equip: async () => {}
      }

      const qRes = await digQuarry({ bot: qBot }, { width: 5, length: 5, x: 0, y: 71, z: 0, targetY: 68, staircase: true, maxBlocks: 200 })
      assert.strictEqual(qRes.ok, true)
      assert.strictEqual(qRes.completed, true)
      assert.strictEqual(qRes.layersCleared, 3)
      assert.strictEqual(qRes.dug, 72, '5x5 x 3 layers minus 1 stair block per layer = 72 blocks dug')

      for (const y of [70, 69, 68]) {
        const stair = ring[(70 - y) % ring.length]
        assert.strictEqual(blocks.get(key(stair.x, y, stair.z)), 'stone', `stair cell at y=${y} must remain solid`)
        assert.strictEqual(blocks.get(key(stair.x, y + 1, stair.z)), 'air', `headroom above stair cell at y=${y} must be clear`)
      }

      // Protected footprint refuses before digging
      qBot._agent = { state: { protectedZones: [{ name: 'spawn', dimension: 'overworld', min: { x: -10, y: 0, z: -10 }, max: { x: 10, y: 120, z: 10 } }] } }
      const protRes = await digQuarry({ bot: qBot }, { width: 5, length: 5, x: 0, y: 71, z: 0, targetY: 68 })
      assert.strictEqual(protRes.ok, false)
      assert.strictEqual(protRes.stoppedReason, 'protected_zone')

      // goToPlayer polls briefly for fresh-join locator packets instead of failing immediately
      let locChecks = 0
      const waitBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(100, 70, 100), yaw: 0 },
        players: {},
        entities: {},
        blockAt: (p) => ({ name: p.y < 70 ? 'stone' : 'air', position: p, boundingBox: p.y < 70 ? 'block' : 'empty' }),
        _playerLocator: {
          getLocation: () => {
            locChecks++
            return locChecks >= 2 ? { x: 105, y: 70, z: 100, dimension: 'overworld', source: 'locator_bar' } : null
          }
        }
      }
      const goRes = await goToPlayer({ bot: waitBot }, { username: 'vinifishy' })
      assert.strictEqual(goRes.reached, true)
      assert.strictEqual(goRes.via, 'locator_bar')
      assert.ok(locChecks >= 2)
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
      digMod.digBlock = origDigBlock
      invMod.makeRoom = origMakeRoom
    }
  })

  it('v1.8.1: disables cat/dog phobia by default, excludes zombie villagers from world hostiles, pulls copper/iron ingots for mining kit, and attaches deep tunnel waypoints up to 96m', () => {
    const { Vec3 } = require('vec3')
    const { QuirkMonitor } = require('../src/quirks')
    const { buildWorldState } = require('../src/state')
    const { buildMiningKitPlan } = require('../src/skills/containers')

    // 1. QuirkMonitor phobia disabled by default (cats/dogs at 3m do not trigger escape)
    let escaped = false
    const quirkBot = {
      username: 'NavyBench6484',
      entity: { position: new Vec3(10, 64, 10) },
      entities: {
        1: { id: 1, name: 'cat', type: 'mob', position: new Vec3(12, 64, 10) },
        2: { id: 2, name: 'wolf', type: 'mob', position: new Vec3(10, 64, 12) }
      },
      inventory: { items: () => [] }
    }
    const qm = new QuirkMonitor({
      bot: quirkBot,
      brain: { mode: 'idle', busy: false },
      log: () => {}
    })
    assert.strictEqual(qm.phobiaEnabled, false)
    qm.triggerPhobiaEscape = () => { escaped = true }
    qm.tick()
    assert.strictEqual(escaped, false, 'cat/wolf proximity must not trigger phobia escape when phobiaEnabled is false')

    // 2. buildWorldState omits nearbyCatsAndDogs and excludes zombie_villager from nearbyHostiles
    const stateBot = {
      username: 'NavyBench6484',
      health: 20,
      food: 20,
      game: { dimension: 'overworld' },
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(100, -59, 100) },
      entities: {
        1: { id: 1, name: 'cat', kind: 'Passive mobs', type: 'mob', position: new Vec3(102, -59, 100) },
        2: { id: 2, name: 'zombie_villager', kind: 'Hostile mobs', type: 'hostile', position: new Vec3(103, -59, 100) },
        3: { id: 3, name: 'skeleton', kind: 'Hostile mobs', type: 'hostile', position: new Vec3(106, -59, 100) }
      },
      inventory: { items: () => [], slots: [], emptySlotCount: () => 25 },
      registry: { blocksByName: {} },
      blockAt: () => ({ name: 'deepslate' })
    }
    const ws = buildWorldState({ bot: stateBot }, {})
    assert.strictEqual('nearbyCatsAndDogs' in ws, false)
    assert.strictEqual(Boolean(ws.nearbyHostiles?.zombie_villager), false)
    assert.strictEqual(ws.nearbyHostiles?.skeleton?.count, 1)

    // 3. buildMiningKitPlan withdraws copper_pickaxe if available, or raw copper/iron ingots when pickaxes are missing
    const makeKitBot = (items) => ({ inventory: { slots: new Array(46).fill(null), items: () => items } })
    const planWithCopperPick = buildMiningKitPlan(
      makeKitBot([{ name: 'iron_pickaxe', count: 1 }]),
      [
        { name: 'copper_pickaxe', count: 1 },
        { name: 'torch', count: 32 },
        { name: 'cooked_beef', count: 16 }
      ],
      { mode: 'mining_kit' }
    )
    assert.ok(planWithCopperPick.some(p => p.stack?.name === 'copper_pickaxe' && p.want === 1), `expected copper_pickaxe pull, got ${JSON.stringify(planWithCopperPick)}`)

    const planWithIngotsOnly = buildMiningKitPlan(
      makeKitBot([]),
      [
        { name: 'iron_ingot', count: 12 },
        { name: 'copper_ingot', count: 52 },
        { name: 'oak_planks', count: 32 }
      ],
      { mode: 'mining_kit' }
    )
    assert.ok(planWithIngotsOnly.some(p => p.stack?.name === 'iron_ingot' && p.want === 6), `expected 6 iron_ingot pull, got ${JSON.stringify(planWithIngotsOnly)}`)
    assert.ok(planWithIngotsOnly.some(p => p.stack?.name === 'copper_ingot' && p.want === 6), `expected 6 copper_ingot pull, got ${JSON.stringify(planWithIngotsOnly)}`)

    // 4. MemoryStore#findWaypointPath attaches to same-elevation mine nodes up to 96m away
    const tmpMem = path.join(os.tmpdir(), `realm-ai-wp96-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(tmpMem)
      const n1 = mem.recordWaypoint({ x: 1551, y: -59, z: 1759, dimension: 'overworld', kind: 'crumb' })
      const n2 = mem.recordWaypoint({ x: 1527, y: -59, z: 1779, dimension: 'overworld', kind: 'supply_chest', connectFromId: n1.id })
      const n3 = mem.recordWaypoint({ x: 1530, y: -20, z: 1779, dimension: 'overworld', kind: 'stair', connectFromId: n2.id })
      const n4 = mem.recordWaypoint({ x: 1560, y: 20, z: 1780, dimension: 'overworld', kind: 'stair', connectFromId: n3.id })
      const n5 = mem.recordWaypoint({ x: 1595, y: 50, z: 1782, dimension: 'overworld', kind: 'stair', connectFromId: n4.id })
      mem.recordWaypoint({ x: 1635, y: 74, z: 1785, dimension: 'overworld', kind: 'home', connectFromId: n5.id })

      // Bot 65m east along the Y=-59 tunnel (was missed by the old 36m cutoff)
      const wpPath = mem.findWaypointPath({ x: 1616, y: -59, z: 1759 }, { x: 1635, y: 74, z: 1785 }, { dimension: 'overworld' })
      assert.ok(Array.isArray(wpPath) && wpPath.length >= 4, `expected connected staircase path from 65m deep tunnel, got ${JSON.stringify(wpPath)}`)
      assert.strictEqual(wpPath[0].x, 1551)
    } finally {
      fs.rmSync(tmpMem, { force: true })
    }
  })

  it('v1.8.2: preserves work_order progress on restart/resume, resolves deliver_item count:-1 from nearest chest with chat announcement, pulls raw_copper for smelting, and retries container access after combat', async () => {
    const { Vec3 } = require('vec3')
    const { executeTool } = require('../src/tool_executor')
    const { deliverItem } = require('../src/skills/delivery')
    const { buildMiningKitPlan } = require('../src/skills/containers')
    const { withContainer } = require('../src/storage')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const origGoto = navigateMod.goto
    const origMoves = navigateMod.movements
    const origEnsure = navigateMod.ensurePathfinder

    const tmpMem = path.join(os.tmpdir(), `realm-ai-v182-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(tmpMem)
      mem.updateStorage({
        schemaVersion: 2,
        roomCenter: { x: 1664, y: 74, z: 1785, dimension: 'overworld' },
        radius: 16,
        chests: {
          '1611,16,1788': {
            id: '1611,16,1788',
            dimension: 'overworld',
            at: { x: 1611, y: 16, z: 1788 },
            positions: [{ x: 1611, y: 16, z: 1788 }],
            capacity: 54,
            freeSlots: 10,
            items: { raw_iron: 41, raw_copper: 46 }
          }
        }
      })

      // 1. work_order(start) for same ore preserves totalDeposited: 37 (never wipes to 0) and supports resume
      const mockBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(1561, 16, 1820) },
        inventory: { items: () => [{ name: 'raw_iron', count: 5 }], slots: new Array(46).fill(null) },
        blockAt: () => ({ name: 'stone' }),
        findBlocks: () => []
      }
      const mockBrain = {
        agent: { bot: mockBot },
        memory: mem,
        soak: false,
        activeOrder: {
          item: 'raw_iron',
          ore: 'iron',
          mode: 'strip_mine',
          targetCount: 192,
          targetY: 16,
          depositThreshold: 16,
          depositSurplus: true,
          depositChest: { x: 1611, y: 16, z: 1788 },
          owner: 'vinifishy',
          totalDeposited: 37,
          startedAt: 1000
        },
        getMineSupplyChest: () => ({ x: 1611, y: 16, z: 1788, dimension: 'overworld' }),
        getHomeChest: () => null,
        setActiveOrder (o) { this.activeOrder = o }
      }
      const restartRes = await executeTool(mockBrain, 'work_order', { action: 'start', item: 'raw_iron', targetCount: 192, targetY: 16 }, { sender: 'vinifishy' })
      assert.strictEqual(restartRes.ok, true)
      assert.strictEqual(restartRes.status, 'resumed')
      assert.strictEqual(mockBrain.activeOrder.totalDeposited, 37, 'must preserve totalDeposited when restarting same work order')
      assert.strictEqual(mockBrain.activeOrder.startedAt, 1000)

      const resumeRes = await executeTool(mockBrain, 'work_order', { action: 'resume' }, { sender: 'vinifishy' })
      assert.strictEqual(resumeRes.ok, true)
      assert.strictEqual(resumeRes.progress, 42)

      const statusRes = await executeTool(mockBrain, 'work_order', { action: 'status' }, { sender: 'vinifishy' })
      assert.strictEqual(statusRes.storedInDepositChest, 41)
      assert.strictEqual(statusRes.progress, 46)

      // 2. deliverItem with count:-1, item:'iron_ingot' when carrying 0 resolves to Y16 chest's 41 raw_iron, announces in chat, and skips Y=74 roomCenter
      const walkedTargets = []
      const spoken = []
      const invItems = []
      const chestItems = [{ type: 400, name: 'raw_iron', metadata: 0, count: 41 }]
      const dropped = []
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({})
      navigateMod.goto = async (b, goal) => {
        if (Number.isFinite(goal?.x) && Number.isFinite(goal?.z)) {
          walkedTargets.push({ x: Math.round(goal.x), y: Math.round(goal.y ?? b.entity.position.y), z: Math.round(goal.z) })
          b.entity.position = new Vec3(goal.x, goal.y ?? b.entity.position.y, goal.z)
        }
        return { reached: true }
      }
      const delBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(1561, 16, 1820) },
        players: { vinifishy: { username: 'vinifishy', entity: { position: new Vec3(1571, 16, 1820) } } },
        entities: { 9: { type: 'player', username: 'vinifishy', position: new Vec3(1571, 16, 1820) } },
        inventory: {
          items: () => invItems,
          slots: new Array(46).fill(null),
          emptySlotCount: () => 25
        },
        registry: { itemsByName: { raw_iron: { id: 400, stackSize: 64 }, iron_ingot: { id: 265, stackSize: 64 } }, blocksByName: {} },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.x === 1611 && f.y === 16 && f.z === 1788) return { name: 'chest', position: f, boundingBox: 'block' }
          return { name: 'stone', position: f, boundingBox: 'block' }
        },
        openContainer: async () => ({
          containerItems: () => chestItems,
          withdraw: async (_t, _m, cnt) => {
            const take = Math.min(cnt, chestItems[0].count)
            chestItems[0].count -= take
            const existing = invItems.find(i => i.name === 'raw_iron')
            if (existing) existing.count += take
            else invItems.push({ type: 400, name: 'raw_iron', metadata: 0, count: take })
          },
          close: async () => {}
        }),
        lookAt: async () => {},
        toss: async (_t, _m, cnt) => {
          const existing = invItems.find(i => i.name === 'raw_iron')
          if (existing) existing.count = Math.max(0, existing.count - cnt)
          dropped.push(cnt)
        },
        waitForTicks: async () => {}
      }
      const delRes = await deliverItem({
        bot: delBot,
        _memory: mem,
        run: async (_skill, args) => {
          if (Number.isFinite(args?.x) && Number.isFinite(args?.z)) {
            delBot.entity.position = new Vec3(args.x, args.y ?? delBot.entity.position.y, args.z)
          } else {
            delBot.entity.position = new Vec3(1571, 16, 1820)
          }
          return { ok: true }
        }
      }, {
        item: 'iron_ingot',
        count: -1,
        targetType: 'player',
        toPlayer: 'vinifishy',
        memory: mem,
        say: (m) => spoken.push(m)
      })
      assert.strictEqual(delRes.ok, true, `expected delRes.ok=true, got ${JSON.stringify(delRes)}`)
      assert.strictEqual(delRes.item, 'raw_iron')
      assert.strictEqual(delRes.delivered, 41, 'must deliver all 41 raw_iron instead of clamping count:-1 to 1')
      assert.ok(spoken.some(s => /1611.*16.*1788/i.test(s)), `must announce Y16 chest trip in chat, got ${JSON.stringify(spoken)}`)
      assert.strictEqual(walkedTargets.some(t => t.y >= 70), false, `must not detour to Y=74 roomCenter when Y16 chest holds the iron: ${JSON.stringify(walkedTargets)}`)

      // 3. buildMiningKitPlan pulls raw_copper (up to 9) when bot has furnace + coal and 0 copper pickaxes/ingots
      const rawCopperPlan = buildMiningKitPlan(
        { inventory: { slots: new Array(46).fill(null), items: () => [{ name: 'furnace', count: 1 }, { name: 'coal', count: 8 }] } },
        [{ name: 'raw_copper', count: 46 }],
        { mode: 'mining_kit' }
      )
      assert.ok(rawCopperPlan.some(p => p.stack?.name === 'raw_copper' && p.want === 9), `expected 9 raw_copper pull for smelting, got ${JSON.stringify(rawCopperPlan)}`)

      // 4. withContainer retries once after a safety combat interruption instead of failing immediately
      let openAttempts = 0
      let safetyBusy = true
      const combatSortAgent = {
        safety: {
          get busy () { return safetyBusy },
          recentlyIntervened: () => openAttempts === 1,
          idle: async () => { safetyBusy = false }
        },
        bot: {
          entity: { position: new Vec3(10, 74, 10) },
          blockAt: () => ({ name: 'chest', position: new Vec3(11, 74, 10) }),
          openContainer: async () => {
            openAttempts++
            if (openAttempts === 1) throw new Error('interrupted by combat')
            return { close: async () => {} }
          }
        }
      }
      const retryVal = await withContainer(combatSortAgent, { id: '11,74,10', primaryPos: { x: 11, y: 74, z: 10 }, positions: [{ x: 11, y: 74, z: 10 }] }, async () => 'sorted_ok', {})
      assert.strictEqual(retryVal, 'sorted_ok')
      assert.strictEqual(openAttempts, 2, 'must retry container open once after combat interruption')
    } finally {
      navigateMod.goto = origGoto
      navigateMod.movements = origMoves
      navigateMod.ensurePathfinder = origEnsure
      fs.rmSync(tmpMem, { force: true })
    }
  })
})
