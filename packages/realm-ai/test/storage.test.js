'use strict'
const { describe, it } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')

const { loadConfig } = require('../src/config')
const { parseFallbackCommand } = require('../src/brain')
const { MemoryStore } = require('../src/memory')
const {
  classifyItem,
  parseSignLabel,
  itemMatchesChestRule
} = require('../src/item_catalog')
const {
  discoverStorageContainers,
  createShuttleBag,
  scanStorageRoom,
  sortStorageRoom,
  fileDumpChest,
  findInStorage,
  fetchFromStorage,
  labelStorageSigns
} = require('../src/storage')

const ITEM_IDS = {
  iron_pickaxe: 101,
  torch: 102,
  bread: 103,
  cobblestone: 104,
  dirt: 105,
  raw_iron: 106,
  diamond: 107,
  coal: 108,
  oak_log: 109,
  spruce_planks: 110,
  redstone: 111,
  cooked_beef: 112,
  rotten_flesh: 113,
  cobblestone_wall: 114,
  stone_stairs: 115,
  granite_slab: 116,
  oak_stairs: 117,
  gravel: 118,
  sand: 119,
  clay_ball: 120,
  andesite: 121
}

function makeRoomHarness ({ blocks, chestContents, botInventory }) {
  const blockMap = new Map()
  for (const [k, b] of Object.entries(blocks)) {
    const [x, y, z] = k.split(',').map(Number)
    blockMap.set(k, { ...b, position: new Vec3(x, y, z) })
  }

  const updateSignCalls = []
  let botSlots = botInventory.map(it => ({ ...it, type: ITEM_IDS[it.name] || 200 }))

  const addToSlots = (list, capacity, type, name, metadata, count) => {
    let rem = count
    for (const s of list) {
      if (s && s.name === name && (s.metadata ?? 0) === (metadata ?? 0) && s.count < 64) {
        const take = Math.min(rem, 64 - s.count)
        s.count += take
        rem -= take
        if (rem <= 0) return
      }
    }
    while (rem > 0) {
      if (list.length >= capacity) throw new Error('Container full')
      const chunk = Math.min(64, rem)
      list.push({ type, name, metadata: metadata ?? 0, count: chunk })
      rem -= chunk
    }
  }

  const removeFromSlots = (list, type, metadata, count) => {
    let rem = count
    let removedName = null
    for (let i = 0; i < list.length && rem > 0; i++) {
      const s = list[i]
      if (!s || s.type !== type || (metadata !== null && (s.metadata ?? 0) !== metadata)) continue
      removedName = s.name
      const take = Math.min(rem, s.count)
      s.count -= take
      rem -= take
      if (s.count <= 0) {
        list.splice(i, 1)
        i--
      }
    }
    if (rem > 0) throw new Error('Not enough items to transfer')
    return removedName
  }

  const chestKeyForBlock = (block) => {
    const p1 = `${block.position.x},${block.position.y},${block.position.z}`
    const be = block.blockEntity
    if (be && be.pairx !== undefined && be.pairz !== undefined) {
      const p2 = `${be.pairx},${block.position.y},${be.pairz}`
      return p2 < p1 ? p2 : p1
    }
    return p1
  }

  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 },
    registry: { blocksByName: {}, itemsByName: {} },
    loadPlugin: () => {},
    pathfinder: { bestHarvestTool: () => null, setMovements: () => {}, setGoal: () => {}, goto: async () => {} },
    inventory: {
      items: () => botSlots.map(s => ({ ...s })),
      slots: [],
      emptySlotCount: () => Math.max(0, 36 - botSlots.length)
    },
    blockAt: (p) => {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
      return blockMap.get(k) || { name: p.y < 64 ? 'stone' : 'air', position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) }
    },
    openContainer: async (block) => {
      const cid = chestKeyForBlock(block)
      const data = chestContents[cid]
      if (!data) throw new Error(`No container data for ${cid}`)
      const capacity = data.capacity || 27
      return {
        inventoryStart: capacity,
        get slots () {
          const arr = new Array(capacity).fill(null)
          for (let i = 0; i < data.stacks.length && i < capacity; i++) arr[i] = data.stacks[i]
          return arr
        },
        containerItems: () => data.stacks.map(s => ({ ...s })),
        withdraw: async (type, metadata, count) => {
          if (bot.inventory.emptySlotCount() === 0) throw new Error('Unable to withdraw, Bot inventory is full.')
          const name = removeFromSlots(data.stacks, type, metadata, count)
          addToSlots(botSlots, 36, type, name, metadata, count)
        },
        deposit: async (type, metadata, count) => {
          const name = removeFromSlots(botSlots, type, metadata, count)
          addToSlots(data.stacks, capacity, type, name, metadata, count)
        },
        close: async () => {}
      }
    },
    updateSign: async (block, text) => {
      updateSignCalls.push({ at: `${block.position.x},${block.position.y},${block.position.z}`, text })
      block.signText = text
    }
  }

  return {
    bot,
    agent: { bot },
    updateSignCalls,
    setSignText: (posKey, text) => {
      const b = blockMap.get(posKey)
      if (b) b.signText = text
    },
    getBotItems: () => botSlots.map(s => ({ name: s.name, count: s.count }))
  }
}

