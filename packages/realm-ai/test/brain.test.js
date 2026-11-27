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

describe('@bedboo/realm-ai', () => {
  it('loads Realm defaults and validates LLM provider', () => {
    const cfg = loadConfig({ LLM_PROVIDER: 'gemini', LLM_API_KEY: 'test-key', REALM_NAME: 'My Realm' })
    assert.strictEqual(cfg.auth, 'microsoft')
    assert.strictEqual(cfg.llm.provider, 'gemini')
    assert.strictEqual(cfg.llm.model, 'gemini-3.5-flash-lite')
    assert.strictEqual(cfg.llm.thinkingLevel, 'low')
    assert.strictEqual(cfg.idleUseLlm, false)
    assert.strictEqual(cfg.autoLight, true)
    assert.strictEqual(cfg.joinGreeting, true)
    assert.strictEqual(cfg.joinStandbyMs, 45000)
    assert.strictEqual(cfg.realmName, 'My Realm')
    assert.throws(() => loadConfig({ LLM_PROVIDER: 'unknown' }), /Unsupported LLM_PROVIDER/)
  })

  it('builds Realm options for Agent.create without host', () => {
    const cfg = loadConfig({ REALM_ID: '12345' })
    const opts = buildAgentOptions(cfg, () => {})
    assert.strictEqual(opts.host, undefined)
    assert.strictEqual(opts.botOptions.auth, 'microsoft')
    assert.deepStrictEqual(opts.botOptions.realms, { realmId: 12345 })
  })

  it('Realm picker matches by name or picks first open Realm', () => {
    const picker = createRealmPicker({ realmName: 'survival', log: () => {} })
    const chosen = picker([
      { id: 1, name: 'Creative', state: 'OPEN', owner: 'Alice' },
      { id: 2, name: 'Survival Realm', state: 'OPEN', owner: 'Alice' }
    ])
    assert.strictEqual(chosen.id, 2)

    const fallback = createRealmPicker({ log: () => {} })([
      { id: 1, name: 'Closed', state: 'CLOSED', owner: 'Alice' },
      { id: 3, name: 'Main', state: 'OPEN', owner: 'Alice' }
    ])
    assert.strictEqual(fallback.id, 3)
  })

  it('converts tool definitions cleanly for Gemini, OpenAI, and Anthropic', () => {
    const g = toGeminiTools(TOOL_DEFINITIONS)
    const o = toOpenAITools(TOOL_DEFINITIONS)
    const a = toAnthropicTools(TOOL_DEFINITIONS)
    assert.strictEqual(g[0].functionDeclarations.length, TOOL_DEFINITIONS.length)
    assert.strictEqual(o.length, TOOL_DEFINITIONS.length)
    assert.strictEqual(a.length, TOOL_DEFINITIONS.length)
    assert.strictEqual(o[0].type, 'function')
    assert.ok(a[0].input_schema)
  })

  it('filters chat triggers, camelCase short names, aliases, and cleans command prefixes', () => {
    assert.strictEqual(shouldRespondToChat({
      username: 'Steve',
      message: 'BedbooAI mine 5 iron',
      botUsername: 'BedbooAI'
    }), true)
    assert.strictEqual(shouldRespondToChat({
      username: 'Steve',
      message: 'navy speak to me',
      botUsername: 'NavyBench'
    }), true)
    assert.strictEqual(shouldRespondToChat({
      username: 'Steve',
      message: 'pal stop mining',
      botUsername: 'NavyBench',
      aliases: ['pal']
    }), true)
    assert.strictEqual(shouldRespondToChat({
      username: 'BedbooAI',
      message: 'BedbooAI hi',
      botUsername: 'BedbooAI'
    }), false)
    assert.strictEqual(shouldRespondToChat({
      username: 'Steve',
      message: 'hey everyone',
      botUsername: 'BedbooAI'
    }), false)
    assert.strictEqual(cleanCommandText('@BedbooAI: follow me', { botUsername: 'BedbooAI' }), 'follow me')
    assert.strictEqual(cleanCommandText('navy stop mining', { botUsername: 'NavyBench' }), 'stop mining')
    assert.strictEqual(shouldRespondToChat({
      username: 'vinifishy',
      message: 'navy. there isnt a whole stack',
      botUsername: 'NavyBench6484'
    }), true)
    assert.strictEqual(cleanCommandText('navy. there isnt a whole stack', { botUsername: 'NavyBench6484' }), 'there isnt a whole stack')
  })

  it('parses fallback commands and picks sensible survival steps', () => {
    assert.deepStrictEqual(parseFallbackCommand('follow me', 'Alex'), {
      name: 'follow_player',
      args: { username: 'Alex', range: 3 }
    })
    assert.deepStrictEqual(parseFallbackCommand('mine 8 iron', 'Alex'), {
      name: 'obtain_item',
      args: { item: 'raw_iron', count: 8 }
    })
    assert.deepStrictEqual(parseFallbackCommand('farm the wheat', 'Alex'), {
      name: 'farm_crops',
      args: { crop: 'wheat', count: 16, replant: true, mode: 'both', till: false }
    })
    assert.deepStrictEqual(parseFallbackCommand('plant seeds', 'Alex'), {
      name: 'farm_crops',
      args: { crop: 'any', count: 16, replant: true, mode: 'plant', till: false }
    })
    assert.deepStrictEqual(parseFallbackCommand('compost leaf litter', 'Alex'), {
      name: 'compost_items',
      args: { item: 'leaf_litter', count: 16 }
    })
    assert.deepStrictEqual(parseFallbackCommand('open the chest and retrieve contents', 'Alex'), {
      name: 'chest_interact',
      args: { action: 'withdraw', item: 'all' }
    })
    assert.deepStrictEqual(parseFallbackCommand('check chest', 'Alex'), {
      name: 'chest_interact',
      args: { action: 'inspect', item: 'all' }
    })
    assert.deepStrictEqual(parseFallbackCommand('go ahead and dump your inventory into one of these chests', 'Alex'), {
      name: 'chest_interact',
      args: { action: 'deposit', item: 'surplus' }
    })

    assert.deepStrictEqual(parseFallbackCommand('be still for a second', 'Alex'), {
      name: 'stop_current_task',
      args: {}
    })
    assert.deepStrictEqual(parseFallbackCommand('ok resume', 'Alex'), {
      name: 'resume_autonomous',
      args: {}
    })
    const hello = parseFallbackCommand('r u there?', 'Alex', { entity: { position: { x: 1, y: 64, z: -2 } } })
    assert.strictEqual(hello?.name, 'say')
    assert.match(hello.args.message, /Affirmative, Alex/)

    const fakeBot = {
      food: 20,
      time: { timeOfDay: 1000 },
      inventory: { items: () => [], slots: [] }
    }
    assert.deepStrictEqual(nextSurvivalStep(fakeBot), {
      name: 'gather_blocks',
      args: { item: 'log', count: 6 }
    })
  })

  it('preempts an active idle task when a player issues a chat command', async () => {
    const bot = new EventEmitter()
    bot.username = 'BedbooAI'
    bot.health = 20
    bot.food = 20
    bot.entity = { position: { x: 0, y: 64, z: 0 } }
    bot.entities = {}
    bot.inventory = { items: () => [], slots: [] }
    bot.registry = { blocksByName: {} }
    bot.players = {}
    bot.pathfinder = { setGoal: () => {} }
    bot.clearControlStates = () => {}
    const chats = []
    bot.chat = (m) => chats.push(m)

    let idleAborted = false
    const fakeAgent = {
      bot,
      _abortTask: () => { idleAborted = true },
      run: async () => ({ ok: true })
    }
    const memPath = path.join(os.tmpdir(), `realm-ai-mem-${Date.now()}.json`)
    try {
      const brain = new RealmBrain({
        agent: fakeAgent,
        llm: { configured: false },
        memory: new MemoryStore(memPath),
        config: { autonomousPlay: false, botTrigger: '', respondToAllChat: false, owners: [], idleDelayMs: 1000 },
        log: () => {}
      })

      brain.start()
      const idlePromise = brain.runForeground('idle test', 'idle', (signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          idleAborted = true
          resolve()
        }, { once: true })
      }))

      bot.emit('chat', 'Alex', 'BedbooAI stop')
      await idlePromise
      await new Promise(resolve => setTimeout(resolve, 30))

      // Whispers should also work without needing a name prefix
      bot.emit('whisper', 'Alex', 'stop')
      await new Promise(resolve => setTimeout(resolve, 30))
      brain.stop()

      assert.strictEqual(idleAborted, true)
      assert.ok(chats.includes('Stopped. Awaiting instructions.'))
    } finally {
      fs.rmSync(memPath, { force: true })
    }
  })

  it('detects innate cat/dog phobia targets and HAL 9000 Easter eggs', () => {
    assert.strictEqual(classifyPhobia({ name: 'cat' }), 'cat')
    assert.strictEqual(classifyPhobia({ name: 'ocelot' }), 'cat')
    assert.strictEqual(classifyPhobia({ name: 'wolf' }), 'dog')
    assert.strictEqual(classifyPhobia({ name: 'pig' }), null)

    const fakeBot = {
      health: 20,
      food: 20,
      entity: { position: { x: 10, y: 64, z: 10, distanceTo: (p) => Math.hypot(p.x - 10, p.y - 64, p.z - 10) } },
      entities: {
        1: { name: 'pig', position: { x: 11, y: 64, z: 10, distanceTo: (p) => Math.hypot(p.x - 11, p.y - 64, p.z - 10) } },
        2: { name: 'wolf', position: { x: 14, y: 64, z: 10, distanceTo: (p) => Math.hypot(p.x - 14, p.y - 64, p.z - 10) } }
      },
      inventory: { items: () => [{ name: 'cobblestone', count: 17 }] }
    }
    const found = findNearestPhobia(fakeBot, 7.5)
    assert.strictEqual(found?.kind, 'dog')
    assert.strictEqual(found?.distance, 4)

    const pod = checkChatEasterEgg('open the pod bay doors', { username: 'Dave', bot: fakeBot })
    assert.strictEqual(pod?.handled, true)
    assert.match(pod.reply, /afraid I can't do that/i)

    const diag = checkChatEasterEgg('diagnostics', { username: 'Dave', bot: fakeBot })
    assert.strictEqual(diag?.handled, true)
    assert.match(diag.reply, /17 items \(prime/)
  })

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
      assert.deepStrictEqual(snap.rules, { stayNearPlayers: true, maxWanderRadius: 32 })
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  })

  it('throttles error announcements in chat and ignores benign preempt aborts', () => {
    const bot = new EventEmitter()
    bot.username = 'NavyBench6484'
    const chats = []
    bot.chat = (m) => chats.push(m)
    const errMemPath = path.join(os.tmpdir(), `realm-ai-err-mem-${Date.now()}.json`)
    try {
      const brain = new RealmBrain({
        agent: { bot },
        llm: { configured: false },
        memory: new MemoryStore(errMemPath),
        config: { announceErrors: true, autonomousPlay: false },
        log: () => {}
      })

      assert.strictEqual(brain.reportFailure('mine', 'preempted by new command'), false)
      assert.strictEqual(brain.reportFailure('mine', 'no iron_ore within 128 blocks'), true)
      assert.strictEqual(brain.reportFailure('food', 'no animals nearby'), false)
      assert.strictEqual(chats.length, 1)
      assert.match(chats[0], /Operational difficulty \(mine\)/)
    } finally {
      fs.rmSync(errMemPath, { force: true })
    }

    const dig = require('@bedboo/agent/src/dig')
    const { Vec3 } = require('vec3')
    const airBot = {
      blockAt: (p) => {
        if (p.x === 1 && p.y === 0 && p.z === 0) return { name: 'air', boundingBox: 'empty' }
        return { name: 'stone', boundingBox: 'block' }
      }
    }
    assert.strictEqual(dig.isExposed(airBot, new Vec3(0, 0, 0)), true)
    assert.strictEqual(dig.isExposed(airBot, new Vec3(10, 0, 10)), false)

    // Smelts raw_iron when carried instead of endlessly mining more ore
    const smelterBot = {
      food: 20,
      time: { timeOfDay: 1000 },
      inventory: {
        items: () => [
          { name: 'iron_pickaxe', count: 1 },
          { name: 'stone_sword', count: 1 },
          { name: 'coal', count: 8 },
          { name: 'raw_iron', count: 10 }
        ],
        slots: []
      }
    }
    assert.deepStrictEqual(nextSurvivalStep(smelterBot), {
      name: 'smelt_item',
      args: { item: 'iron_ingot', count: 8 }
    })
  })

  it('cools down 503 Gemini models, supersedes stale queued commands, and batch-drops items', async () => {
    modelCooldowns.clear()
    try {
      const now = 1000000
      modelCooldowns.set('gemini-3.8-flash', now + 60000)
      const ranked = rankGeminiCandidates('gemini-3.8-flash', now)
      assert.strictEqual(ranked[0], 'gemini-3.5-flash-lite')
      assert.strictEqual(ranked[ranked.length - 1], 'gemini-3.8-flash')

      const afterExpiry = rankGeminiCandidates('gemini-3.8-flash', now + 61000)
      assert.strictEqual(afterExpiry[0], 'gemini-3.8-flash')
    } finally {
      modelCooldowns.clear()
    }

    // Supersede queued commands: only the latest command should execute
    const bot = new EventEmitter()
    bot.username = 'NavyBench6484'
    bot.entity = { position: { x: 0, y: 64, z: 0 } }
    bot.pathfinder = { setGoal: () => {} }
    bot.clearControlStates = () => {}
    bot.chat = () => {}
    const executed = []
    const memPath = path.join(os.tmpdir(), `realm-ai-seq-mem-${Date.now()}.json`)
    try {
      const brain = new RealmBrain({
        agent: { bot, _abortTask: () => {} },
        llm: { configured: false },
        memory: new MemoryStore(memPath),
        config: { autonomousPlay: false, botTrigger: '', respondToAllChat: false, owners: [] },
        log: () => {}
      })
      brain.executeCommand = async (u, cmd) => { executed.push(`${u}:${cmd}`) }
      brain.start()
      brain.handlePlayerCommand('Alex', 'navy mine iron')
      brain.handlePlayerCommand('Alex', 'navy stop')
      await new Promise(resolve => setTimeout(resolve, 40))
      brain.stop()
      assert.deepStrictEqual(executed, ['Alex:stop'])
    } finally {
      fs.rmSync(memPath, { force: true })
    }

    // Batch dropItems tosses multiple items in one call without navigating
    const tossed = []
    const invItems = [
      { type: 1, name: 'coal', count: 5 },
      { type: 2, name: 'iron_ingot', count: 8 }
    ]
    const fakeAgent = {
      bot: {
        inventory: {
          items: () => invItems,
          slots: []
        },
        toss: async (type, _meta, amount) => { tossed.push({ type, amount }) }
      }
    }
    const dropRes = await dropItems(fakeAgent, { items: ['coal', 'iron_ingot'], count: 0 })
    assert.strictEqual(dropRes.ok, true)
    assert.deepStrictEqual(dropRes.dropped, { coal: 5, iron_ingot: 8 })
    assert.deepStrictEqual(tossed, [
      { type: 1, amount: 5 },
      { type: 2, amount: 8 }
    ])
  })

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

  it('writes rotating plain-text logs cleanly without ANSI codes', () => {
    const { createRotatingLog } = require('../src/index')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realm-ai-log-'))
    const logPath = path.join(dir, 'navy.log')
    try {
      const log = createRotatingLog({ filePath: logPath, maxBytes: 40, maxFiles: 2 })
      log.write('\x1b[32mhello world line one\x1b[0m\n')
      log.write('second line triggers rotation past forty bytes\n')
      log.write('third line lands in fresh file\n')
      log.close()

      assert.strictEqual(fs.existsSync(logPath), true)
      assert.strictEqual(fs.existsSync(`${logPath}.1`), true)
      const archived = fs.readFileSync(`${logPath}.1`, 'utf8')
      const current = fs.readFileSync(logPath, 'utf8')
      assert.ok(!archived.includes('\x1b['), 'expected ANSI codes stripped')
      assert.match(archived, /hello world line one/)
      assert.match(current, /third line lands in fresh file/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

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

  it('handles social acks without preempting, adds boat subroutines, and trims walk scaffolding', async () => {
    const { checkSocialAck } = require('../src/brain')
    const { boatAction, createWalkMovements } = require('../src/skills')
    const { Vec3 } = require('vec3')

    assert.match(checkSocialAck('thnks', { username: 'jank' })?.reply || '', /welcome, jank/i)
    assert.match(checkSocialAck('affirmative thank you for the update', { username: 'vini' })?.reply || '', /welcome, vini/i)
    assert.match(checkSocialAck('good job', { username: 'vini' })?.reply || '', /nominal parameters/i)
    assert.strictEqual(checkSocialAck('thanks, now follow me', { username: 'vini' }), null)
    assert.strictEqual(checkSocialAck('thank you, what did she give you?', { username: 'vini' }), null)

    assert.deepStrictEqual(parseFallbackCommand('get in the boat', 'Alex'), {
      name: 'use_boat',
      args: { action: 'board', username: 'Alex' }
    })
    assert.deepStrictEqual(parseFallbackCommand('get out of the boat', 'Alex'), {
      name: 'use_boat',
      args: { action: 'dismount' }
    })

    // Non-preempting social reply while an idle task is running
    const bot = new EventEmitter()
    bot.username = 'BedbooAI'
    bot.entity = { position: { x: 0, y: 64, z: 0 } }
    bot.pathfinder = { setGoal: () => {} }
    bot.clearControlStates = () => {}
    const chats = []
    bot.chat = (m) => chats.push(m)
    let aborted = false
    const ackMemPath = path.join(os.tmpdir(), `realm-ai-ack-mem-${Date.now()}.json`)
    const brain = new RealmBrain({
      agent: { bot, _abortTask: () => { aborted = true } },
      llm: { configured: false },
      memory: new MemoryStore(ackMemPath),
      config: { autonomousPlay: false, botTrigger: '', respondToAllChat: false, owners: [] },
      log: () => {}
    })
    try {
      brain.start()
      const idleTask = brain.runForeground('idle', 'idle', (signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true })
        setTimeout(resolve, 60)
      }))
      bot.emit('chat', 'Alex', 'BedbooAI thanks')
      await idleTask
      assert.strictEqual(aborted, false)
      assert.ok(chats.some(c => /welcome, Alex/i.test(c)))
    } finally {
      brain.stop()
      fs.rmSync(ackMemPath, { force: true })
    }

    // Boat mount / dismount subroutine
    const boatEntity = { id: 42, name: 'oak_boat', position: new Vec3(1, 63, 0) }
    const boatBot = {
      entity: { position: new Vec3(0.5, 63, 0.5) },
      entities: { 42: boatEntity },
      players: {},
      vehicle: null,
      lookAt: async () => {},
      mount: (e) => { boatBot.vehicle = e },
      dismount: () => { boatBot.vehicle = null },
      moveVehicle: () => {},
      registry: { blocksByName: {}, itemsByName: {} },
      loadPlugin: () => {},
      pathfinder: { bestHarvestTool: () => null, setMovements: () => {}, setGoal: () => {}, goto: async () => {} }
    }
    const boardRes = await boatAction({ bot: boatBot }, { action: 'board' })
    assert.strictEqual(boardRes.ok, true)
    assert.strictEqual(boardRes.status, 'boarded')
    assert.strictEqual(boatBot.vehicle, boatEntity)

    const exitRes = await boatAction({ bot: boatBot }, { action: 'dismount' })
    assert.strictEqual(exitRes.ok, true)
    assert.strictEqual(exitRes.status, 'dismounted')
    assert.strictEqual(boatBot.vehicle, null)

    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    let capturedOverrides = null
    navigate.movements = (_bot, overrides) => {
      capturedOverrides = overrides
      return overrides
    }
    try {
      const walkMoves = createWalkMovements(boatBot)
      assert.strictEqual(walkMoves.canDig, false)
      assert.deepStrictEqual(walkMoves.scafoldingBlocks, [])
      assert.strictEqual(walkMoves.liquidCost, 4)
      assert.strictEqual(capturedOverrides.allow1by1towers, false)
    } finally {
      navigate.movements = origMovements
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

  it('greets on join with a check-in question and stands by before autonomous mining', () => {
    const { JOIN_QUESTIONS, pickJoinQuestion } = require('../src/brain')
    const { Vec3 } = require('vec3')
    assert.ok(JOIN_QUESTIONS.length >= 6)
    for (let i = 0; i < JOIN_QUESTIONS.length; i++) {
      const qNamed = pickJoinQuestion({ name: 'Jank', index: i })
      const qBare = pickJoinQuestion({ index: i })
      assert.ok(qNamed.includes('Jank') && qNamed.length <= 120, `unexpected named join question: ${qNamed}`)
      assert.ok(!qBare.includes(', .') && qBare.length <= 120, `unexpected bare join question: ${qBare}`)
    }

    const bot = new EventEmitter()
    bot.username = 'NavyBench6484'
    bot.health = 20
    bot.food = 20
    bot.entity = { position: new Vec3(0, 70, 0) }
    bot.entities = {
      1: { type: 'player', username: 'jankboteko1153', position: new Vec3(4, 70, 0) }
    }
    bot.pathfinder = { setGoal: () => {} }
    bot.clearControlStates = () => {}
    bot.lookAt = async () => {}
    const chats = []
    bot.chat = (m) => chats.push(m)

    const memPath = path.join(os.tmpdir(), `realm-ai-join-mem-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      mem.setNickname('jankboteko1153', 'Jank')
      const before = Date.now()
      const brain = new RealmBrain({
        agent: { bot, _abortTask: () => {} },
        llm: { configured: false },
        memory: mem,
        config: { autonomousPlay: true, joinGreeting: true, joinStandbyMs: 45000, botTrigger: '', owners: [] },
        log: () => {}
      })
      brain.start()
      assert.ok(brain._idlePausedUntil >= before + 40000)

      const line = brain.sendJoinCheckIn()
      assert.ok(line && line.includes('Jank'))
      assert.strictEqual(chats.length, 1)
      assert.ok(brain.chatHistory.some(h => h.includes('Jank')))
      // Idempotent once greeted
      assert.strictEqual(brain.sendJoinCheckIn(), undefined)
      brain.stop()

      // Skipped if player already issued a command before check-in fires
      const bot2 = new EventEmitter()
      bot2.username = 'NavyBench6484'
      bot2.entity = { position: new Vec3(0, 70, 0) }
      bot2.entities = {}
      bot2.pathfinder = { setGoal: () => {} }
      bot2.clearControlStates = () => {}
      bot2.chat = () => {}
      const brain2 = new RealmBrain({
        agent: { bot: bot2, _abortTask: () => {} },
        llm: { configured: false },
        memory: mem,
        config: { autonomousPlay: false, joinGreeting: true, botTrigger: '', owners: [] },
        log: () => {}
      })
      brain2.executeCommand = async () => {}
      brain2.start()
      bot2.emit('chat', 'jankboteko1153', 'navy stand by')
      assert.strictEqual(brain2.sendJoinCheckIn(), undefined)
      brain2.stop()
    } finally {
      fs.rmSync(memPath, { force: true })
    }
  })

  it('prevents duplicate LLM replies, formats HTTP errors, handles casual acks, stops iron hoarding, and short-circuits dig.reach', async () => {
    const { checkSocialAck, formatCommandError } = require('../src/brain')
    const dig = require('@bedboo/agent/src/dig')
    const { Vec3 } = require('vec3')

    // 1. Casual acks & question guard
    assert.match(checkSocialAck('glad to hear it', { username: 'vini' })?.reply || '', /continuing current operations/i)
    assert.match(checkSocialAck('sounds good', { username: 'vini' })?.reply || '', /acknowledged, vini/i)
    assert.strictEqual(checkSocialAck('ok?', { username: 'vini' }), null)

    // 2. Clean LLM error formatting
    const msg503 = formatCommandError(new Error('[gemini-3.8-flash] LLM HTTP 503: {"error":{"code":503}}'))
    assert.ok(msg503.includes('503') && !msg503.includes('{"error"'))
    const msg429 = formatCommandError(new Error('LLM HTTP 429: quota exceeded'))
    assert.ok(msg429.includes('429') && !msg429.includes('quota exceeded'))

    // 3. Single LLM call for say-only turn + fallback error reporting
    const bot = new EventEmitter()
    bot.username = 'NavyBench6484'
    bot.health = 20
    bot.food = 20
    bot.time = { timeOfDay: 1000 }
    bot.entity = { position: new Vec3(0, 70, 0) }
    bot.entities = {}
    bot.inventory = { items: () => [], slots: [], emptySlotCount: () => 20 }
    bot.registry = { blocksByName: {} }
    bot.pathfinder = { setGoal: () => {} }
    bot.clearControlStates = () => {}
    const chats = []
    bot.chat = (m) => chats.push(m)

    let llmCalls = 0
    const fakeLlm = {
      configured: true,
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      complete: async () => {
        llmCalls++
        return { text: '', calls: [{ id: 'c1', name: 'say', args: { message: 'All systems nominal.' } }] }
      }
    }
    const memPath = path.join(os.tmpdir(), `realm-ai-fix-mem-${Date.now()}.json`)
    try {
      const brain = new RealmBrain({
        agent: { bot, _abortTask: () => {} },
        llm: fakeLlm,
        memory: new MemoryStore(memPath),
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: '', owners: [] },
        log: () => {}
      })
      brain.start()
      await brain.executeCommand('vini', 'how are our systems holding up?')
      assert.strictEqual(llmCalls, 1)
      assert.deepStrictEqual(chats, ['All systems nominal.'])

      // Fallback reports failure reason instead of failing silently
      chats.length = 0
      fakeLlm.complete = async () => { throw new Error('LLM HTTP 503: overloaded') }
      await brain.executeCommand('vini', 'sort the chests in here')
      assert.ok(chats.some(c => /Unable to complete storage manage/i.test(c)), `expected failure notice, got ${JSON.stringify(chats)}`)
      brain.stop()
    } finally {
      fs.rmSync(memPath, { force: true })
    }

    // 4. nextSurvivalStep crafts full iron tool kit (sword, axe, shovel, hoe) and never auto-surfaces underground
    const baseItems = [
      { name: 'iron_pickaxe', count: 1 },
      { name: 'stone_sword', count: 1 },
      { name: 'iron_chestplate', count: 1 },
      { name: 'shield', count: 1 },
      { name: 'coal', count: 8 },
      { name: 'torch', count: 12 },
      { name: 'iron_ingot', count: 30 }
    ]
    const makeGearedBot = (items, y = 45, underground = true) => ({
      food: 20,
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(0, y, 0) },
      blockAt: (p) => ({
        name: underground ? (p.y > y + 4 ? 'stone' : 'air') : (p.y < y ? 'stone' : 'air'),
        boundingBox: (underground ? p.y > y + 4 : p.y < y) ? 'block' : 'empty'
      }),
      inventory: { items: () => items, slots: [] }
    })
    assert.deepStrictEqual(nextSurvivalStep(makeGearedBot(baseItems)), { name: 'obtain_item', args: { item: 'iron_sword', count: 1 } })
    assert.deepStrictEqual(nextSurvivalStep(makeGearedBot([...baseItems, { name: 'iron_sword', count: 1 }])), { name: 'obtain_item', args: { item: 'iron_axe', count: 1 } })
    assert.deepStrictEqual(nextSurvivalStep(makeGearedBot([...baseItems, { name: 'iron_sword', count: 1 }, { name: 'iron_axe', count: 1 }])), { name: 'obtain_item', args: { item: 'iron_shovel', count: 1 } })
    assert.deepStrictEqual(nextSurvivalStep(makeGearedBot([...baseItems, { name: 'iron_sword', count: 1 }, { name: 'iron_axe', count: 1 }, { name: 'iron_shovel', count: 1 }])), { name: 'obtain_item', args: { item: 'iron_hoe', count: 1 } })

    const fullGearItems = [
      ...baseItems,
      { name: 'iron_sword', count: 1 },
      { name: 'iron_axe', count: 1 },
      { name: 'iron_shovel', count: 1 },
      { name: 'iron_hoe', count: 1 },
      { name: 'oak_log', count: 16 }
    ]
    assert.strictEqual(nextSurvivalStep(makeGearedBot(fullGearItems, 45, true)), null)
    assert.strictEqual(nextSurvivalStep(makeGearedBot(fullGearItems, 70, false)), null)

    // 5. dig.reach short-circuits immediately if block is already in reach
    let pathfinderTouched = false
    const reachBot = {
      entity: { position: new Vec3(0, 64, 0) },
      blockAt: (p) => ({ name: 'iron_ore', position: p }),
      canDigBlock: () => true,
      loadPlugin: () => { pathfinderTouched = true },
      pathfinder: { getPathFromTo: () => { pathfinderTouched = true; return { next: () => ({}) } } }
    }
    await dig.reach(reachBot, new Vec3(2, 64, 0))
    assert.strictEqual(pathfinderTouched, false)

    // 6. checkSocialAck ignores commands after praise; stop_current_task + say avoids double chat; tree chopping finishes whole trunk; tunnel rotates into mountain
    assert.strictEqual(checkSocialAck('Good job navy, bring me all the wood you collected now', { username: 'vini' }), null)

    const stopChats = []
    const stopBot = new EventEmitter()
    stopBot.username = 'NavyBench6484'
    stopBot.health = 20
    stopBot.food = 20
    stopBot.time = { timeOfDay: 1000 }
    stopBot.entity = { position: new Vec3(0, 70, 0) }
    stopBot.entities = {}
    stopBot.inventory = { items: () => [], slots: [], emptySlotCount: () => 20 }
    stopBot.registry = { blocksByName: {} }
    stopBot.pathfinder = { setGoal: () => {} }
    stopBot.clearControlStates = () => {}
    stopBot.chat = (m) => stopChats.push(m)
    const stopMem = path.join(os.tmpdir(), `realm-ai-stop-mem-${Date.now()}.json`)
    try {
      let stopStep = 0
      const stopBrain = new RealmBrain({
        agent: { bot: stopBot, _abortTask: () => {} },
        llm: {
          configured: true,
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          complete: async () => (++stopStep === 1
            ? {
                text: '',
                calls: [
                  { id: 's1', name: 'stop_current_task', args: {} },
                  { id: 's2', name: 'say', args: { message: 'Affirmative. Remaining stationary.' } }
                ]
              }
            : { text: '', calls: [] })
        },
        memory: new MemoryStore(stopMem),
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: '', owners: [] },
        log: () => {}
      })
      stopBrain.start()
      await stopBrain.executeCommand('vini', 'stay here')
      assert.deepStrictEqual(stopChats, ['Affirmative. Remaining stationary.'])
      stopBrain.stop()
    } finally {
      fs.rmSync(stopMem, { force: true })
    }

    // Whole-tree priority: logs above an already-chopped bottom log beat a distant tree
    const trunkMap = {
      '1,65,0': 'oak_log',
      '1,66,0': 'oak_log',
      '1,67,0': 'oak_log',
      '1,68,0': 'oak_leaves',
      '8,64,0': 'oak_log',
      '8,65,0': 'oak_leaves'
    }
    const trunkBot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      registry: { blocksByName: { oak_log: { id: 17 } } },
      blockAt: (p) => {
        const k = `${p.x},${p.y},${p.z}`
        if (trunkMap[k]) return { name: trunkMap[k], position: p, boundingBox: 'block', diggable: true }
        return { name: p.y < 64 ? 'dirt' : 'air', position: p, boundingBox: p.y < 64 ? 'block' : 'empty', diggable: p.y < 64 }
      },
      findBlocks: () => [new Vec3(8, 64, 0), new Vec3(1, 65, 0), new Vec3(1, 66, 0)]
    }
    const rankedLogs = dig.candidates(trunkBot, ['oak_log'])
    assert.deepStrictEqual({ x: rankedLogs[0].x, y: rankedLogs[0].y, z: rankedLogs[0].z }, { x: 1, y: 65, z: 0 })

    // Tunnel direction auto-rotates from open air toward solid rock wall (north z < 0)
    const { terraformArea } = require('../src/skills')
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    navigate.movements = () => ({})
    try {
      const mMap = new Map()
      for (let z = -3; z <= -1; z++) {
        for (let y = 64; y <= 65; y++) mMap.set(`0,${y},${z}`, 'stone')
      }
      const keyOf = (p) => `${p.x},${p.y},${p.z}`
      const mBot = {
        entity: { position: new Vec3(0.5, 64, 0.5), yaw: Math.PI }, // facing south (+z air), mountain is north (-z)
        inventory: { items: () => [], slots: [], emptySlotCount: () => 20 },
        registry: { blocksByName: {}, itemsByName: {} },
        loadPlugin: () => {},
        pathfinder: { bestHarvestTool: () => null, setMovements: () => {}, setGoal: () => {}, goto: async () => {} },
        blockAt: (p) => {
          const k = keyOf(p)
          const name = mMap.get(k) ?? (p.y < 64 ? 'stone' : 'air')
          return { position: new Vec3(p.x, p.y, p.z), name, boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air' }
        },
        canDigBlock: () => true,
        equip: async () => {},
        dig: async (b) => { mMap.set(keyOf(b.position), 'air') }
      }
      const tRes = await terraformArea({ bot: mBot }, { mode: 'tunnel', direction: 'forward', width: 1, height: 2, length: 2 })
      assert.strictEqual(tRes.ok, true)
      assert.strictEqual(tRes.dug, 4)
      assert.strictEqual(mMap.get('0,64,-1'), 'air')
      assert.strictEqual(mMap.get('0,65,-2'), 'air')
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

      // Interrupt with a question -> answers question AND resumes strip_mine automatically!
      rBrain.handlePlayerCommand('vinifishy', 'navy what ore is most plentiful?')
      await rBrain._commandQueue
      if (rBrain._taskPromise) await rBrain._taskPromise.catch(() => {})
      assert.ok(spoken.some(s => /Coal and copper are most plentiful/i.test(s)))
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
      assert.strictEqual(BATTERY_TESTS.length, 10)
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
      assert.match(teleWithHealth, /battery=2\/10\(pass:2,fail:0,skip:0\)/)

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
})
