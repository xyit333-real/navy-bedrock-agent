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


describe('@bedboo/realm-ai soak & locator', () => {
  it('supports opt-in IDLE_TEST_MODE soak controller with anchor tether, directive rotation, and telemetry', async () => {
    const { SoakTestController, summarizeGearKit, formatSoakTelemetry } = require('../src/soak')
    const { Vec3 } = require('vec3')

    // 1. Config parsing defaults and overrides
    const defCfg = loadConfig({})
    assert.strictEqual(defCfg.idleTestMode, false)
    assert.strictEqual(defCfg.idleTestRadius, 48)
    assert.strictEqual(defCfg.idleTestLogMs, 60000)

    const onCfg = loadConfig({ IDLE_TEST_MODE: 'true', IDLE_TEST_RADIUS: '36', IDLE_TEST_LOG_MS: '30000' })
    assert.strictEqual(onCfg.idleTestMode, true)
    assert.strictEqual(onCfg.idleTestRadius, 36)
    assert.strictEqual(onCfg.idleTestLogMs, 30000)

    // 2. Anchor tether, survival priority, and graceful skipping when no base/crops/animals exist
    const logs = []
    const items = [
      { name: 'iron_pickaxe', count: 1 },
      { name: 'iron_sword', count: 1 },
      { name: 'iron_axe', count: 1 },
      { name: 'iron_shovel', count: 1 },
      { name: 'iron_hoe', count: 1 },
      { name: 'iron_chestplate', count: 1 },
      { name: 'shield', count: 1 },
      { name: 'coal', count: 8 },
      { name: 'torch', count: 12 },
      { name: 'iron_ingot', count: 12 },
      { name: 'cooked_beef', count: 5 }
    ]
    const memPath = path.join(os.tmpdir(), `realm-ai-soak-mem-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      const soakBot = {
        health: 20,
        food: 20,
        time: { timeOfDay: 1000 },
        entity: { position: new Vec3(100, 64, 100), yaw: 0 },
        entities: {},
        inventory: {
          items: () => items,
          slots: [],
          emptySlotCount: () => 25
        },
        registry: { blocksByName: {}, itemsByName: {} },
        findBlocks: () => [],
        blockAt: (p) => ({ name: p.y < 64 ? 'stone' : 'air', position: p, boundingBox: p.y < 64 ? 'block' : 'empty' })
      }
      const ctrl = new SoakTestController({
        brain: { agent: { bot: soakBot }, memory: mem, mode: 'idle', activeTaskLabel: null },
        nextSurvivalStep,
        radius: 36,
        logIntervalMs: 60000,
        log: (m) => logs.push(m)
      })

      // First call locks anchor at (100, 64, 100) and picks gather_wood (skips nothing needed before it)
      const step1 = ctrl.pickNextStep(soakBot, {}, 10000)
      assert.deepStrictEqual(ctrl.anchor, { x: 100, y: 64, z: 100 })
      assert.strictEqual(step1.soakKey, 'gather_wood')

      // Drifting past radius returns return_anchor with goal='xz' even with zero players online
      soakBot.entity.position = new Vec3(160, 64, 100)
      const tetherStep = ctrl.pickNextStep(soakBot, {}, 11000)
      assert.strictEqual(tetherStep.soakKey, 'return_anchor')
      assert.strictEqual(tetherStep.name, 'soak_return_anchor')
      assert.strictEqual(tetherStep.args.x, 100)
      assert.strictEqual(tetherStep.args.goal, 'xz')
      soakBot.entity.position = new Vec3(102, 64, 100)

      // Incomplete iron kit prioritizes survival crafting before soak directives
      const incompleteItems = items.filter(i => i.name !== 'iron_hoe')
      const origItemsFn = soakBot.inventory.items
      soakBot.inventory.items = () => incompleteItems
      const gearStep = ctrl.pickNextStep(soakBot, {}, 12000)
      assert.strictEqual(gearStep.name, 'obtain_item')
      assert.strictEqual(gearStep.args.item, 'iron_hoe')
      soakBot.inventory.items = origItemsFn

      // Next directives: restock_food (cooked_beef=5 < 6) -> mine_resources -> skips light_area/farm_crops/tend_animals -> storage_check -> patrol_anchor
      const foodStep = ctrl.pickNextStep(soakBot, {}, 13000)
      assert.strictEqual(foodStep.soakKey, 'restock_food')
      assert.strictEqual(foodStep.name, 'get_food')

      const mineStep = ctrl.pickNextStep(soakBot, {}, 13500)
      assert.strictEqual(mineStep.soakKey, 'mine_resources')

      const storageStep = ctrl.pickNextStep(soakBot, {}, 14000)
      assert.strictEqual(storageStep.soakKey, 'storage_check')
      assert.ok(ctrl.stats.skip >= 3)
      assert.ok(logs.some(l => l.includes('[soak] skip farm_crops')))
      assert.ok(logs.some(l => l.includes('[soak] skip tend_animals')))
      const storageRes = await storageStep.run(new AbortController().signal)
      assert.strictEqual(storageRes.ok, true)
      assert.strictEqual(storageRes.skipped, true)

      const patrolStep = ctrl.pickNextStep(soakBot, {}, 15000)
      assert.strictEqual(patrolStep.soakKey, 'patrol_anchor')
      assert.strictEqual(patrolStep.name, 'soak_patrol')
      assert.strictEqual(patrolStep.args.goal, 'xz')

      // Well-stocked cooked food skips restock_food cleanly
      const wellFedItems = items.map(i => i.name === 'cooked_beef' ? { ...i, count: 10 } : i)
      soakBot.inventory.items = () => wellFedItems
      ctrl._cooldowns.delete('restock_food')
      ctrl._cursor = 1
      const afterSkipFood = ctrl.pickNextStep(soakBot, {}, 16000)
      assert.ok(logs.some(l => l.includes('[soak] skip restock_food (sufficient cooked food carried)')))
      assert.notStrictEqual(afterSkipFood?.soakKey, 'restock_food')
      soakBot.inventory.items = origItemsFn

      // Per-species animal check: carrot near sheep -> false; wheat near sheep -> true; carrot near pig -> true
      soakBot.entities = { 1: { id: 1, name: 'sheep', health: 8, position: new Vec3(105, 64, 100) } }
      soakBot.inventory.items = () => [{ name: 'carrot', count: 1 }]
      assert.strictEqual(ctrl._hasNearbyTendableAnimal(soakBot), false)
      soakBot.inventory.items = () => [{ name: 'wheat', count: 1 }]
      assert.strictEqual(ctrl._hasNearbyTendableAnimal(soakBot), true)
      soakBot.entities = { 2: { id: 2, name: 'pig', health: 10, position: new Vec3(105, 64, 100) } }
      soakBot.inventory.items = () => [{ name: 'carrot', count: 1 }]
      assert.strictEqual(ctrl._hasNearbyTendableAnimal(soakBot), true)
      soakBot.entities = {}
      soakBot.inventory.items = origItemsFn

      // Telemetry format & gear kit summary
      const kit = summarizeGearKit(soakBot)
      assert.strictEqual(kit.pick, 'iron')
      assert.strictEqual(kit.hoe, 'iron')
      assert.strictEqual(kit.shield, 'yes')

      const tele = formatSoakTelemetry({
        bot: soakBot,
        anchor: ctrl.anchor,
        startedAt: 0,
        mode: 'idle',
        activeTask: 'autonomous survival',
        stats: ctrl.stats,
        now: 120000
      })
      assert.match(tele, /^\[soak\] uptime=2m pos=\(102,64,100\) anchorDist=2m/)
      assert.match(tele, /kit=\[pick:iron,sword:iron,axe:iron,shovel:iron,hoe:iron,chest:iron,shield:yes\]/)
      assert.match(tele, /stats=\{ok:\d+,fail:\d+,skip:\d+,deaths:0,stucks:0\}/)
    } finally {
      fs.rmSync(memPath, { force: true })
    }
  })

  it('tidies full inventory by equipping armor and decluttering junk, and silences soak chat error spam', async () => {
    const { tidyInventory } = require('../src/skills')
    const { Vec3 } = require('vec3')

    // 1. tidyInventory equips armor and tosses excess cobble + leaf_litter + old stone_sword while keeping iron gear
    const slots = new Array(46).fill(null)
    const invList = [
      { type: 1, id: 1, name: 'iron_sword', count: 1, slot: 9 },
      { type: 2, id: 2, name: 'stone_sword', count: 1, slot: 10 },
      { type: 3, id: 3, name: 'iron_chestplate', count: 1, slot: 11 },
      { type: 4, id: 4, name: 'leaf_litter', count: 2, slot: 12 },
      { type: 5, id: 5, name: 'cobblestone', count: 64, slot: 13 },
      { type: 5, id: 5, name: 'cobblestone', count: 64, slot: 14 },
      { type: 5, id: 5, name: 'cobblestone', count: 64, slot: 15 },
      { type: 5, id: 5, name: 'cobblestone', count: 64, slot: 16 },
      { type: 6, id: 6, name: 'cooked_beef', count: 5, slot: 17 }
    ]
    for (let i = 18; i < 43; i++) {
      invList.push({ type: 99, id: 99, name: `filler_${i}`, count: 1, slot: i })
    }
    for (const it of invList) slots[it.slot] = it

    const tossed = []
    const equipped = []
    const tidyBot = {
      health: 20,
      food: 20,
      on: () => {},
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
      blockAt: (p) => ({ name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty' }),
      look: async () => {},
      registry: {
        itemsByName: {
          iron_sword: { id: 1 },
          stone_sword: { id: 2 },
          iron_chestplate: { id: 3 },
          leaf_litter: { id: 4 },
          cobblestone: { id: 5 },
          cooked_beef: { id: 6 }
        }
      },
      inventory: {
        slots,
        items: () => invList.filter(i => i.count > 0),
        emptySlotCount: () => Math.max(0, 36 - invList.filter(i => i.count > 0).length)
      },
      equip: async (item, dest) => {
        equipped.push({ name: item.name, dest })
        if (dest === 'hand') {
          tidyBot.heldItem = item
          return
        }
        const idx = invList.indexOf(item)
        if (idx >= 0) {
          slots[item.slot] = null
          invList.splice(idx, 1)
          slots[6] = item
        }
      },
      toss: async (id, _meta, count) => {
        tossed.push({ id, count })
        let rem = count
        for (let i = invList.length - 1; i >= 0 && rem > 0; i--) {
          if (invList[i].id !== id) continue
          const take = Math.min(rem, invList[i].count)
          invList[i].count -= take
          rem -= take
          if (invList[i].count <= 0) {
            slots[invList[i].slot] = null
            invList.splice(i, 1)
          }
        }
      }
    }

    const tidyRes = await tidyInventory({ bot: tidyBot }, { minFree: 6 })
    assert.strictEqual(tidyRes.ok, true)
    assert.ok(equipped.some(e => e.name === 'iron_chestplate' && e.dest === 'torso'))
    assert.ok(tidyRes.tossed.leaf_litter >= 2)
    assert.ok(tidyRes.after > tidyRes.before)
    assert.ok(invList.some(i => i.name === 'iron_sword'))
    assert.ok(invList.some(i => i.name === 'cooked_beef'))

    // 2. Soak runIdleCycle does not spam chat on directive failures
    const chats = []
    const soakIdleBot = new EventEmitter()
    soakIdleBot.username = 'NavyBench6484'
    soakIdleBot.health = 20
    soakIdleBot.food = 20
    soakIdleBot.entity = { position: new Vec3(0, 70, 0) }
    soakIdleBot.entities = {}
    soakIdleBot.inventory = { items: () => [], slots: [], emptySlotCount: () => 20 }
    soakIdleBot.registry = { blocksByName: {} }
    soakIdleBot.pathfinder = { setGoal: () => {} }
    soakIdleBot.clearControlStates = () => {}
    soakIdleBot.chat = (m) => chats.push(m)

    const soakSilentMem = path.join(os.tmpdir(), `realm-ai-silent-soak-${Date.now()}.json`)
    try {
      const brain = new RealmBrain({
        agent: { bot: soakIdleBot, _abortTask: () => {} },
        llm: { configured: false },
        memory: new MemoryStore(soakSilentMem),
        config: { autonomousPlay: true, idleTestMode: true, joinGreeting: false, joinStandbyMs: 0, idleDelayMs: 0, announceErrors: true, botTrigger: '', owners: [] },
        log: () => {}
      })
      brain.start()
      brain._idlePausedUntil = 0
      brain._lastCommandAt = 0
      brain.soak.pickNextStep = () => ({ soakKey: 'tend_animals', name: 'tend_animals', args: { action: 'all' } })
      brain.executeTool = async () => ({ ok: false, error: 'simulated missing animals' })
      // Trigger failure streak >= 2 in soak mode
      await brain.runIdleCycle()
      brain._idlePausedUntil = 0
      await brain.runIdleCycle()
      assert.strictEqual(chats.length, 0)
      brain.stop()
    } finally {
      fs.rmSync(soakSilentMem, { force: true })
    }
  })

  it('tracks out-of-range players via Locator Bar & chat coords, deposits by category, skips daylight tree torches, alerts broken tools, and routes log/torch cleanly', async () => {
    const { PlayerLocator, extractCoordsFromText } = require('../src/locator')
    const { goToPlayer, containerAction, isVeryDark } = require('../src/skills')
    const { QuirkMonitor } = require('../src/quirks')
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const { Vec3 } = require('vec3')

    // 1. extractCoordsFromText + PlayerLocator (player_location, locator_bar, and MemoryStore fallback)
    assert.deepStrictEqual(extractCoordsFromText('my actual location is 697, 45, 470'), { x: 697, y: 45, z: 470 })
    assert.deepStrictEqual(extractCoordsFromText('at -120 64 880'), { x: -120, y: 64, z: 880 })
    assert.strictEqual(extractCoordsFromText('mine 7 granite and 2 logs'), null)

    const locMemPath = path.join(os.tmpdir(), `realm-ai-loc-mem-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(locMemPath)
      const client = new EventEmitter()
      const walkedTo = []
      const locBot = {
        username: 'NavyBench6484',
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(0, 70, 0) },
        entities: {},
        players: {},
        uuidToUsername: {},
        registry: { blocksByName: {}, itemsByName: {} },
        loadPlugin: () => {},
        pathfinder: { bestHarvestTool: () => null, setMovements: () => {}, setGoal: () => {} },
        blockAt: (p) => ({ name: p.y < 70 ? 'stone' : 'air', boundingBox: p.y < 70 ? 'block' : 'empty' }),
        _client: client
      }
      const locator = new PlayerLocator({ memory: mem, log: () => {} })
      locator.attach(locBot)

      client.emit('player_list', {
        records: {
          type: 'add',
          records: [{ uuid: 'uuid-vini', username: 'vinifishy', entity_unique_id: 9001n }]
        }
      })
      client.emit('player_location', {
        entity_unique_id: 9001n,
        type: 'coordinates',
        position: { x: 750, y: 68, z: 420 }
      })
      assert.deepStrictEqual(locator.getLocation('vinifishy')?.x, 750)
      assert.strictEqual(locator.getRemoteLocations(locBot)[0]?.username, 'vinifishy')

      // Locator Bar Waypoint update overrides position cleanly
      client.emit('locator_bar', {
        waypoints: [{
          action: 'update',
          group_handle: 'uuid-vini',
          waypoint: {
            visible: true,
            actor_unique_id: 9001n,
            world_position: { position: { x: 812, y: 71, z: 505 }, dimension_id: 0 }
          }
        }]
      })
      const wpLoc = locator.getLocation('vinifishy')
      assert.strictEqual(wpLoc.x, 812)
      assert.strictEqual(wpLoc.source, 'locator_bar')

      // Subsequent locator_bar update with only group_handle (no actor_unique_id) still resolves via cached handle
      client.emit('locator_bar', {
        waypoints: [{
          action: 'add',
          group_handle: 'waypoint-handle-1',
          waypoint: {
            visible: true,
            actor_unique_id: 9001n,
            world_position: { position: { x: 815, y: 71, z: 506 }, dimension_id: 0 }
          }
        }]
      })
      client.emit('locator_bar', {
        waypoints: [{
          action: 'update',
          group_handle: 'waypoint-handle-1',
          waypoint: {
            world_position: { position: { x: 812, y: 71, z: 505 }, dimension_id: 0 }
          }
        }]
      })
      assert.strictEqual(locator.getLocation('vinifishy')?.x, 812)

      // Pre-spawn player_list seeding via bot.players[name].entityUniqueId + sole-other-player fallback
      const preClient = new EventEmitter()
      const preBot = {
        username: 'NavyBench6484',
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(0, 70, 0) },
        entities: {},
        players: {
          NavyBench6484: { username: 'NavyBench6484', uuid: 'uuid-self', entityUniqueId: 1n },
          vinifishy: { username: 'vinifishy', uuid: 'uuid-vini', entityUniqueId: 9001n }
        },
        uuidToUsername: { 'uuid-vini': 'vinifishy' },
        _client: preClient
      }
      const preLocator = new PlayerLocator({ memory: mem, log: () => {} })
      preLocator.attach(preBot)
      preClient.emit('player_location', {
        entity_unique_id: 9001n,
        type: 'coordinates',
        position: { x: 640, y: 65, z: 410 }
      })
      assert.strictEqual(preLocator.getLocation('vinifishy')?.x, 640)
      preClient.emit('locator_bar', {
        waypoints: [{
          action: 'update',
          group_handle: 'unseen-pre-spawn-handle',
          waypoint: {
            world_position: { position: { x: 655, y: 66, z: 418 }, dimension_id: 0 }
          }
        }]
      })
      assert.strictEqual(preLocator.getLocation('vinifishy')?.x, 655)
      preLocator.detach()

      // goToPlayer navigates toward tracked out-of-range coordinates when entity isn't loaded
      const origGoto = navigate.goto
      const origMovements = navigate.movements
      navigate.movements = () => ({})
      navigate.goto = async (_b, goal) => {
        walkedTo.push({ x: goal.x ?? goal.pos?.x, y: goal.y ?? goal.pos?.y, z: goal.z ?? goal.pos?.z })
        return { reached: true, ms: 5 }
      }
      try {
        const fakeLocAgent = {
          bot: locBot,
          run: async (skill, args) => {
            if (skill === 'navigate') walkedTo.push(args.position)
            return { reached: true, ms: 5 }
          }
        }
        const goRes = await goToPlayer(fakeLocAgent, { username: 'vinifishy', range: 2 })
        assert.strictEqual(goRes.reached, true)
        assert.strictEqual(goRes.via, 'locator_bar')
        assert.strictEqual(walkedTo[0].x, 812)
        assert.strictEqual(walkedTo[0].z, 505)

        // 2. containerAction deposit supports category names like "lumber"
        const deposited = []
        const chestBot = {
          entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
          registry: { blocksByName: { chest: { id: 54 } } },
          loadPlugin: () => {},
          pathfinder: { bestHarvestTool: () => null, setMovements: () => {}, setGoal: () => {}, goto: async () => {} },
          findBlocks: () => [new Vec3(1, 64, 0)],
          blockAt: (p) => ({ name: p.x === 1 && p.y === 64 && p.z === 0 ? 'chest' : 'air', position: p }),
          inventory: {
            items: () => [
              { type: 17, name: 'oak_log', metadata: 0, count: 16 },
              { type: 280, name: 'stick', metadata: 0, count: 4 },
              { type: 258, name: 'iron_axe', metadata: 0, count: 1 },
              { type: 364, name: 'cooked_beef', metadata: 0, count: 5 }
            ],
            slots: []
          },
          openContainer: async () => ({
            containerItems: () => [],
            deposit: async (type, _m, count) => { deposited.push({ type, count }) },
            close: async () => {}
          })
        }
        const catRes = await containerAction({ bot: chestBot }, { action: 'deposit', item: 'lumber' })
        assert.strictEqual(catRes.ok, true)
        assert.deepStrictEqual(catRes.deposited, { oak_log: 16, stick: 4 })
      } finally {
        navigate.goto = origGoto
        navigate.movements = origMovements
        locator.detach()
      }
    } finally {
      fs.rmSync(locMemPath, { force: true })
    }

    // 3. isVeryDark ignores overhead tree logs/leaves in daytime
    const treeBot = {
      health: 20,
      food: 20,
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        if (p.y < 64) return { name: 'grass_block', boundingBox: 'block' }
        if (p.x === 0 && p.z === 0 && p.y >= 66 && p.y <= 68) return { name: 'oak_log', boundingBox: 'block' }
        if (p.y >= 67 && p.y <= 69) return { name: 'oak_leaves', boundingBox: 'block' }
        return { name: 'air', boundingBox: 'empty' }
      }
    }
    assert.strictEqual(isVeryDark(treeBot), false)

    // 4. Direct iron pickaxe/sword crafting when ingots + wood carried
    const directIronBot = {
      food: 20,
      time: { timeOfDay: 1000 },
      inventory: {
        items: () => [{ name: 'oak_log', count: 6 }, { name: 'iron_ingot', count: 10 }],
        slots: []
      }
    }
    assert.deepStrictEqual(nextSurvivalStep(directIronBot), { name: 'obtain_item', args: { item: 'iron_pickaxe', count: 1 } })

    // 5. Broken tool announcement, single stop reply, obtain log/torch routing, and QuirkMonitor tether skip in soak mode
    const sysBot = new EventEmitter()
    sysBot.username = 'NavyBench6484'
    sysBot.health = 20
    sysBot.food = 20
    sysBot.time = { timeOfDay: 1000 }
    sysBot.entity = { position: new Vec3(0, 70, 0) }
    sysBot.entities = {}
    let sysItems = [
      { name: 'iron_pickaxe', count: 1 },
      { name: 'iron_ingot', count: 5 },
      { name: 'oak_log', count: 4 },
      { name: 'coal', count: 4 },
      { name: 'stick', count: 4 }
    ]
    sysBot.inventory = { items: () => sysItems, slots: [], emptySlotCount: () => 20 }
    sysBot.registry = { blocksByName: {} }
    sysBot.pathfinder = { setGoal: () => {} }
    sysBot.clearControlStates = () => {}
    const sysChats = []
    sysBot.chat = (m) => sysChats.push(m)
    const runCalls = []
    const sysMem = path.join(os.tmpdir(), `realm-ai-sys-mem-${Date.now()}.json`)
    try {
      let cmdStep = 0
      const brain = new RealmBrain({
        agent: {
          bot: sysBot,
          _abortTask: () => {},
          run: async (skill, args) => {
            runCalls.push({ skill, args })
            return { ok: true }
          }
        },
        llm: {
          configured: true,
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          complete: async () => (++cmdStep === 1
            ? { text: '', calls: [{ id: 't1', name: 'stop_current_task', args: {} }] }
            : { text: '', calls: [{ id: 't2', name: 'say', args: { message: 'Affirmative. Task terminated.' } }] })
        },
        memory: new MemoryStore(sysMem),
        config: { autonomousPlay: false, idleTestMode: true, joinGreeting: false, botTrigger: '', owners: [] },
        log: () => {}
      })
      brain.start()

      // Broken pickaxe with replacement materials -> announce crafting replacement
      brain.syncInventoryDiff(sysBot, 1000)
      sysItems = sysItems.filter(i => i.name !== 'iron_pickaxe')
      brain.syncInventoryDiff(sysBot, 2000)
      assert.ok(sysChats.some(c => /iron pickaxe broke.*Crafting a replacement/i.test(c)))

      // 2-turn stop_current_task + say emits only ONE chat reply (no extra "Halted.")
      sysChats.length = 0
      await brain.executeCommand('vinifishy', 'end task')
      assert.deepStrictEqual(sysChats, ['Affirmative. Task terminated.'])

      // obtain_item('log') routes to gather; obtain_item('torch') with coal+sticks uses craft (not mine wall torches)
      await brain.executeTool('obtain_item', { item: 'log', count: 16 }, { sender: 'vinifishy' })
      await brain.executeTool('obtain_item', { item: 'torch', count: 8 }, {})
      assert.ok(runCalls.some(c => c.skill === 'gather' && c.args.item === 'log'))
      assert.ok(runCalls.some(c => c.skill === 'craft' && c.args.item === 'torch'))

      // QuirkMonitor skips [tether] while soak mode manages its own anchor
      let abortedForTether = false
      const qm = new QuirkMonitor({
        brain: {
          agent: { bot: sysBot },
          soak: { anchor: { x: 0, y: 70, z: 0 } },
          mode: 'idle',
          getProximitySettings: () => ({ stayNearPlayers: true, maxWanderRadius: 10 }),
          findNearestPlayer: () => ({ username: 'vinifishy', distance: 99 }),
          abortCurrentTask: () => { abortedForTether = true },
          saySafe: () => {},
          syncInventoryDiff: () => {}
        },
        log: () => {}
      })
      qm.tick()
      assert.strictEqual(abortedForTether, false)

      brain.soak.setAnchor({ x: 756, y: 69, z: 421 }, 'test')
      assert.deepStrictEqual(brain.soak.anchor, { x: 756, y: 69, z: 421 })
      brain.stop()
    } finally {
      fs.rmSync(sysMem, { force: true })
    }
  })

  it('prevents soak tether self-preemption, re-anchors on far respawn, and suppresses false broken-tool chat on death', async () => {
    const { SoakTestController } = require('../src/soak')
    const { Vec3 } = require('vec3')

    // 1. SoakTestController.tick skips tether abort during soak_return_anchor and _recovering, but aborts drifted gather_blocks
    let aborts = 0
    const tickBot = {
      health: 20,
      food: 20,
      entity: { position: new Vec3(900, 64, 900) },
      inventory: { items: () => [], slots: [], emptySlotCount: () => 36 }
    }
    const tickBrain = {
      agent: { bot: tickBot, _recovering: false },
      mode: 'idle',
      activeIdleStep: 'soak_return_anchor',
      abortCurrentTask: () => { aborts++ }
    }
    const ctrl = new SoakTestController({ brain: tickBrain, nextSurvivalStep, radius: 48, log: () => {} })
    ctrl.anchor = { x: 0, y: 64, z: 0 }
    ctrl.tick(50000)
    assert.strictEqual(aborts, 0)

    tickBrain.activeIdleStep = 'gather_blocks'
    tickBrain.agent._recovering = true
    ctrl.tick(90000)
    assert.strictEqual(aborts, 0)

    tickBrain.agent._recovering = false
    ctrl.tick(130000)
    assert.strictEqual(aborts, 1)

    // 2. pickNextStep re-anchors instead of suicide-marching naked >128m away
    tickBot.entity.position = new Vec3(-5, 72, -6)
    ctrl.anchor = { x: 774, y: 81, z: 382 }
    const stepAfterRespawn = ctrl.pickNextStep(tickBot, {}, 140000)
    assert.deepStrictEqual(ctrl.anchor, { x: -5, y: 72, z: -6 })
    assert.notStrictEqual(stepAfterRespawn?.name, 'soak_return_anchor')

    // 3. RealmBrain death -> inventory cleared to {} -> spawn: no false broken-tool chat, soak re-anchored
    const dBot = new EventEmitter()
    dBot.username = 'NavyBench6484'
    dBot.health = 10
    dBot.food = 18
    dBot.entity = { position: new Vec3(774, 81, 382) }
    dBot.entities = {}
    let dItems = [{ name: 'iron_shovel', count: 1 }]
    dBot.inventory = { items: () => dItems, slots: [], emptySlotCount: () => 35 }
    dBot.registry = { blocksByName: {} }
    dBot.pathfinder = { setGoal: () => {} }
    dBot.clearControlStates = () => {}
    const dChats = []
    dBot.chat = (m) => dChats.push(m)
    const dMem = path.join(os.tmpdir(), `realm-ai-death-mem-${Date.now()}.json`)
    try {
      const dBrain = new RealmBrain({
        agent: { bot: dBot, _abortTask: () => {} },
        llm: { configured: false },
        memory: new MemoryStore(dMem),
        config: { autonomousPlay: false, idleTestMode: true, joinGreeting: false, botTrigger: '', owners: [] },
        log: () => {}
      })
      dBrain.start()
      dBrain.syncInventoryDiff(dBot, 1000)

      dBot.health = 0
      dItems = []
      dBot.emit('death')
      dBrain.syncInventoryDiff(dBot, 2000)

      dBot.health = 20
      dBot.entity.position = new Vec3(-4, 72, -6)
      dBot.emit('spawn')
      dBrain.syncInventoryDiff(dBot, 3000)

      assert.strictEqual(dChats.some(c => /broke/i.test(c)), false)
      assert.deepStrictEqual(dBrain.soak.anchor, { x: -4, y: 72, z: -6 })
      dBrain.stop()
    } finally {
      fs.rmSync(dMem, { force: true })
    }

    // 4. Night-time surface food hazard guard, bounded get_food radius, underground patrol skip, and tree-canopy openSky
    const nightUnarmoredBot = {
      food: 12,
      time: { timeOfDay: 15000 },
      inventory: { items: () => [{ name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 }], slots: [] }
    }
    // Unarmored at night with food=12 (>8): mines coal safely instead of surfacing into skeletons
    assert.deepStrictEqual(nextSurvivalStep(nightUnarmoredBot), { name: 'mine_blocks', args: { item: 'coal', count: 6 } })
    // Starving at night (food=7 <= 8): still triggers emergency get_food
    assert.deepStrictEqual(nextSurvivalStep({ ...nightUnarmoredBot, food: 7 }), { name: 'get_food', args: { min: 10 } })

    // Soak skips restock_food at night, skips patrol_anchor underground, and treats overhead spruce_log as openSky
    const canopyLogs = []
    const canopyBot = {
      health: 20,
      food: 16,
      time: { timeOfDay: 15000 },
      entity: { position: new Vec3(73, 66, 38) },
      entities: {},
      inventory: {
        items: () => [
          { name: 'iron_pickaxe', count: 1 },
          { name: 'iron_sword', count: 1 },
          { name: 'iron_axe', count: 1 },
          { name: 'iron_shovel', count: 1 },
          { name: 'iron_hoe', count: 1 },
          { name: 'iron_chestplate', count: 1 },
          { name: 'shield', count: 1 },
          { name: 'coal', count: 20 },
          { name: 'torch', count: 12 },
          { name: 'iron_ingot', count: 12 }
        ],
        slots: [],
        emptySlotCount: () => 20
      },
      registry: { blocksByName: {}, itemsByName: {} },
      findBlocks: () => [],
      blockAt: (p) => {
        if (p.y < 66) return { name: 'granite', position: p, boundingBox: 'block' }
        if (p.x === 73 && p.z === 38 && p.y <= 71) return { name: 'spruce_log', position: p, boundingBox: 'block' }
        return { name: 'air', position: p, boundingBox: 'empty' }
      }
    }
    const canopyCtrl = new SoakTestController({
      brain: { agent: { bot: canopyBot }, mode: 'idle' },
      nextSurvivalStep,
      radius: 48,
      log: (m) => canopyLogs.push(m)
    })
    // Standing under spruce_log still counts as openSky -> gather_wood is NOT skipped as underground
    const treeStep = canopyCtrl.pickNextStep(canopyBot, {}, 20000)
    assert.strictEqual(treeStep.soakKey, 'gather_wood')
    // Next step at night skips restock_food due to nighttime surface hazard
    const afterNightFood = canopyCtrl.pickNextStep(canopyBot, {}, 21000)
    assert.ok(canopyLogs.some(l => l.includes('skip restock_food (nighttime surface hazard)')))
    assert.strictEqual(afterNightFood.soakKey, 'mine_resources')

    // Underground bot skips patrol_anchor instead of pillaring out of the mine
    const caveBot = {
      ...canopyBot,
      entity: { position: new Vec3(73, 47, 38) },
      time: { timeOfDay: 1000 },
      blockAt: (p) => ({ name: p.y < 47 || p.y > 52 ? 'stone' : 'air', position: p, boundingBox: (p.y < 47 || p.y > 52) ? 'block' : 'empty' })
    }
    canopyCtrl._cursor = 7 // patrol_anchor
    canopyCtrl.pickNextStep(caveBot, { skipMine: true }, 25000)
    assert.ok(canopyLogs.some(l => l.includes('skip patrol_anchor (underground)')))

    // Bounded get_food exploreDistance when soak or proximity tether is active
    let foodRunArgs = null
    const foodBrain = new RealmBrain({
      agent: {
        bot: { ...canopyBot, on: () => {}, removeListener: () => {} },
        run: async (_s, a) => { foodRunArgs = a; return { foodPoints: 16 } }
      },
      llm: { configured: false },
      memory: new MemoryStore(path.join(os.tmpdir(), `realm-ai-food-bound-${Date.now()}.json`)),
      config: { autonomousPlay: false, idleTestMode: true, idleTestRadius: 48, joinGreeting: false, botTrigger: '', owners: [] },
      log: () => {}
    })
    foodBrain.soak = { radius: 48 }
    await foodBrain.executeTool('get_food', { min: 16 }, {})
    assert.strictEqual(foodRunArgs.exploreDistance, 42)
    assert.strictEqual(foodRunArgs.radius, 42)
    fs.rmSync(foodBrain.memory.filePath, { force: true })

    // 5. Empty LLM reply falls back to parseFallbackCommand ("come to my location") and "disregard dogs" pauses QuirkMonitor phobia
    const emptyChats = []
    let executedFallbackTool = null
    const emptyBot = new EventEmitter()
    emptyBot.username = 'NavyBench6484'
    emptyBot.health = 20
    emptyBot.food = 20
    emptyBot.time = { timeOfDay: 1000 }
    emptyBot.entity = { position: new Vec3(0, 70, 0) }
    emptyBot.entities = { 1: { id: 1, name: 'wolf', position: new Vec3(3, 70, 0) } }
    emptyBot.inventory = { items: () => [], slots: [], emptySlotCount: () => 20 }
    emptyBot.registry = { blocksByName: {} }
    emptyBot.pathfinder = { setGoal: () => {} }
    emptyBot.clearControlStates = () => {}
    emptyBot.chat = (m) => emptyChats.push(m)
    const emptyMem = path.join(os.tmpdir(), `realm-ai-empty-llm-${Date.now()}.json`)
    try {
      const emptyBrain = new RealmBrain({
        agent: { bot: emptyBot, _abortTask: () => {} },
        llm: {
          configured: true,
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          complete: async () => ({ text: '', calls: [], finishReason: 'MAX_TOKENS' })
        },
        memory: new MemoryStore(emptyMem),
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: '', owners: [] },
        log: () => {}
      })
      emptyBrain.executeTool = async (name, args) => {
        executedFallbackTool = { name, args }
        return { ok: true }
      }
      emptyBrain.start()
      await emptyBrain.executeCommand('vinifishy', 'come to my location - disregard dogs')
      assert.strictEqual(executedFallbackTool?.name, 'go_to_player')
      assert.strictEqual(executedFallbackTool?.args?.username, 'vinifishy')
      assert.ok(emptyChats.some(c => /Task complete: go to player/i.test(c)))
      // Wolf at 3m does not trigger phobia flee while paused by player override
      let fledWolf = false
      emptyBrain.triggerPhobiaEscape = () => { fledWolf = true }
      emptyBrain.quirks.tick()
      assert.strictEqual(fledWolf, false)
      emptyBrain.stop()
    } finally {
      fs.rmSync(emptyMem, { force: true })
    }

    // 6. respondToAllChat defaults false, read-only status queries don't abort active walks, "spoken to me" isn't go_to_player, and go_to_player auto-sends Affirmative
    const { checkStatusQuery } = require('../src/brain')
    assert.strictEqual(loadConfig({}).respondToAllChat, false)
    assert.strictEqual(loadConfig({ RESPOND_TO_ALL_CHAT: 'true' }).respondToAllChat, true)
    assert.strictEqual(parseFallbackCommand('thats the first time hes spoken to me', 'vinifishy'), null)
    assert.deepStrictEqual(parseFallbackCommand('come to my location', 'vinifishy'), { name: 'go_to_player', args: { username: 'vinifishy', range: 2 } })

    const statusAns = checkStatusQuery('what are your current coordinates?', {
      bot: { entity: { position: new Vec3(121, 74, 171) }, health: 20 },
      activeTask: 'command from vinifishy: come here'
    })
    assert.match(statusAns?.reply || '', /\(121, 74, 171\)/)
    assert.ok(checkStatusQuery('good so your making progress towards me?', { bot: { entity: { position: new Vec3(121, 74, 171) }, health: 20 } }))
    assert.strictEqual(checkStatusQuery('come to my location', { bot: { entity: { position: new Vec3(121, 74, 171) }, health: 20 } }), null)

    const affChats = []
    let affStep = 0
    const affBot = new EventEmitter()
    affBot.username = 'NavyBench6484'
    affBot.health = 20
    affBot.food = 20
    affBot.time = { timeOfDay: 1000 }
    affBot.entity = { position: new Vec3(10, 70, 10) }
    affBot.entities = {}
    affBot.inventory = { items: () => [], slots: [], emptySlotCount: () => 20 }
    affBot.registry = { blocksByName: {} }
    affBot.pathfinder = { setGoal: () => {} }
    affBot.clearControlStates = () => {}
    affBot.chat = (m) => affChats.push(m)
    const affMem = path.join(os.tmpdir(), `realm-ai-aff-${Date.now()}.json`)
    try {
      const affBrain = new RealmBrain({
        agent: { bot: affBot, _abortTask: () => {} },
        llm: {
          configured: true,
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          complete: async () => (++affStep === 1
            ? { text: '', calls: [{ id: 'g1', name: 'go_to_player', args: { username: 'vinifishy' } }] }
            : { text: '', calls: [] })
        },
        memory: new MemoryStore(affMem),
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: '', owners: [] },
        log: () => {}
      })
      affBrain.executeTool = async () => ({ ok: true, reached: true })
      affBrain.start()
      await affBrain.executeCommand('vinifishy', 'come to my location')
      assert.ok(affChats.some(c => /Affirmative\. En route to vinifishy\./i.test(c)))
      affBrain.stop()
    } finally {
      fs.rmSync(affMem, { force: true })
    }

    // 7. Ore strip-mine table, stripMine tunnel + vein extraction, work_order persistence across quick gear handoffs, and simpler join lines
    const { ORE_STRIP_SPECS, resolveOreStripSpec, stripMine } = require('../src/skills')
    const { JOIN_QUESTIONS } = require('../src/brain')
    assert.strictEqual(resolveOreStripSpec('diamonds')?.targetY, -58)
    assert.strictEqual(resolveOreStripSpec('iron')?.targetY, 16)
    assert.strictEqual(resolveOreStripSpec('gold')?.targetY, -16)
    assert.strictEqual(resolveOreStripSpec('lapis')?.targetY, 0)
    assert.strictEqual(resolveOreStripSpec('copper')?.targetY, 48)
    assert.strictEqual(resolveOreStripSpec('coal')?.targetY, 48)
    assert.strictEqual(resolveOreStripSpec('redstone')?.targetY, -58)
    assert.strictEqual(resolveOreStripSpec('emerald')?.targetY, 96)
    assert.strictEqual(resolveOreStripSpec('ancient_debris')?.targetY, 15)
    assert.strictEqual(resolveOreStripSpec('ancient_debris')?.dimension, 'the_nether')
    assert.ok(Object.keys(ORE_STRIP_SPECS).length >= 11)
    assert.deepStrictEqual(parseFallbackCommand('strip mine 12 diamonds', 'vinifishy'), { name: 'strip_mine', args: { ore: 'diamond', count: 12 } })
    assert.ok(JOIN_QUESTIONS.every(fn => !fn('').includes('?')))

    // stripMine refuses diamond with only stone_pickaxe, succeeds with iron_pickaxe digging a straight 1x2 tunnel & exposed diamond_ore
    const smMap = new Map()
    smMap.set('2,-58,0', 'diamond_ore')
    let smDiamonds = 0
    const smBot = {
      game: { dimension: 'overworld' },
      entity: { position: new Vec3(0.5, -58, 0.5), yaw: -Math.PI / 2, onGround: true, eyeHeight: 1.62 },
      inventory: {
        items: () => [{ name: 'stone_pickaxe', count: 1 }],
        slots: [],
        emptySlotCount: () => 20
      },
      registry: { blocksByName: {}, itemsByName: {} },
      blockAt: (p) => {
        const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
        const k = `${f.x},${f.y},${f.z}`
        const name = smMap.has(k) ? smMap.get(k) : (f.x === 0 && f.z === 0 && (f.y === -58 || f.y === -57) ? 'air' : 'deepslate')
        return { name, position: f, boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air' }
      },
      canDigBlock: () => true,
      equip: async () => {},
      lookAt: async () => {},
      setControlState: () => {},
      waitForTicks: async () => {},
      dig: async (b) => {
        smMap.set(`${b.position.x},${b.position.y},${b.position.z}`, 'air')
        if (b.name === 'diamond_ore') smDiamonds++
      },
      entities: {}
    }
    const lowTier = await stripMine({ bot: smBot }, { ore: 'diamond', count: 1, maxLength: 4, direction: 'east' })
    assert.strictEqual(lowTier.ok, false)
    assert.match(lowTier.error, /iron_pickaxe/i)

    smBot.inventory.items = () => [
      { name: 'iron_pickaxe', count: 1 },
      ...(smDiamonds > 0 ? [{ name: 'diamond', count: smDiamonds }] : [])
    ]
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const origStepTo = navigateMod.stepTo
    navigateMod.stepTo = async (b, dest) => {
      b.entity.position = new Vec3(dest.x + 0.5, dest.y, dest.z + 0.5)
      return true
    }
    try {
      const smRes = await stripMine({ bot: smBot }, { ore: 'diamond', count: 1, maxLength: 4, direction: 'east' })
      assert.strictEqual(smRes.ok, true)
      assert.strictEqual(smRes.gained, 1)
      assert.ok(smRes.oresMined >= 1)
    } finally {
      navigateMod.stepTo = origStepTo
    }

    // work_order persists across a quick side command (e.g. gear handoff) and clears on stop_current_task
    const woMem = path.join(os.tmpdir(), `realm-ai-wo-${Date.now()}.json`)
    try {
      const woBrain = new RealmBrain({
        agent: { bot: affBot, _abortTask: () => {} },
        llm: { configured: false },
        memory: new MemoryStore(woMem),
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: '', owners: [] },
        log: () => {}
      })
      const startRes = await woBrain.executeTool('work_order', { action: 'start', item: 'iron', targetCount: 64 }, { sender: 'vinifishy' })
      assert.strictEqual(startRes.ok, true)
      assert.strictEqual(woBrain.activeOrder?.item, 'raw_iron')
      assert.strictEqual(woBrain.activeOrder?.ore, 'iron')
      assert.strictEqual(woBrain.activeOrder?.targetCount, 64)

      // Quick side tool (say) does not wipe activeOrder
      await woBrain.executeTool('say', { message: 'Equipped better pickaxe.' }, { sender: 'vinifishy' })
      assert.strictEqual(woBrain.activeOrder?.targetCount, 64)

      // Explicit stop_current_task cancels activeOrder
      await woBrain.executeTool('stop_current_task', {}, { sender: 'vinifishy' })
      assert.strictEqual(woBrain.activeOrder, null)
    } finally {
      fs.rmSync(woMem, { force: true })
    }
  })

  it('includes v1.7.x scout, landmark, door, and delivery tests in standalone BATTERY_TESTS', async () => {
    const { SoakTestController, BATTERY_TESTS } = require('../src/soak')
    const { Vec3 } = require('vec3')
    assert.ok(BATTERY_TESTS.includes('scout_sitrep_and_craft'))
    assert.ok(BATTERY_TESTS.includes('landmark_save_go_cleanup'))
    assert.ok(BATTERY_TESTS.includes('door_and_protected_transit'))
    assert.ok(BATTERY_TESTS.includes('delivery_chest_and_stack_math'))
    assert.strictEqual(BATTERY_TESTS.length, 14)

    const memPath = path.join(os.tmpdir(), `realm-ai-battery-v172-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      const chestKey = '102,64,100'
      const chestItems = []
      const bot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(100, 64, 100), yaw: 0, pitch: 0 },
        entities: {},
        inventory: {
          items: () => [{ name: 'cobblestone', type: 'cobblestone', count: 8, slot: 9, stackSize: 64 }, { name: 'oak_log', type: 'oak_log', count: 4, slot: 10, stackSize: 64 }],
          slots: [],
          emptySlotCount: () => 34
        },
        registry: {
          blocksByName: {
            chest: { id: 54, name: 'chest', boundingBox: 'block' },
            poplar_door: { id: 500, name: 'poplar_door', boundingBox: 'block' }
          },
          itemsByName: {
            torch: { id: 50, name: 'torch', stackSize: 64 },
            cobblestone: { id: 4, name: 'cobblestone', stackSize: 64 },
            ender_pearl: { id: 368, name: 'ender_pearl', stackSize: 16 }
          },
          biomes: { 1: { name: 'plains' } }
        },
        recipesFor: () => [{ result: { count: 4 }, inShape: [['coal'], ['stick']] }],
        findBlocks: () => [new Vec3(102, 64, 100)],
        blockAt: (p) => {
          const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
          if (k === chestKey) return { id: 54, name: 'chest', position: new Vec3(102, 64, 100), boundingBox: 'block', biome: { name: 'plains' } }
          return { name: Math.floor(p.y) < 64 ? 'stone' : 'air', position: p, boundingBox: Math.floor(p.y) < 64 ? 'block' : 'empty', biome: { name: 'plains' } }
        },
        openContainer: async () => ({
          inventoryStart: 27,
          slots: new Array(63).fill(null),
          containerItems: () => chestItems,
          deposit: async (type, _meta, count) => {
            chestItems.push({ name: type, type, count })
            const cur = bot.inventory.items()
            const st = cur.find(i => i.name === type)
            if (st) st.count -= count
          },
          close: async () => {}
        })
      }
      const brain = new RealmBrain({
        agent: { bot, _memory: mem, _abortTask: () => {} },
        llm: { configured: false },
        memory: mem,
        config: { autonomousPlay: false, joinGreeting: false },
        log: () => {}
      })
      const ctrl = new SoakTestController({ brain, batteryMode: true, log: () => {} })

      for (const t of ['scout_sitrep_and_craft', 'door_and_protected_transit', 'delivery_chest_and_stack_math']) {
        const res = await ctrl._runBatteryTest(t, bot, new AbortController().signal)
        assert.strictEqual(res.ok, true, `${t} must pass in mock battery run: ${res.note}`)
        assert.strictEqual(ctrl.batteryResults.get(t)?.status, 'pass')
      }
      const scoutDetail = ctrl.batteryResults.get('scout_sitrep_and_craft')?.detail || ''
      assert.match(scoutDetail, /biome=plains/)
      assert.doesNotMatch(scoutDetail, /sitrepLen=15\b/)

      const origExecuteTool = brain.executeTool.bind(brain)
      const navigateMod = require('@bedboo/agent/src/skills/navigate')
      const origGoto = navigateMod.goto
      const origEnsurePf = navigateMod.ensurePathfinder
      const origMovements = navigateMod.movements
      let movedBackAfterGo = false
      brain.executeTool = async (name, args, opts) => {
        if (name === 'manage_landmarks' && args?.action === 'go') {
          const lm = mem.getLandmark(args.name, { dimension: bot.game?.dimension || 'overworld' })
          if (!lm) return { ok: false, error: 'not found' }
          bot.entity.position = new Vec3(lm.x, lm.y, lm.z)
          return { ok: true, arrived: true }
        }
        return origExecuteTool(name, args, opts)
      }
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({ openable: new Set() })
      // Simulate finally's return-to-anchor walk in landmark_save_go_cleanup moving bot back to (100,64,100)
      navigateMod.goto = async (b) => {
        movedBackAfterGo = true
        b.entity.position = new Vec3(100, 64, 100)
        return { ms: 1 }
      }
      try {
        const lmRes = await ctrl._runBatteryTest('landmark_save_go_cleanup', bot, new AbortController().signal)
        assert.strictEqual(lmRes.ok, true, `landmark_save_go_cleanup must pass: ${lmRes.note}`)
        assert.strictEqual(movedBackAfterGo, true, 'expected finally walkToPosition to return bot to anchor')
        const lmDetail = ctrl.batteryResults.get('landmark_save_go_cleanup')?.detail || ''
        assert.match(lmDetail, /distTarget=0\.0m/)
        assert.match(lmDetail, /removedAfter=true/)
      } finally {
        navigateMod.goto = origGoto
        navigateMod.ensurePathfinder = origEnsurePf
        navigateMod.movements = origMovements
      }
    } finally {
      fs.rmSync(memPath, { force: true })
    }
  })

  it('detours laterally and caps unstick calls when followPlayer hits a river-bank water loop', async () => {
    const { followPlayer } = require('../src/skills/navigation')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const { Vec3 } = require('vec3')

    const origUnstick = navigateMod.unstick
    const origDryNear = navigateMod.dryNear
    const origEnsurePf = navigateMod.ensurePathfinder
    const origMovements = navigateMod.movements

    let unstickCalls = 0
    const recordedGoals = []
    const events = []
    const ac = new AbortController()
    const pathHandlers = []

    navigateMod.ensurePathfinder = () => {}
    navigateMod.movements = () => ({ openable: new Set() })
    navigateMod.dryNear = (_b, wp) => wp
    navigateMod.unstick = async () => {
      unstickCalls++
      return true
    }

    const bot = {
      game: { dimension: 'overworld' },
      entity: { position: new Vec3(1869.5, 62, 1692.5), yaw: 0, pitch: 0 },
      entities: {},
      players: {},
      inventory: { items: () => [], slots: [], emptySlotCount: () => 36 },
      registry: { blocksByName: {}, itemsByName: {} },
      on: (ev, fn) => { if (ev === 'path_update') pathHandlers.push(fn) },
      removeListener: () => {},
      clearControlStates: () => {},
      blockAt: (p) => {
        const fx = Math.floor(p.x)
        const fy = Math.floor(p.y)
        const fz = Math.floor(p.z)
        if (fy === 62 && fx === 1869 && fz === 1692) {
          return { name: 'water', position: new Vec3(fx, fy, fz), boundingBox: 'empty', getProperties: () => ({}) }
        }
        return {
          name: fy <= 61 ? 'grass_block' : 'air',
          position: new Vec3(fx, fy, fz),
          boundingBox: fy <= 61 ? 'block' : 'empty',
          getProperties: () => ({})
        }
      },
      _playerLocator: {
        getLocation: () => ({ x: 2049, y: 64, z: 1692, dimension: 'overworld' })
      },
      pathfinder: {
        setMovements: () => {},
        setGoal: (g) => {
          if (!g) return
          recordedGoals.push(g)
          if (recordedGoals.length >= 6) {
            ac.abort()
            return
          }
          setTimeout(() => {
            for (const fn of pathHandlers) fn({ status: 'noPath' })
          }, 15)
        }
      }
    }

    const guardTimer = setTimeout(() => ac.abort(), 8000)
    try {
      await followPlayer(
        { bot, event: (k, d) => events.push({ k, d }) },
        { username: 'lamerpy', protect: false, signal: ac.signal }
      ).catch(() => {})
    } finally {
      clearTimeout(guardTimer)
      navigateMod.unstick = origUnstick
      navigateMod.dryNear = origDryNear
      navigateMod.ensurePathfinder = origEnsurePf
      navigateMod.movements = origMovements
    }

    assert.ok(recordedGoals.length >= 5, `expected >=5 leg goals recorded, got ${recordedGoals.length}`)
    assert.strictEqual(unstickCalls, 2, `expected unstick capped at 2 before water-bank detour kicks in, got ${unstickCalls}`)
    assert.ok(
      recordedGoals.some((g) => Math.abs((g.z ?? 1692) - 1692) >= 15),
      'expected lateral leg detour away from z=1692 after noPath/water stalls'
    )
    assert.ok(
      events.some((e) => e.k === 'log' && /water-bank loop/.test(e.d?.msg || '')),
      'expected water-bank loop diagnostic log event'
    )
  })
})
