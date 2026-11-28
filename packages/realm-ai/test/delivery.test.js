'use strict'
const { describe, it } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const { setContext } = require('@bedboo/agent/src/skill')
const navigateAgent = require('@bedboo/agent/src/skills/navigate')

const { MemoryStore } = require('../src/memory')
const {
  RealmBrain,
  checkSocialAck,
  checkStatusQuery,
  checkPendingOfferResponse,
  isReadOnlyQuery,
  parseFallbackCommand
} = require('../src/brain')
const {
  getItemStackSize,
  parseItemQuantity,
  formatStackCount,
  walkToPosition,
  goToPlayer,
  scanArea,
  buildSitrep,
  whatCanICraft,
  resolveDeliveryChest,
  deliverItem
} = require('../src/skills')
const { findInStorage, fetchFromStorage } = require('../src/storage')

function makeTempMem () {
  const file = path.join(os.tmpdir(), `navy-v17-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  const mem = new MemoryStore(file)
  return {
    mem,
    cleanup: () => {
      fs.rmSync(file, { force: true })
      fs.rmSync(`${file}.bak`, { force: true })
    }
  }
}

function createMockBot ({
  pos = new Vec3(0, 64, 0),
  blocks = new Map(),
  biomeName = 'plains',
  chestContents = new Map(),
  initialInv = [],
  entities = {},
  players = {}
} = {}) {
  const bot = new EventEmitter()
  bot.username = 'Navy'
  bot.health = 20
  bot.food = 20
  bot.game = { dimension: 'overworld', minY: -64, height: 384 }
  bot.entity = { id: 0, position: pos.clone(), yaw: 0, pitch: 0, eyeHeight: 1.62, type: 'player' }
  bot.entities = { 0: bot.entity, ...entities }
  bot.players = players
  bot.chats = []
  bot.chat = (m) => bot.chats.push(m)
  bot.clearControlStates = () => {}
  bot.lookAt = async () => {}
  bot.toss = async (type, _meta, count = 1) => {
    const name = typeof type === 'string'
      ? type
      : (bot.registry?.items?.[type]?.name || invList.find(i => i.type === type && i.count > 0)?.name || String(type))
    bot.removeInv(name, count)
  }

  const invList = initialInv.map((s, idx) => ({
    name: s.name,
    type: s.type || s.name,
    count: s.count,
    metadata: 0,
    slot: 9 + idx,
    stackSize: s.stackSize || 64
  }))
  const invListeners = new Map()
  bot.inventory = {
    slots: new Array(46).fill(null),
    items: () => invList.filter(i => i.count > 0),
    emptySlotCount: () => Math.max(0, 36 - invList.filter(i => i.count > 0).length),
    on: (ev, fn) => { invListeners.set(ev, fn) }
  }
  bot.addInv = (name, count) => {
    const existing = invList.find(i => i.name === name && i.count > 0)
    if (existing) existing.count += count
    else invList.push({ name, type: name, count, metadata: 0, slot: 9 + invList.length, stackSize: 64 })
  }
  bot.removeInv = (name, count) => {
    let rem = count
    for (const st of invList) {
      if (st.name !== name || st.count <= 0) continue
      const take = Math.min(st.count, rem)
      st.count -= take
      rem -= take
      if (rem <= 0) break
    }
  }

  const regBlocks = {}
  const regItems = {}
  let nextId = 1
  for (const bName of [
    'air', 'stone', 'granite', 'diorite', 'andesite', 'cobblestone', 'dirt', 'grass_block',
    'chest', 'trapped_chest', 'barrel', 'copper_chest', 'oak_log', 'spruce_log', 'cherry_log',
    'birch_log', 'stripped_oak_log', 'oak_planks', 'spruce_planks', 'torch', 'coal', 'stick',
    'crafting_table', 'ender_pearl', 'diamond_pickaxe'
  ]) {
    const id = nextId++
    const stackSize = bName === 'ender_pearl' ? 16 : (bName === 'diamond_pickaxe' ? 1 : 64)
    regBlocks[bName] = { id, name: bName, hardness: 1.5, diggable: bName !== 'air', boundingBox: bName === 'air' ? 'empty' : 'block' }
    regItems[bName] = { id, name: bName, stackSize }
  }
  bot.registry = {
    version: '1.20.4',
    blocksByName: regBlocks,
    blocks: Object.fromEntries(Object.values(regBlocks).map(b => [b.id, b])),
    blocksArray: Object.values(regBlocks),
    itemsByName: regItems,
    items: Object.fromEntries(Object.values(regItems).map(i => [i.id, i])),
    foodsByName: {},
    effectsByName: {},
    biomes: { 1: { name: biomeName } }
  }

  const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
  bot.blockAt = (p) => {
    const k = key(p)
    const spec = blocks.get(k)
    const name = spec?.name || (Math.floor(p.y) < 64 ? 'stone' : 'air')
    const reg = regBlocks[name] || { id: 999, name, boundingBox: 'block' }
    return {
      id: reg.id,
      name,
      position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
      boundingBox: reg.boundingBox || (name === 'air' ? 'empty' : 'block'),
      biome: { name: spec?.biome || biomeName },
      blockEntity: spec?.blockEntity || null,
      diggable: true,
      digTime: () => 50
    }
  }
  bot.findBlocks = ({ matching, point, maxDistance = 64, count = 64 }) => {
    const idSet = new Set(Array.isArray(matching) ? matching : [matching])
    const origin = point || bot.entity.position
    const out = []
    for (const [k, spec] of blocks.entries()) {
      const [bx, by, bz] = k.split(',').map(Number)
      const v = new Vec3(bx, by, bz)
      if (v.distanceTo(origin) > maxDistance) continue
      const bId = regBlocks[spec.name]?.id
      if (idSet.has(bId)) out.push(v)
    }
    out.sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin))
    return out.slice(0, count)
  }

  bot.openContainer = async (block) => {
    const k = key(block.position)
    if (!chestContents.has(k)) chestContents.set(k, [])
    const items = chestContents.get(k)
    return {
      inventoryStart: 27,
      slots: new Array(63).fill(null),
      containerItems: () => items.filter(i => i.count > 0),
      withdraw: async (type, _meta, count) => {
        const st = items.find(i => (i.name === type || i.type === type) && i.count > 0)
        if (!st) throw new Error('Item not in chest')
        const take = Math.min(st.count, count)
        st.count -= take
        bot.addInv(st.name, take)
      },
      deposit: async (type, _meta, count) => {
        const name = typeof type === 'string' ? type : Object.values(regItems).find(r => r.id === type)?.name || String(type)
        const existing = items.find(i => i.name === name)
        const totalUsed = items.reduce((s, i) => s + Math.ceil((i.count || 0) / 64), 0)
        if (!existing && totalUsed >= 27) throw new Error('Chest is full')
        bot.removeInv(name, count)
        if (existing) existing.count += count
        else items.push({ name, type: name, count, stackSize: 64 })
      },
      close: async () => {}
    }
  }

  bot.pathfinder = {
    setMovements: () => {},
    bestHarvestTool: () => null,
    goto: async (goal) => {
      if (!goal) return
      const gx = goal.x ?? goal.pos?.x
      const gy = goal.y ?? goal.pos?.y ?? bot.entity.position.y
      const gz = goal.z ?? goal.pos?.z
      if (Number.isFinite(gx) && Number.isFinite(gz)) {
        bot.entity.position = new Vec3(gx, gy, gz)
        bot.emit('goal_reached')
      }
    },
    setGoal: (goal) => {
      if (!goal) return
      const gx = goal.x ?? goal.pos?.x
      const gy = goal.y ?? goal.pos?.y ?? bot.entity.position.y
      const gz = goal.z ?? goal.pos?.z
      if (Number.isFinite(gx) && Number.isFinite(gz)) {
        bot.entity.position = new Vec3(gx, gy, gz)
        bot.emit('goal_reached')
      }
    }
  }
  return bot
}

describe('@bedboo/realm-ai v1.7.0 co-op delivery, scout & transit', () => {
  it('routes 3-stage transit cleanly out of a protected base and records long-range waypoints', async () => {
    const { mem, cleanup } = makeTempMem()
    const origEnsure = navigateAgent.ensurePathfinder
    const origMoves = navigateAgent.movements
    navigateAgent.ensurePathfinder = () => {}
    navigateAgent.movements = () => ({ canDig: false, exclusionAreasBreak: [], exclusionAreasPlace: [], exclusionAreasStep: [] })
    try {
      const bot = createMockBot({ pos: new Vec3(0, 64, 0) })
      const navCalls = []
      const agent = {
        bot,
        _memory: mem,
        state: {
          protectedZones: [{ name: 'base', min: { x: -20, y: -64, z: -20 }, max: { x: 20, y: 320, z: 20 } }]
        },
        run: async (skill, args) => {
          navCalls.push({ skill, args })
          if (skill === 'navigate') {
            for (const x of [52, 84, 116, 148, 180]) {
              const prev = bot.entity.position.clone()
              bot.entity.position = new Vec3(x, 64, 0)
              args.onLeg?.(bot.entity.position, prev)
            }
            return { reached: true, position: { x: 180, y: 64, z: 0 }, ms: 100 }
          }
          return { ok: true }
        }
      }
      setContext(bot, { agent, log: () => {}, progress: () => {} })

      const res = await walkToPosition(agent, { x: 180, y: 64, z: 0 }, { range: 2, timeout: 30000, memory: mem })
      assert.strictEqual(res.reached, true)
      assert.ok(navCalls.some(c => c.skill === 'navigate'), 'must exit base first and use overland navigate (not sticky no-dig walkMoves)')

      const wps = mem.getWaypoints('overworld')
      assert.ok(wps.nodes.length >= 4, 'long-range corridor breadcrumbs recorded')
      const returnPath = mem.findWaypointPath(new Vec3(180, 64, 0), new Vec3(0, 64, 0), { dimension: 'overworld' })
      assert.ok(returnPath.length >= 2, 'return trip finds paved corridor waypoints back to base')
    } finally {
      navigateAgent.ensurePathfinder = origEnsure
      navigateAgent.movements = origMoves
      cleanup()
    }
  })

  it('persists landmarks, expanded 160/480 waypoint cap, and activeOrder.deliveryTarget', () => {
    const { mem, cleanup } = makeTempMem()
    const file = mem.filePath
    try {
      let prevId = null
      for (let i = 1; i <= 75; i++) {
        const wp = mem.recordWaypoint({ x: i * 15, y: 64, z: 0, dimension: 'overworld', kind: 'crumb', connectFromId: prevId, saveNow: false })
        prevId = wp.id
      }
      assert.strictEqual(mem.getWaypoints('overworld').nodes.length, 75, 'waypoint cap exceeds legacy 64 limit')

      mem.saveLandmark({ name: 'Granite Quarry', x: 140, y: 60, z: -220, kind: 'quarry', chestPos: { x: 142, y: 60, z: -220 } })
      mem.updateStorage({ roomCenter: { x: 5, y: 64, z: 5, dimension: 'overworld' }, chests: {} })
      mem.setActiveOrder({
        item: 'granite',
        mode: 'mine_blocks',
        targetCount: 256,
        deliveryTarget: { type: 'chest', toPlayer: 'vinifishy', chestPos: { x: 302, y: 64, z: 4, dimension: 'overworld' } },
        owner: 'vinifishy'
      })

      const reloaded = new MemoryStore(file)
      const q = reloaded.getLandmark('granite_quarry')
      assert.strictEqual(q?.x, 140)
      assert.strictEqual(q?.chestPos?.x, 142)
      assert.strictEqual(reloaded.getLandmark('storage')?.x, 5)
      assert.strictEqual(reloaded.getActiveOrder()?.deliveryTarget?.chestPos?.x, 302)
      assert.strictEqual(reloaded.getActiveOrder()?.mode, 'mine_blocks')
    } finally {
      cleanup()
    }
  })

  it('computes stack math, parses delivery commands, and resolves "this chest" via gaze without pulling from target chest', async () => {
    const { mem, cleanup } = makeTempMem()
    try {
      const blocks = new Map([
        ['10,64,-4', { name: 'chest' }], // North of player (-Z)
        ['10,64,4', { name: 'chest' }],  // South of player (+Z)
        ['0,64,0', { name: 'chest' }]    // Base storage
      ])
      const bot = createMockBot({
        pos: new Vec3(10, 64, 0),
        blocks,
        players: {
          vinifishy: {
            username: 'vinifishy',
            entity: { position: new Vec3(10, 64, 0), yaw: 0, pitch: 0, eyeHeight: 1.62 } // facing North (-Z)
          }
        }
      })

      assert.strictEqual(parseItemQuantity('4 stacks of granite', 'granite', bot)?.count, 256)
      assert.strictEqual(parseItemQuantity('half a stack of torches', 'torch', bot)?.count, 32)
      assert.strictEqual(parseItemQuantity('1.5 stacks of oak_planks', 'oak_planks', bot)?.count, 96)
      assert.strictEqual(parseItemQuantity('2 stacks of ender_pearl', 'ender_pearl', bot)?.count, 32)
      assert.strictEqual(getItemStackSize(bot, 'diamond_pickaxe'), 1)
      assert.strictEqual(formatStackCount(256, 64), '256 (4 stacks)')

      const cmd = parseFallbackCommand('can you bring 4 stacks of granite to this chest?', 'vinifishy', bot)
      assert.deepStrictEqual(cmd, {
        name: 'deliver_item',
        args: { item: 'granite', count: 256, targetType: 'chest', toPlayer: 'vinifishy' }
      })

      const target = resolveDeliveryChest(bot, { sender: 'vinifishy', memory: mem })
      assert.strictEqual(target.ok, true)
      assert.strictEqual(target.source, 'gaze')
      assert.strictEqual(target.pos.z, -4, 'picks the North chest vinifishy is looking at')

      // Storage excludes destination chest even if indexed
      mem.updateStorage({
        chests: {
          '10,64,-4': { id: '10,64,-4', at: { x: 10, y: 64, z: -4 }, items: { granite: 256 }, dimension: 'overworld' },
          '0,64,0': { id: '0,64,0', at: { x: 0, y: 64, z: 0 }, items: { granite: 64 }, dimension: 'overworld' }
        }
      })
      const lookup = findInStorage(mem, { item: 'granite', excludeChestIds: [target.chestId] })
      assert.strictEqual(lookup.totalCount, 64)
      assert.strictEqual(lookup.locations[0].chestId, '0,64,0')
    } finally {
      cleanup()
    }
  })

  it('powers read-only sitrep ("how\'s it going", "whats the sitrep"), scout, craftability, and storage lookup without aborting tasks', async () => {
    const { mem, cleanup } = makeTempMem()
    try {
      const blocks = new Map([
        ['8,64,0', { name: 'granite', biome: 'birch_forest' }],
        ['9,64,0', { name: 'granite', biome: 'birch_forest' }]
      ])
      const bot = createMockBot({
        pos: new Vec3(0, 64, 0),
        blocks,
        biomeName: 'birch_forest',
        initialInv: [{ name: 'oak_log', count: 4 }, { name: 'coal', count: 2 }],
        entities: {
          2: { id: 2, name: 'sheep', position: new Vec3(4, 64, 0) },
          3: { id: 3, name: 'cow', position: new Vec3(6, 64, 0) },
          4: { id: 4, name: 'zombie', type: 'hostile', kind: 'Hostile mobs', position: new Vec3(0, 64, -12) }
        }
      })
      mem.updateStorage({
        roomCenter: { x: 0, y: 64, z: 0, dimension: 'overworld' },
        chests: {
          '0,64,2': { id: '0,64,2', label: 'Stone', category: 'stone', at: { x: 0, y: 64, z: 2 }, items: { granite: 128, iron_ingot: 3, diamond: 12 }, dimension: 'overworld' }
        }
      })

      const blockScan = scanArea({ bot }, { kind: 'blocks', query: 'granite', radius: 32, memory: mem })
      assert.strictEqual(blockScan.count, 2)
      assert.strictEqual(blockScan.nearest.direction, 'E')

      const biomeScan = scanArea({ bot }, { kind: 'biome', query: 'birch', radius: 32, memory: mem })
      assert.strictEqual(biomeScan.currentBiome, 'birch_forest')
      assert.strictEqual(biomeScan.matched.length, 1)

      const craftChests = whatCanICraft({ bot }, { item: 'chest', count: 2, includeStorage: true, memory: mem })
      assert.strictEqual(craftChests.canCraft, true)
      const craftDiamond = whatCanICraft({ bot }, { item: 'iron_pickaxe', count: 1, includeStorage: true, memory: mem })
      assert.strictEqual(craftDiamond.canCraft, true)

      let taskAborted = false
      const brain = new RealmBrain({
        agent: { bot, cancelTask: () => { taskAborted = true }, run: async () => ({ ok: true }) },
        llm: { configured: false },
        memory: mem,
        config: { autonomousPlay: false, botTrigger: '', respondToAllChat: false, owners: [], joinGreeting: false },
        log: () => {}
      })
      brain.start()
      brain.runForeground('stripping granite', 'command', (sig) => new Promise((resolve) => {
        sig.addEventListener('abort', () => { taskAborted = true; resolve() }, { once: true })
      }))

      assert.ok(checkStatusQuery("how's it going?", { bot, agent: brain.agent, activeTask: 'mining granite', memory: mem }))
      bot.emit('chat', 'vinifishy', "navy how's it going?")
      bot.emit('chat', 'vinifishy', 'navy whats the sitrep')
      bot.emit('chat', 'vinifishy', 'navy where is granite?')
      await new Promise(r => setTimeout(r, 40))
      assert.strictEqual(taskAborted, false, 'sitrep and read-only storage lookup must NOT abort foreground work')
      brain.stop()

      assert.ok(bot.chats.some(m => /birch forest/i.test(m) && /3 creatures/i.test(m)), `Expected sitrep in chats: ${JSON.stringify(bot.chats)}`)
      assert.ok(bot.chats.some(m => /128 granite indexed/i.test(m)), `Expected storage lookup reply in chats: ${JSON.stringify(bot.chats)}`)
    } finally {
      cleanup()
    }
  })

  it('completes vinifishy 300m granite chest delivery (full stock, partial stock + offer, and zero stock -> mine & deliver)', async () => {
    const { mem, cleanup: baseCleanup } = makeTempMem()
    const origEnsure = navigateAgent.ensurePathfinder
    const origMoves = navigateAgent.movements
    navigateAgent.ensurePathfinder = () => {}
    navigateAgent.movements = () => ({ canDig: false, exclusionAreasBreak: [], exclusionAreasPlace: [], exclusionAreasStep: [] })
    const cleanup = () => {
      navigateAgent.ensurePathfinder = origEnsure
      navigateAgent.movements = origMoves
      baseCleanup()
    }
    try {
      // Scenario A: Full stock (256 granite in base storage chest at 0,64,0; vinifishy + single project chest at 300,64,0)
      const baseChestKey = '0,64,0'
      const projChestKey = '302,64,0'
      const blocks = new Map([
        [baseChestKey, { name: 'chest' }],
        [projChestKey, { name: 'chest' }]
      ])
      const chestContents = new Map([
        [baseChestKey, [{ name: 'granite', type: 'granite', count: 256, stackSize: 64 }]],
        [projChestKey, []]
      ])
      const bot = createMockBot({
        pos: new Vec3(300, 64, 0),
        blocks,
        chestContents,
        players: { vinifishy: { username: 'vinifishy', entity: { position: new Vec3(300, 64, 0), yaw: 0, pitch: 0 } } }
      })
      const agent = {
        bot,
        _memory: mem,
        run: async (skill, args) => {
          if (skill === 'navigate' && args?.position) {
            bot.entity.position = new Vec3(args.position.x, args.position.y ?? bot.entity.position.y, args.position.z)
            return { reached: true, position: bot.entity.position, ms: 10 }
          }
          return { ok: true }
        }
      }
      mem.updateStorage({
        roomCenter: { x: 0, y: 64, z: 0, dimension: 'overworld' },
        chests: {
          [baseChestKey]: { id: baseChestKey, at: { x: 0, y: 64, z: 0 }, positions: [{ x: 0, y: 64, z: 0 }], items: { granite: 256 }, capacity: 27, freeSlots: 23, dimension: 'overworld' }
        }
      })

      const resA = await deliverItem(agent, { item: 'granite', count: 256, targetType: 'chest', toPlayer: 'vinifishy', memory: mem })
      assert.strictEqual(resA.ok, true)
      assert.strictEqual(resA.delivered, 256)
      assert.strictEqual(resA.shortage, 0)
      assert.strictEqual(resA.offer, null)
      assert.strictEqual(chestContents.get(projChestKey).find(i => i.name === 'granite')?.count, 256)
      assert.strictEqual(mem.getStorage().chests[projChestKey], undefined, 'remote project chest must NOT be indexed as communal storage')

      // Scenario B: Partial stock (64 granite in storage out of 256) -> deliver 64 immediately + offer remaining 192
      chestContents.set(baseChestKey, [{ name: 'granite', type: 'granite', count: 64, stackSize: 64 }])
      chestContents.set(projChestKey, [])
      mem.updateStorage({
        roomCenter: { x: 0, y: 64, z: 0, dimension: 'overworld' },
        chests: {
          [baseChestKey]: { id: baseChestKey, at: { x: 0, y: 64, z: 0 }, positions: [{ x: 0, y: 64, z: 0 }], items: { granite: 64 }, capacity: 27, freeSlots: 26, dimension: 'overworld' }
        }
      })

      const resB = await deliverItem(agent, { item: 'granite', count: 256, targetType: 'chest', toPlayer: 'vinifishy', memory: mem })
      assert.strictEqual(resB.delivered, 64)
      assert.strictEqual(resB.shortage, 192)
      assert.strictEqual(resB.offer?.strategy, 'mine_blocks')
      assert.strictEqual(resB.offer?.target?.chestPos?.x, 302)
      assert.strictEqual(checkPendingOfferResponse('ok', resB.offer), 'accept')
      assert.strictEqual(checkSocialAck('ok', { username: 'vinifishy' }) !== null, true)

      // Scenario C: Brain pendingOffer bypasses checkSocialAck on "navy yes please" -> launches mine_blocks delivery order
      const brain = new RealmBrain({
        agent,
        llm: { configured: false },
        memory: mem,
        config: { autonomousPlay: false, botTrigger: '', respondToAllChat: false, owners: [], joinGreeting: false },
        log: () => {}
      })
      brain.start()
      chestContents.set(baseChestKey, [])
      mem.updateStorage({
        roomCenter: { x: 0, y: 64, z: 0, dimension: 'overworld' },
        chests: { [baseChestKey]: { id: baseChestKey, at: { x: 0, y: 64, z: 0 }, positions: [{ x: 0, y: 64, z: 0 }], items: {}, capacity: 27, freeSlots: 27, dimension: 'overworld' } }
      })
      const zeroRes = await brain.executeTool('deliver_item', { item: 'granite', stacks: 4, targetType: 'chest' }, { sender: 'vinifishy' })
      assert.strictEqual(zeroRes.delivered, 0)
      assert.strictEqual(zeroRes.shortage, 256)
      assert.ok(brain.pendingOffer, 'sets brain.pendingOffer when storage has 0 granite')

      bot.emit('chat', 'vinifishy', 'navy yes please')
      await new Promise(r => setTimeout(r, 40))
      assert.strictEqual(brain.pendingOffer, null)
      assert.strictEqual(brain.activeOrder?.item, 'granite')
      assert.strictEqual(brain.activeOrder?.targetCount, 256)
      assert.strictEqual(brain.activeOrder?.mode, 'mine_blocks')
      assert.strictEqual(brain.activeOrder?.deliveryTarget?.chestPos?.x, 302)

      // Simulated mined batch completes & runIdleCycle delivers directly to vinifishy's project chest
      bot.addInv('granite', 256)
      brain.config.autonomousPlay = true
      await brain.runIdleCycle()
      brain.stop()

      assert.strictEqual(chestContents.get(projChestKey).find(i => i.name === 'granite')?.count, 320, 'initial 64 + 256 mined order deposited')
      assert.strictEqual(brain.activeOrder, null)

      // Scenario D: Regular strip-mine work order remains isolated from deliveryTarget
      mem.setMineSupplyChest({ x: 12, y: 16, z: 12, dimension: 'overworld', label: 'Mine Supply' })
      const mineOrder = await brain.executeTool('work_order', { action: 'start', item: 'iron', targetCount: 64 }, { sender: 'vinifishy' })
      assert.strictEqual(mineOrder.ok, true)
      assert.strictEqual(mineOrder.order.deliveryTarget ?? null, null)
      assert.strictEqual(mineOrder.order.depositChest?.x, 12)
    } finally {
      cleanup()
    }
  })

  it('delivers generic "logs" across multiple carried & chest species while excluding stripped logs (v1.7.1)', async () => {
    const { mem, cleanup } = makeTempMem()
    const origEnsure = navigateAgent.ensurePathfinder
    const origMoves = navigateAgent.movements
    navigateAgent.ensurePathfinder = () => {}
    navigateAgent.movements = () => ({ canDig: false, exclusionAreasBreak: [], exclusionAreasPlace: [], exclusionAreasStep: [] })
    try {
      const woodChestKey = '0,64,2'
      const miscChestKey = '2,64,0'
      const blocks = new Map([
        [woodChestKey, { name: 'chest' }],
        [miscChestKey, { name: 'chest' }]
      ])
      const chestContents = new Map([
        [woodChestKey, [
          { name: 'cherry_log', type: 'cherry_log', count: 48, stackSize: 64 },
          { name: 'stripped_oak_log', type: 'stripped_oak_log', count: 16, stackSize: 64 }
        ]],
        [miscChestKey, [
          { name: 'birch_log', type: 'birch_log', count: 2, stackSize: 64 }
        ]]
      ])
      const tossed = []
      const bot = createMockBot({
        pos: new Vec3(0, 64, 0),
        blocks,
        chestContents,
        initialInv: [{ name: 'oak_log', type: 'oak_log', count: 2 }],
        players: {
          vinifishy: {
            username: 'vinifishy',
            entity: { position: new Vec3(6, 64, 0), yaw: 0, pitch: 0 }
          }
        }
      })
      const origToss = bot.toss
      bot.toss = async (type, meta, count) => {
        tossed.push({ type, count })
        return origToss(type, meta, count)
      }
      const agent = {
        bot,
        _memory: mem,
        run: async () => ({ ok: true })
      }
      mem.updateStorage({
        roomCenter: { x: 0, y: 64, z: 0, dimension: 'overworld' },
        chests: {
          [miscChestKey]: {
            id: miscChestKey,
            at: { x: 2, y: 64, z: 0 },
            positions: [{ x: 2, y: 64, z: 0 }],
            items: { birch_log: 2 },
            capacity: 27,
            freeSlots: 26,
            dimension: 'overworld'
          },
          [woodChestKey]: {
            id: woodChestKey,
            at: { x: 0, y: 64, z: 2 },
            positions: [{ x: 0, y: 64, z: 2 }],
            items: { cherry_log: 48, stripped_oak_log: 16 },
            capacity: 27,
            freeSlots: 25,
            dimension: 'overworld'
          }
        }
      })

      const res = await deliverItem(agent, {
        item: 'logs',
        count: 10,
        targetType: 'player',
        toPlayer: 'vinifishy',
        memory: mem
      })
      assert.strictEqual(res.ok, true, JSON.stringify(res))
      assert.strictEqual(res.item, 'log')
      assert.strictEqual(res.delivered, 10)
      assert.strictEqual(res.shortage, 0)
      assert.strictEqual(res.offer, null)
      assert.strictEqual(res.trips, 1)
      const totalTossed = tossed.reduce((s, t) => s + t.count, 0)
      assert.strictEqual(totalTossed, 10, 'tosses all 10 logs across oak_log + birch_log + cherry_log')
      assert.strictEqual(
        chestContents.get(woodChestKey).find(i => i.name === 'stripped_oak_log')?.count,
        16,
        'never pulls stripped_oak_log for generic logs delivery'
      )
    } finally {
      navigateAgent.ensurePathfinder = origEnsure
      navigateAgent.movements = origMoves
      cleanup()
    }
  })

  it('mirrors coord notes into landmarks and avoids surface mineEntrance Y=96 when strip-mining underground (v1.7.2)', async () => {
    const { mem, cleanup } = makeTempMem()
    const { executeTool } = require('../src/tool_executor')
    const { stripMine } = require('../src/skills')
    const origEnsure = navigateAgent.ensurePathfinder
    const origMoves = navigateAgent.movements
    navigateAgent.ensurePathfinder = () => {}
    navigateAgent.movements = () => ({ canDig: false, exclusionAreasBreak: [], exclusionAreasPlace: [], exclusionAreasStep: [] })
    try {
      const bot = createMockBot({
        pos: new Vec3(1630, 16, 1797),
        initialInv: [{ name: 'iron_pickaxe', count: 1 }]
      })
      bot.canDigBlock = () => false
      const brain = new RealmBrain({
        agent: { bot, _abortTask: () => {} },
        llm: { configured: false },
        memory: mem,
        config: { autonomousPlay: false, joinGreeting: false },
        log: () => {}
      })

      // 1. remember(kind:"note", key:"house", value:"x:1700 y:79 z:1769") mirrors into landmarks and resolves before lastBed
      mem.setLastBed({ x: 1702, y: 79, z: 1769, dimension: 'overworld' })
      const remRes = await executeTool(brain, 'remember', {
        kind: 'note',
        key: 'house',
        value: 'x:1700 y:79 z:1769'
      }, { sender: 'vinifishy' })
      assert.strictEqual(remRes.ok, true)
      assert.strictEqual(mem.getLandmark('house')?.x, 1700)
      assert.strictEqual(mem.getLandmark('house')?.y, 79)
      assert.strictEqual(mem.getLandmark('house')?.z, 1769)

      // 2. stripMine(ore: 'any') at Y=16 with surface mineEntrance Y=96 never ascends toward Y=96
      const logs = []
      const res = await stripMine(
        {
          bot,
          _memory: mem,
          event: (_t, d) => { if (d?.msg) logs.push(d.msg) }
        },
        {
          ore: 'any',
          count: 1,
          maxLength: 2,
          mineEntrance: { x: 1615, y: 96, z: 1795, dimension: 'overworld' },
          supplyChest: { x: 1630, y: 16, z: 1797, dimension: 'overworld' }
        }
      )
      assert.ok(!logs.some(m => /target Y=96/i.test(m)), `Must not target surface mineEntrance Y=96, got logs: ${JSON.stringify(logs)}`)
      assert.ok(res)
    } finally {
      navigateAgent.ensurePathfinder = origEnsure
      navigateAgent.movements = origMoves
      cleanup()
    }
  })
})