describe('@bedboo/realm-ai Hybrid Quartermaster storage', () => {
  it('classifies Bedrock items accurately via Master Item Taxonomy and parses sign labels', () => {
    assert.strictEqual(classifyItem('wooden_pickaxe'), 'tools')
    assert.strictEqual(classifyItem('iron_helmet'), 'tools')
    assert.strictEqual(classifyItem('raw_iron'), 'ores')
    assert.strictEqual(classifyItem('diamond'), 'ores')
    assert.strictEqual(classifyItem('coal'), 'ores')
    assert.strictEqual(classifyItem('cobblestone'), 'stone')
    assert.strictEqual(classifyItem('deepslate'), 'stone')
    assert.strictEqual(classifyItem('white_concrete'), 'stone')
    assert.strictEqual(classifyItem('oak_log'), 'wood')
    assert.strictEqual(classifyItem('spruce_planks'), 'wood')
    assert.strictEqual(classifyItem('bread'), 'food')
    assert.strictEqual(classifyItem('wheat_seeds'), 'food')
    assert.strictEqual(classifyItem('cooked_beef'), 'food')
    assert.strictEqual(classifyItem('hopper'), 'redstone')
    assert.strictEqual(classifyItem('observer'), 'redstone')
    assert.strictEqual(classifyItem('powered_rail'), 'redstone')
    assert.strictEqual(classifyItem('rotten_flesh'), 'mobs')
    assert.strictEqual(classifyItem('ender_pearl'), 'mobs')
    assert.strictEqual(classifyItem('blaze_rod'), 'mobs')
    assert.strictEqual(classifyItem('enchanted_book'), 'potions')
    assert.strictEqual(classifyItem('brewing_stand'), 'potions')
    assert.strictEqual(classifyItem('nether_wart'), 'potions')
    assert.strictEqual(classifyItem('netherrack'), 'nether_end')
    assert.strictEqual(classifyItem('sculk_catalyst'), 'nether_end')
    assert.strictEqual(classifyItem('end_stone'), 'nether_end')
    assert.strictEqual(classifyItem('red_wool'), 'decor')
    assert.strictEqual(classifyItem('lantern'), 'decor')
    assert.strictEqual(classifyItem('poppy'), 'decor')
    assert.strictEqual(classifyItem('cobblestone', { cobblestone: 'ores' }), 'ores')

    assert.deepStrictEqual(parseSignLabel('Dump Chest'), { role: 'dump', label: 'Dump Chest' })
    assert.deepStrictEqual(parseSignLabel('INBOX'), { role: 'dump', label: 'INBOX' })
    assert.deepStrictEqual(parseSignLabel('Ores &\nGems'), { role: 'category', category: 'ores', label: 'Ores & Gems' })
    assert.deepStrictEqual(parseSignLabel('raw ores / fuel'), { role: 'category', category: 'ores', label: 'raw ores / fuel' })
    assert.deepStrictEqual(parseSignLabel('Redstone'), { role: 'category', category: 'redstone', label: 'Redstone' })
    const itemSign = parseSignLabel('Oak Logs')
    assert.strictEqual(itemSign.role, 'item')
    assert.strictEqual(itemMatchesChestRule('oak_log', itemSign), true)
    assert.strictEqual(itemMatchesChestRule('spruce_log', itemSign), false)
  })

  it('deduplicates Bedrock double chests, excludes ender_chest and barrels, and reads attached signs', () => {
    const { bot } = makeRoomHarness({
      blocks: {
        '2,64,0': { name: 'chest', blockEntity: { pairx: 3, pairz: 0 } },
        '3,64,0': { name: 'chest', blockEntity: { pairx: 2, pairz: 0 } },
        '3,65,0': { name: 'oak_wall_sign', getSignText: () => ['Ores', ''] },
        '-2,64,0': { name: 'ender_chest' },
        '0,64,2': { name: 'barrel' }
      },
      chestContents: {},
      botInventory: []
    })

    const found = discoverStorageContainers(bot, { radius: 8 })
    assert.strictEqual(found.length, 1)
    const doubleChest = found.find(c => c.id === '2,64,0')
    assert.ok(doubleChest)
    assert.strictEqual(doubleChest.isDouble, true)
    assert.strictEqual(doubleChest.positions.length, 2)
    assert.strictEqual(doubleChest.sign?.parsed?.category, 'ores')
    assert.ok(!found.some(c => c.name === 'ender_chest'))
    assert.ok(!found.some(c => c.name === 'barrel'))
  })

  it('sorts disorganized chests with gear protection, keeps signs read-only unless authorized, and labels blank signs when allowed', async () => {
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    navigate.movements = () => ({})
    const memPath = path.join(os.tmpdir(), `realm-ai-sort-mem-${Date.now()}.json`)
    try {
      const chestContents = {
        '1,64,0': {
          capacity: 27,
          stacks: [
            { type: ITEM_IDS.oak_log, name: 'oak_log', metadata: 0, count: 16 },
            { type: ITEM_IDS.cobblestone, name: 'cobblestone', metadata: 0, count: 32 }
          ]
        },
        '-1,64,0': {
          capacity: 27,
          stacks: [
            { type: ITEM_IDS.raw_iron, name: 'raw_iron', metadata: 0, count: 10 },
            { type: ITEM_IDS.dirt, name: 'dirt', metadata: 0, count: 20 }
          ]
        },
        '0,64,1': {
          capacity: 27,
          stacks: [
            { type: ITEM_IDS.cobblestone, name: 'cobblestone', metadata: 0, count: 32 },
            { type: ITEM_IDS.spruce_planks, name: 'spruce_planks', metadata: 0, count: 12 }
          ]
        },
        '0,64,-1': {
          capacity: 27,
          stacks: [
            { type: ITEM_IDS.diamond, name: 'diamond', metadata: 0, count: 3 },
            { type: ITEM_IDS.oak_log, name: 'oak_log', metadata: 0, count: 8 }
          ]
        }
      }

      const harness = makeRoomHarness({
        blocks: {
          '1,64,0': { name: 'chest' },
          '1,65,0': { name: 'oak_wall_sign', signText: 'Ores' },
          '-1,64,0': { name: 'chest' },
          '-1,65,0': { name: 'oak_wall_sign', signText: 'Wood' },
          '0,64,1': { name: 'chest' },
          '0,65,1': { name: 'oak_wall_sign', signText: '' },
          '0,64,-1': { name: 'copper_chest' },
          '0,65,-1': { name: 'oak_wall_sign', signText: 'Dump' }
        },
        chestContents,
        botInventory: [
          { name: 'iron_pickaxe', count: 1 },
          { name: 'torch', count: 12 },
          { name: 'bread', count: 5 },
          { name: 'cobblestone', count: 19 }
        ]
      })

      const mem = new MemoryStore(memPath)
      const res = await sortStorageRoom(harness.agent, { memory: mem, radius: 6 })
      assert.strictEqual(res.ok, true)
      assert.strictEqual(res.chestsScanned, 4)
      assert.strictEqual(res.signsLabeled, 0)
      assert.strictEqual(harness.updateSignCalls.length, 0)

      // Ores chest has raw_iron & diamond only
      assert.deepStrictEqual(
        chestContents['1,64,0'].stacks.map(s => s.name).sort(),
        ['diamond', 'raw_iron']
      )
      // Wood chest has oak_log (merged to 24) & spruce_planks
      const oakStack = chestContents['-1,64,0'].stacks.find(s => s.name === 'oak_log')
      assert.strictEqual(oakStack?.count, 24)
      assert.ok(chestContents['-1,64,0'].stacks.some(s => s.name === 'spruce_planks' && s.count === 12))
      // Stone chest merged cobblestone (64) & dirt (20)
      const cobbleStack = chestContents['0,64,1'].stacks.find(s => s.name === 'cobblestone')
      assert.strictEqual(cobbleStack?.count, 64)
      assert.ok(chestContents['0,64,1'].stacks.some(s => s.name === 'dirt' && s.count === 20))
      // Dump chest is empty
      assert.strictEqual(chestContents['0,64,-1'].stacks.length, 0)

      // Personal inventory untouched
      assert.deepStrictEqual(harness.getBotItems(), [
        { name: 'iron_pickaxe', count: 1 },
        { name: 'torch', count: 12 },
        { name: 'bread', count: 5 },
        { name: 'cobblestone', count: 19 }
      ])

      // Authorized labeling writes ONLY to blank sign at 0,65,1
      const resLabeled = await sortStorageRoom(harness.agent, { memory: mem, radius: 6, labelSigns: true })
      assert.strictEqual(resLabeled.signsLabeled, 1)
      assert.deepStrictEqual(harness.updateSignCalls, [{ at: '0,65,1', text: 'Stone & Earth' }])
    } finally {
      navigate.movements = origMovements
      fs.rmSync(memPath, { force: true })
    }
  })

  it('files dump chest items Copper-Golem style, maintains persistent index, and handles empty dump fast', async () => {
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    navigate.movements = () => ({})
    const memPath = path.join(os.tmpdir(), `realm-ai-dump-mem-${Date.now()}.json`)
    try {
      const chestContents = {
        '1,64,0': {
          capacity: 27,
          stacks: [{ type: ITEM_IDS.raw_iron, name: 'raw_iron', metadata: 0, count: 12 }]
        },
        '-1,64,0': {
          capacity: 27,
          stacks: [{ type: ITEM_IDS.cooked_beef, name: 'cooked_beef', metadata: 0, count: 8 }]
        },
        '0,64,1': {
          capacity: 27,
          stacks: [{ type: ITEM_IDS.cobblestone, name: 'cobblestone', metadata: 0, count: 10 }]
        },
        '0,64,-1': {
          capacity: 27,
          stacks: [
            { type: ITEM_IDS.raw_iron, name: 'raw_iron', metadata: 0, count: 6 },
            { type: ITEM_IDS.cooked_beef, name: 'cooked_beef', metadata: 0, count: 4 }
          ]
        }
      }

      const harness = makeRoomHarness({
        blocks: {
          '1,64,0': { name: 'chest' },
          '-1,64,0': { name: 'chest' },
          '0,64,1': { name: 'chest' },
          '0,64,-1': { name: 'copper_chest' }
        },
        chestContents,
        botInventory: [{ name: 'iron_pickaxe', count: 1 }]
      })

      const mem = new MemoryStore(memPath)
      const filed = await fileDumpChest(harness.agent, { memory: mem, radius: 6 })
      assert.strictEqual(filed.ok, true)
      assert.strictEqual(filed.status, 'filed')
      assert.strictEqual(filed.moved, 10)
      assert.strictEqual(chestContents['0,64,-1'].stacks.length, 0)
      assert.strictEqual(chestContents['1,64,0'].stacks[0].count, 18)
      assert.strictEqual(chestContents['-1,64,0'].stacks[0].count, 12)

      // Fast empty check returns immediately
      const emptyAgain = await fileDumpChest(harness.agent, { memory: mem, radius: 6 })
      assert.strictEqual(emptyAgain.ok, true)
      assert.strictEqual(emptyAgain.status, 'empty')
      assert.strictEqual(emptyAgain.moved, 0)

      // Instant Quartermaster lookup & fetch
      const reloaded = new MemoryStore(memPath)
      const lookup = findInStorage(reloaded, { item: 'iron' })
      assert.strictEqual(lookup.ok, true)
      assert.strictEqual(lookup.totalCount, 18)
      assert.strictEqual(lookup.locations[0].chestId, '1,64,0')

      const fetched = await fetchFromStorage(harness.agent, { memory: reloaded, item: 'raw_iron', count: 5 })
      assert.strictEqual(fetched.ok, true)
      assert.strictEqual(fetched.fetched, 5)
      assert.strictEqual(chestContents['1,64,0'].stacks[0].count, 13)
    } finally {
      navigate.movements = origMovements
      fs.rmSync(memPath, { force: true })
    }
  })

  it('defaults autoSortDump to true and parses storage fallback commands', () => {
    const cfg = loadConfig({})
    assert.strictEqual(cfg.autoSortDump, true)

    assert.deepStrictEqual(parseFallbackCommand('sort the chests in here', 'Alex'), {
      name: 'storage_manage',
      args: { action: 'sort' }
    })
    assert.deepStrictEqual(parseFallbackCommand('empty the dump chest', 'Alex'), {
      name: 'storage_manage',
      args: { action: 'file_dump' }
    })
    assert.deepStrictEqual(parseFallbackCommand('where are my diamonds?', 'Alex'), {
      name: 'storage_manage',
      args: { action: 'find', item: 'diamonds' }
    })
  })

  it('parses broad Blocks/Items signs, classifies stone walls, sorts 6 categories cleanly across 3 unlabeled chests, and drops deleted sign rules', async () => {
    const blocksRule = parseSignLabel('Blocks')
    const itemsRule = parseSignLabel('Items')
    assert.strictEqual(blocksRule.role, 'group')
    assert.strictEqual(blocksRule.group, 'blocks')
    assert.strictEqual(itemsRule.role, 'group')
    assert.strictEqual(itemsRule.group, 'items')
    assert.strictEqual(itemMatchesChestRule('cobblestone', blocksRule), true)
    assert.strictEqual(itemMatchesChestRule('raw_iron', itemsRule), true)
    assert.strictEqual(itemMatchesChestRule('cobblestone', itemsRule), false)
    assert.strictEqual(classifyItem('cobblestone_wall'), 'stone')

    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    navigate.movements = () => ({})
    const memPath = path.join(os.tmpdir(), `realm-ai-3chest-mem-${Date.now()}.json`)
    try {
      const chestContents = {
        '1,64,0': {
          capacity: 54,
          stacks: [
            { type: ITEM_IDS.cobblestone, name: 'cobblestone', metadata: 0, count: 64 },
            { type: ITEM_IDS.raw_iron, name: 'raw_iron', metadata: 0, count: 10 },
            { type: ITEM_IDS.cooked_beef, name: 'cooked_beef', metadata: 0, count: 8 }
          ]
        },
        '-1,64,0': {
          capacity: 54,
          stacks: [
            { type: ITEM_IDS.oak_log, name: 'oak_log', metadata: 0, count: 12 },
            { type: ITEM_IDS.redstone, name: 'redstone', metadata: 0, count: 16 },
            { type: ITEM_IDS.rotten_flesh, name: 'rotten_flesh', metadata: 0, count: 6 }
          ]
        },
        '0,64,1': {
          capacity: 54,
          stacks: [
            { type: ITEM_IDS.cobblestone_wall, name: 'cobblestone_wall', metadata: 0, count: 3 },
            { type: ITEM_IDS.diamond, name: 'diamond', metadata: 0, count: 4 },
            { type: ITEM_IDS.dirt, name: 'dirt', metadata: 0, count: 20 }
          ]
        }
      }

      const blocks = {
        '1,64,0': { name: 'chest' },
        '-1,64,0': { name: 'chest' },
        '0,64,1': { name: 'chest' },
        '1,65,0': { name: 'oak_wall_sign', signText: 'Blocks' }
      }
      const harness = makeRoomHarness({
        blocks,
        chestContents,
        botInventory: [{ name: 'iron_pickaxe', count: 1 }]
      })

      const mem = new MemoryStore(memPath)
      const firstSort = await sortStorageRoom(harness.agent, { memory: mem, radius: 6 })
      assert.strictEqual(firstSort.ok, true)
      assert.strictEqual(firstSort.categories.Blocks, 1)
      assert.strictEqual(mem.storageSummary().categories.Blocks, 1)
      const byCategory = findInStorage(mem, { category: 'stone' })
      assert.strictEqual(byCategory.ok, true)
      assert.ok(byCategory.locations.some(l => l.chestId === '1,64,0'))
      // Blocks chest (1,64,0) holds only block-group items
      const blockChestNames = chestContents['1,64,0'].stacks.map(s => s.name).sort()
      assert.deepStrictEqual(blockChestNames, ['cobblestone', 'cobblestone_wall', 'dirt', 'oak_log'])

      // Removing the Blocks sign updates memory on the next sort without keeping stale sign rules
      harness.setSignText('1,65,0', '')
      const afterSignRemoved = await sortStorageRoom(harness.agent, { memory: mem, radius: 6 })
      assert.strictEqual(afterSignRemoved.ok, true)
      const saved = mem.getStorage()
      assert.strictEqual(saved.schemaVersion, 2)
      assert.strictEqual(saved.chests['1,64,0'].fromSign, false)
    } finally {
      navigate.movements = origMovements
      fs.rmSync(memPath, { force: true })
    }
  })

  it('inherits column signs onto lower stacked chests without overriding direct signs or copper chests, and reports nearbyContainerCount', () => {
    const { buildWorldState } = require('../src/state')
    const harness = makeRoomHarness({
      blocks: {
        // Column 1 (x=2): top & bottom chests; sign only at y=76 above top chest -> both get Stone
        '2,74,2': { name: 'chest', getProperties: () => ({ facing: 'south' }) },
        '2,75,2': { name: 'chest', getProperties: () => ({ facing: 'south' }) },
        '2,76,2': { name: 'oak_wall_sign', getSignText: () => ['Stone'] },
        // Column 2 (x=4): top has Stone at y=76, bottom has direct Ores sign at (4,74,3) -> keeps Ores
        '4,74,2': { name: 'chest', getProperties: () => ({ facing: 'south' }) },
        '4,75,2': { name: 'chest', getProperties: () => ({ facing: 'south' }) },
        '4,76,2': { name: 'oak_wall_sign', getSignText: () => ['Stone'] },
        '4,74,3': { name: 'oak_wall_sign', getSignText: () => ['Ores'] },
        // Weathered copper chest stacked below another chest does NOT inherit sign
        '6,74,2': { name: 'weathered_copper_chest', getProperties: () => ({}) },
        '6,75,2': { name: 'chest', getProperties: () => ({}) },
        '6,76,2': { name: 'oak_wall_sign', getSignText: () => ['Wood'] }
      },
      chestContents: {},
      botInventory: []
    })
    harness.agent.bot.entity.position = new Vec3(3.5, 74, 4.5)
    harness.agent.bot.registry = {
      blocksByName: { chest: { id: 54 }, weathered_copper_chest: { id: 55 } },
      itemsByName: {}
    }
    harness.agent.bot.findBlocks = () => [
      new Vec3(2, 74, 2), new Vec3(2, 75, 2),
      new Vec3(4, 74, 2), new Vec3(4, 75, 2),
      new Vec3(6, 74, 2), new Vec3(6, 75, 2)
    ]
    const containers = discoverStorageContainers(harness.agent.bot, { radius: 8 })
    const byId = Object.fromEntries(containers.map(c => [c.id, c]))

    assert.strictEqual(byId['2,75,2'].sign.parsed.category, 'stone')
    assert.strictEqual(byId['2,74,2'].sign.parsed.category, 'stone')
    assert.strictEqual(byId['2,74,2'].sign.inheritedFromColumn, true)

    assert.strictEqual(byId['4,75,2'].sign.parsed.category, 'stone')
    assert.strictEqual(byId['4,74,2'].sign.parsed.category, 'ores')
    assert.ok(!byId['4,74,2'].sign.inheritedFromColumn)

    assert.strictEqual(byId['6,75,2'].sign.parsed.category, 'wood')
    assert.strictEqual(byId['6,74,2'].isCopper, true)
    assert.strictEqual(byId['6,74,2'].sign.parsed, null)

    const ws = buildWorldState(harness.agent)
    assert.ok(ws.nearbyContainerCount >= 5)
  })

  it('routes Stairs and Slabs and Dirt/Earth signs cleanly ahead of Stone without breaking Stone & Earth', async () => {
    const stairsRule = parseSignLabel('Stairs and Slabs')
    const dirtRule = parseSignLabel('Dirt')
    const earthRule = parseSignLabel('Earth')
    const stoneRule = parseSignLabel('Stone')
    const stoneEarthRule = parseSignLabel('Stone & Earth')

    assert.strictEqual(stairsRule.role, 'pattern')
    assert.strictEqual(stairsRule.patternId, 'stairs_slabs')
    assert.strictEqual(dirtRule.role, 'pattern')
    assert.strictEqual(dirtRule.patternId, 'earth_dirt')
    assert.strictEqual(earthRule.role, 'pattern')
    assert.strictEqual(earthRule.patternId, 'earth_dirt')
    assert.strictEqual(stoneRule.role, 'category')
    assert.strictEqual(stoneRule.category, 'stone')
    assert.strictEqual(stoneEarthRule.role, 'category')
    assert.strictEqual(stoneEarthRule.category, 'stone')

    assert.strictEqual(itemMatchesChestRule('stone_stairs', stairsRule), true)
    assert.strictEqual(itemMatchesChestRule('granite_slab', stairsRule), true)
    assert.strictEqual(itemMatchesChestRule('cobblestone_wall', stairsRule), true)
    assert.strictEqual(itemMatchesChestRule('oak_stairs', stairsRule), true)
    assert.strictEqual(itemMatchesChestRule('cobblestone', stairsRule), false)
    assert.strictEqual(itemMatchesChestRule('dirt', stairsRule), false)

    assert.strictEqual(itemMatchesChestRule('dirt', dirtRule), true)
    assert.strictEqual(itemMatchesChestRule('gravel', earthRule), true)
    assert.strictEqual(itemMatchesChestRule('sand', dirtRule), true)
    assert.strictEqual(itemMatchesChestRule('clay_ball', earthRule), true)
    assert.strictEqual(itemMatchesChestRule('cobblestone', dirtRule), false)
    assert.strictEqual(itemMatchesChestRule('andesite', earthRule), false)
    assert.strictEqual(itemMatchesChestRule('stone_stairs', dirtRule), false)

    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    navigate.movements = () => ({})
    const memPath = path.join(os.tmpdir(), `realm-ai-subrules-mem-${Date.now()}.json`)
    try {
      const chestContents = {
        '1,64,0': {
          capacity: 54,
          stacks: [
            { type: ITEM_IDS.cobblestone, name: 'cobblestone', metadata: 0, count: 32 },
            { type: ITEM_IDS.dirt, name: 'dirt', metadata: 0, count: 16 }
          ]
        },
        '-1,64,0': {
          capacity: 54,
          stacks: [
            { type: ITEM_IDS.stone_stairs, name: 'stone_stairs', metadata: 0, count: 12 },
            { type: ITEM_IDS.andesite, name: 'andesite', metadata: 0, count: 24 }
          ]
        },
        '0,64,1': {
          capacity: 54,
          stacks: [
            { type: ITEM_IDS.granite_slab, name: 'granite_slab', metadata: 0, count: 8 },
            { type: ITEM_IDS.gravel, name: 'gravel', metadata: 0, count: 14 },
            { type: ITEM_IDS.sand, name: 'sand', metadata: 0, count: 10 },
            { type: ITEM_IDS.cobblestone_wall, name: 'cobblestone_wall', metadata: 0, count: 6 }
          ]
        },
        '0,64,-1': {
          capacity: 54,
          stacks: [
            { type: ITEM_IDS.oak_stairs, name: 'oak_stairs', metadata: 0, count: 4 },
            { type: ITEM_IDS.clay_ball, name: 'clay_ball', metadata: 0, count: 5 }
          ]
        }
      }

      const harness = makeRoomHarness({
        blocks: {
          '1,64,0': { name: 'chest' },
          '1,65,0': { name: 'oak_wall_sign', signText: 'Stairs and Slabs' },
          '-1,64,0': { name: 'chest' },
          '-1,65,0': { name: 'oak_wall_sign', signText: 'Dirt' },
          '0,64,1': { name: 'chest' },
          '0,65,1': { name: 'oak_wall_sign', signText: 'Stone' },
          '0,64,-1': { name: 'copper_chest' },
          '0,65,-1': { name: 'oak_wall_sign', signText: 'Dump' }
        },
        chestContents,
        botInventory: [{ name: 'iron_pickaxe', count: 1 }]
      })

      const mem = new MemoryStore(memPath)
      const res = await sortStorageRoom(harness.agent, { memory: mem, radius: 6 })
      assert.strictEqual(res.ok, true)

      assert.deepStrictEqual(
        chestContents['1,64,0'].stacks.map(s => s.name).sort(),
        ['cobblestone_wall', 'granite_slab', 'oak_stairs', 'stone_stairs']
      )
      assert.deepStrictEqual(
        chestContents['-1,64,0'].stacks.map(s => s.name).sort(),
        ['clay_ball', 'dirt', 'gravel', 'sand']
      )
      assert.deepStrictEqual(
        chestContents['0,64,1'].stacks.map(s => s.name).sort(),
        ['andesite', 'cobblestone']
      )
      assert.strictEqual(chestContents['0,64,-1'].stacks.length, 0)
    } finally {
      navigate.movements = origMovements
      fs.rmSync(memPath, { force: true })
    }
  })

  it('blacklists unreachable behind-wall containers after first failure without retrying across passes', async () => {
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    const origGoto = navigate.goto
    navigate.movements = () => ({})
    let wallGotoAttempts = 0
    let wallOpenAttempts = 0
    navigate.goto = async (bot, goal) => {
      if (goal && goal.x === 7 && goal.z === 7) {
        wallGotoAttempts++
        throw new Error('GotoTimeout')
      }
    }

    const memPath = path.join(os.tmpdir(), `realm-ai-unreachable-mem-${Date.now()}.json`)
    try {
      const chestContents = {
        '1,64,0': {
          capacity: 27,
          stacks: [{ type: ITEM_IDS.cobblestone, name: 'cobblestone', metadata: 0, count: 16 }]
        },
        '-1,64,0': {
          capacity: 27,
          stacks: [{ type: ITEM_IDS.raw_iron, name: 'raw_iron', metadata: 0, count: 10 }]
        },
        '7,64,7': {
          capacity: 27,
          stacks: [{ type: ITEM_IDS.diamond, name: 'diamond', metadata: 0, count: 2 }]
        }
      }

      const harness = makeRoomHarness({
        blocks: {
          '1,64,0': { name: 'chest' },
          '1,65,0': { name: 'oak_wall_sign', signText: 'Ores' },
          '-1,64,0': { name: 'chest' },
          '-1,65,0': { name: 'oak_wall_sign', signText: 'Stone' },
          '7,64,7': { name: 'chest' }
        },
        chestContents,
        botInventory: [{ name: 'iron_pickaxe', count: 1 }]
      })

      const origOpen = harness.bot.openContainer
      harness.bot.openContainer = async (block) => {
        if (block?.position?.x === 7 && block?.position?.z === 7) wallOpenAttempts++
        return origOpen(block)
      }

      const mem = new MemoryStore(memPath)
      const res = await sortStorageRoom(harness.agent, { memory: mem, radius: 12 })
      assert.strictEqual(res.ok, true)
      assert.strictEqual(res.unreachableChests, 1)
      assert.strictEqual(wallGotoAttempts, 1)
      assert.strictEqual(wallOpenAttempts, 0)
      assert.deepStrictEqual(chestContents['1,64,0'].stacks.map(s => s.name), ['raw_iron'])
      assert.deepStrictEqual(chestContents['-1,64,0'].stacks.map(s => s.name), ['cobblestone'])
      assert.strictEqual(mem.getStorage().chests['7,64,7'].unreachable, true)
    } finally {
      navigate.movements = origMovements
      navigate.goto = origGoto
      fs.rmSync(memPath, { force: true })
    }
  })

  it('classifies Bedrock 1.26.60 items, avoids dump false positives, handles English plurals cleanly, and enforces wall-sign facing', () => {
    assert.strictEqual(classifyItem('poplar_planks'), 'wood')
    assert.strictEqual(classifyItem('poplar_sapling'), 'wood')
    assert.strictEqual(classifyItem('dirt_with_roots'), 'stone')
    assert.strictEqual(classifyItem('stonecutter_block'), 'tools')
    assert.strictEqual(classifyItem('iron_nautilus_armor'), 'tools')
    assert.strictEqual(classifyItem('bundle'), 'tools')
    assert.strictEqual(classifyItem('copper_torch'), 'decor')
    assert.strictEqual(classifyItem('copper_golem_statue'), 'decor')
    assert.strictEqual(classifyItem('pitcher_pod'), 'food')

    assert.strictEqual(parseSignLabel('Deposit')?.role, 'dump')
    assert.strictEqual(parseSignLabel('Input')?.role, 'dump')
    assert.notStrictEqual(parseSignLabel('Ore Deposit')?.role, 'dump')
    assert.notStrictEqual(parseSignLabel('Smelter Input')?.role, 'dump')

    assert.ok(parseSignLabel('Torches').itemTokens.includes('torch'))
    assert.ok(parseSignLabel('Potatoes').itemTokens.includes('potato'))
    assert.ok(parseSignLabel('Sweet Berries').itemTokens.includes('sweet_berry'))
    const leavesSign = parseSignLabel('Oak Leaves')
    assert.ok(leavesSign.itemTokens.includes('oak_leaves'))
    assert.ok(!leavesSign.itemTokens.includes('oak_leave'))

    // Whitespace front text falls back to back text; facing_direction=5 attaches wall_sign at 1,64,0 to chest at 0,64,0 (NOT 2,64,0)
    const { bot } = makeRoomHarness({
      blocks: {
        '0,64,0': { name: 'chest' },
        '2,64,0': { name: 'chest' },
        '1,64,0': {
          name: 'oak_wall_sign',
          getSignText: () => ['   ', 'Stone'],
          getProperties: () => ({ facing_direction: 5 })
        }
      },
      chestContents: {},
      botInventory: []
    })
    const containers = discoverStorageContainers(bot, { radius: 6 })
    const c0 = containers.find(c => c.id === '0,64,0')
    const c2 = containers.find(c => c.id === '2,64,0')
    assert.strictEqual(c0?.sign?.parsed?.category, 'stone')
    assert.strictEqual(c2?.sign?.parsed, null)
  })

  it('preserves multi-room and cross-dimension storage indexes, isolates shuttle NBT, eliminates Tier 7/9 ping-pong, and hydrates signs before labeling', async () => {
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    navigate.movements = () => ({})
    const memPath = path.join(os.tmpdir(), `realm-ai-p3-storage-${Date.now()}.json`)
    try {
      // 1. Shuttle NBT isolation: enchanted books with distinct NBT never merge
      const shuttle = createShuttleBag()
      shuttle.add({ type: 403, name: 'enchanted_book', metadata: 0, nbt: { ench: [{ id: 34 }] } }, 1)
      shuttle.add({ type: 403, name: 'enchanted_book', metadata: 0, nbt: { ench: [{ id: 70 }] } }, 1)
      assert.strictEqual(shuttle.entries().length, 2)

      // 2. Non-wiping multi-room & multi-dimension scan + rescanOnMiss: false + maxDistance
      const mem = new MemoryStore(memPath)
      const roomAContents = {
        '1,64,0': { capacity: 27, stacks: [{ type: ITEM_IDS.diamond, name: 'diamond', metadata: 0, count: 4 }] }
      }
      const harnessA = makeRoomHarness({
        blocks: { '1,64,0': { name: 'chest' }, '1,65,0': { name: 'oak_wall_sign', signText: 'Ores' } },
        chestContents: roomAContents,
        botInventory: []
      })
      harnessA.bot.game = { dimension: 'overworld' }
      await scanStorageRoom(harnessA.agent, { memory: mem, radius: 6 })

      const roomBContents = {
        '100,64,100': { capacity: 27, stacks: [{ type: ITEM_IDS.raw_iron, name: 'raw_iron', metadata: 0, count: 12 }] }
      }
      const harnessB = makeRoomHarness({
        blocks: { '100,64,100': { name: 'chest' } },
        chestContents: roomBContents,
        botInventory: []
      })
      harnessB.bot.entity.position = new Vec3(99.5, 64, 100.5)
      harnessB.bot.game = { dimension: 'overworld' }
      await scanStorageRoom(harnessB.agent, { memory: mem, radius: 6 })

      const netherContents = {
        '1,64,0': { capacity: 27, stacks: [{ type: ITEM_IDS.oak_log, name: 'oak_log', metadata: 0, count: 8 }] }
      }
      const harnessNether = makeRoomHarness({
        blocks: { '2,64,0': { name: 'chest' } },
        chestContents: { '2,64,0': netherContents['1,64,0'] },
        botInventory: []
      })
      harnessNether.bot.game = { dimension: 'the_nether' }
      await scanStorageRoom(harnessNether.agent, { memory: mem, radius: 6 })

      assert.strictEqual(findInStorage(mem, { item: 'diamond', dimension: 'overworld' }).totalCount, 4)
      assert.strictEqual(findInStorage(mem, { item: 'raw_iron', dimension: 'overworld' }).totalCount, 12)
      assert.strictEqual(findInStorage(mem, { item: 'oak_log', dimension: 'overworld' }).ok, false)
      assert.strictEqual(findInStorage(mem, { item: 'oak_log', dimension: 'the_nether' }).totalCount, 8)

      let findCallsOnMiss = 0
      harnessB.bot.findBlocks = () => { findCallsOnMiss++; return [] }
      const skippedRescan = await fetchFromStorage(harnessB.agent, { memory: mem, item: 'emerald', rescanOnMiss: false })
      assert.strictEqual(skippedRescan.ok, false)
      assert.strictEqual(findCallsOnMiss, 0)

      const farFiltered = await fetchFromStorage(harnessB.agent, { memory: mem, item: 'diamond', maxDistance: 10, rescanOnMiss: false })
      assert.strictEqual(farFiltered.ok, false)

      // 3. No Tier 9 ping-pong into wrong empty signed chest + ghost-item reconciliation + labelStorageSigns hydration
      const sortContents = {
        '1,64,0': { capacity: 27, stacks: [] }, // empty signed Ores chest
        '-1,64,0': {
          capacity: 27,
          stacks: [
            { type: ITEM_IDS.oak_log, name: 'oak_log', metadata: 0, count: 8 },
            { type: ITEM_IDS.cobblestone, name: 'cobblestone', metadata: 0, count: 16 }
          ]
        },
        '0,64,1': { capacity: 27, stacks: [{ type: ITEM_IDS.dirt, name: 'dirt', metadata: 0, count: 4 }] }
      }
      const sortHarness = makeRoomHarness({
        blocks: {
          '1,64,0': { name: 'chest' },
          '1,65,0': { name: 'oak_wall_sign', signText: 'Ores' },
          '-1,64,0': { name: 'chest' },
          '-1,65,0': { name: 'oak_wall_sign', signText: 'Wood' },
          '0,64,1': { name: 'chest' },
          '0,65,1': { name: 'oak_wall_sign', signText: '' }
        },
        chestContents: sortContents,
        botInventory: [{ name: 'iron_pickaxe', count: 1 }]
      })
      const sortMem = new MemoryStore(`${memPath}.sort`)
      const labelRes = await labelStorageSigns(sortHarness.agent, { memory: sortMem, radius: 6 })
      assert.strictEqual(labelRes.signsLabeled, 1)
      assert.strictEqual(sortHarness.updateSignCalls[0].text, 'Stone & Earth')

      const sortRes = await sortStorageRoom(sortHarness.agent, { memory: sortMem, radius: 6 })
      assert.strictEqual(sortRes.ok, true)
      assert.strictEqual(sortContents['1,64,0'].stacks.length, 0, 'empty signed Ores chest must not receive cobblestone')
      assert.ok(sortContents['0,64,1'].stacks.some(s => s.name === 'cobblestone' && s.count === 16))
      fs.rmSync(`${memPath}.sort`, { force: true })
    } finally {
      navigate.movements = origMovements
      fs.rmSync(memPath, { force: true })
    }
  })

  it('skips a failing withdraw stack in a copper dump chest and still sorts and files remaining items', async () => {
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    navigate.movements = () => ({})
    const memPath = path.join(os.tmpdir(), `realm-ai-copper-skip-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      const chestContents = {
        '0,64,1': {
          capacity: 27,
          stacks: [
            { type: 9999, name: 'poplar_fence', metadata: 0, count: 1 },
            { type: ITEM_IDS.cobblestone, name: 'cobblestone', metadata: 0, count: 12 },
            { type: ITEM_IDS.oak_log, name: 'oak_log', metadata: 0, count: 8 }
          ]
        },
        '1,64,0': { capacity: 27, stacks: [] },
        '-1,64,0': { capacity: 27, stacks: [] }
      }
      const harness = makeRoomHarness({
        blocks: {
          '0,64,1': { name: 'oxidized_copper_chest' },
          '1,64,0': { name: 'chest' },
          '1,65,0': { name: 'oak_wall_sign', signText: 'Stone' },
          '-1,64,0': { name: 'chest' },
          '-1,65,0': { name: 'oak_wall_sign', signText: 'Wood' }
        },
        chestContents,
        botInventory: [{ name: 'iron_pickaxe', count: 1 }]
      })
      const origOpen = harness.bot.openContainer.bind(harness.bot)
      harness.bot.openContainer = async (block) => {
        const win = await origOpen(block)
        const origWithdraw = win.withdraw.bind(win)
        win.withdraw = async (itemType, metadata, count, nbt) => {
          if (itemType === 9999) throw new Error('Simulated custom add-on item withdraw failure')
          return origWithdraw(itemType, metadata, count, nbt)
        }
        return win
      }

      const sortRes = await sortStorageRoom(harness.agent, { memory: mem, radius: 6 })
      assert.strictEqual(sortRes.ok, true)
      assert.ok(chestContents['1,64,0'].stacks.some(s => s.name === 'cobblestone' && s.count === 12), 'cobblestone should be sorted into Stone chest despite slot-0 failure')
      assert.ok(chestContents['-1,64,0'].stacks.some(s => s.name === 'oak_log' && s.count === 8), 'oak_log should be sorted into Wood chest despite slot-0 failure')
      assert.strictEqual(chestContents['0,64,1'].stacks.length, 1, 'only the failing stack should remain in the copper chest')
      assert.strictEqual(chestContents['0,64,1'].stacks[0].name, 'poplar_fence')

      // Refill dump chest with another failing stack at slot 0 + a valid stack, and verify fileDumpChest also skips slot 0
      chestContents['0,64,1'].stacks.push({ type: ITEM_IDS.dirt, name: 'dirt', metadata: 0, count: 6 })
      const fileRes = await fileDumpChest(harness.agent, { memory: mem, radius: 6 })
      assert.strictEqual(fileRes.ok, true)
      assert.strictEqual(fileRes.moved, 6)
      assert.ok(chestContents['1,64,0'].stacks.some(s => s.name === 'dirt' && s.count === 6), 'dirt should be filed from dump chest despite failing slot 0')
      assert.strictEqual(chestContents['0,64,1'].stacks.length, 1)
    } finally {
      navigate.movements = origMovements
      fs.rmSync(memPath, { force: true })
    }
  })

  it('honors category filter on unloadToStorageRoom and keeps an emergency plank/stick reserve', async () => {
    const { unloadToStorageRoom } = require('../src/storage')
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    navigate.movements = () => ({})
    const memPath = path.join(os.tmpdir(), `realm-ai-unload-cat-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      const chestContents = {
        '1,64,0': { capacity: 27, stacks: [] },
        '-1,64,0': { capacity: 27, stacks: [] }
      }
      const harness = makeRoomHarness({
        blocks: {
          '1,64,0': { name: 'chest' },
          '1,65,0': { name: 'oak_wall_sign', signText: 'Stone' },
          '-1,64,0': { name: 'chest' },
          '-1,65,0': { name: 'oak_wall_sign', signText: 'Wood' }
        },
        chestContents,
        botInventory: [
          { type: ITEM_IDS.oak_log, name: 'oak_log', metadata: 0, count: 32 },
          { type: ITEM_IDS.spruce_planks, name: 'spruce_planks', metadata: 0, count: 12 },
          { type: ITEM_IDS.cobblestone, name: 'cobblestone', metadata: 0, count: 48 }
        ]
      })

      const res = await unloadToStorageRoom(harness.agent, { memory: mem, radius: 6, category: 'wood' })
      assert.strictEqual(res.ok, true)
      assert.strictEqual(res.deposited.oak_log, 32, 'should unload oak_log into Wood chest')
      assert.strictEqual(res.deposited.spruce_planks, 4, 'should unload excess planks while keeping 8 emergency planks')
      assert.strictEqual(res.deposited.cobblestone, undefined, 'must NOT unload cobblestone when category="wood"')
      assert.strictEqual(chestContents['1,64,0'].stacks.length, 0, 'Stone chest must remain untouched on wood-only unload')
      assert.ok(chestContents['-1,64,0'].stacks.some(s => s.name === 'oak_log' && s.count === 32))
      const leftPlanks = harness.bot.inventory.items().find(i => i.name === 'spruce_planks')
      assert.strictEqual(leftPlanks?.count, 8, 'must retain 8 emergency planks')
      const leftCobble = harness.bot.inventory.items().find(i => i.name === 'cobblestone')
      assert.strictEqual(leftCobble?.count, 48, 'cobblestone must stay in inventory')
    } finally {
      navigate.movements = origMovements
      fs.rmSync(memPath, { force: true })
    }
  })

  it('auto-indexes opened chests via recordOpenedChest/containerAction and sorts findInStorage nearest-first', async () => {
    const { containerAction } = require('../src/skills/containers')
    const { recordOpenedChest } = require('../src/storage')
    const navigate = require('@bedboo/agent/src/skills/navigate')
    const origMovements = navigate.movements
    const origGoto = navigate.goto
    navigate.movements = () => ({})
    navigate.goto = async () => {}
    const memPath = path.join(os.tmpdir(), `realm-ai-opened-index-${Date.now()}.json`)
    try {
      const mem = new MemoryStore(memPath)
      const chestPos = new Vec3(2, 64, 0)
      const farPos = new Vec3(40, 64, 0)
      const nearPos = new Vec3(5, 64, 0)
      const openBot = {
        game: { dimension: 'overworld' },
        entity: { position: new Vec3(0, 64, 0) },
        loadPlugin: () => {},
        pathfinder: { setGoal: () => {}, setMovements: () => {} },
        registry: { blocksByName: { chest: { id: 54 } } },
        blockAt: (p) => {
          const f = p.floored ? p.floored() : new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
          if (f.equals(chestPos)) return { name: 'chest', position: f, boundingBox: 'block' }
          return { name: 'air', position: f, boundingBox: 'empty' }
        },
        inventory: { items: () => [], slots: new Array(46).fill(null), emptySlotCount: () => 36 },
        openContainer: async () => ({
          inventoryStart: 27,
          slots: new Array(63).fill(null),
          containerItems: () => [{ type: ITEM_IDS.oak_planks || 5, name: 'oak_planks', count: 32 }],
          close: async () => {}
        })
      }

      const inspectRes = await containerAction({ bot: openBot }, { action: 'inspect', x: 2, y: 64, z: 0, memory: mem })
      assert.strictEqual(inspectRes.ok, true)
      assert.strictEqual(findInStorage(mem, { item: 'oak_planks' }).totalCount, 32, 'containerAction must auto-index opened chest into memory')

      // Record a far chest and a closer chest and verify nearest-first ordering
      recordOpenedChest(mem, openBot, { name: 'chest', position: farPos }, [{ name: 'oak_log', count: 16 }])
      recordOpenedChest(mem, openBot, { name: 'chest', position: nearPos }, [{ name: 'oak_log', count: 8 }])
      const ordered = findInStorage(mem, { item: 'oak_log', origin: { x: 4, y: 64, z: 0 } })
      assert.strictEqual(ordered.locations.length, 2)
      assert.strictEqual(ordered.locations[0].chestId, '5,64,0', 'nearest chest must be returned first')
      assert.strictEqual(ordered.locations[1].chestId, '40,64,0')
    } finally {
      navigate.movements = origMovements
      navigate.goto = origGoto
      fs.rmSync(memPath, { force: true })
    }
  })
})
