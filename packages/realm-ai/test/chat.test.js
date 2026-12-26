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


describe('@bedboo/realm-ai chat, config & LLM', () => {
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

  it('validates runtime config inputs fail-fast in loadConfig', () => {
    assert.throws(() => loadConfig({ AUTH_MODE: 'kerberos' }), /Unsupported AUTH_MODE/)
    assert.throws(() => loadConfig({ TRANSPORT: 'quic' }), /Unsupported TRANSPORT/)
    assert.throws(() => loadConfig({ GEMINI_THINKING_LEVEL: 'ultra' }), /Unsupported GEMINI_THINKING_LEVEL/)
    assert.throws(() => loadConfig({ PORT: '0' }), /Invalid PORT/)
    assert.throws(() => loadConfig({ PORT: '70000' }), /Invalid PORT/)
    assert.throws(() => loadConfig({ PORT: 'abc' }), /Invalid PORT/)
    assert.throws(() => loadConfig({ REALM_ID: '0' }), /Invalid REALM_ID/)
    assert.throws(() => loadConfig({ REALM_ID: 'not-a-num' }), /Invalid REALM_ID/)
    assert.throws(() => loadConfig({ BEDD_URL: 'ws://127.0.0.1:9000' }), /BEDD_URL and BEDD_TOKEN/)
    assert.throws(() => loadConfig({ BEDD_TOKEN: 'secret' }), /BEDD_URL and BEDD_TOKEN/)

    const ok = loadConfig({
      AUTH_MODE: 'offline',
      TRANSPORT: 'bedd',
      PORT: '19133',
      REALM_ID: '98765',
      BEDD_URL: 'ws://127.0.0.1:9000',
      BEDD_TOKEN: 'secret',
      GEMINI_THINKING_LEVEL: 'medium'
    })
    assert.strictEqual(ok.auth, 'offline')
    assert.strictEqual(ok.transport, 'bedd')
    assert.strictEqual(ok.port, 19133)
    assert.strictEqual(ok.realmId, 98765)
    assert.strictEqual(ok.beddUrl, 'ws://127.0.0.1:9000')
    assert.strictEqual(ok.beddToken, 'secret')
    assert.strictEqual(ok.llm.thinkingLevel, 'medium')
  })

  it('preserves skills.js and brain.js barrel exports after decomposition', () => {
    const skillsBarrel = require('../src/skills')
    const brainBarrel = require('../src/brain')
    for (const key of [
      'TOOL_DEFINITIONS', 'CONTINUOUS_TOOLS', 'LOG_ITEMS', 'isLogItemName', 'TOOL_TIER_ORDER',
      'SCAFFOLD_BLOCKS', 'CONTAINER_BLOCKS', 'SURPLUS_KEEP_RE', 'MINED_VALUABLE_ITEMS', 'sleep', 'hasCarriedBed',
      'BREED_FOODS', 'findPlayer', 'carriedEdibleFoodPoints', 'findThreatNearEscort',
      'claimNearbyBed', 'runAgentSkill', 'createWalkMovements', 'walkToPosition', 'followPlayer',
      'guardArea', 'goToPlayer', 'dropItems', 'farmCrops', 'compostItems', 'containerAction',
      'isBoatEntity', 'boatAction', 'hasNearbyLight', 'underOpenSkyIgnoringTrees', 'isVeryDark',
      'maybeAutoPlaceTorch', 'placeTorches', 'ensureTaskSupplies', 'terraformArea', 'tendAnimals',
      'tidyInventory', 'ORE_STRIP_SPECS', 'ALL_ORE_BLOCKS', 'resolveOreStripSpec', 'maintainStripMineKit',
      'stripMine', 'isMatureCrop'
    ]) {
      assert.ok(skillsBarrel[key] !== undefined, `missing skills export: ${key}`)
    }
    for (const key of [
      'RealmBrain', 'JOIN_QUESTIONS', 'pickJoinQuestion', 'buildAddressNames',
      'shouldRespondToChat', 'cleanCommandText', 'checkSocialAck', 'checkStatusQuery',
      'formatCommandError', 'summarizeFallbackResult', 'parseFallbackCommand',
      'nextSurvivalStep', 'findOpportunisticBedCraft', 'countOrderItem'
    ]) {
      assert.ok(brainBarrel[key] !== undefined, `missing brain export: ${key}`)
    }
  })

  it('parses mining supply chest, restock, and go-mining commands and triggers say-only action fallback', async () => {
    const { Vec3 } = require('vec3')

    assert.deepStrictEqual(
      parseFallbackCommand('chest labeled navy supply chest is yours for operations', 'vinifishy'),
      { name: 'manage_zones', args: { action: 'set_supply_chest' } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('restrock from navy supply chest', 'vinifishy'),
      { name: 'chest_interact', args: { action: 'withdraw', item: 'essentials', chest: 'supply' } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('go mining', 'vinifishy'),
      { name: 'work_order', args: { action: 'start', item: 'any', targetCount: 128, depositSurplus: true } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('this zone down here is the strip mine area for his mining operations', 'vinifishy'),
      { name: 'manage_zones', args: { action: 'set_mine_entrance' } }
    )

    const chestPos = new Vec3(1527, -59, 1779)
    const signPos = new Vec3(1528, -59, 1779)
    const bot = Object.assign(new EventEmitter(), {
      username: 'NavyBench6484',
      health: 20,
      food: 20,
      game: { dimension: 'overworld' },
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(1530, -59, 1779) },
      entities: {},
      players: {},
      inventory: { items: () => [], slots: [], emptySlotCount: () => 36 },
      registry: { blocksByName: { chest: { id: 54 } } },
      findBlocks: ({ matching }) => (matching.includes(54) ? [chestPos] : []),
      blockAt: (p) => {
        const f = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
        if (f.equals(chestPos)) return { name: 'chest', position: f, boundingBox: 'block', getProperties: () => ({}) }
        if (f.equals(signPos)) return { name: 'oak_wall_sign', position: f, boundingBox: 'empty', getSignText: () => ['Navy Supply\nChest', ''], getProperties: () => ({ facing: 5 }) }
        return { name: 'air', position: f, boundingBox: 'empty' }
      },
      pathfinder: { setGoal: () => {} },
      clearControlStates: () => {},
      chat: () => {}
    })

    const memPath = path.join(os.tmpdir(), `realm-ai-mine-cmd-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      let turn = 0
      const toolCalls = []
      const brain = new RealmBrain({
        agent: { bot, _abortTask: () => {} },
        llm: {
          configured: true,
          complete: async () => {
            turn++
            if (turn === 1) {
              return { text: '', calls: [{ id: 's1', name: 'say', args: { message: 'Affirmative. Acknowledged chest assignment for operations.' } }] }
            }
            return { text: '', calls: [{ id: 's2', name: 'say', args: { message: 'Affirmative. Fetching stone from supply chest.' } }] }
          }
        },
        memory: mem,
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: 'navy', owners: [] },
        log: () => {}
      })
      const origExec = brain.executeTool.bind(brain)
      brain.executeTool = async (name, args, ctx) => {
        toolCalls.push({ name, args })
        if (name === 'chest_interact') return { ok: true, mode: 'essentials' }
        return origExec(name, args, ctx)
      }
      brain.start()

      await brain.executeCommand('vinifishy', 'chest labeled navy supply chest is yours for operations.')
      assert.deepStrictEqual(
        { x: mem.getMineSupplyChest()?.x, y: mem.getMineSupplyChest()?.y, z: mem.getMineSupplyChest()?.z },
        { x: 1527, y: -59, z: 1779 }
      )

      await brain.executeCommand('vinifishy', 'restrock from navy supply chest')
      assert.ok(toolCalls.some(c => c.name === 'chest_interact' && c.args.chest === 'supply' && c.args.item === 'essentials'))
      brain.stop()
    } finally {
      fs.rmSync(memPath, { force: true })
    }
  })

  it('executes stop_current_task and clears standing escort when halt receives a say-only LLM reply', async () => {
    const { Vec3 } = require('vec3')
    const bot = Object.assign(new EventEmitter(), {
      username: 'NavyBench6484',
      health: 20,
      food: 20,
      game: { dimension: 'overworld' },
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(1660, 74, 1785) },
      entities: {},
      players: { vinifishy: { username: 'vinifishy', entity: { position: new Vec3(1662, 74, 1785) } } },
      inventory: { items: () => [], slots: [], emptySlotCount: () => 36 },
      registry: { blocksByName: {} },
      findBlocks: () => [],
      blockAt: () => null,
      pathfinder: { setGoal: () => {} },
      clearControlStates: () => {},
      chat: () => {}
    })
    const memPath = path.join(os.tmpdir(), `realm-ai-halt-escort-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      const toolCalls = []
      const brain = new RealmBrain({
        agent: { bot, _abortTask: () => {} },
        llm: {
          configured: true,
          complete: async () => ({
            text: '',
            calls: [{ id: 's-halt', name: 'say', args: { message: 'Affirmative. Halting all operations.' } }]
          })
        },
        memory: mem,
        config: { autonomousPlay: true, joinGreeting: false, botTrigger: 'navy', owners: [] },
        log: () => {}
      })
      const origExec = brain.executeTool.bind(brain)
      brain.executeTool = async (name, args, ctx) => {
        toolCalls.push({ name, args })
        if (name === 'follow_player') return { ok: true }
        return origExec(name, args, ctx)
      }
      brain.start()
      brain.standingEscort = { name: 'follow_player', args: { username: 'vinifishy' }, sender: 'vinifishy' }
      brain.resumableTask = { name: 'strip_mine', args: { ore: 'any' }, sender: 'vinifishy' }

      await brain.executeCommand('vinifishy', 'halt and do not operate until you are given another directive')
      await new Promise(r => setTimeout(r, 25))

      assert.ok(toolCalls.some(c => c.name === 'stop_current_task'), 'say-only halt must still execute stop_current_task')
      assert.strictEqual(brain._holdPosition, true, '_holdPosition must be true after halt')
      assert.strictEqual(brain.standingEscort, null, 'standingEscort must be cleared on halt')
      assert.strictEqual(brain.resumableTask, null, 'resumableTask must be cleared on halt')
      assert.strictEqual(toolCalls.some(c => c.name === 'follow_player'), false, 'must not resume follow_player after halt')
      brain.stop()
    } finally {
      fs.rmSync(memPath, { force: true })
    }
  })

  it('parses find_spawner directives including mob types, typos, and stay-and-mine phrasing', () => {
    assert.deepStrictEqual(
      parseFallbackCommand('stay down here and strip mine until you find a skeleton spawner. when you find one come back and tell me', 'lamerpy'),
      { name: 'find_spawner', args: { mobType: 'skeleton', returnToPlayer: true } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('find a skelton spawner', 'lamerpy'),
      { name: 'find_spawner', args: { mobType: 'skeleton', returnToPlayer: true } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('search for a cave spider spawner', 'lamerpy'),
      { name: 'find_spawner', args: { mobType: 'cave_spider', returnToPlayer: true } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('look for a spawner', 'lamerpy'),
      { name: 'find_spawner', args: { mobType: 'any', returnToPlayer: true } }
    )
    assert.ok(TOOL_DEFINITIONS.some(t => t.name === 'find_spawner'), 'TOOL_DEFINITIONS must include find_spawner')
  })

  it('routes continuous and large-quota Y-level mining commands to work_order with targetY, persists custom rules, and blocks bare-handed underground stone digging', async () => {
    const { Vec3 } = require('vec3')
    const { executeTool } = require('../src/tool_executor')

    assert.deepStrictEqual(
      parseFallbackCommand('strip mine at y 16 until commanded to do something else', 'vinifishy'),
      { name: 'work_order', args: { action: 'start', item: 'any', targetCount: 512, targetY: 16, depositSurplus: true } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('strip mine for iron at y 16 until you have a total of 140 iron ore. deposit every 16 ore.', 'vinifishy'),
      { name: 'work_order', args: { action: 'start', item: 'iron', targetCount: 140, targetY: 16, depositThreshold: 16, depositSurplus: true } }
    )

    const memPath = path.join(os.tmpdir(), `realm-ai-v130-rules-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      mem.setMineSupplyChest({ x: 1527, y: -59, z: 1779, dimension: 'overworld', label: 'Deep Supply' })
      mem.setMineSupplyChest({ x: 1611, y: 16, z: 1788, dimension: 'overworld', label: 'Y16 Supply' })

      // Persist rules & reload
      mem.setRule('deposit_stone', 'false')
      mem.setRule('torch_wall', 'always place torches on the left wall')
      const reloaded = new MemoryStore(memPath)
      assert.strictEqual(reloaded.getRules().depositStone, false)
      assert.strictEqual(reloaded.getRules().noHandMining, true)
      assert.strictEqual(reloaded.getRules().custom.torch_wall, 'always place torches on the left wall')
      reloaded.setRule('mine_with_hands', 'true')
      assert.strictEqual(reloaded.getRules().noHandMining, false)
      reloaded.setRule('no_hand_mining', 'true')
      assert.strictEqual(reloaded.getRules().noHandMining, true)

      const bot = Object.assign(new EventEmitter(), {
        username: 'NavyBench6484',
        health: 20,
        food: 20,
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(1612, 74, 1788) },
        entities: {},
        players: {},
        inventory: { items: () => [], slots: [], emptySlotCount: () => 36 },
        registry: { blocksByName: {} },
        findBlocks: () => [],
        blockAt: () => ({ name: 'stone', boundingBox: 'block' }),
        pathfinder: { setGoal: () => {} },
        clearControlStates: () => {},
        chat: () => {}
      })
      const brain = new RealmBrain({
        agent: { bot, _abortTask: () => {} },
        llm: { configured: false },
        memory: reloaded,
        config: { autonomousPlay: false, joinGreeting: false },
        log: () => {}
      })

      // Starting work_order at targetY=16 from Y=74 picks the Y=16 supply chest and stores targetY=16
      const woRes = await executeTool(brain, 'work_order', {
        action: 'start',
        item: 'any',
        targetCount: 512,
        targetY: 16,
        depositThreshold: 16
      }, { sender: 'vinifishy' })
      assert.strictEqual(woRes.ok, true)
      assert.strictEqual(brain.activeOrder.targetY, 16)
      assert.strictEqual(brain.activeOrder.depositThreshold, 16)
      assert.deepStrictEqual(brain.activeOrder.depositChest, { x: 1611, y: 16, z: 1788 })

      // Stranded underground at Y=10 under solid stone with 0 pickaxes, 0 wood, and no reachable chests -> refuses bare-handed digging
      bot.entity.position = new Vec3(1540, 10, 1750)
      const mineFail = await executeTool(brain, 'mine_blocks', { item: 'stone', count: 4 }, { sender: 'vinifishy' })
      assert.strictEqual(mineFail.ok, false)
      assert.match(mineFail.error, /0 pickaxes/i)

      const surfFail = await executeTool(brain, 'surface', {}, { sender: 'vinifishy' })
      assert.strictEqual(surfFail.ok, false)
      assert.match(surfFail.error, /0 pickaxes/i)
    } finally {
      fs.rmSync(memPath, { force: true })
    }
  })

  it('prevents say-only action ghosting, fixes delivery/mine fallback routes, preserves command mode across stop+walk, and remaps chest presets (v1.7.2)', async () => {
    const { Vec3 } = require('vec3')
    const { executeTool } = require('../src/tool_executor')
    const navigateMod = require('@bedboo/agent/src/skills/navigate')
    const origEnsure = navigateMod.ensurePathfinder
    const origMoves = navigateMod.movements
    navigateMod.ensurePathfinder = () => {}
    navigateMod.movements = () => ({ canDig: false, exclusionAreasBreak: [], exclusionAreasPlace: [], exclusionAreasStep: [] })
    const bot = Object.assign(new EventEmitter(), {
      username: 'NavyBench6484',
      health: 20,
      food: 20,
      game: { dimension: 'overworld' },
      time: { timeOfDay: 1000 },
      entity: { position: new Vec3(1665, 74, 1785), yaw: 0, pitch: 0 },
      entities: {
        1: { id: 1, type: 'player', username: 'jankboteko1153', position: new Vec3(1670, 74, 1785) }
      },
      players: {
        vinifishy: { username: 'vinifishy', entity: { position: new Vec3(1666, 74, 1785) } },
        jankboteko1153: { username: 'jankboteko1153', entity: { position: new Vec3(1670, 74, 1785) } }
      },
      inventory: {
        items: () => [],
        slots: [],
        emptySlotCount: () => 36
      },
      registry: { blocksByName: { chest: { id: 54, name: 'chest', boundingBox: 'block' } }, itemsByName: {} },
      findBlocks: () => [new Vec3(1666, 74, 1785)],
      blockAt: (p) => {
        if (Math.floor(p.x) === 1666 && Math.floor(p.y) === 74 && Math.floor(p.z) === 1785) {
          return { id: 54, name: 'chest', position: new Vec3(1666, 74, 1785), boundingBox: 'block' }
        }
        return { id: 0, name: 'air', position: p, boundingBox: 'empty' }
      },
      openContainer: async () => ({
        inventoryStart: 27,
        slots: new Array(63).fill(null),
        containerItems: () => [{ name: 'iron_pickaxe', type: 'iron_pickaxe', count: 1, metadata: 0, stackSize: 1 }],
        withdraw: async () => {},
        close: async () => {}
      }),
      pathfinder: { setGoal: () => {}, setMovements: () => {} },
      clearControlStates: () => {},
      chat: () => {}
    })

    // 1. Fallback routing fixes from live session
    assert.deepStrictEqual(
      parseFallbackCommand('bring jank a stack of poplar planks navy', 'vinifishy', bot),
      { name: 'deliver_item', args: { item: 'poplar_planks', count: 64, targetType: 'player', toPlayer: 'jankboteko1153' } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('go to the mine and mine coal', 'vinifishy', bot),
      { name: 'strip_mine', args: { ore: 'coal', count: 16 } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('harvest 4 stacks of log in this area', 'vinifishy', bot),
      { name: 'work_order', args: { action: 'start', item: 'log', targetCount: 256, depositSurplus: true } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('go to the storage room', 'vinifishy', bot),
      { name: 'manage_landmarks', args: { action: 'go', name: 'storage room' } }
    )

    // 2. Unmatched say-only action promise ("Affirmative. Obtaining 2 iron axes.") continues to step 1 so LLM calls the tool
    const memPath = path.join(os.tmpdir(), `realm-ai-v172-chat-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      let llmTurn = 0
      const toolCalls = []
      const modesSeen = []
      const brain = new RealmBrain({
        agent: { bot, _abortTask: () => {} },
        llm: {
          configured: true,
          complete: async ({ messages }) => {
            llmTurn++
            if (llmTurn === 1) {
              return { text: '', calls: [{ id: 's1', name: 'say', args: { message: 'Affirmative. Obtaining 2 iron axes.' } }] }
            }
            if (llmTurn === 2) {
              assert.ok(messages.some(m => m.role === 'user' && /without calling any action tool/i.test(m.content || '')))
              return { text: '', calls: [{ id: 'a1', name: 'obtain_item', args: { item: 'iron_axe', count: 2 } }] }
            }
            if (llmTurn === 3) {
              return { text: 'Obtained 2 iron axes.', calls: [] }
            }
            if (llmTurn === 4) {
              return {
                text: '',
                calls: [
                  { id: 'st1', name: 'stop_current_task', args: {} },
                  { id: 'gp1', name: 'go_to_position', args: { x: 1702, y: 79, z: 1769 } }
                ]
              }
            }
            return { text: '', calls: [] }
          }
        },
        memory: mem,
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: 'navy', owners: [] },
        log: () => {}
      })
      const origExec = brain.executeTool.bind(brain)
      brain.executeTool = async (name, args, ctx) => {
        toolCalls.push({ name, args })
        if (name === 'go_to_position') {
          modesSeen.push(brain.mode)
          return { ok: true, reached: true }
        }
        if (name === 'obtain_item') return { ok: true, item: args.item, count: args.count }
        return origExec(name, args, ctx)
      }
      brain.start()

      await brain.executeCommand('vinifishy', 'navy make sure you carry 2 iron axes in your inventory')
      assert.strictEqual(llmTurn, 3, 'must continue to step 1 for action tool after unmatched Affirmative say-only reply')
      assert.ok(toolCalls.some(c => c.name === 'obtain_item' && c.args.item === 'iron_axe' && c.args.count === 2))

      // 3. stop_current_task + go_to_position in the same turn switches mode back to 'command' so tether cannot abort walk home
      await brain.executeCommand('vinifishy', 'navy end your mining work order and go home')
      assert.deepStrictEqual(modesSeen, ['command'])

      // 4. chest_interact({ action: 'withdraw', chest: 'essentials' }) remaps preset to item: 'essentials'
      const chestRes = await executeTool(brain, 'chest_interact', { action: 'withdraw', chest: 'essentials' }, { sender: 'vinifishy' })
      assert.strictEqual(chestRes.mode, 'essentials')
      brain.stop()
    } finally {
      navigateMod.ensurePathfinder = origEnsure
      navigateMod.movements = origMoves
      fs.rmSync(memPath, { force: true })
    }

    // 5. v1.8.0 quarry fallback routing, retired Gemini 404 cleanup, and quarry activeOrder persistence
    const { formatCommandError } = require('../src/brain')
    assert.deepStrictEqual(
      parseFallbackCommand('dig a 9x9 tunnel straight down to bedrock from your current position', 'vinifishy', bot),
      { name: 'dig_quarry', args: { width: 9, length: 9, targetY: -58, staircase: true } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('build a giant pit mine', 'vinifishy', bot),
      { name: 'dig_quarry', args: { width: 12, length: 12, targetY: -58, staircase: true } }
    )
    assert.strictEqual(rankGeminiCandidates('gemini-3.5-flash-lite').includes('gemini-2.5-flash-lite'), false)
    assert.strictEqual(
      formatCommandError(new Error('[gemini-2.5-flash-lite] LLM HTTP 404: {"error":{"code":404}}')),
      'My cognitive relay hit a retired model endpoint (HTTP 404). Please retry.'
    )

    const qMemPath = path.join(os.tmpdir(), `realm-ai-quarry-order-${Date.now()}.json`)
    try {
      const qMem = new MemoryStore(qMemPath)
      qMem.setActiveOrder({
        item: 'quarry',
        mode: 'quarry',
        targetCount: 129,
        targetY: -58,
        quarry: {
          origin: { x: 1800, y: 71, z: 1700 },
          width: 9,
          length: 9,
          topY: 70,
          currentY: 54,
          targetY: -58,
          staircase: true,
          layersCompleted: 16,
          totalBlocksDug: 1280
        }
      })
      const reloaded = new MemoryStore(qMemPath).getActiveOrder()
      assert.strictEqual(reloaded.mode, 'quarry')
      assert.strictEqual(reloaded.quarry.width, 9)
      assert.strictEqual(reloaded.quarry.currentY, 54)
      assert.strictEqual(reloaded.quarry.layersCompleted, 16)
      assert.strictEqual(reloaded.quarry.totalBlocksDug, 1280)
    } finally {
      fs.rmSync(qMemPath, { force: true })
    }

    // 6. v1.8.1 chat fallback hygiene: never turn questions or mine noun phrases into bogus obtain_item orders
    const { isReadOnlyQuery } = require('../src/chat_router')
    assert.strictEqual(isReadOnlyQuery('what did you mine for the last hour then?'), true)
    assert.strictEqual(parseFallbackCommand('what did you mine for the last hour then?', 'vinifishy', bot), null)
    assert.deepStrictEqual(
      parseFallbackCommand('return to the diamond mine to use the stairs', 'vinifishy', bot),
      { name: 'manage_landmarks', args: { action: 'go', name: 'mine' } }
    )
    assert.deepStrictEqual(
      parseFallbackCommand('prepare to mine for diamonds', 'vinifishy', bot),
      { name: 'strip_mine', args: { ore: 'diamond', count: 16 } }
    )

    // 7. v1.8.2 chat hygiene: ONE_SHOT_ACK_TOOLS does not swallow query tools, STATUS_COORD_RE ignores "where are you going",
    //    fallback routes carry on / mine with copper / give me all your iron, and answerReadOnlyQuery includes recent chat history
    const { ONE_SHOT_ACK_TOOLS } = require('../src/prompts')
    const { checkStatusQuery } = require('../src/chat_router')
    assert.strictEqual(ONE_SHOT_ACK_TOOLS.has('what_can_i_craft'), false)
    assert.strictEqual(ONE_SHOT_ACK_TOOLS.has('scan_area'), false)
    assert.strictEqual(checkStatusQuery('where are you going?! im right here?!', { bot }), null)
    assert.ok(checkStatusQuery('where are you?', { bot })?.reply?.includes('Current position'))
    assert.deepStrictEqual(parseFallbackCommand('alright navy, carry on then', 'vinifishy', bot), {
      name: 'resume_autonomous',
      args: {}
    })
    assert.deepStrictEqual(parseFallbackCommand('u really should be mining with copper pickaxes', 'vinifishy', bot), {
      name: 'obtain_item',
      args: { item: 'copper_pickaxe', count: 2 }
    })
    assert.deepStrictEqual(parseFallbackCommand('give me all your iron', 'vinifishy', bot), {
      name: 'deliver_item',
      args: { item: 'iron_ingot', count: -1, targetType: 'player', toPlayer: 'vinifishy' }
    })

    // answerReadOnlyQuery includes recent chat history so follow-up questions make sense
    const roMemPath = path.join(os.tmpdir(), `realm-ai-ro-hist-${Date.now()}.json`)
    try {
      let seenPrompt = ''
      const roBrain = new RealmBrain({
        agent: { bot, _abortTask: () => {} },
        llm: {
          configured: true,
          complete: async ({ messages }) => {
            seenPrompt = messages[0]?.content || ''
            return { text: '', calls: [{ id: 's1', name: 'say', args: { message: '41 raw iron is stored in the Y16 chest.' } }] }
          }
        },
        memory: new MemoryStore(roMemPath),
        config: { autonomousPlay: false, joinGreeting: false, botTrigger: 'navy', owners: [] },
        log: () => {}
      })
      roBrain.chatHistory.push('vinifishy: hows it going navy', 'NavyBench6484: Iron quota progress is 37 of 192 units.')
      await roBrain.answerReadOnlyQuery('vinifishy', 'last time i checked you had 37. what happened?')
      assert.ok(seenPrompt.includes('Recent chat:'), 'answerReadOnlyQuery must include Recent chat history')
      assert.ok(seenPrompt.includes('37 of 192'), 'answerReadOnlyQuery must pass prior chat turns')
    } finally {
      fs.rmSync(roMemPath, { force: true })
    }
  })
})
