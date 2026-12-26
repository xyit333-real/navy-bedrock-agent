'use strict'

const TOOL_DEFINITIONS = [
  {
    name: 'say',
    description: 'Send a short message in Realm chat (<120 chars).',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Chat text' }
      },
      required: ['message']
    }
  },
  {
    name: 'obtain_item',
    description: 'Obtain items (tools, blocks, food, etc.) via gathering, mining, crafting, smelting, or hunting prerequisites.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Minecraft item ID' },
        count: { type: 'integer', description: 'Amount (default 1)' }
      },
      required: ['item']
    }
  },
  {
    name: 'mine_blocks',
    description: 'Mine ores or stone (coal, raw_iron, diamond, cobblestone, etc.).',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Item/ore to mine' },
        count: { type: 'integer', description: 'Amount (default 4)' }
      },
      required: ['item']
    }
  },
  {
    name: 'gather_blocks',
    description: 'Gather surface blocks (e.g. "log", sand, gravel, dirt, leaf_litter).',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Block/item name' },
        count: { type: 'integer', description: 'Amount (default 6)' }
      },
      required: ['item']
    }
  },
  {
    name: 'craft_item',
    description: 'Craft an item from carried ingredients.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Item ID' },
        count: { type: 'integer', description: 'Amount (default 1)' }
      },
      required: ['item']
    }
  },
  {
    name: 'smelt_item',
    description: 'Smelt items in a furnace (e.g. iron_ingot, cooked_beef, glass, charcoal).',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Smelted output item ID' },
        count: { type: 'integer', description: 'Amount (default 1)' }
      },
      required: ['item']
    }
  },
  {
    name: 'build_structure',
    description: 'Build a survival blueprint (e.g. "house5x5"), gathering missing materials.',
    parameters: {
      type: 'object',
      properties: {
        blueprint: { type: 'string', description: 'Blueprint name (e.g. house5x5)' }
      },
      required: ['blueprint']
    }
  },
  {
    name: 'go_to_player',
    description: 'Walk/pathfind to a player.',
    parameters: {
      type: 'object',
      properties: {
        username: { type: 'string', description: 'Player gamertag' },
        range: { type: 'integer', description: 'Stop radius (default 2)' }
      },
      required: ['username']
    }
  },
  {
    name: 'go_to_position',
    description: 'Walk/pathfind to coordinates (x, y, z).',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
        range: { type: 'integer', description: 'Stop radius (default 2)' }
      },
      required: ['x', 'y', 'z']
    }
  },
  {
    name: 'follow_player',
    description: 'Continuously follow and protect a player until stopped.',
    parameters: {
      type: 'object',
      properties: {
        username: { type: 'string', description: 'Player gamertag' },
        range: { type: 'integer', description: 'Follow distance (default 3)' }
      },
      required: ['username']
    }
  },
  {
    name: 'guard',
    description: 'Continuously defend a player or current area against hostile mobs.',
    parameters: {
      type: 'object',
      properties: {
        username: { type: 'string', description: 'Optional player gamertag' },
        radius: { type: 'integer', description: 'Engage radius (default 14)' }
      }
    }
  },
  {
    name: 'get_food',
    description: 'Hunt animals and cook meat for rations.',
    parameters: {
      type: 'object',
      properties: {
        min: { type: 'integer', description: 'Min food points (default 12)' }
      }
    }
  },
  {
    name: 'hunt_mobs',
    description: 'Hunt passive mobs for drops (wool, leather, beef, feather).',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Drop item name' },
        count: { type: 'integer', description: 'Target count (default 3)' }
      },
      required: ['item']
    }
  },
  {
    name: 'fish',
    description: 'Go to nearby water and catch fish.',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'integer', description: 'Target fish (default 2)' }
      }
    }
  },
  {
    name: 'explore',
    description: 'Explore outward in a spiral.',
    parameters: {
      type: 'object',
      properties: {
        maxDistance: { type: 'integer', description: 'Max distance (default 96)' }
      }
    }
  },
  {
    name: 'sleep_or_shelter',
    description: 'Sleep at night, build shelter, or click a nearby bed to claim respawn (claimSpawn:true).',
    parameters: {
      type: 'object',
      properties: {
        shelter: { type: 'boolean', description: 'Allow temporary shelter (default true)' },
        claimSpawn: { type: 'boolean', description: 'True to set spawn at nearby bed' }
      }
    }
  },
  {
    name: 'surface',
    description: 'Climb or pillar out of a cave back to open sky.',
    parameters: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'drop_items',
    description: 'Walk to a player and drop one or more carried items.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Single item name' },
        items: { type: 'array', items: { type: 'string' }, description: 'Multiple item names to drop' },
        count: { type: 'integer', description: 'Count (0/-1 = all; default 1 for item, 0 for items)' },
        toPlayer: { type: 'string', description: 'Target player gamertag' }
      }
    }
  },
  {
    name: 'farm_crops',
    description: 'Harvest mature crops, plant seeds, and/or till dirt/grass with a hoe.',
    parameters: {
      type: 'object',
      properties: {
        crop: { type: 'string', description: 'wheat, carrots, potatoes, beetroot, or any (default any)' },
        mode: { type: 'string', description: '"both", "harvest", or "plant" (default both)' },
        till: { type: 'boolean', description: 'Till nearby dirt/grass first (default false)' },
        count: { type: 'integer', description: 'Max crops (default 16)' },
        replant: { type: 'boolean', description: 'Replant after harvest (default true)' }
      }
    }
  },
  {
    name: 'compost_items',
    description: 'Deposit compostable items (leaf_litter, seeds, etc.) into a nearby composter.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Preferred item (default leaf_litter)' },
        count: { type: 'integer', description: 'Count (default 16)' }
      }
    }
  },
  {
    name: 'remember',
    description: 'Save a player nickname, note/coordinate, or behavior rule.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: '"nickname", "note", or "rule"' },
        key: { type: 'string', description: 'Gamertag, note key, or rule (stayNearPlayers/maxWanderRadius)' },
        value: { type: 'string', description: 'Stored value' }
      },
      required: ['kind', 'key', 'value']
    }
  },
  {
    name: 'chest_interact',
    description: 'Inspect, withdraw ("essentials", "mining_kit", "food", "all", or item), or deposit (item, "mined_valuables", category, "all", "surplus") on nearest, supply, home, or targeted container.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"inspect", "withdraw", or "deposit"' },
        item: { type: 'string', description: 'Item name, "essentials", "mining_kit", "food", "mined_valuables", category, "all", or "surplus"' },
        chest: { type: 'string', description: 'Optional target preset: "supply", "home", "dump", "copper", or "nearest"' },
        count: { type: 'integer', description: 'Optional max count' },
        x: { type: 'number', description: 'Optional chest X' },
        y: { type: 'number', description: 'Optional chest Y' },
        z: { type: 'number', description: 'Optional chest Z' }
      },
      required: ['action']
    }
  },
  {
    name: 'use_boat',
    description: 'Board, dismount, place, place_and_board, or row a boat.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"board", "dismount", "place", "place_and_board", or "row"' },
        username: { type: 'string', description: 'Optional player gamertag' },
        x: { type: 'number', description: 'Optional row target X' },
        y: { type: 'number', description: 'Optional row target Y' },
        z: { type: 'number', description: 'Optional row target Z' }
      },
      required: ['action']
    }
  },
  {
    name: 'terraform_area',
    description: 'Flatten, clear, dig a horizontal tunnel, or fill terrain while skipping protected/structure blocks. Use dig_quarry for downward pit mines, shafts, or quarries.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', description: '"flatten", "clear", "tunnel", or "fill" (default flatten)' },
        width: { type: 'integer', description: 'Width (1-15 clear/flatten/fill, 1-5 tunnel)' },
        length: { type: 'integer', description: 'Length (1-15 clear/flatten/fill, 1-24 tunnel)' },
        height: { type: 'integer', description: 'Height (default 3)' },
        direction: { type: 'string', description: '"forward", "north", "south", "east", or "west"' },
        x: { type: 'number', description: 'Optional anchor X' },
        y: { type: 'number', description: 'Optional anchor Y' },
        z: { type: 'number', description: 'Optional anchor Z' },
        block: { type: 'string', description: 'Optional filler block' }
      }
    }
  },
  {
    name: 'dig_quarry',
    description: 'Dig a downward open-pit mine / quarry (width x length) layer by layer down to targetY (default -58 / bedrock) with a walkable perimeter spiral staircase. Automatically continues as a persistent multi-trip work order with chest deposits and pickaxe restocking until finished or stopped.',
    parameters: {
      type: 'object',
      properties: {
        width: { type: 'integer', description: 'Quarry width in blocks (3-16, default 9)' },
        length: { type: 'integer', description: 'Quarry length in blocks (3-16, default width)' },
        targetY: { type: 'integer', description: 'Destination bottom Y-level (-59 to 310, default -58 for bedrock)' },
        depth: { type: 'integer', description: 'Optional depth in layers downward instead of targetY (1-200)' },
        staircase: { type: 'boolean', description: 'Leave a walkable perimeter spiral staircase (default true)' },
        x: { type: 'number', description: 'Optional rim center X' },
        y: { type: 'number', description: 'Optional rim center Y' },
        z: { type: 'number', description: 'Optional rim center Z' }
      }
    }
  },
  {
    name: 'tend_animals',
    description: 'Breed/feed farm animals, shear sheep, or milk cows/goats.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"breed", "feed", "shear", "milk", or "all" (default breed)' },
        animal: { type: 'string', description: '"any", "cow", "sheep", "pig", "chicken", "rabbit", "goat", "horse", "mooshroom"' },
        count: { type: 'integer', description: 'Max animals (default 10)' },
        radius: { type: 'integer', description: 'Search radius (default 24)' }
      }
    }
  },
  {
    name: 'storage_manage',
    description: 'Manage storage room: unload, sort, file_dump, scan, find, fetch, set_dump, set_category, or label_signs (read-only unless explicitly asked).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"unload", "sort", "file_dump", "scan", "find", "fetch", "set_dump", "set_category", or "label_signs"' },
        item: { type: 'string', description: 'Item query for find/fetch/set_category, or optional filter for unload (e.g. "log")' },
        category: { type: 'string', description: 'Category for find/set_category/unload filter: tools, ores, stone, wood, food, redstone, mobs, potions, nether_end, decor, misc' },
        count: { type: 'integer', description: 'Fetch count (default 1; 0 for stack)' },
        deliverTo: { type: 'string', description: 'Optional player to deliver fetched items to' },
        radius: { type: 'integer', description: 'Room radius (default 12)' },
        labelSigns: { type: 'boolean', description: 'True ONLY if explicitly asked to write signs (default false)' },
        overwriteSigns: { type: 'boolean', description: 'Overwrite non-empty signs (default false)' },
        x: { type: 'number', description: 'Optional chest X' },
        y: { type: 'number', description: 'Optional chest Y' },
        z: { type: 'number', description: 'Optional chest Z' }
      },
      required: ['action']
    }
  },
  {
    name: 'place_torches',
    description: 'Light an area by placing carried torches at spacing.',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'integer', description: 'Max torches (default 6)' },
        spacing: { type: 'integer', description: 'Spacing in blocks (default 7)' },
        radius: { type: 'integer', description: 'Radius (default 18)' }
      }
    }
  },
  {
    name: 'strip_mine',
    description: 'Descend to optimal Y (any: current/entrance Y, coal/copper:48, iron:16, lapis:0, gold:-16, redstone/diamond:-58, emerald:96, quartz:64, debris:15), restock from supply chest, and auto-deposit mined ores/gems every 16 items.',
    parameters: {
      type: 'object',
      properties: {
        ore: { type: 'string', description: 'any (all ores & gems), coal, copper, iron, lapis, gold, redstone, diamond, emerald, quartz, nether_gold, ancient_debris' },
        count: { type: 'integer', description: 'Target ore/gem count (default 16)' },
        maxLength: { type: 'integer', description: 'Max tunnel length (default 48)' },
        direction: { type: 'string', description: 'forward, north, south, east, or west' },
        targetY: { type: 'integer', description: 'Optional override Y-level' }
      }
    }
  },
  {
    name: 'find_spawner',
    description: 'Scan loaded chunks and strip mine to locate a monster spawner (any, skeleton, zombie, spider, cave_spider, blaze, silverfish), save its coordinates to memory, and report back to the player.',
    parameters: {
      type: 'object',
      properties: {
        mobType: { type: 'string', description: 'Spawner mob type: any, skeleton, zombie, spider, cave_spider, blaze, silverfish, magma_cube (default any)' },
        maxDistance: { type: 'integer', description: 'Loaded-chunk scan radius in blocks (default 56)' },
        maxLength: { type: 'integer', description: 'Max strip-mine search steps if none nearby (default 96)' },
        direction: { type: 'string', description: 'forward, north, south, east, or west' },
        targetY: { type: 'integer', description: 'Optional Y-level override' },
        returnToPlayer: { type: 'boolean', description: 'Return to requesting player when found (default true)' }
      }
    }
  },
  {
    name: 'work_order',
    description: 'Start, resume, check, or cancel a persistent multi-trip resource quota (or continuous mining) with supply-chest restock, ore/gem deposits, and stone saving.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"start", "resume", "status", or "cancel"' },
        item: { type: 'string', description: 'Resource/ore for start ("any" for all ores/gems, iron, diamond, coal, copper, gold, redstone, lapis, log)' },
        targetCount: { type: 'integer', description: 'Total quota (default 64, 128 for any, or 512 for continuous "until stopped")' },
        targetY: { type: 'integer', description: 'Optional Y-level override for strip mining (e.g. 16 or -59)' },
        depositThreshold: { type: 'integer', description: 'Optional ore/gem batch size before supply-chest deposit (default 16)' },
        depositSurplus: { type: 'boolean', description: 'Deposit mined ores/stone/surplus between trips (default true)' }
      },
      required: ['action']
    }
  },
  {
    name: 'manage_zones',
    description: 'Manage mine entrance, strip-mine supply chest, and persistent no-dig protected zones.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"add_zone", "remove_zone", "list", "set_mine_entrance", "clear_mine_entrance", "set_supply_chest", or "clear_supply_chest"' },
        name: { type: 'string', description: 'Zone name for add_zone/remove_zone' },
        radius: { type: 'integer', description: 'Horizontal X/Z radius in blocks (4-128, default 24)' },
        yRadius: { type: 'integer', description: 'Optional vertical Y radius around center Y (2-256; omit for full height -64..320)' },
        x: { type: 'number', description: 'Optional center/entrance X' },
        y: { type: 'number', description: 'Optional center/entrance Y' },
        z: { type: 'number', description: 'Optional center/entrance Z' },
        x1: { type: 'number', description: 'Optional box corner 1 X' },
        y1: { type: 'number', description: 'Optional box corner 1 Y' },
        z1: { type: 'number', description: 'Optional box corner 1 Z' },
        x2: { type: 'number', description: 'Optional box corner 2 X' },
        y2: { type: 'number', description: 'Optional box corner 2 Y' },
        z2: { type: 'number', description: 'Optional box corner 2 Z' }
      },
      required: ['action']
    }
  },
  {
    name: 'deliver_item',
    description: 'Fetch requested item/stacks from carried stock or base storage (crafting if ingredients are stored) and deliver to a chest ("this chest"), player, or named landmark. Offers to mine/gather if storage is short.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Item or block ID (e.g. granite, log, oak_planks, torch — use "log" for generic logs/wood unless a species is specified)' },
        count: { type: 'integer', description: 'Total item count (e.g. 256 for 4 stacks, or -1 for all carried/available)' },
        stacks: { type: 'number', description: 'Optional stack count (e.g. 4 for 4 stacks = 256 for normal items)' },
        targetType: { type: 'string', description: '"chest", "player", or "landmark"' },
        toPlayer: { type: 'string', description: 'Target or requesting player gamertag' },
        landmark: { type: 'string', description: 'Optional destination landmark name' },
        x: { type: 'number', description: 'Optional target chest X' },
        y: { type: 'number', description: 'Optional target chest Y' },
        z: { type: 'number', description: 'Optional target chest Z' },
        allowCraft: { type: 'boolean', description: 'Craft from stored ingredients if short (default true)' }
      },
      required: ['item']
    }
  },
  {
    name: 'manage_landmarks',
    description: 'Save, remove, list, or travel to named world landmarks (project sites, quarries, farms, delivery chests, plus storage/home/mine).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"save", "remove", "list", or "go"' },
        name: { type: 'string', description: 'Landmark name' },
        kind: { type: 'string', description: '"landmark", "project_site", "quarry", "farm", or "delivery_chest"' },
        x: { type: 'number', description: 'Optional landmark X' },
        y: { type: 'number', description: 'Optional landmark Y' },
        z: { type: 'number', description: 'Optional landmark Z' }
      },
      required: ['action']
    }
  },
  {
    name: 'scan_area',
    description: 'Read-only loaded-chunk scout: summarize surroundings/creatures/biome or find specific blocks, biomes, or POIs without moving.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: '"summary", "blocks", "biome", "poi", or "entities"' },
        query: { type: 'string', description: 'Block, resource, or biome name (for blocks/biome scans)' },
        radius: { type: 'integer', description: 'Scan radius in blocks (default 64)' }
      }
    }
  },
  {
    name: 'what_can_i_craft',
    description: 'Read-only craftability check across carried inventory and indexed storage.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'Optional item ID to check; omit to list craftable items' },
        count: { type: 'integer', description: 'Desired quantity (default 1)' },
        includeStorage: { type: 'boolean', description: 'Include indexed storage items (default true)' }
      }
    }
  },
  {
    name: 'stop_current_task',
    description: 'Stop the active task and stand ready.',
    parameters: {
      type: 'object',
      properties: {}
    }
  }
]

const CONTINUOUS_TOOLS = new Set(['follow_player', 'guard'])

module.exports = {
  TOOL_DEFINITIONS,
  CONTINUOUS_TOOLS
}
