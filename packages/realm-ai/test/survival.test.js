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


describe('@bedboo/realm-ai survival & recovery', () => {
  it('tracks inventory gains near players and avoids furnace-less smelt loops', () => {
    const { buildWorldState } = require('../src/state')
    let items = [{ name: 'cinnabar', count: 1 }, { name: 'cobblestone', count: 64 }]
    const fakeBot = {
      username: 'NavyBench6484',
      health: 20,
      food: 20,
      time: { timeOfDay: 1000 },
      entity: { position: { x: 0, y: 70, z: 0, distanceTo: (p) => Math.hypot(p.x, p.y - 70, p.z) } },
      entities: {
        1: { type: 'player', username: 'jankboteko1153', position: { x: 2, y: 70, z: 0, distanceTo: (p) => Math.hypot(p.x - 2, p.y - 70, p.z) } }
      },
      inventory: {
        items: () => items,
        slots: [],
        emptySlotCount: () => 4
      },
      registry: { blocksByName: {} }
    }
    const gainMemPath = path.join(os.tmpdir(), `realm-ai-gain-mem-${Date.now()}.json`)
    try {
      const brain = new RealmBrain({
        agent: { bot: fakeBot },
        llm: { configured: false },
        memory: new MemoryStore(gainMemPath),
        config: { autonomousPlay: false },
        log: () => {}
      })

      // Initial snapshot ignores starting backpack
      brain.syncInventoryDiff(fakeBot, 1000)
      assert.strictEqual(brain.recentItemGains.length, 0)

      // Receiving items near player records delta + merges quick multi-item pickups
      items = [...items, { name: 'bread', count: 3 }, { name: 'diamond', count: 1 }]
      brain.syncInventoryDiff(fakeBot, 2000)
      items = items.map(i => i.name === 'bread' ? { name: 'bread', count: 6 } : i)
      brain.syncInventoryDiff(fakeBot, 3500)

      assert.strictEqual(brain.recentItemGains.length, 2)
      assert.deepStrictEqual(brain.recentItemGains[0], { item: 'bread', count: 6, at: 3500, nearPlayer: 'jankboteko1153' })
      assert.deepStrictEqual(brain.recentItemGains[1], { item: 'diamond', count: 1, at: 2000, nearPlayer: 'jankboteko1153' })

      const snap = buildWorldState({ bot: fakeBot }, { recentItemGains: brain.recentItemGains })
      assert.strictEqual(snap.freeInventorySlots, 4)
      assert.strictEqual(snap.recentItemGains.length, 2)
      assert.strictEqual(snap.recentItemGains[0].nearPlayer, 'jankboteko1153')
    } finally {
      fs.rmSync(gainMemPath, { force: true })
    }

    // Crafts a furnace when holding raw iron + coal + cobblestone without a furnace, and respects skipSmelt
    const noFurnaceBot = {
      food: 20,
      time: { timeOfDay: 1000 },
      inventory: {
        items: () => [
          { name: 'iron_pickaxe', count: 1 },
          { name: 'stone_sword', count: 1 },
          { name: 'raw_iron', count: 6 },
          { name: 'coal', count: 4 },
          { name: 'cobblestone', count: 16 }
        ],
        slots: []
      }
    }
    assert.deepStrictEqual(nextSurvivalStep(noFurnaceBot), {
      name: 'obtain_item',
      args: { item: 'furnace', count: 1 }
    })
    const skipped = nextSurvivalStep(noFurnaceBot, { skipSmelt: true })
    assert.notStrictEqual(skipped.name, 'smelt_item')
  })

  it('defaults to following/protecting online players, returns to following after bounded tasks, asks for food when out, and claims home beds', async () => {
    const fs = require('fs')
    const os = require('os')
    const path = require('path')
    const { EventEmitter } = require('events')
    const { Vec3 } = require('vec3')
    const combatMod = require('@bedboo/agent/src/skills/combat')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const { RealmBrain } = require('../src/brain')
    const { MemoryStore } = require('../src/memory')
    const { followPlayer, findThreatNearEscort, claimNearbyBed, tendAnimals } = require('../src/skills')

    const tmpMemPath = path.join(os.tmpdir(), `navy-escort-${Date.now()}.json`)
    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origEquip = combatMod.equipForCombat
    const origFight = combatMod.fight
    navigateMod.ensurePathfinder = () => {}
    navigateMod.movements = () => ({})

    try {
      // 1. Default idle behavior: follows online player instead of digging for iron, falls back to survival only when solo
      const mem = new MemoryStore(tmpMemPath)
      mem.setNote('home_bed', 'Bed at x:1701 y:79 z:1769')
      mem.setLastBed({ x: 741, y: 67, z: 862 })

      const activatedBeds = []
      const idleRuns = []
      const escortBot = new EventEmitter()
      escortBot.username = 'NavyBench6484'
      escortBot.health = 20
      escortBot.food = 18
      escortBot.game = { dimension: 'overworld' }
      escortBot.time = { timeOfDay: 4000 }
      escortBot.entity = { position: new Vec3(1700, 79, 1768) }
      escortBot.entities = {
        10: { id: 10, type: 'player', username: 'vinifishy', position: new Vec3(1704, 79, 1770) }
      }
      escortBot.players = { vinifishy: { username: 'vinifishy', entity: escortBot.entities[10] } }
      escortBot.inventory = { emptySlotCount: () => 28, items: () => [{ name: 'iron_pickaxe', count: 1 }, { name: 'iron_sword', count: 1 }], slots: [] }
      escortBot.registry = { blocksByName: { bed: { id: 26 } }, itemsByName: {} }
      escortBot.isABed = (b) => b?.name === 'bed'
      escortBot.parseBedMetadata = () => ({ occupied: false, part: false, facing: 0, headOffset: new Vec3(0, 0, 1) })
      escortBot.blockAt = (p) => {
        if (Math.floor(p.x) === 1701 && Math.floor(p.y) === 79 && Math.floor(p.z) === 1769) {
          return { name: 'bed', position: new Vec3(1701, 79, 1769), boundingBox: 'block', diggable: true }
        }
        return { name: p.y < 79 ? 'stone' : 'air', position: p, boundingBox: p.y < 79 ? 'block' : 'empty' }
      }
      escortBot.activateBlock = async (b) => { activatedBeds.push(b.position) }
      escortBot.pathfinder = { setGoal: () => {}, setMovements: () => {} }
      escortBot.clearControlStates = () => {}
      const escortSpoken = []
      escortBot.chat = (m) => escortSpoken.push(m)
      const escortLogs = []

      const escortBrain = new RealmBrain({
        agent: { bot: escortBot, _abortTask: () => {} },
        llm: { configured: false },
        memory: mem,
        config: {
          autonomousPlay: true,
          joinGreeting: false,
          joinStandbyMs: 0,
          idleDelayMs: 0,
          autoLight: false,
          autoSortDump: false,
          botTrigger: '',
          owners: []
        },
        log: (m) => escortLogs.push(m)
      })
      escortBrain.start()
      // Startup synced home_bed note -> lastBed (1701, 79, 1769) instead of stale (741, 67, 862)
      assert.deepStrictEqual(
        { x: mem.getLastBed().x, y: mem.getLastBed().y, z: mem.getLastBed().z },
        { x: 1701, y: 79, z: 1769 }
      )

      // Boat dismount physicsTick should NOT report a false stall
      escortBrain.health.physicsTicks = 5
      escortBrain.health.lastPhysicsTickAt = Date.now() - 90000
      escortBrain._wasInVehicle = true
      escortBot.emit('physicsTick')
      assert.strictEqual(escortBrain.health.maxPhysicsGapMs, 0)
      assert.ok(!escortLogs.some(l => l.includes('RECOVERED after')))

      escortBrain.executeTool = async (name, args) => {
        idleRuns.push({ name, args })
        return { ok: true }
      }
      escortBrain._idlePausedUntil = 0
      await escortBrain.runIdleCycle()
      // Claimed home_bed once on idle AND chose follow_player instead of mining raw_iron!
      assert.strictEqual(activatedBeds.length, 1)
      assert.strictEqual(idleRuns.length, 1)
      assert.deepStrictEqual(idleRuns[0], { name: 'follow_player', args: { username: 'vinifishy', range: 3 } })

      // When zero other players are online, solo survival progression still runs
      escortBot.entities = {}
      escortBot.players = {}
      idleRuns.length = 0
      await escortBrain.runIdleCycle()
      assert.strictEqual(idleRuns.length, 1)
      assert.notStrictEqual(idleRuns[0].name, 'follow_player')
      escortBrain.stop()

      // 2. Post-task return to following + standing escort preservation ("follow jank" -> "tend animals" -> resumes "follow jank") + explicit stop hold
      const cmdHistory = []
      let llmCallIdx = 0
      const cmdBot = new EventEmitter()
      cmdBot.username = 'NavyBench6484'
      cmdBot.health = 20
      cmdBot.food = 20
      cmdBot.game = { dimension: 'overworld' }
      cmdBot.time = { timeOfDay: 5000 }
      cmdBot.entity = { position: new Vec3(100, 64, 100) }
      cmdBot.entities = {
        1: { id: 1, type: 'player', username: 'vinifishy', position: new Vec3(102, 64, 100) },
        2: { id: 2, type: 'player', username: 'jankboteko1153', position: new Vec3(105, 64, 102) }
      }
      cmdBot.players = {
        vinifishy: { username: 'vinifishy', entity: cmdBot.entities[1] },
        jankboteko1153: { username: 'jankboteko1153', entity: cmdBot.entities[2] }
      }
      cmdBot.inventory = { emptySlotCount: () => 30, items: () => [], slots: [] }
      cmdBot.registry = { blocksByName: {}, itemsByName: {} }
      cmdBot.pathfinder = { setGoal: () => {}, setMovements: () => {} }
      cmdBot.clearControlStates = () => {}
      cmdBot.chat = () => {}

      const cmdBrain = new RealmBrain({
        agent: { bot: cmdBot, _abortTask: () => {} },
        llm: {
          configured: true,
          complete: async () => {
            llmCallIdx++
            // Command 1: "mine 6 coal" (2 turns: mine_blocks -> say)
            if (llmCallIdx === 1) return { text: '', calls: [{ id: '1', name: 'mine_blocks', args: { item: 'coal', count: 6 } }] }
            if (llmCallIdx === 2) return { text: '', calls: [{ id: '2', name: 'say', args: { message: 'Affirmative. Mined 6 coal.' } }] }
            // Command 2: "follow jank" (1 turn: follow_player + say)
            if (llmCallIdx === 3) return { text: '', calls: [{ id: '3', name: 'follow_player', args: { username: 'jankboteko1153' } }, { id: '4', name: 'say', args: { message: 'Affirmative. Following jank.' } }] }
            // Command 3: "tend to the nearby animals" (2 turns: tend_animals -> say)
            if (llmCallIdx === 4) return { text: '', calls: [{ id: '5', name: 'tend_animals', args: { action: 'all' } }] }
            if (llmCallIdx === 5) return { text: '', calls: [{ id: '6', name: 'say', args: { message: 'No supplies carried.' } }] }
            // Command 4: "stay here" (1 turn: stop_current_task + say)
            if (llmCallIdx === 6) return { text: '', calls: [{ id: '7', name: 'stop_current_task', args: {} }, { id: '8', name: 'say', args: { message: 'Standing by.' } }] }
            return { text: 'Done.', calls: [] }
          }
        },
        memory: new MemoryStore(tmpMemPath),
        config: { autonomousPlay: true, joinGreeting: false, idleDelayMs: 0, joinStandbyMs: 0, botTrigger: '', owners: [] },
        log: () => {}
      })
      const origCmdExec = cmdBrain.executeTool.bind(cmdBrain)
      cmdBrain.executeTool = async (name, args, ctx) => {
        cmdHistory.push({ name, args })
        if (name === 'mine_blocks') return { ok: true, count: 6 }
        if (name === 'tend_animals') return { ok: false, error: 'No supplies' }
        if (name === 'follow_player') {
          await new Promise((resolve) => {
            if (ctx.signal?.aborted) return resolve()
            const t = setTimeout(resolve, 40)
            ctx.signal?.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
          })
          return { ok: true, status: 'stopped', following: args.username }
        }
        return origCmdExec(name, args, ctx)
      }
      cmdBrain._running = true
      cmdBrain._startedAt = Date.now()

      // Bounded command "mine 6 coal" -> automatically returns to following vinifishy!
      await cmdBrain.executeCommand('vinifishy', 'go mine 6 coal')
      if (cmdBrain._taskPromise) await cmdBrain._taskPromise
      assert.ok(cmdHistory.some(c => c.name === 'mine_blocks'))
      assert.deepStrictEqual(cmdHistory[cmdHistory.length - 1], { name: 'follow_player', args: { username: 'vinifishy' } })

      // "follow jank" -> then "tend to the nearby animals" -> automatically resumes following jankboteko1153!
      cmdHistory.length = 0
      await cmdBrain.executeCommand('vinifishy', 'follow jank')
      if (cmdBrain._taskPromise) await cmdBrain._taskPromise
      cmdHistory.length = 0
      await cmdBrain.executeCommand('vinifishy', 'tend to the nearby animals')
      if (cmdBrain._taskPromise) await cmdBrain._taskPromise
      assert.ok(cmdHistory.some(c => c.name === 'tend_animals'))
      assert.deepStrictEqual(cmdHistory[cmdHistory.length - 1], { name: 'follow_player', args: { username: 'jankboteko1153' } })

      // Explicit "stay here" -> sets _holdPosition = true and does NOT auto-follow
      cmdHistory.length = 0
      await cmdBrain.executeCommand('vinifishy', 'stay here')
      assert.strictEqual(cmdBrain._holdPosition, true)
      assert.ok(!cmdHistory.some(c => c.name === 'follow_player'))
      cmdBrain._idlePausedUntil = 0
      await cmdBrain.runIdleCycle()
      assert.ok(!cmdHistory.some(c => c.name === 'follow_player'))
      cmdBrain.stop()

      // 3. Active bodyguard hostile interception + out-of-food polite request & thank-you in followPlayer
      const foughtTargets = []
      combatMod.equipForCombat = async () => {}
      combatMod.fight = async (_bot, target) => {
        foughtTargets.push(target.name)
        target.health = 0
        return { outcome: 'killed', byBot: true }
      }

      let carriedItems = []
      const guardBot = new EventEmitter()
      guardBot.username = 'NavyBench6484'
      guardBot.health = 18
      guardBot.food = 9
      guardBot.entity = { position: new Vec3(0, 64, 0) }
      const viniEnt = { id: 1, type: 'player', username: 'vinifishy', position: new Vec3(2, 64, 0) }
      const zombieNearPlayer = { id: 2, name: 'zombie', type: 'hostile', health: 20, position: new Vec3(9, 64, 0) }
      guardBot.entities = { 1: viniEnt, 2: zombieNearPlayer }
      guardBot.players = { vinifishy: { username: 'vinifishy', entity: viniEnt } }
      guardBot.inventory = { items: () => carriedItems, slots: [] }
      guardBot.registry = { foodsByName: { cooked_beef: { foodPoints: 8 } } }
      guardBot.blockAt = (p) => ({ name: p.y < 64 ? 'grass_block' : 'air', position: p, boundingBox: p.y < 64 ? 'block' : 'empty' })
      guardBot.pathfinder = { setGoal: () => {}, setMovements: () => {} }
      guardBot.clearControlStates = () => {}
      guardBot.lookAt = async () => {}

      // Creeper inside structure without bow is NOT detonated next to build
      const creeperInHouse = { id: 9, name: 'creeper', type: 'hostile', health: 20, position: new Vec3(4, 64, 0) }
      const houseBot = {
        entity: { position: new Vec3(0, 64, 0) },
        entities: { 9: creeperInHouse },
        inventory: { items: () => [] },
        blockAt: () => ({ name: 'oak_planks', boundingBox: 'block' })
      }
      assert.strictEqual(findThreatNearEscort(houseBot, viniEnt), null)

      const foodAsks = []
      const foodThanks = []
      const followAbort = new AbortController()
      const followRun = followPlayer(
        { bot: guardBot, safety: { busy: false }, event: () => {} },
        {
          username: 'vinifishy',
          range: 3,
          protect: true,
          onRequestFood: (info) => {
            foodAsks.push(info)
            carriedItems = [{ name: 'cooked_beef', count: 4 }]
          },
          onFoodReceived: (info) => {
            foodThanks.push(info)
            followAbort.abort()
          },
          signal: followAbort.signal
        }
      )
      await followRun
      assert.deepStrictEqual(foughtTargets, ['zombie'])
      assert.strictEqual(foodAsks.length, 1)
      assert.strictEqual(foodAsks[0].username, 'vinifishy')
      assert.strictEqual(foodAsks[0].food, 9)
      assert.strictEqual(foodThanks.length, 1)

      // 4. claimNearbyBed & tendAnimals clear supply diagnostics
      const noSupplyAnimalBot = {
        entity: { position: new Vec3(0, 64, 0) },
        entities: {
          1: { id: 1, name: 'cow', health: 10, position: new Vec3(10, 64, 0) },
          2: { id: 2, name: 'sheep', health: 8, position: new Vec3(26, 64, 0) }
        },
        inventory: { items: () => [], slots: [] },
        pathfinder: { setGoal: () => {}, setMovements: () => {} }
      }
      const noSupplyRes = await tendAnimals({ bot: noSupplyAnimalBot }, { action: 'all' })
      assert.strictEqual(noSupplyRes.ok, false)
      assert.match(noSupplyRes.error, /Found 1 cow, 1 sheep within 32 blocks.*no matching breeding food/i)

      const claimRes = await claimNearbyBed({ bot: escortBot }, { x: 1701, y: 79, z: 1769, memory: mem })
      assert.strictEqual(claimRes.ok, true)
      assert.strictEqual(claimRes.spawnSet, true)
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      combatMod.equipForCombat = origEquip
      combatMod.fight = origFight
      fs.rmSync(tmpMemPath, { force: true })
    }
  })

  it('caps Gemini timeout fallback chains, routes food-in-chest commands, keeps a surplus survival reserve, triggers death recovery + home chest restock, and shields active work_orders from tether', async () => {
    const fs = require('fs')
    const os = require('os')
    const path = require('path')
    const { EventEmitter } = require('events')
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const { callGemini, modelCooldowns } = require('../src/llm')
    const { RealmBrain, parseFallbackCommand } = require('../src/brain')
    const { MemoryStore } = require('../src/memory')
    const { QuirkMonitor } = require('../src/quirks')
    const { containerAction } = require('../src/skills')

    const origFetch = globalThis.fetch
    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const tmpMemPath = path.join(os.tmpdir(), `navy-recovery-${Date.now()}.json`)
    navigateMod.ensurePathfinder = () => {}
    navigateMod.movements = () => ({})
    navigateMod.goto = async () => ({ reached: true })
    modelCooldowns.clear()

    try {
      // 1. callGemini stops after 2 consecutive timeouts instead of hanging across all 6 models
      let fetchCalls = 0
      globalThis.fetch = async () => {
        fetchCalls++
        const err = new Error('The operation was aborted due to timeout')
        err.name = 'TimeoutError'
        throw err
      }
      await assert.rejects(
        () => callGemini({
          apiKey: 'fake',
          model: 'gemini-3.5-flash-lite',
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          timeoutMs: 2000,
          totalDeadlineMs: 10000
        }),
        /timeout/i
      )
      assert.strictEqual(fetchCalls, 2)
      globalThis.fetch = origFetch
      modelCooldowns.clear()

      // 2. Fallback routes "theres food in your chest..." to chest_interact(withdraw, food) BEFORE get_food
      const chestFoodCmd = parseFallbackCommand('theres food in your chest cook and use for ur journey', 'jankboteko1153', null)
      assert.deepStrictEqual(chestFoodCmd, { name: 'chest_interact', args: { action: 'withdraw', item: 'food' } })

      // 3. containerAction surplus keeps best 1 per gear slot, 1 table, 1 furnace, up to 8 logs & 8 coal,
      //    while depositing duplicate spare gear (extra golden_sword), excess logs, and cobble;
      //    and withdraw(food) pulls raw meat + coal when cooked food isn't present
      const deposited = []
      const withdrew = []
      const chestItems = [
        { type: 363, name: 'beef', metadata: 0, count: 6 },
        { type: 263, name: 'coal', metadata: 0, count: 16 }
      ]
      const kitBot = {
        entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
        registry: { blocksByName: { chest: { id: 54 } } },
        findBlocks: () => [new Vec3(1, 64, 0)],
        blockAt: (p) => ({ name: p.x === 1 && p.y === 64 && p.z === 0 ? 'chest' : 'air', position: p }),
        inventory: {
          emptySlotCount: () => 20,
          items: () => [
            { type: 274, name: 'stone_pickaxe', metadata: 0, count: 1 },
            { type: 283, name: 'golden_sword', metadata: 0, count: 1 },
            { type: 283, name: 'golden_sword', metadata: 0, count: 1 },
            { type: 272, name: 'stone_sword', metadata: 0, count: 1 },
            { type: 58, name: 'crafting_table', metadata: 0, count: 2 },
            { type: 61, name: 'furnace', metadata: 0, count: 1 },
            { type: 17, name: 'oak_log', metadata: 0, count: 14 },
            { type: 4, name: 'cobblestone', metadata: 0, count: 40 }
          ],
          slots: []
        },
        openContainer: async () => ({
          containerItems: () => chestItems,
          deposit: async (type, _meta, amount) => { deposited.push({ type, amount }) },
          withdraw: async (type, _meta, amount) => { withdrew.push({ type, amount }) },
          close: async () => {}
        })
      }
      const depRes = await containerAction({ bot: kitBot }, { action: 'deposit', item: 'surplus' })
      assert.strictEqual(depRes.ok, true)
      assert.strictEqual(depRes.deposited.cobblestone, 40)
      assert.strictEqual(depRes.deposited.oak_log, 6) // keeps 8 logs, deposits 6
      assert.strictEqual(depRes.deposited.crafting_table, 1) // keeps 1 table, deposits extra 1
      assert.strictEqual(depRes.deposited.golden_sword, 2) // keeps best sword (stone_sword), deposits both golden_swords
      assert.strictEqual(depRes.deposited.stone_sword, undefined)
      assert.strictEqual(depRes.deposited.stone_pickaxe, undefined)
      assert.strictEqual(depRes.deposited.furnace, undefined)

      const foodRes = await containerAction({ bot: kitBot }, { action: 'withdraw', item: 'food' })
      assert.strictEqual(foodRes.ok, true)
      assert.strictEqual(foodRes.mode, 'food')
      assert.strictEqual(foodRes.withdrew.beef, 6)
      assert.strictEqual(foodRes.withdrew.coal, 8)
      assert.strictEqual(foodRes.needsCooking, true)

      // 4. Death during activeOrder: aborts active task, triggers agent.recover(), clears activeOrder so no naked spin loop,
      //    and auto-restocks essentials from notes.my_chest upon respawn
      const mem = new MemoryStore(tmpMemPath)
      mem.setNote('my_chest', 'Chest at x:1699 y:79 z:1771')
      const recoverCalls = []
      const restockWithdrew = []
      let dInv = [{ name: 'stone_pickaxe', count: 1 }]
      const dBot = new EventEmitter()
      dBot.username = 'NavyBench6484'
      dBot.health = 20
      dBot.food = 20
      dBot.game = { dimension: 'overworld' }
      dBot.time = { timeOfDay: 4000 }
      dBot.entity = { position: new Vec3(1908, 9, 1800) }
      dBot.entities = {}
      dBot.players = {}
      dBot.inventory = { emptySlotCount: () => 24, items: () => dInv, slots: [] }
      dBot.registry = { blocksByName: { chest: { id: 54 } }, itemsByName: {} }
      dBot.blockAt = (p) => {
        if (Math.floor(p.x) === 1699 && Math.floor(p.y) === 79 && Math.floor(p.z) === 1771) {
          return { name: 'chest', position: new Vec3(1699, 79, 1771) }
        }
        return { name: 'air', position: p }
      }
      dBot.openContainer = async () => ({
        containerItems: () => [
          { type: 257, name: 'iron_pickaxe', metadata: 0, count: 1 },
          { type: 267, name: 'iron_sword', metadata: 0, count: 1 }
        ],
        withdraw: async (type, _meta, count) => {
          restockWithdrew.push({ type, count })
          dInv.push({ name: type === 257 ? 'iron_pickaxe' : 'iron_sword', count })
        },
        close: async () => {}
      })
      dBot.pathfinder = { setGoal: () => {}, setMovements: () => {} }
      dBot.clearControlStates = () => {}
      dBot.chat = () => {}

      const mockAgent = {
        bot: dBot,
        tasks: [],
        state: { lastDeath: { at: { x: 1908, y: 9, z: 1800 }, feet: 'air', inventory: { raw_iron: 9, bed: 1 } } },
        recover: async () => { recoverCalls.push(true) }
      }
      const dBrain = new RealmBrain({
        agent: mockAgent,
        llm: { configured: false },
        memory: mem,
        config: { autonomousPlay: true, joinGreeting: false, joinStandbyMs: 0, idleDelayMs: 0, botTrigger: '', owners: [] },
        log: () => {}
      })
      dBrain.start()
      assert.deepStrictEqual(dBrain.getHomeChest(), { x: 1699, y: 79, z: 1771, key: 'my_chest' })
      dBrain.activeOrder = { item: 'raw_iron', ore: 'iron', mode: 'strip_mine', targetCount: 32, totalDeposited: 0 }

      // QuirkMonitor tether must NOT abort an active work_order
      let abortedForTether = false
      const qm = new QuirkMonitor({
        brain: {
          agent: {
            bot: {
              ...dBot,
              entities: { 1: { id: 1, type: 'player', username: 'vinifishy', position: new Vec3(1700, 79, 1770) } },
              inventory: dBot.inventory
            },
            safety: { busy: null }
          },
          activeOrder: dBrain.activeOrder,
          mode: 'idle',
          soak: null,
          getProximitySettings: () => ({ stayNearPlayers: true, maxWanderRadius: 48 }),
          findNearestPlayer: () => ({ username: 'vinifishy', distance: 120 }),
          abortCurrentTask: () => { abortedForTether = true }
        },
        log: () => {}
      })
      qm.tick()
      assert.strictEqual(abortedForTether, false)

      // Simulate death + respawn at bed near my_chest
      dBot.health = 0
      dInv = []
      dBot.emit('death')
      assert.strictEqual(dBrain.activeOrder, null)
      dBot.health = 20
      dBot.entity.position = new Vec3(1701, 79, 1769)
      dBot.emit('spawn')
      await new Promise(resolve => setTimeout(resolve, 1400))
      await dBrain._commandQueue
      if (dBrain._taskPromise) await dBrain._taskPromise.catch(() => {})
      assert.strictEqual(recoverCalls.length, 1)
      assert.ok(restockWithdrew.length >= 1)
      dBrain.stop()
    } finally {
      globalThis.fetch = origFetch
      modelCooldowns.clear()
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
      fs.rmSync(tmpMemPath, { force: true })
    }
  })

  it('self-provisions tools and scaffolding a priori, avoids protected dirt, and bails cleanly on unreachable terraform blocks', async () => {
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const { setContext } = require('@bedboo/agent/src/skill')
    const { ensureTaskSupplies, terraformArea } = require('../src/skills')

    // 1. hasReplacementMaterials recognizes any wood species + deepslate cobble
    const matBrain = new RealmBrain({
      agent: { bot: null },
      llm: { configured: false },
      memory: new MemoryStore(path.join(os.tmpdir(), `realm-ai-mat-${Date.now()}.json`)),
      config: { autonomousPlay: false, joinGreeting: false },
      log: () => {}
    })
    assert.strictEqual(matBrain.hasReplacementMaterials({ cherry_planks: 2, cobbled_deepslate: 3 }, 'axe'), true)
    assert.strictEqual(matBrain.hasReplacementMaterials({ poplar_log: 1, iron_ingot: 3 }, 'pickaxe'), true)
    assert.strictEqual(matBrain.hasReplacementMaterials({ cherry_planks: 2, cobbled_deepslate: 2 }, 'axe'), false)

    // 2. ensureTaskSupplies self-crafts stone_axe + gathers natural dirt outside protected zone
    let supInv = [{ name: 'cobblestone', count: 3 }, { name: 'stick', count: 2 }]
    const supRuns = []
    const supAgent = {
      bot: {
        entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
        game: { dimension: 'overworld' },
        inventory: { items: () => supInv, slots: [], emptySlotCount: () => 25 },
        registry: { blocksByName: {}, itemsByName: {} },
        blockAt: (p) => ({ name: p.y < 64 ? 'grass_block' : 'air', position: p })
      },
      state: { protectedZones: [] },
      run: async (skill, args) => {
        supRuns.push({ skill, args })
        if (skill === 'obtain' && args.item === 'stone_axe') {
          supInv.push({ name: 'stone_axe', count: 1 })
        } else if (skill === 'gather' && args.item === 'dirt') {
          supInv.push({ name: 'dirt', count: args.count })
        }
        return { ok: true }
      }
    }
    supAgent.bot._agent = supAgent
    setContext(supAgent.bot, { agent: supAgent })

    const prov1 = await ensureTaskSupplies(supAgent, { needTools: ['axe'], needScaffold: 16 })
    assert.deepStrictEqual(prov1.obtainedTools, ['stone_axe'])
    assert.strictEqual(prov1.obtainedScaffold, 13)
    assert.ok(supRuns.some(c => c.skill === 'obtain' && c.args.item === 'stone_axe'))
    assert.ok(supRuns.some(c => c.skill === 'gather' && c.args.item === 'dirt'))

    // Calling again when tool & scaffold are carried performs 0 agent.run calls
    const runsBeforeNoop = supRuns.length
    const provNoop = await ensureTaskSupplies(supAgent, { needTools: ['axe'], needScaffold: 16 })
    assert.strictEqual(supRuns.length, runsBeforeNoop)
    assert.deepStrictEqual(provNoop.obtainedTools, [])
    assert.strictEqual(provNoop.obtainedScaffold, 0)

    // 3. ensureTaskSupplies refuses to dig natural dirt inside a protected zone
    const protRuns = []
    const protAgent = {
      bot: {
        entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
        game: { dimension: 'overworld' },
        inventory: { items: () => [{ name: 'stone_axe', count: 1 }], slots: [], emptySlotCount: () => 25 },
        registry: { blocksByName: {}, itemsByName: {} },
        blockAt: (p) => ({ name: p.y < 64 ? 'grass_block' : 'air', position: p })
      },
      state: {
        protectedZones: [{ name: 'base', dimension: 'overworld', min: { x: -16, y: 0, z: -16 }, max: { x: 16, y: 256, z: 16 } }]
      },
      run: async (skill, args) => {
        protRuns.push({ skill, args })
        return { ok: true }
      }
    }
    protAgent.bot._agent = protAgent
    setContext(protAgent.bot, { agent: protAgent })
    await ensureTaskSupplies(protAgent, { needTools: ['axe'], needScaffold: 16 })
    assert.strictEqual(protRuns.length, 0)

    // 4. terraformArea bails cleanly on unreachable floating blocks without calling dig()
    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    navigateMod.ensurePathfinder = () => {}
    navigateMod.movements = () => ({})
    let digCalls = 0
    let gotoCalls = 0
    navigateMod.goto = async () => {
      gotoCalls++
      throw new Error('No path to the goal!')
    }
    try {
      const floatBot = {
        entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
        game: { dimension: 'overworld' },
        inventory: { items: () => [], slots: [], emptySlotCount: () => 25 },
        registry: { blocksByName: {}, itemsByName: {} },
        blockAt: (p) => {
          if (p.y === 74 && Math.abs(p.x) <= 2 && Math.abs(p.z) <= 2) {
            return { name: 'cherry_leaves', position: p, boundingBox: 'block', diggable: true }
          }
          return { name: p.y < 64 ? 'grass_block' : 'air', position: p, boundingBox: p.y < 64 ? 'block' : 'empty', diggable: p.y < 64 }
        },
        canDigBlock: () => true,
        dig: async () => { digCalls++ }
      }
      const tfRes = await terraformArea({ bot: floatBot }, { mode: 'clear', width: 5, length: 5, height: 12, x: 0, y: 64, z: 0 })
      assert.strictEqual(tfRes.ok, false)
      assert.strictEqual(tfRes.dug, 0)
      assert.ok(tfRes.skippedUnreachable > 0)
      assert.strictEqual(digCalls, 0)
      assert.ok(gotoCalls <= 12, `expected fast unreachable cap, got ${gotoCalls} goto calls`)
      assert.match(tfRes.error || '', /out of reach/i)
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      navigateMod.goto = origGoto
    }
  })

  it('hardens Phase 1 LLM headers/retries, atomic memory recovery, Nether bed guard, ref-counted tool-break suppression, locator self-ID guard, and fallback/ack safety', async () => {
    const { Vec3 } = require('vec3')
    const { LLMClient, callGemini, modelCooldowns } = require('../src/llm')
    const { PlayerLocator } = require('../src/locator')
    const { claimNearbyBed } = require('../src/skills')

    const origFetch = globalThis.fetch
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realm-ai-phase1-'))
    try {
      // 1. Gemini sends API key in x-goog-api-key header (never URL query), fails fast on HTTP 400, and fails over on HTTP 500 / 404
      const seenRequests = []
      let callCount = 0
      modelCooldowns.clear()
      globalThis.fetch = async (url, init) => {
        callCount++
        seenRequests.push({ url: String(url), headers: init?.headers || {} })
        if (callCount === 1) {
          return { ok: false, status: 404, text: async () => 'model deprecated' }
        }
        if (callCount === 2) {
          return { ok: false, status: 500, text: async () => 'internal error' }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: 'Nominal.' }] }, finishReason: 'STOP' }]
          })
        }
      }
      const gemRes = await callGemini({
        apiKey: 'secret-test-key-999',
        model: 'gemini-3.5-flash-lite',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
        tools: []
      })
      assert.strictEqual(gemRes.text, 'Nominal.')
      assert.strictEqual(callCount, 3)
      for (const req of seenRequests) {
        assert.ok(!req.url.includes('secret-test-key-999'), 'API key must not appear in request URL')
        assert.strictEqual(req.headers['x-goog-api-key'], 'secret-test-key-999')
      }
      // 404 gets 1h cooldown (> 30m), 500 gets 5m cooldown
      assert.ok((modelCooldowns.get('gemini-3.5-flash-lite') || 0) > Date.now() + 30 * 60 * 1000)

      // Non-retryable HTTP 400 on OpenAI fails immediately on attempt 1 + malformed JSON tool args are skipped
      let oaiCalls = 0
      globalThis.fetch = async () => {
        oaiCalls++
        return { ok: false, status: 400, text: async () => 'bad schema' }
      }
      const oaiClient = new LLMClient({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' })
      await assert.rejects(
        () => oaiClient.complete({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
        /LLM HTTP 400/
      )
      assert.strictEqual(oaiCalls, 1, 'HTTP 400 must not retry')

      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: 'ok',
              tool_calls: [
                { id: 'bad', function: { name: 'go_to_position', arguments: '{broken json' } },
                { id: 'good', function: { name: 'say', arguments: '{"message":"hello"}' } }
              ]
            }
          }]
        })
      })
      const parsedOai = await oaiClient.complete({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] })
      assert.strictEqual(parsedOai.calls.length, 1)
      assert.strictEqual(parsedOai.calls[0].name, 'say')

      // 2. MemoryStore .bak corruption recovery, rules allowlist, and deep-cloned storage positions
      const memFile = path.join(tmpDir, 'mem.json')
      const m1 = new MemoryStore(memFile)
      m1.setNickname('vinifishy', 'Captain')
      m1.setRule('maxWanderRadius', 64)
      m1.setRule('arbitraryInjectedKey', 'evil')
      m1.updateStorage({
        schemaVersion: 2,
        roomCenter: { x: 1, y: 64, z: 1 },
        chests: {
          '1,64,1': { id: '1,64,1', at: { x: 1, y: 64, z: 1 }, positions: [{ x: 1, y: 64, z: 1 }], items: { oak_log: 16 } }
        }
      })
      // Second save writes valid .bak before updating primary
      m1.setNote('base', '100, 64, 100')
      assert.strictEqual(m1.getRules().arbitraryInjectedKey, undefined)
      assert.strictEqual(m1.getRules().maxWanderRadius, 64)
      const snapSt = m1.getStorage()
      snapSt.chests['1,64,1'].at.x = 9999
      snapSt.chests['1,64,1'].positions[0].x = 9999
      assert.strictEqual(m1.getStorage().chests['1,64,1'].at.x, 1)
      assert.strictEqual(m1.getStorage().chests['1,64,1'].positions[0].x, 1)

      // Corrupt primary JSON -> load() recovers from .bak
      fs.writeFileSync(memFile, '{corrupted-truncated-json', 'utf8')
      const recovered = new MemoryStore(memFile)
      assert.strictEqual(recovered.snapshot().nicknames.vinifishy, 'Captain')
      assert.strictEqual(recovered.getRules().maxWanderRadius, 64)

      // 3. claimNearbyBed refuses Nether/End dimensions so beds never explode
      let netherActivated = false
      const netherBedRes = await claimNearbyBed({
        bot: {
          game: { dimension: 'the_nether' },
          entity: { position: new Vec3(0, 64, 0) },
          activateBlock: async () => { netherActivated = true }
        }
      }, { x: 1, y: 64, z: 0 })
      assert.strictEqual(netherBedRes.ok, false)
      assert.strictEqual(netherActivated, false)
      assert.match(netherBedRes.error, /explode/i)

      // 4. PlayerLocator ignores bot's own entity.uniqueId when 1 human player is online and clears state on detach()
      const locClient = new EventEmitter()
      const locBot = Object.assign(new EventEmitter(), {
        username: 'NavyBench6484',
        _client: locClient,
        game: { dimension: 'overworld' },
        entity: { uniqueId: 777n, position: new Vec3(10, 64, 10) },
        players: {
          NavyBench6484: { username: 'NavyBench6484', uuid: 'uuid-self' },
          vinifishy: { username: 'vinifishy', uuid: 'uuid-vini' }
        },
        entities: {}
      })
      const loc = new PlayerLocator({ log: () => {} })
      loc.attach(locBot)
      locClient.emit('player_location', {
        type: 'coordinates',
        entity_unique_id: 777n,
        position: { x: 10, y: 64, z: 10 }
      })
      assert.strictEqual(loc.getLocation('vinifishy'), null, 'self uniqueId must not be attributed to sole human player')
      loc.detach()
      assert.strictEqual(loc.uuidToName.size, 0)

      // 5. RealmBrain: ref-counted withSuppressedToolBreak, leading-slash saySafe guard, non-owner chat filter,
      //    destination coords not overwriting player coords, auto-ack preserving step-1 text, and fallback stop clearing activeOrder
      const spoken = []
      let botItems = [{ name: 'iron_pickaxe', count: 1 }]
      const bBot = Object.assign(new EventEmitter(), {
        username: 'NavyBench6484',
        health: 20,
        food: 20,
        game: { dimension: 'overworld' },
        time: { timeOfDay: 1000 },
        entity: { position: new Vec3(0, 64, 0) },
        entities: {},
        players: { vinifishy: { username: 'vinifishy' } },
        inventory: { items: () => botItems, slots: [], emptySlotCount: () => 30 },
        registry: { blocksByName: {}, itemsByName: {} },
        pathfinder: { setGoal: () => {} },
        clearControlStates: () => {},
        chat: (m) => spoken.push(m)
      })
      let stepIdx = 0
      const p1Brain = new RealmBrain({
        agent: { bot: bBot, _abortTask: () => {} },
        llm: {
          configured: true,
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          complete: async () => {
            stepIdx++
            if (stepIdx === 1) {
              return { text: '', calls: [{ id: 'g1', name: 'go_to_player', args: { username: 'vinifishy' } }] }
            }
            return { text: 'Player vinifishy is out of range. Please share your coordinates.', calls: [] }
          }
        },
        memory: new MemoryStore(path.join(tmpDir, 'brain.json')),
        config: {
          autonomousPlay: false,
          joinGreeting: false,
          botTrigger: 'navy',
          owners: ['vinifishy']
        },
        log: () => {}
      })
      p1Brain.start()

      // Leading slash is neutralized
      p1Brain.saySafe('/kill @e')
      assert.strictEqual(spoken[spoken.length - 1], '.kill @e')

      // Non-owner chat is excluded from chatHistory and manual coords; owner destination/chest coords don't overwrite owner's position
      bBot.emit('chat', 'griefer99', 'I am at 999, 64, 999')
      assert.strictEqual(p1Brain.chatHistory.some(l => l.includes('griefer99')), false)
      assert.strictEqual(p1Brain.locator.getLocation('griefer99'), null)

      bBot.emit('chat', 'vinifishy', 'I am at 120, 65, 240')
      assert.strictEqual(p1Brain.locator.getLocation('vinifishy')?.x, 120)
      bBot.emit('chat', 'vinifishy', 'go to 500, 70, 500')
      bBot.emit('chat', 'vinifishy', 'my chest is at 300, 64, 300')
      assert.strictEqual(p1Brain.locator.getLocation('vinifishy')?.x, 120, 'destination/chest coords must not overwrite player position')

      // Ref-counted withSuppressedToolBreak suppresses tool-break chat even past +10s clock jump while operation is still open
      p1Brain.syncInventoryDiff(bBot, 1000)
      spoken.length = 0
      await p1Brain.withSuppressedToolBreak(async () => {
        botItems = [] // pickaxe deposited into chest
        p1Brain.syncInventoryDiff(bBot, 25000) // 24s later while still inside chest flow!
      })
      assert.strictEqual(spoken.length, 0, 'expected zero false tool-break messages while withSuppressedToolBreak is active')

      // Auto-ack on go_to_player still allows step-1 plain-text outcome to be spoken
      spoken.length = 0
      const origExec = p1Brain.executeTool.bind(p1Brain)
      p1Brain.executeTool = async (name, args, ctx) => {
        if (name === 'go_to_player') return { ok: false, needsCoordinates: true, error: 'not tracked' }
        return origExec(name, args, ctx)
      }
      await p1Brain.executeCommand('vinifishy', 'come here')
      assert.ok(spoken.some(s => /Affirmative\. En route to vinifishy/i.test(s)), 'expected pre-action Affirmative')
      assert.ok(spoken.some(s => /Please share your coordinates/i.test(s)), 'expected step-1 plain-text outcome after auto-ack')

      // Fallback stop_current_task clears activeOrder and pauses autonomous play for >=100s
      p1Brain.executeTool = origExec
      p1Brain.llm = { configured: false }
      p1Brain.activeOrder = { item: 'raw_iron', targetCount: 64, totalDeposited: 0 }
      await p1Brain.executeCommand('vinifishy', 'stop')
      assert.strictEqual(p1Brain.activeOrder, null)
      assert.strictEqual(p1Brain._holdPosition, true)
      assert.ok(p1Brain._idlePausedUntil >= Date.now() + 100000)

      p1Brain.stop()
    } finally {
      globalThis.fetch = origFetch
      modelCooldowns.clear()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('optimizes Phase 2 LLM memoization/trimming, skips redundant step-1 turns, and speeds up sky/escort checks', async () => {
    const { Vec3 } = require('vec3')
    const { buildWorldState } = require('../src/state')
    const { underOpenSkyIgnoringTrees, findThreatNearEscort } = require('../src/skills')

    // 1. WeakMap memoization for tool schema conversions
    assert.strictEqual(toGeminiTools(TOOL_DEFINITIONS), toGeminiTools(TOOL_DEFINITIONS))
    assert.strictEqual(toOpenAITools(TOOL_DEFINITIONS), toOpenAITools(TOOL_DEFINITIONS))
    assert.strictEqual(toAnthropicTools(TOOL_DEFINITIONS), toAnthropicTools(TOOL_DEFINITIONS))

    // 2. buildWorldState omits empty fields, strips memory.playerLocations, and keeps chests out of nearbyStations
    const chestPos = new Vec3(2, 64, 0)
    const tablePos = new Vec3(3, 64, 0)
    const stBot = {
      username: 'NavyBench6484',
      health: 20,
      food: 20,
      game: { dimension: 'overworld' },
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(0, 64, 0) },
      entities: {},
      inventory: { items: () => [], slots: [], emptySlotCount: () => 36 },
      registry: { blocksByName: { chest: { id: 54 }, crafting_table: { id: 58 } } },
      findBlocks: ({ matching }) => {
        if (matching.includes(54) && !matching.includes(58)) return [chestPos]
        return [tablePos]
      },
      blockAt: (p) => {
        if (p.equals(chestPos)) return { name: 'chest', position: p, boundingBox: 'block' }
        if (p.equals(tablePos)) return { name: 'crafting_table', position: p, boundingBox: 'block' }
        return { name: 'air', position: p, boundingBox: 'empty' }
      }
    }
    const compactSnap = buildWorldState({ bot: stBot }, {
      memory: {
        nicknames: { vinifishy: 'Boss' },
        notes: {},
        playerLocations: { vinifishy: { x: 100, y: 64, z: 100 } }
      },
      recentActions: [],
      recentItemGains: []
    })
    assert.strictEqual(compactSnap.nearbyContainerCount, 1)
    assert.deepStrictEqual(compactSnap.nearbyStations.map(s => s.name), ['crafting_table'])
    assert.strictEqual(compactSnap.memory.playerLocations, undefined)
    assert.strictEqual('nearbyBoats' in compactSnap, false)
    assert.strictEqual('nearbyHostiles' in compactSnap, false)
    assert.strictEqual('recentActions' in compactSnap, false)

    // 3. underOpenSkyIgnoringTrees scans bottom-up underground instead of from y=319
    let skyReads = 0
    const deepBot = {
      entity: { position: new Vec3(0.5, -58, 0.5) },
      blockAt: (p) => {
        skyReads++
        return { name: p.y > -57 ? 'deepslate' : 'air', boundingBox: p.y > -57 ? 'block' : 'empty', position: p }
      }
    }
    assert.strictEqual(underOpenSkyIgnoringTrees(deepBot), false)
    assert.ok(skyReads < 20, `expected bottom-up scan (<20 reads), got ${skyReads}`)

    // 4. findThreatNearEscort does NOT scan nearStructure when no creeper is present
    let escortBlockReads = 0
    const escortTarget = findThreatNearEscort({
      entity: { position: new Vec3(0, 64, 0) },
      inventory: { items: () => [], slots: [] },
      entities: {
        1: { id: 1, name: 'zombie', type: 'hostile', health: 20, position: new Vec3(4, 64, 0) }
      },
      blockAt: () => { escortBlockReads++; return { name: 'stone', boundingBox: 'block' } }
    }, null)
    assert.strictEqual(escortTarget?.name, 'zombie')
    assert.strictEqual(escortBlockReads, 0)

    // 5. executeCommand skips redundant step-1 LLM turn after [stop_current_task, say]
    let llmTurns = 0
    const oneShotBot = Object.assign(new EventEmitter(), {
      username: 'NavyBench6484',
      health: 20,
      food: 20,
      game: { dimension: 'overworld' },
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(0, 64, 0) },
      entities: {},
      players: {},
      inventory: { items: () => [], slots: [], emptySlotCount: () => 36 },
      registry: { blocksByName: {} },
      pathfinder: { setGoal: () => {} },
      clearControlStates: () => {},
      chat: () => {}
    })
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realm-ai-p2-'))
    try {
      const p2Brain = new RealmBrain({
        agent: { bot: oneShotBot, _abortTask: () => {} },
        llm: {
          configured: true,
          complete: async () => {
            llmTurns++
            return {
              text: '',
              calls: [
                { id: 'c1', name: 'stop_current_task', args: {} },
                { id: 'c2', name: 'say', args: { message: 'Halted.' } }
              ]
            }
          }
        },
        memory: new MemoryStore(path.join(tmpDir, 'mem.json')),
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: 'navy', owners: [] },
        log: () => {}
      })
      p2Brain.start()
      await p2Brain.executeCommand('vinifishy', 'stop')
      assert.strictEqual(llmTurns, 1, 'expected 1 LLM turn for one-shot [stop_current_task, say]')
      p2Brain.stop()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('preempts eating on lethal hazards, flees creepers near structures, actively recovers stalled chunk columns, preserves thinkTimeout, and expires transient chest unreachability (Phase 1 v1.4.0)', async () => {
    const { Vec3 } = require('vec3')
    const { Safety } = require('@bedboo/agent/src/safety')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const { checkHealthWatchdog } = require('../src/watchdog')
    const { buildWorldState } = require('../src/state')
    const { findInStorage, scanStorageRoom } = require('../src/storage')

    // 1. Safety preempts 'eat' claim on lava and flees creepers inside protected structures
    let canceledEat = 0
    let escapedLava = 0
    let fledCreeper = 0
    const creeperEnt = { id: 77, name: 'creeper', type: 'hostile', position: new Vec3(2, 64, 0) }
    const safetyBot = Object.assign(new EventEmitter(), {
      entity: { position: new Vec3(0, 64, 0), isInLava: true, eyeHeight: 1.62 },
      health: 20,
      food: 14,
      oxygenLevel: 20,
      entities: { 77: creeperEnt },
      nearestEntity: (fn) => Object.values(safetyBot.entities).find((e) => !fn || fn(e)) || null,
      inventory: {
        items: () => [{ name: 'iron_sword', count: 1 }],
        slots: []
      },
      autoEat: Object.assign(new EventEmitter(), {
        enabled: true,
        isEating: true,
        _eating: true,
        cancelEat: () => { canceledEat++ },
        disableAuto: () => {},
        enableAuto: () => {}
      }),
      blockAt: () => ({ name: 'air', boundingBox: 'empty', position: new Vec3(0, 64, 0) }),
      clearControlStates: () => {},
      pathfinder: { setGoal: () => {} }
    })
    const safety = new Safety(safetyBot)
    safety.escapeLava = async () => { escapedLava++; return 'escaped' }
    safety.flee = async () => { fledCreeper++; return 'fled' }
    safety.start()
    safety.claim('eat')
    assert.strictEqual(safety.busy?.type, 'eat')

    // Lava check while eating -> cancels meal & runs escapeLava
    safety.check(false)
    await new Promise(r => setTimeout(r, 15))
    assert.strictEqual(canceledEat, 1, 'must cancel autoEat when lava hazard triggers')
    assert.strictEqual(escapedLava, 1, 'must run escapeLava even while eating')

    // Creeper inside protected zone without bow -> flees instead of meleeing at full health
    safetyBot.entity.isInLava = false
    safetyBot._agent = {
      state: {
        protectedZones: [{
          name: 'base',
          dimension: 'overworld',
          min: { x: -10, y: 50, z: -10 },
          max: { x: 10, y: 80, z: 10 }
        }]
      }
    }
    safety.claim('eat')
    safety.check(false)
    await new Promise(r => setTimeout(r, 15))
    assert.strictEqual(fledCreeper, 1, 'must flee creeper inside protected structure when lacking bow')
    safety.stop()

    // 2. checkHealthWatchdog clears ghost vehicle and actively calls ensureColumn on colLoaded=false stall
    let ensuredPos = null
    const stalledBot = {
      health: 20,
      entity: { position: new Vec3(1640.5, 16, 1788.5) },
      vehicle: { id: 999 }, // ghost vehicle not in entities
      entities: {},
      world: { getColumnAt: () => null },
      _bedrock: {
        world: {
          ensureColumn: (p) => { ensuredPos = p }
        }
      }
    }
    const stallLogs = []
    const mockBrain = {
      _running: true,
      _lastStallLogAt: 0,
      _lastEnsureColumnAt: 0,
      mode: 'command',
      agent: { bot: stalledBot },
      health: { physicsTicks: 100, lastPhysicsTickAt: 1000, physicsStalls: 0, maxPhysicsGapMs: 0, stuckJumpAlerts: 0 },
      log: (m) => stallLogs.push(m)
    }
    checkHealthWatchdog(mockBrain, 5000)
    assert.strictEqual(stalledBot.vehicle, null, 'ghost vehicle missing from bot.entities must be cleared')
    assert.ok(ensuredPos && Math.floor(ensuredPos.x) === 1640, 'watchdog must call ensureColumn when colLoaded=false during physics stall')
    assert.ok(stallLogs.some(l => l.includes('action=ensureColumn')), 'stall log should record action=ensureColumn')

    // 3. optimizePathfinder preserves thinkTimeout=10000 and survival_planner accepts non-oak planks
    const pfBot = {
      pathfinder: { thinkTimeout: 10000, tickTimeout: 10, searchRadius: 32 },
      loadPlugin: () => {}
    }
    navigateMod.ensurePathfinder(pfBot)
    assert.strictEqual(pfBot.pathfinder.thinkTimeout, 10000, 'optimizePathfinder must not clobber thinkTimeout=10000 down to 4500')

    const cherryStep = nextSurvivalStep({
      food: 20,
      time: { timeOfDay: 6000 },
      inventory: {
        slots: [],
        items: () => [
          { name: 'iron_ingot', count: 3 },
          { name: 'cherry_planks', count: 10 }
        ]
      }
    })
    assert.deepStrictEqual(cherryStep, { name: 'obtain_item', args: { item: 'iron_pickaxe', count: 1 } })

    // 4. buildWorldState detects item_entity drops and storage unreachable TTL / safety exemption works
    const snap = buildWorldState({
      bot: {
        entity: { position: new Vec3(0, 64, 0) },
        entities: {
          1: {
            id: 1,
            name: 'item_entity',
            position: new Vec3(2, 64, 0),
            getDroppedItem: () => ({ name: 'raw_iron', count: 5 })
          }
        },
        inventory: { items: () => [], slots: [], emptySlotCount: () => 36 },
        registry: { blocksByName: {} }
      }
    })
    assert.deepStrictEqual(snap.nearbyDroppedItems, [{ item: 'raw_iron', count: 5, distance: 2 }])

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realm-ai-p1-ttl-'))
    try {
      const mem = new MemoryStore(path.join(tmpDir, 'mem.json'))
      const chestVec = new Vec3(10, 64, 10)
      const origGoto = navigateMod.goto
      const origMoves = navigateMod.movements
      navigateMod.movements = () => ({ exclusionAreasBreak: [] })
      navigateMod.goto = async () => ({ reached: true })
      try {
        const failBot = {
          game: { dimension: 'overworld' },
          entity: { position: new Vec3(9, 64, 10) },
          registry: { blocksByName: { chest: { id: 54 } } },
          findBlocks: () => [chestVec],
          blockAt: (p) => (p.floored().equals(chestVec) ? { name: 'chest', position: chestVec, getProperties: () => ({}) } : { name: 'air' }),
          openContainer: async () => { throw new Error('window closed by safety') }
        }
        // When safety recently intervened, chest open failure must NOT mark chest unreachable
        await scanStorageRoom({
          bot: failBot,
          safety: { busy: false, recentlyIntervened: () => true }
        }, { memory: mem, radius: 8 })
        assert.strictEqual(Boolean(mem.getStorage().chests['10,64,10']?.unreachable), false, 'safety-interrupted chest open must not mark chest unreachable')

        // Expired unreachableAt (>5 min ago) is no longer treated as unreachable in findInStorage
        mem.updateStorage({
          schemaVersion: 2,
          chests: {
            '10,64,10': {
              id: '10,64,10',
              dimension: 'overworld',
              at: { x: 10, y: 64, z: 10 },
              category: 'ores',
              label: 'Ores',
              unreachable: true,
              unreachableAt: Date.now() - 6 * 60 * 1000,
              items: { raw_iron: 32 }
            }
          }
        })
        const found = findInStorage(mem, { item: 'raw_iron' })
        assert.strictEqual(found.ok, true, 'expired unreachableAt chest should become searchable again after 5m TTL')
        assert.strictEqual(found.totalCount, 32)
      } finally {
        navigateMod.goto = origGoto
        navigateMod.movements = origMoves
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('routes multi-level travel via 3D waypoint graph, prevents switchback false-STUCK, and uses single-open supply chest + stack-merge transfers (Phase 2 v1.5.0)', async () => {
    const { Vec3 } = require('vec3')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const digMod = require('@bedboo/agent/src/dig')
    const combatMod = require('@bedboo/agent/src/skills/combat')
    const agentInv = require('@bedboo/agent/src/inventory')
    const { walkToPosition, followPlayer, containerAction, stripMine } = require('../src/skills')
    const { surfaceIfNeededFor } = require('../src/skills/navigation')
    const { canFitItem, computeTransferDelta } = require('../src/skills/containers')

    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const origStepTo = navigateMod.stepTo
    const origNearStr = digMod.nearStructure
    const origDigBlock = digMod.digBlock
    const origPickup = digMod.pickupNear
    const origEquipCombat = combatMod.equipForCombat
    const origMakeRoom = agentInv.makeRoom

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realm-ai-p2-v15-'))
    try {
      // 1. Persistent 3D Waypoint Graph: auto-seeding hubs, merging nearby crumbs, chaining stairs, persistence, and Dijkstra hops
      const memFile = path.join(tmpDir, 'mem.json')
      const mem = new MemoryStore(memFile)
      mem.setMineEntrance({ x: 1530, y: -59, z: 1779, dimension: 'overworld' })
      mem.setMineSupplyChest({ x: 1611, y: 16, z: 1788, dimension: 'overworld', label: 'Iron Supply' })

      const wp0 = mem.recordWaypoint({ x: 1530, y: -59, z: 1779, kind: 'stair', saveNow: false })
      // Within 8 blocks of wp0 -> merges into wp0 instead of creating a duplicate
      const wp0Dup = mem.recordWaypoint({ x: 1532, y: -58, z: 1780, kind: 'crumb', saveNow: false })
      assert.strictEqual(wp0Dup.id, wp0.id, 'nearby breadcrumb within mergeRadius must merge into existing node')

      const wp1 = mem.recordWaypoint({ x: 1555, y: -35, z: 1782, kind: 'stair', connectFromId: wp0.id, saveNow: false })
      const wp2 = mem.recordWaypoint({ x: 1582, y: -10, z: 1785, kind: 'stair', connectFromId: wp1.id, saveNow: false })
      const wp3 = mem.recordWaypoint({ x: 1608, y: 15, z: 1787, kind: 'stair', connectFromId: wp2.id, saveNow: true })
      assert.ok(wp3?.id)

      // Reload from disk and confirm waypoints + edges persisted
      const reloaded = new MemoryStore(memFile)
      const hops = reloaded.findWaypointPath(
        { x: 1524, y: -59, z: 1760 },
        { x: 1611, y: 16, z: 1788 },
        { dimension: 'overworld' }
      )
      assert.ok(hops.length >= 2, `expected multi-hop stair path, got ${JSON.stringify(hops)}`)
      assert.strictEqual(hops[0].y, -59)
      assert.ok(hops.some(h => h.y === -35), 'path should include Y=-35 stair landing')
      assert.ok(hops.some(h => h.y === -10), 'path should include Y=-10 stair landing')

      // 2. walkToPosition routes hop-by-hop via agent._memory AND extends short-leg vertical staircase budget (45s / 2 attempts)
      const visitedGoals = []
      const seenOpts = []
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({ exclusionAreasBreak: [] })
      navigateMod.goto = async (b, goal, opts) => {
        visitedGoals.push({ x: Math.round(goal.x), y: Math.round(goal.y), z: Math.round(goal.z) })
        seenOpts.push({ timeout: opts?.timeout, attempts: opts?.attempts })
        b.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
        return { reached: true, ms: 1 }
      }
      const navBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(1524.5, -59, 1760.5) },
        blockAt: () => ({ name: 'air', boundingBox: 'empty' })
      }
      await walkToPosition({ bot: navBot, _memory: reloaded }, { x: 1611, y: 16, z: 1788 }, { allowDigFallback: false })
      assert.ok(visitedGoals.length >= 3, `expected >=3 waypoint + final hops, got ${JSON.stringify(visitedGoals)}`)
      assert.strictEqual(visitedGoals[visitedGoals.length - 1].y, 16)
      assert.ok(visitedGoals.some(g => g.y === -35) && visitedGoals.some(g => g.y === -10), 'walkToPosition must visit intermediate stair hops')

      // Direct short vertical climb (distXZ <= 48, |dy| > 14) with useWaypoints: false gets 45s / 2 attempts
      seenOpts.length = 0
      navBot.entity.position = new Vec3(1611.5, -5, 1788.5)
      await walkToPosition({ bot: navBot, _memory: reloaded }, { x: 1611, y: 16, z: 1788 }, { timeout: 90000, allowDigFallback: false, useWaypoints: false })
      assert.strictEqual(seenOpts[0].timeout, 45000, 'vertical staircase leg (|dy|>14) must get 45s budget')
      assert.strictEqual(seenOpts[0].attempts, 2, 'vertical staircase leg (|dy|>14) must get 2 attempts')

      // 3. Switchback runOnce guard: traversing >= 6 fresh cells while moving survives past noProgressMs; stationary loop still throws STUCK
      let resolveSwitchback = null
      const switchBot = {
        entity: { position: new Vec3(0.5, 10, 0.5) },
        clearControlStates: () => {},
        pathfinder: {
          setGoal: () => {},
          isMining: () => false,
          isBuilding: () => false,
          isMoving: () => true,
          goto: () => new Promise(r => { resolveSwitchback = r })
        }
      }
      // Move sideways/away into fresh cells every 400ms (< 500ms watch tick) so freshCellCount reaches >= 6 before noProgressMs (3200ms)
      let swStep = 0
      const swTicker = setInterval(() => {
        swStep++
        switchBot.entity.position = new Vec3(0.5 - swStep, 10, 0.5 + (swStep % 2))
        if (swStep === 10 && resolveSwitchback) resolveSwitchback()
      }, 400)
      try {
        await navigateMod.runOnce(switchBot, { x: 20, y: 10, z: 0 }, { ms: 7000, stuckMs: 6000, noProgressMs: 3200 })
      } finally {
        clearInterval(swTicker)
      }
      assert.ok(swStep >= 10, 'switchback runOnce should stay alive past noProgressMs while traversing fresh cells')

      const oscBot = {
        entity: { position: new Vec3(0.5, 10, 0.5) },
        clearControlStates: () => {},
        pathfinder: {
          setGoal: () => {},
          isMining: () => false,
          isBuilding: () => false,
          isMoving: () => true,
          goto: () => new Promise(() => {})
        }
      }
      let oscStep = 0
      const oscTicker = setInterval(() => {
        oscStep++
        // Oscillate between only 2 cells (never reaches 6 fresh cells)
        oscBot.entity.position = new Vec3(0.5 + (oscStep % 2) * 0.8, 10, 0.5)
      }, 120)
      try {
        await assert.rejects(
          () => navigateMod.runOnce(oscBot, { x: 20, y: 10, z: 0 }, { ms: 4000, stuckMs: 3000, noProgressMs: 650 }),
          (err) => err?.code === 'STUCK'
        )
      } finally {
        clearInterval(oscTicker)
      }

      // 4. canFitItem + stack-merge withdrawal when emptySlotCount() === 0, plus deposit continue-on-reject & break-on-full
      const fullInv = [
        { type: 50, name: 'torch', metadata: 0, count: 10, stackSize: 64 },
        { type: 18, name: 'raw_iron', metadata: 0, count: 12, stackSize: 64 },
        { type: 19, name: 'raw_gold', metadata: 0, count: 6, stackSize: 64 }
      ]
      const mergeChest = [
        { type: 50, name: 'torch', metadata: 0, count: 16, stackSize: 64 },
        { type: 257, name: 'iron_pickaxe', metadata: 0, count: 1, stackSize: 1 }
      ]
      const mergeChestPos = new Vec3(12, 64, 10)
      const mergeBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(10.5, 64, 10.5) },
        registry: { blocksByName: { chest: { id: 54 } } },
        blockAt: (p) => (p.floored().equals(mergeChestPos) ? { name: 'chest', position: mergeChestPos, getProperties: () => ({}) } : { name: 'air' }),
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => 0,
          items: () => fullInv
        },
        openContainer: async () => ({
          inventoryStart: 27,
          containerItems: () => mergeChest,
          withdraw: async (type, _meta, amount) => {
            const src = mergeChest.find(s => s.type === type && s.count > 0)
            if (!src) return
            const take = Math.min(src.count, amount)
            src.count -= take
            const dst = fullInv.find(i => i.name === src.name)
            if (dst) dst.count += take
            else fullInv.push({ type, name: src.name, metadata: 0, count: take, stackSize: src.stackSize })
          },
          deposit: async (type, _meta, amount) => {
            if (type === 50) throw new Error('window click timeout')
            const idx = fullInv.findIndex(i => i.type === type && i.count > 0)
            if (idx >= 0) {
              const put = Math.min(fullInv[idx].count, amount)
              fullInv[idx].count -= put
              if (fullInv[idx].count <= 0) fullInv.splice(idx, 1)
            }
          },
          close: async () => {}
        })
      }
      assert.strictEqual(canFitItem(mergeBot, 'torch', 64), true, 'stackable torch with partial carried stack must fit even with 0 empty slots')
      assert.strictEqual(canFitItem(mergeBot, 'iron_pickaxe', 1), false, 'non-stackable tool must not fit with 0 empty slots')
      const mergeRes = await containerAction({ bot: mergeBot }, { action: 'withdraw', item: 'torch', count: 16, x: 12, y: 64, z: 10 })
      assert.strictEqual(mergeRes.ok, true)
      assert.strictEqual(mergeRes.withdrew.torch, 16)
      assert.strictEqual(fullInv.find(i => i.name === 'torch')?.count, 26)

      // Deposit continues past single rejected stack ('window click timeout') and still deposits raw_iron + raw_gold
      const contRes = await containerAction({ bot: mergeBot }, { action: 'deposit', item: 'all', x: 12, y: 64, z: 10 })
      assert.strictEqual(contRes.ok, true)
      assert.strictEqual(contRes.deposited.raw_iron, 12)
      assert.strictEqual(contRes.deposited.raw_gold, 6)

      // 5. Single-open visitSupplyChest: depositing valuables + surplus stone + withdrawing mining_kit opens primary chest ONCE
      const supplyPos = new Vec3(1611, 16, 1788)
      const primaryStacks = [
        { type: 901, name: 'copper_pickaxe', metadata: 0, count: 1, stackSize: 1 },
        { type: 901, name: 'copper_pickaxe', metadata: 0, count: 1, stackSize: 1 },
        { type: 50, name: 'torch', metadata: 0, count: 32, stackSize: 64 },
        { type: 364, name: 'cooked_beef', metadata: 0, count: 16, stackSize: 64 },
        { type: 5, name: 'oak_planks', metadata: 0, count: 32, stackSize: 64 }
      ]
      const smInv = [
        { type: 18, name: 'raw_iron', metadata: 0, count: 20, stackSize: 64 },
        { type: 4, name: 'cobblestone', metadata: 0, count: 64, stackSize: 64 },
        { type: 4, name: 'cobblestone', metadata: 0, count: 32, stackSize: 64 }
      ]
      let primaryOpenCalls = 0
      navigateMod.stepTo = async (b, dest) => {
        b.entity.position = new Vec3(dest.x + 0.5, dest.y, dest.z + 0.5)
        return true
      }
      combatMod.equipForCombat = async () => {}
      digMod.nearStructure = () => false
      digMod.pickupNear = async () => {}
      digMod.digBlock = async () => true
      agentInv.makeRoom = async () => {}

      const smBot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(1614.5, 16, 1788.5), yaw: -Math.PI / 2 },
        registry: { blocksByName: { chest: { id: 54 } }, itemsByName: {} },
        findBlocks: ({ matching }) => (Array.isArray(matching) && matching.includes(54) ? [supplyPos] : []),
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(supplyPos)) return { name: 'chest', position: f, boundingBox: 'block', getProperties: () => ({}) }
          return { name: 'stone', position: f, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => true,
        equip: async () => {},
        placeBlock: async () => {},
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => Math.max(8, 36 - smInv.length),
          items: () => smInv
        },
        openContainer: async () => {
          primaryOpenCalls++
          return {
            inventoryStart: 27,
            containerItems: () => primaryStacks.filter(s => s.count > 0),
            deposit: async (type, _meta, amount) => {
              const idx = smInv.findIndex(i => i.type === type && i.count > 0)
              if (idx < 0) return
              const it = smInv[idx]
              const put = Math.min(it.count, amount)
              primaryStacks.push({ type, name: it.name, metadata: 0, count: put, stackSize: 64 })
              it.count -= put
              if (it.count <= 0) smInv.splice(idx, 1)
            },
            withdraw: async (type, _meta, amount) => {
              const src = primaryStacks.find(s => s.type === type && s.count > 0)
              if (!src) return
              const take = Math.min(src.count, amount)
              src.count -= take
              if (src.name.endsWith('_pickaxe')) {
                smInv.push({ type, name: src.name, metadata: 0, count: take, stackSize: 1 })
              } else {
                const dst = smInv.find(i => i.name === src.name)
                if (dst) dst.count += take
                else smInv.push({ type, name: src.name, metadata: 0, count: take, stackSize: 64 })
              }
            },
            close: async () => {}
          }
        }
      }
      const smRes = await stripMine({ bot: smBot }, {
        ore: 'iron',
        count: 32,
        maxLength: 1,
        direction: 'east',
        supplyChest: { x: 1611, y: 16, z: 1788, dimension: 'overworld' },
        depositThreshold: 16
      })
      assert.strictEqual(smRes.ok, true)
      assert.strictEqual(primaryOpenCalls, 1, `expected single-open supply chest transaction (1 open), got ${primaryOpenCalls}`)
      assert.strictEqual(smRes.deposited.raw_iron, 20)
      assert.strictEqual(smRes.depositedStone.cobblestone, 64)
      assert.strictEqual(smInv.filter(i => i.name === 'copper_pickaxe').length, 2)

      // 6. Phase 2 precision guards:
      //    - surfaceIfNeededFor skips digging to surface when known 3D stair waypoints exist
      //    - solo walkToPosition self-learns stair span + reportWaypointEdgeFailure prunes blocked edge on 2nd failure
      //    - computeTransferDelta returns 0 (never phantom count) on live Bedrock bots when 0 items move
      //    - visitSupplyChest refuses out-of-range (>6m) openContainer when walk fails
      let surfaceCalls = 0
      await surfaceIfNeededFor({
        bot: {
          game: { dimension: 'overworld' },
          entity: { position: new Vec3(1524.5, -59, 1760.5) },
          blockAt: () => ({ name: 'deepslate', boundingBox: 'block' })
        },
        _memory: reloaded,
        run: async (skill) => { if (skill === 'surface') surfaceCalls++ }
      }, { x: 1611, y: 16, z: 1788 })
      assert.strictEqual(surfaceCalls, 0, 'surfaceIfNeededFor must skip digging upward when waypoint path exists')

      const soloMem = new MemoryStore(path.join(tmpDir, 'solo.json'))
      const soloBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(100.5, 16, 100.5) },
        blockAt: () => ({ name: 'air', boundingBox: 'empty' })
      }
      await walkToPosition({ bot: soloBot, _memory: soloMem }, { x: 120, y: 32, z: 100 }, { allowDigFallback: false })
      const learned = soloMem.getWaypoints('overworld')
      assert.strictEqual(learned.nodes.length, 2, 'solo multi-level walk should record connected start/end stair waypoints')
      assert.strictEqual(learned.edges.length, 1)
      assert.strictEqual(soloMem.reportWaypointEdgeFailure(learned.nodes[0].id, learned.nodes[1].id), false)
      assert.strictEqual(soloMem.reportWaypointEdgeFailure(learned.nodes[0].id, learned.nodes[1].id), true, '2nd consecutive hop failure should prune blocked edge')
      assert.strictEqual(soloMem.getWaypoints('overworld').edges.length, 0)

      assert.strictEqual(computeTransferDelta({ _bedrock: {} }, 10, 10, 16, 'withdraw'), 0, 'live Bedrock bot with 0 inventory delta must report 0 moved')
      assert.strictEqual(computeTransferDelta({ _bedrock: {} }, 20, 12, 16, 'deposit'), 8, 'live Bedrock bot reports exact delta moved')

      // Out-of-range supply chest (>6m away when walk fails) must NOT call openContainer
      let outOfRangeOpens = 0
      navigateMod.goto = async () => { throw new Error('NoPath') }
      const farBot = {
        ...smBot,
        entity: { position: new Vec3(1650.5, 16, 1788.5), yaw: 0 },
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => 2,
          items: () => [{ type: 901, name: 'copper_pickaxe', count: 1 }, { type: 18, name: 'raw_iron', count: 20 }]
        },
        openContainer: async () => { outOfRangeOpens++; throw new Error('should not open from 39m away') }
      }
      await stripMine({
        bot: farBot,
        run: async () => { throw new Error('NoPath') }
      }, {
        ore: 'iron',
        count: 32,
        maxLength: 1,
        direction: 'east',
        supplyChest: { x: 1611, y: 16, z: 1788, dimension: 'overworld' },
        depositThreshold: 16
      })
      assert.strictEqual(outOfRangeOpens, 0, 'visitSupplyChest must not call openContainer when >6 blocks away')

      // 7. followPlayer uses learned 3D staircase waypoints (GoalNear, walkMoves) instead of digging Y-blind GoalNearXZ at Y=-59,
      //    and parseFallbackCommand resolves spaced player names ("go to jank boteko" / "follow jank boteko")
      const fbBot = {
        username: 'NavyBench6484',
        players: {
          vinifishy: { username: 'vinifishy' },
          jankboteko1153: { username: 'jankboteko1153' }
        },
        entities: {}
      }
      assert.deepStrictEqual(
        parseFallbackCommand('go to jank boteko', 'vinifishy', fbBot),
        { name: 'go_to_player', args: { username: 'jankboteko1153', range: 2 } }
      )
      assert.deepStrictEqual(
        parseFallbackCommand('go follow jank boteko', 'vinifishy', fbBot),
        { name: 'follow_player', args: { username: 'jankboteko1153', range: 3 } }
      )

      const fpGoals = []
      const fpAbort = new AbortController()
      const fpBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(1524.5, -59, 1760.5) },
        players: { jankboteko1153: { username: 'jankboteko1153', entity: null } },
        entities: {},
        _playerLocator: {
          getLocation: () => ({ x: 1611, y: 16, z: 1788, dimension: 'overworld', source: 'locator' })
        },
        blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
        inventory: { items: () => [], slots: [] },
        pathfinder: {
          setMovements: () => {},
          setGoal: (g) => {
            if (g) {
              fpGoals.push({ ctor: g.constructor?.name, x: g.x, y: g.y, z: g.z })
              fpAbort.abort()
            }
          }
        },
        clearControlStates: () => {}
      }
      await followPlayer({ bot: fpBot, _memory: reloaded }, { username: 'jankboteko1153', protect: false, signal: fpAbort.signal })
      assert.strictEqual(fpGoals.length, 1)
      assert.strictEqual(fpGoals[0].ctor, 'GoalNear', 'followPlayer must route via 3D GoalNear waypoint hop instead of Y-blind GoalNearXZ')
      assert.strictEqual(fpGoals[0].x, 1530)
      assert.strictEqual(fpGoals[0].y, -59)

      // 8. v1.5.3 live-telemetry fixes:
      //    (a) Safety#touchingLava catches hitbox-edge lava clipping (z=1776.8 beside lava at z=1777)
      //    (b) containerAction routes multi-level chests through walkToPosition + 3D staircase waypoints
      //    (c) findEscortTarget prefers visible/reachable player over untracked preferredFollowTarget & followPlayer exits on player_out_of_range
      //    (d) dig.pickupNear skips overhead ceiling-ledge drops (dy > 1.75, horiz < 2.6) without calling navigate.goto
      const { Safety } = require('@bedboo/agent/src/safety')
      let lavaEscaped = 0
      const edgeBot = Object.assign(new EventEmitter(), {
        health: 14,
        food: 20,
        oxygenLevel: 20,
        entity: { position: new Vec3(1693.6, 1.0, 1776.8), isInLava: false, eyeHeight: 1.62 },
        entities: {},
        inventory: { items: () => [], slots: [] },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.x === 1693 && f.y === 1 && f.z === 1777) return { name: 'lava', position: f, boundingBox: 'empty' }
          if (f.y === 0) return { name: 'dripstone_block', position: f, boundingBox: 'block' }
          return { name: 'air', position: f, boundingBox: 'empty' }
        },
        clearControlStates: () => {},
        pathfinder: { setGoal: () => {} }
      })
      const edgeSafety = new Safety(edgeBot)
      edgeSafety.escapeLava = async () => { lavaEscaped++; return 'escaped' }
      edgeSafety.start()
      assert.strictEqual(edgeSafety.touchingLava(), true, 'hitbox corner clipping lava at z=1777 must trigger touchingLava()')
      edgeSafety.check(true)
      await new Promise(r => setTimeout(r, 15))
      assert.strictEqual(lavaEscaped, 1, 'Safety#check must trigger escapeLava on hitbox-edge lava touch')
      edgeSafety.stop()

      // (b) containerAction multi-level chest routes through 3D waypoints
      const chestHops = []
      navigateMod.goto = async (b, goal) => {
        chestHops.push({ x: Math.round(goal.x), y: Math.round(goal.y), z: Math.round(goal.z) })
        b.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
        return { reached: true, ms: 1 }
      }
      const deepChestBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(1524.5, -59, 1760.5) },
        blockAt: (p) => (p.floored().equals(new Vec3(1611, 16, 1788)) ? { name: 'chest', position: p.floored() } : { name: 'air', boundingBox: 'empty' }),
        inventory: { items: () => [], slots: [], emptySlotCount: () => 20 },
        openContainer: async () => ({ containerItems: () => [], close: async () => {} })
      }
      const inspRes = await containerAction({ bot: deepChestBot, _memory: reloaded }, { action: 'inspect', x: 1611, y: 16, z: 1788 })
      assert.strictEqual(inspRes.ok, true)
      assert.ok(chestHops.some(h => h.y === -35) && chestHops.some(h => h.y === -10), `containerAction must route distant/multi-level chests via 3D waypoints, got ${JSON.stringify(chestHops)}`)

      // (c) findEscortTarget prefers visible vinifishy over untracked jankboteko1153, and followPlayer exits on player_out_of_range
      const escortBot = {
        username: 'NavyBench6484',
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(1675, 74, 1780) },
        players: {
          jankboteko1153: { username: 'jankboteko1153', entity: null },
          vinifishy: { username: 'vinifishy', entity: { position: new Vec3(1678, 75, 1779) } }
        },
        entities: {
          1: { id: 1, type: 'player', username: 'vinifishy', position: new Vec3(1678, 75, 1779) }
        },
        _playerLocator: { getLocation: () => null },
        inventory: { items: () => [], slots: [] },
        pathfinder: { setMovements: () => {}, setGoal: () => {} },
        clearControlStates: () => {}
      }
      const escortBrain = new RealmBrain({
        agent: { bot: escortBot },
        llm: { configured: false },
        memory: reloaded,
        config: { autonomousPlay: true, joinGreeting: false, owners: [] },
        log: () => {}
      })
      escortBrain.preferredFollowTarget = 'jankboteko1153'
      assert.strictEqual(escortBrain.findEscortTarget(), 'vinifishy', 'must prefer visible online player over untracked preferredFollowTarget')

      const oorRes = await followPlayer({ bot: escortBot }, { username: 'jankboteko1153', protect: false, exitOnDisconnectMs: 50 })
      assert.strictEqual(oorRes.status, 'player_out_of_range', 'autonomous followPlayer must exit after exitOnDisconnectMs when player has no entity/locator fix')

      // (d) dig.pickupNear skips overhead ceiling-ledge drops without calling navigate.goto
      digMod.pickupNear = origPickup
      let ceilGotoCalls = 0
      navigateMod.goto = async () => { ceilGotoCalls++; throw new Error('NoPath') }
      const ceilBot = {
        entity: { position: new Vec3(1611.5, 16, 1875.5) },
        entities: {
          99: { id: 99, name: 'item_entity', position: new Vec3(1611.5, 18.2, 1875.5), getDroppedItem: () => ({ name: 'raw_copper', count: 2 }) }
        },
        inventory: { items: () => [], slots: [] }
      }
      await digMod.pickupNear(ceilBot, new Vec3(1611.5, 16, 1875.5), { radius: 4, wait: 100, timeout: 400 })
      assert.strictEqual(ceilGotoCalls, 0, 'pickupNear must skip unreachable overhead ceiling drops (dy > 1.75) without calling navigate.goto')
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
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('keeps active tasks running on read-only queries, persists activeOrder, routes stripMine via Y-level waypoints, checks y+2 gravity-liquid, and protects shared furnaces (Phase 3 v1.5.5)', async () => {
    const { Vec3 } = require('vec3')
    const world = require('@bedboo/agent/src/world')
    const smeltMod = require('@bedboo/agent/src/skills/smelt')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const surviveMod = require('@bedboo/agent/src/skills/survive')
    const digMod = require('@bedboo/agent/src/dig')
    const agentInv = require('@bedboo/agent/src/inventory')
    const { isReadOnlyQuery } = require('../src/chat_router')
    const { stripMine } = require('../src/skills')

    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    const origGoto = navigateMod.goto
    const origStepTo = navigateMod.stepTo
    const origClimbUp = surviveMod.climbUp
    const origNearStr = digMod.nearStructure
    const origDigBlock = digMod.digBlock
    const origPickup = digMod.pickupNear
    const origMakeRoom = agentInv.makeRoom

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realm-ai-p3-v155-'))
    try {
      // 1. Non-preempting read-only query classification & execution without abortCurrentTask()
      assert.strictEqual(isReadOnlyQuery('what are your thoughts on the nether?'), true)
      assert.strictEqual(isReadOnlyQuery('how much iron do you have?'), true)
      assert.strictEqual(isReadOnlyQuery('where is the gold?'), true)
      assert.strictEqual(isReadOnlyQuery('go mine 128 iron'), false)
      assert.strictEqual(isReadOnlyQuery('can you craft a pickaxe?'), false)
      assert.strictEqual(isReadOnlyQuery('can you kill this zombie?'), false)
      assert.strictEqual(isReadOnlyQuery('could you cook this beef?'), false)
      assert.strictEqual(isReadOnlyQuery('will you claim this bed?'), false)
      assert.strictEqual(isReadOnlyQuery('please help me?'), false)
      assert.strictEqual(isReadOnlyQuery('stop'), false)

      const spoken = []
      const qBot = Object.assign(new EventEmitter(), {
        username: 'NavyBench6484',
        health: 20,
        food: 20,
        game: { dimension: 'overworld' },
        time: { timeOfDay: 2000 },
        entity: { position: new Vec3(1611, 16, 1788) },
        entities: {},
        players: {},
        inventory: { items: () => [{ name: 'raw_iron', count: 24 }], slots: [], emptySlotCount: () => 30 },
        registry: { blocksByName: {} },
        pathfinder: { setGoal: () => {} },
        clearControlStates: () => {},
        chat: (m) => spoken.push(m)
      })
      const memFile = path.join(tmpDir, 'mem.json')
      const mem = new MemoryStore(memFile)
      mem.setActiveOrder({
        item: 'raw_iron',
        ore: 'iron',
        mode: 'strip_mine',
        targetCount: 128,
        targetY: 16,
        totalDeposited: 32,
        owner: 'vinifishy'
      })
      // Reload MemoryStore & verify activeOrder survives restart and hydrates on RealmBrain#start()
      const memReload = new MemoryStore(memFile)
      assert.strictEqual(memReload.getActiveOrder()?.totalDeposited, 32)

      let abortCalls = 0
      const p3Brain = new RealmBrain({
        agent: { bot: qBot, cancelTask: () => { abortCalls++ } },
        llm: {
          configured: true,
          complete: async () => ({ text: 'Diamonds generate predominantly at Y-58.', calls: [] })
        },
        memory: memReload,
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: 'navy', owners: ['vinifishy'] },
        log: () => {}
      })
      p3Brain.start()
      assert.strictEqual(p3Brain.activeOrder?.targetCount, 128, 'RealmBrain#start() must restore persisted activeOrder')

      p3Brain.handlePlayerCommand('vinifishy', 'navy what level is diamond at?')
      await new Promise(r => setTimeout(r, 25))
      assert.strictEqual(abortCalls, 0, 'read-only query must NOT abort the active foreground task')
      assert.ok(spoken.some(s => /Y-58/i.test(s)), `expected non-preempting answer, got ${JSON.stringify(spoken)}`)
      p3Brain.stop()

      // 2. world.safeToDig multi-block gravity-liquid guard: refuses digging under 1-4 tall gravel columns holding back lava/water
      const gravBot = {
        blockAt: (p) => {
          if (p.x === 0 && p.y === 16 && p.z === 0) return { name: 'stone', position: p, boundingBox: 'block', diggable: true }
          if (p.x === 0 && (p.y === 17 || p.y === 18) && p.z === 0) return { name: 'gravel', position: p, boundingBox: 'block', diggable: true }
          if (p.x === 0 && p.y === 19 && p.z === 0) return { name: 'lava', position: p, boundingBox: 'empty', diggable: false }
          return { name: 'stone', position: p, boundingBox: 'block', diggable: true }
        }
      }
      assert.strictEqual(world.safeToDig(gravBot, new Vec3(0, 16, 0)), false, 'safeToDig must reject digging under multi-block gravel column with lava above')

      // 3. stripMine routes from Y=-59 to Y=-30 via learned Y=-33 staircase waypoint instead of building a noob dirt tower,
      //    and rotates away from collapsing gravel floor over open air while recording blockedHeadings
      const wpMem = new MemoryStore(path.join(tmpDir, 'wp.json'))
      // Disconnected breadcrumb closer to Y=-30 must NOT beat the connected staircase waypoint wp_1559_-33_1784!
      wpMem.recordWaypoint({ x: 1600, y: -30, z: 1850, kind: 'crumb', saveNow: false })
      const w0 = wpMem.recordWaypoint({ x: 1530, y: -59, z: 1779, kind: 'stair', saveNow: false })
      const w1 = wpMem.recordWaypoint({ x: 1545, y: -45, z: 1782, kind: 'stair', connectFromId: w0.id, saveNow: false })
      wpMem.recordWaypoint({ x: 1559, y: -33, z: 1784, kind: 'stair', connectFromId: w1.id, saveNow: true })

      let climbUpCalls = 0
      const walkedGoals = []
      navigateMod.ensurePathfinder = () => {}
      navigateMod.movements = () => ({ exclusionAreasBreak: [] })
      navigateMod.goto = async (b, goal) => {
        const gx = goal.x ?? goal.pos?.x ?? b.entity.position.x
        const gy = goal.y ?? goal.pos?.y ?? b.entity.position.y
        const gz = goal.z ?? goal.pos?.z ?? b.entity.position.z
        walkedGoals.push({ x: Math.round(gx), y: Math.round(gy), z: Math.round(gz) })
        b.entity.position = new Vec3(gx + 0.5, gy, gz + 0.5)
        return { reached: true, ms: 1 }
      }
      const stepped = []
      navigateMod.stepTo = async (b, dest) => {
        stepped.push({ x: dest.x, y: dest.y, z: dest.z })
        b.entity.position = new Vec3(dest.x + 0.5, dest.y, dest.z + 0.5)
        return true
      }
      surviveMod.climbUp = async () => { climbUpCalls++ }
      digMod.nearStructure = () => false
      digMod.pickupNear = async () => {}
      digMod.digBlock = async () => true
      agentInv.makeRoom = async () => {}

      const stairMineBot = {
        game: { dimension: 'overworld' },
        health: 20,
        entity: { position: new Vec3(1530.5, -59, 1779.5), yaw: -Math.PI / 2 },
        registry: { blocksByName: {}, itemsByName: {} },
        findBlocks: () => [],
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          // Place collapsing gravel bridge over air directly east of (1559, -33, 1784) -> (1560, -34, 1784) gravel over (1560, -35, 1784) air
          if (f.x === 1560 && f.y === -34 && f.z === 1784) return { name: 'gravel', position: f, boundingBox: 'block', diggable: true }
          if (f.x === 1560 && f.y === -35 && f.z === 1784) return { name: 'air', position: f, boundingBox: 'empty', diggable: false }
          return { name: 'deepslate', position: f, boundingBox: 'block', diggable: true }
        },
        canDigBlock: () => true,
        equip: async () => {},
        inventory: {
          slots: new Array(46).fill(null),
          emptySlotCount: () => 20,
          items: () => [
            { type: 257, name: 'iron_pickaxe', count: 2 },
            { type: 50, name: 'torch', count: 24 },
            { type: 364, name: 'cooked_beef', count: 12 },
            { type: 5, name: 'oak_planks', count: 16 }
          ]
        }
      }
      const smRes = await stripMine({ bot: stairMineBot, _memory: wpMem }, {
        ore: 'any',
        count: 16,
        maxLength: 2,
        targetY: -30,
        direction: 'east'
      })
      assert.strictEqual(smRes.ok, true)
      assert.strictEqual(climbUpCalls, 0, 'stripMine must use learned Y=-33 staircase waypoint instead of survive.climbUp noob dirt tower')
      assert.ok(walkedGoals.some(g => g.x === 1559 && g.y === -33 && g.z === 1784), `expected walk to Y=-33 stair waypoint, got ${JSON.stringify(walkedGoals)}`)
      assert.strictEqual(stepped.some(s => s.x === 1560 && s.z === 1784), false, 'must rotate away from unsupported gravel over open air drop')
      assert.ok(stairMineBot._stripMineMemory?.blockedHeadings?.size >= 1, 'blocked gravel-drop heading should be recorded in spatial memory')

      // 4. smelt.js: blast_furnace/smoker preference & shared player furnace protection
      assert.strictEqual(smeltMod.preferredSmelterKind('raw_iron'), 'blast_furnace')
      assert.strictEqual(smeltMod.preferredSmelterKind('beef'), 'smoker')
      assert.strictEqual(smeltMod.preferredSmelterKind('cobblestone'), 'furnace')
      assert.strictEqual(smeltMod.itemMsForBlock('blast_furnace'), 5000)
      assert.strictEqual(smeltMod.itemMsForBlock('smoker'), 5000)
      assert.strictEqual(smeltMod.itemMsForBlock('furnace'), 10000)

      let tookForeign = false
      const furnacePos = new Vec3(2, 64, 0)
      const sharedFurnaceBot = {
        entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 },
        registry: {
          blocksByName: { furnace: { id: 61 }, lit_furnace: { id: 62 }, blast_furnace: { id: 451 } },
          itemsByName: { raw_iron: { id: 18 }, coal: { id: 263 }, iron_ingot: { id: 265 } }
        },
        findBlocks: ({ matching }) => (Array.isArray(matching) && matching.includes(61) ? [furnacePos] : []),
        blockAt: (p) => (p.floored().equals(furnacePos) ? { name: 'furnace', position: furnacePos } : { name: 'air' }),
        inventory: {
          slots: new Array(46).fill(null),
          items: () => [{ type: 18, name: 'raw_iron', count: 4 }, { type: 263, name: 'coal', count: 4 }]
        },
        openFurnace: async () => ({
          inputItem: () => ({ name: 'raw_gold', count: 16 }),
          outputItem: () => ({ name: 'gold_ingot', count: 8 }),
          fuelItem: () => ({ name: 'coal', count: 8 }),
          takeInput: async () => { tookForeign = true },
          takeOutput: async () => { tookForeign = true },
          takeFuel: async () => { tookForeign = true },
          putInput: async () => {},
          putFuel: async () => {},
          close: () => {}
        })
      }
      await assert.rejects(
        () => smeltMod.smeltItem(sharedFurnaceBot, { item: 'iron_ingot', count: 4, furnaces: 1 }),
        /foreign items/i
      )
      assert.strictEqual(tookForeign, false, 'smeltItem must never steal or empty foreign items from a shared player furnace')

      // When a second empty nearby furnace exists beside the busy foreign furnace, smeltItem leaves the foreign furnace
      // untouched AND automatically falls back to the second empty furnace!
      const secondFurnacePos = new Vec3(3, 64, 0)
      let secondLoaded = 0
      let smeltInv = [{ type: 18, name: 'raw_iron', count: 2 }, { type: 263, name: 'coal', count: 2 }]
      let smeltedReady = false
      const twoFurnaceBot = {
        ...sharedFurnaceBot,
        entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 },
        findBlocks: ({ matching }) => (Array.isArray(matching) && (matching.includes(61) || matching.includes(451)) ? [furnacePos, secondFurnacePos] : []),
        blockAt: (p) => {
          const f = p.floored()
          if (f.equals(furnacePos) || f.equals(secondFurnacePos)) return { name: 'blast_furnace', position: f }
          return { name: 'air' }
        },
        inventory: {
          slots: new Array(46).fill(null),
          items: () => smeltInv
        },
        openFurnace: async (blk) => {
          if (blk.position.equals(furnacePos)) {
            return {
              inputItem: () => ({ name: 'raw_gold', count: 16 }),
              outputItem: () => ({ name: 'gold_ingot', count: 8 }),
              fuelItem: () => ({ name: 'coal', count: 8 }),
              takeInput: async () => { tookForeign = true },
              takeOutput: async () => { tookForeign = true },
              takeFuel: async () => { tookForeign = true },
              close: () => {}
            }
          }
          return {
            inputItem: () => null,
            outputItem: () => (smeltedReady ? { name: 'iron_ingot', count: 2 } : null),
            fuelItem: () => ({ name: 'coal', count: 1 }),
            putInput: async (_id, _m, c) => {
              secondLoaded += c
              smeltInv = [{ type: 263, name: 'coal', count: 1 }]
              smeltedReady = true
            },
            putFuel: async () => {},
            takeOutput: async () => {
              smeltInv.push({ type: 265, name: 'iron_ingot', count: 2 })
              smeltedReady = false
            },
            close: () => {}
          }
        }
      }
      const okSmelt = await smeltMod.smeltItem(twoFurnaceBot, { item: 'iron_ingot', count: 2, furnaces: 1, keepFurnace: true })
      assert.strictEqual(tookForeign, false, 'first busy furnace must remain untouched')
      assert.strictEqual(secondLoaded, 2, 'must fall back to second empty nearby smelter')
      assert.strictEqual(okSmelt.smelted.iron_ingot, 2)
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
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('adds Voyager state deltas, low-durability/order context, bounded async memory, clean LLM fallbacks, and strict tool validation (Phase 4 v1.6.0)', async () => {
    const { Vec3 } = require('vec3')
    const { buildWorldState, buildCompactStateDelta, findLowDurabilityTools } = require('../src/state')
    const { GEMINI_FALLBACK_MODELS } = require('../src/llm')
    const { executeTool, normalizeItemAlias } = require('../src/tool_executor')

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realm-ai-p4-'))
    const memPath = path.join(tmpDir, 'mem.json')
    try {
      // 1. State richness: activeOrder, standingEscort, holdPosition, lowDurabilityTools (<20% only)
      const slots = new Array(46).fill(null)
      slots[6] = { name: 'iron_chestplate', slot: 6, type: 307, maxDurability: 240, durabilityUsed: 216 } // 10% left
      const stateBot = {
        username: 'NavyBench6484',
        game: { dimension: 'overworld' },
        time: { timeOfDay: 1000 },
        health: 18.5,
        food: 16,
        heldItem: { name: 'iron_pickaxe' },
        entity: { position: new Vec3(10.2, 64, 20.8) },
        entities: {},
        registry: { blocksByName: {}, items: {} },
        blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
        inventory: {
          slots,
          items: () => [
            { name: 'iron_pickaxe', slot: 36, type: 257, count: 1, maxDurability: 250, durabilityUsed: 225 }, // 10% left
            { name: 'diamond_sword', slot: 37, type: 276, count: 1, maxDurability: 1561, durabilityUsed: 100 } // 94% left
          ]
        }
      }
      const lowDur = findLowDurabilityTools(stateBot)
      assert.strictEqual(lowDur.length, 2)
      assert.ok(lowDur.some(t => t.name === 'iron_pickaxe' && t.remainingPct === 10))
      assert.ok(lowDur.some(t => t.name === 'iron_chestplate' && t.remainingPct === 10))

      const ws = buildWorldState({ bot: stateBot }, {
        mode: 'command',
        activeTask: 'mining iron',
        activeOrder: { item: 'raw_iron', targetCount: 64, totalDeposited: 16, targetY: 16 },
        standingEscort: { name: 'follow_player', args: { username: 'vinifishy' }, sender: 'vinifishy' },
        holdPosition: true
      })
      assert.deepStrictEqual(ws.activeOrder, { item: 'raw_iron', targetCount: 64, deposited: 16, targetY: 16 })
      assert.strictEqual(ws.standingEscort, 'follow_player:vinifishy')
      assert.strictEqual(ws.holdPosition, true)
      assert.strictEqual(ws.lowDurabilityTools.length, 2)

      const delta = buildCompactStateDelta({ bot: stateBot }, { activeOrder: { item: 'raw_iron', targetCount: 64, totalDeposited: 16 } })
      assert.deepStrictEqual(delta.pos, { x: 10, y: 64, z: 21 })
      assert.strictEqual(delta.hp, 18.5)
      assert.strictEqual(delta.heldItem, 'iron_pickaxe')
      assert.strictEqual(delta.activeOrder.deposited, 16)

      // 2. Multi-step brain executeCommand attaches _stateAfter to non-say tool results on steps 2..5
      const mem = new MemoryStore(memPath)
      let llmTurn = 0
      let observedToolResult = null
      const cmdBot = new EventEmitter()
      Object.assign(cmdBot, stateBot)
      cmdBot.chat = () => {}
      const cmdBrain = new RealmBrain({
        agent: { bot: cmdBot, _memory: mem, run: async () => ({ ok: true }) },
        llm: {
          configured: true,
          complete: async ({ messages }) => {
            llmTurn++
            if (llmTurn === 1) {
              return { text: '', calls: [{ id: 'c1', name: 'remember', args: { kind: 'note', key: 'step_test', value: 'ok' } }] }
            }
            const toolMsg = messages.find(m => m.role === 'tool_result')
            observedToolResult = toolMsg?.results?.[0]?.output || null
            return { text: 'Done.', calls: [] }
          }
        },
        memory: mem,
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: 'navy', owners: [] },
        log: () => {}
      })
      const origExec = cmdBrain.executeTool.bind(cmdBrain)
      cmdBrain.executeTool = async (n, a, c) => {
        const res = await origExec(n, a, c)
        cmdBot.entity.position = new Vec3(42, 70, -15)
        cmdBot.health = 14
        return res
      }
      await cmdBrain.executeCommand('vinifishy', 'remember step_test')
      assert.deepStrictEqual(observedToolResult?._stateAfter?.pos, { x: 42, y: 70, z: -15 })
      assert.strictEqual(observedToolResult?._stateAfter?.hp, 14)

      // 3. MemoryStore LRU caps on notes & spawner_* notes, stale playerLocations pruning, and async saveAsync()
      mem.setNote('home_bed', 'Bed at 1701 79 1769')
      for (let i = 0; i < 18; i++) mem.setNote(`spawner_${i}`, `zombie spawner #${i}`)
      for (let i = 0; i < 45; i++) mem.setNote(`note_${i}`, `memo ${i}`)
      const snapNotes = mem.snapshot().notes
      const spawnerCount = Object.keys(snapNotes).filter(k => k.startsWith('spawner_')).length
      assert.ok(spawnerCount <= 12, `expected <= 12 spawner notes, got ${spawnerCount}`)
      assert.ok(Object.keys(snapNotes).length <= 40, `expected <= 40 total notes, got ${Object.keys(snapNotes).length}`)
      assert.strictEqual(snapNotes.home_bed, 'Bed at 1701 79 1769', 'pinned home_bed note must never be evicted')
      assert.strictEqual(snapNotes.note_44, 'memo 44', 'newest note must be retained')

      // Stale + overflow playerLocations pruning
      const oldTs = Date.now() - 20 * 24 * 60 * 60 * 1000
      mem.data.playerLocations = {}
      for (let i = 0; i < 10; i++) {
        mem.data.playerLocations[`stale_${i}`] = { x: i, y: 64, z: 0, dimension: 'overworld', source: 'locator', updatedAt: oldTs }
      }
      for (let i = 0; i < 36; i++) {
        mem.setPlayerLocation(`fresh_${i}`, { x: i, y: 64, z: i, source: 'locator' })
      }
      const allLocs = mem.getAllPlayerLocations()
      assert.ok(Object.keys(allLocs).length <= 32, `expected <= 32 playerLocations, got ${Object.keys(allLocs).length}`)
      assert.strictEqual(allLocs.stale_0, undefined, 'stale >14d player locations must be pruned')

      // Async atomic save persists cleanly without leaving temp files
      mem.data.notes.async_marker = 'persisted_async'
      await mem.saveAsync()
      const reloaded = new MemoryStore(memPath)
      assert.strictEqual(reloaded.snapshot().notes.async_marker, 'persisted_async')
      const leftovers = fs.readdirSync(tmpDir).filter(f => f.includes('.tmp'))
      assert.strictEqual(leftovers.length, 0, `expected no leftover tmp files, got ${leftovers}`)

      // 4. LLM fallback list has no speculative non-existent gemini-3.8/3.7/3.6 IDs
      assert.ok(Array.isArray(GEMINI_FALLBACK_MODELS) && GEMINI_FALLBACK_MODELS.length >= 2)
      for (const id of ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash']) {
        assert.strictEqual(GEMINI_FALLBACK_MODELS.includes(id), false, `fallback list must not contain speculative ${id}`)
      }

      // 5. Strict tool arg validation + context-aware item alias normalization
      assert.strictEqual(normalizeItemAlias('minecraft:iron', 'mine_blocks'), 'raw_iron')
      assert.strictEqual(normalizeItemAlias('iron_ore', 'mine_blocks'), 'raw_iron')
      assert.strictEqual(normalizeItemAlias('iron', 'smelt_item'), 'iron_ingot')
      assert.strictEqual(normalizeItemAlias('steak', 'smelt_item'), 'cooked_beef')
      assert.strictEqual(normalizeItemAlias('cobble', 'obtain_item'), 'cobblestone')
      assert.strictEqual(normalizeItemAlias('logs', 'gather_blocks'), 'log')

      const badPos = await executeTool(cmdBrain, 'go_to_position', {})
      assert.strictEqual(badPos.ok, false)
      assert.match(badPos.error, /finite numeric x and z/i)
      const nanPos = await executeTool(cmdBrain, 'go_to_position', { x: 'nope', z: 12 })
      assert.strictEqual(nanPos.ok, false)
      assert.strictEqual((await executeTool(cmdBrain, 'obtain_item', {})).ok, false)
      assert.strictEqual((await executeTool(cmdBrain, 'mine_blocks', {})).ok, false)
      assert.strictEqual((await executeTool(cmdBrain, 'craft_item', {})).ok, false)
      assert.strictEqual((await executeTool(cmdBrain, 'smelt_item', {})).ok, false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
