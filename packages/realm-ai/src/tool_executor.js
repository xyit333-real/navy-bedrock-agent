'use strict'
const inventory = require('@bedboo/agent/src/inventory')
const dig = require('@bedboo/agent/src/dig')
const restSkill = require('@bedboo/agent/src/skills/rest')
const { isNight } = restSkill
const { extractCoordsFromText } = require('./locator')
const { hasCarriedBed, countSupplyItems, isLogItemName, carriedEdibleFoodPoints, MINED_VALUABLE_ITEMS } = require('./skills/common')
const { countOrderItem, sumOrderDeposited, resolveBedCraftItem } = require('./survival_planner')
const {
  claimNearbyBed,
  runAgentSkill,
  walkToPosition,
  walkUpToSurfaceViaWaypoints,
  surfaceIfNeededFor,
  followPlayer,
  guardArea,
  goToPlayer,
  dropItems,
  farmCrops,
  compostItems,
  containerAction,
  boatAction,
  underOpenSkyIgnoringTrees,
  placeTorches,
  ensureTaskSupplies,
  pullMaterialsForObtain,
  terraformArea,
  digQuarry,
  tendAnimals,
  resolveOreStripSpec,
  stripMine,
  findSpawner,
  scanArea,
  whatCanICraft,
  deliverItem,
  normalizeDeliveryItemName,
  getItemStackSize
} = require('./skills')
const {
  discoverStorageContainers,
  scanStorageRoom,
  sortStorageRoom,
  fileDumpChest,
  findInStorage,
  fetchFromStorage,
  setDumpChest,
  setChestCategory,
  labelStorageSigns,
  unloadToStorageRoom
} = require('./storage')

const NO_HAND_MINING_MSG = 'Cannot dig stone underground with 0 pickaxes and no wood or reachable supply chests (bare-handed stone mining is disabled).'

const MINE_ALIASES = {
  iron: 'raw_iron',
  iron_ingot: 'raw_iron',
  iron_ore: 'raw_iron',
  copper: 'raw_copper',
  copper_ingot: 'raw_copper',
  copper_ore: 'raw_copper',
  gold: 'raw_gold',
  gold_ingot: 'raw_gold',
  gold_ore: 'raw_gold',
  stone: 'cobblestone',
  cobble: 'cobblestone',
  lapis: 'lapis_lazuli',
  lapis_ore: 'lapis_lazuli',
  diamonds: 'diamond',
  diamond_ore: 'diamond',
  emeralds: 'emerald',
  emerald_ore: 'emerald',
  coals: 'coal',
  coal_ore: 'coal',
  redstone_ore: 'redstone'
}

const SMELT_ALIASES = {
  iron: 'iron_ingot',
  raw_iron: 'iron_ingot',
  copper: 'copper_ingot',
  raw_copper: 'copper_ingot',
  gold: 'gold_ingot',
  raw_gold: 'gold_ingot',
  steak: 'cooked_beef',
  beef: 'cooked_beef',
  pork: 'cooked_porkchop',
  porkchop: 'cooked_porkchop',
  mutton: 'cooked_mutton',
  chicken: 'cooked_chicken',
  sand: 'glass',
  cobble: 'stone',
  cobblestone: 'stone'
}

const OBTAIN_CRAFT_ALIASES = {
  iron: 'iron_ingot',
  copper: 'copper_ingot',
  gold: 'gold_ingot',
  cobble: 'cobblestone',
  torches: 'torch',
  sticks: 'stick',
  lapis: 'lapis_lazuli',
  steak: 'cooked_beef',
  diamonds: 'diamond',
  emeralds: 'emerald'
}

const GATHER_ALIASES = {
  logs: 'log',
  wood: 'log',
  trees: 'log',
  cobble: 'cobblestone'
}

/**
 * Normalize raw LLM item strings (strip `minecraft:`, snake_case) and resolve common aliases by tool context.
 */
function normalizeItemAlias (rawItem, toolName = '') {
  if (rawItem === undefined || rawItem === null) return ''
  const clean = String(rawItem).trim().toLowerCase().replace(/^minecraft:/, '').replace(/[\s-]+/g, '_')
  if (!clean) return ''
  if (toolName === 'mine_blocks') return MINE_ALIASES[clean] || clean
  if (toolName === 'smelt_item') return SMELT_ALIASES[clean] || clean
  if (toolName === 'obtain_item' || toolName === 'craft_item') return OBTAIN_CRAFT_ALIASES[clean] || clean
  if (toolName === 'gather_blocks') return GATHER_ALIASES[clean] || clean
  return clean
}

function isStrandedBareHandedUnderground (brain, bot) {
  if (!bot?.entity?.position || typeof bot.blockAt !== 'function') return false
  if (brain.memory?.getRules?.()?.noHandMining === false) return false
  if (bot.entity.position.y >= 48) return false
  if (underOpenSkyIgnoringTrees(bot)) return false
  if (dig.hasAnyPickaxe(bot)) return false
  const sup = countSupplyItems(bot)
  if (sup.wood >= 5) return false
  return true
}

/**
 * Dispatch a tool invocation from the LLM or deterministic fallback parser against the RealmBrain instance.
 */
async function executeTool (brain, name, args = {}, { sender, signal } = {}) {
  const agent = brain.agent
  const bot = agent.bot
  switch (name) {
    case 'say':
      brain.saySafe(args.message)
      return { ok: true, said: args.message }
    case 'stop_current_task':
      if (typeof agent.cancelTask === 'function') {
        try { agent.cancelTask('stopped by command') } catch {}
      } else {
        try { agent._abortTask?.(new Error('stopped by command')) } catch {}
      }
      try { bot?.pathfinder?.setGoal(null) } catch {}
      try { bot?.clearControlStates() } catch {}
      brain.mode = 'idle'
      brain.activeTaskLabel = null
      brain.setActiveOrder ? brain.setActiveOrder(null) : (brain.activeOrder = null)
      brain.pendingOffer = null
      brain.resumableTask = null
      brain.standingEscort = null
      brain._holdPosition = true
      brain._idlePausedUntil = Date.now() + 120000
      return { ok: true, status: 'stopped', holdPosition: true, pausedAutonomousSeconds: 120 }
    case 'strip_mine': {
      const targetYHint = (args.targetY !== undefined && args.targetY !== null && Number.isFinite(Number(args.targetY)) && bot?.entity?.position)
        ? { x: bot.entity.position.x, y: Number(args.targetY), z: bot.entity.position.z }
        : null
      const supplyChest = brain.soak ? null : brain.getMineSupplyChest(targetYHint)
      await ensureTaskSupplies(agent, {
        needTools: ['pickaxe'],
        minPickaxes: 2,
        needTorches: 16,
        needFood: 6,
        needWood: 8,
        memory: brain.memory,
        homeChest: brain.getHomeChest(),
        supplyChest,
        signal
      }).catch(() => null)
      return stripMine(agent, {
        ore: args.ore || 'any',
        count: args.count ?? 16,
        maxLength: args.maxLength ?? 48,
        direction: args.direction ?? 'forward',
        targetY: args.targetY,
        mineEntrance: brain.soak ? null : brain.memory?.getMineEntrance?.(),
        supplyChest,
        depositThreshold: args.depositThreshold ?? 16,
        depositStone: brain.memory?.getRules?.()?.depositStone !== false,
        say: (msg) => brain.saySafe(msg),
        signal
      })
    }
    case 'find_spawner': {
      const supplyChest = brain.soak ? null : brain.getMineSupplyChest()
      await ensureTaskSupplies(agent, {
        needTools: ['pickaxe'],
        minPickaxes: 2,
        needTorches: 16,
        needFood: 6,
        needWood: 8,
        memory: brain.memory,
        homeChest: brain.getHomeChest(),
        supplyChest,
        signal
      }).catch(() => null)
      return findSpawner(agent, {
        mobType: args.mobType || 'any',
        maxDistance: args.maxDistance ?? 56,
        maxLength: args.maxLength ?? 96,
        direction: args.direction ?? 'forward',
        targetY: args.targetY,
        reportTo: sender || null,
        returnToPlayer: args.returnToPlayer !== false,
        mineEntrance: brain.soak ? null : brain.memory?.getMineEntrance?.(),
        supplyChest,
        memory: brain.memory,
        say: (msg) => brain.saySafe(msg),
        signal
      })
    }
    case 'resume_autonomous': {
      brain._holdPosition = false
      brain._idlePausedUntil = 0
      brain._lastCommandAt = 0
      if (brain.activeOrder) {
        const carried = countOrderItem(bot, brain.activeOrder.item)
        return { ok: true, status: 'resumed_order', order: brain.activeOrder, progress: (brain.activeOrder.totalDeposited || 0) + carried }
      }
      return { ok: true, status: 'resumed' }
    }
    case 'work_order': {
      const act = String(args.action || 'status').trim().toLowerCase()
      if (act === 'cancel' || act === 'stop') {
        brain.setActiveOrder ? brain.setActiveOrder(null) : (brain.activeOrder = null)
        return { ok: true, status: 'cancelled' }
      }
      if (act === 'status') {
        if (!brain.activeOrder) return { ok: true, activeOrder: null }
        const carried = countOrderItem(bot, brain.activeOrder.item)
        let storedInDepositChest = null
        if (brain.activeOrder.depositChest && brain.memory?.getStorage) {
          const chests = Object.values(brain.memory.getStorage()?.chests || {})
          const dc = brain.activeOrder.depositChest
          const matchChest = chests.find(c => c?.at && Math.hypot(c.at.x - dc.x, c.at.z - dc.z) <= 2 && Math.abs((c.at.y ?? dc.y) - dc.y) <= 2)
          if (matchChest?.items) {
            storedInDepositChest = matchChest.items[brain.activeOrder.item] || 0
          }
        }
        const progress = Math.max(brain.activeOrder.totalDeposited + carried, (storedInDepositChest || 0) + carried)
        return {
          ok: true,
          activeOrder: brain.activeOrder,
          carried,
          storedInDepositChest,
          depositChest: brain.activeOrder.depositChest || null,
          progress,
          remaining: Math.max(0, brain.activeOrder.targetCount - progress)
        }
      }
      if (act === 'resume') {
        if (!brain.activeOrder) return { ok: false, error: 'No active work order to resume.' }
        brain._holdPosition = false
        brain._idlePausedUntil = 0
        brain._lastCommandAt = 0
        const carried = countOrderItem(bot, brain.activeOrder.item)
        const progress = brain.activeOrder.totalDeposited + carried
        return { ok: true, status: 'resumed', order: brain.activeOrder, progress }
      }
      if (act === 'start') {
        const rawItem = String(args.item || 'any').trim().toLowerCase().replace(/\s+/g, '_')
        const isAnyOre = ['any', 'all', 'ores', 'gems', 'mining', 'valuables'].includes(rawItem)
        const spec = resolveOreStripSpec(isAnyOre ? 'any' : rawItem)
        const item = spec ? spec.item : (['wood', 'logs', 'trees'].includes(rawItem) ? 'log' : rawItem)
        const targetCount = Math.max(1, Math.min(512, Math.round(Number(args.targetCount) || (item === 'any' ? 128 : 64))))
        const depositSurplus = args.depositSurplus !== false
        const parsedTargetY = (args.targetY !== undefined && args.targetY !== null && args.targetY !== '' && Number.isFinite(Number(args.targetY)))
          ? Math.round(Number(args.targetY))
          : null
        const defaultThreshold = (spec && (spec.key === 'diamond' || spec.key === 'ancient_debris')) ? 16 : 32
        const depositThreshold = (args.depositThreshold !== undefined && args.depositThreshold !== null && Number.isFinite(Number(args.depositThreshold)))
          ? Math.max(1, Math.min(64, Math.round(Number(args.depositThreshold))))
          : defaultThreshold
        const nearPosForSupply = (parsedTargetY !== null && bot?.entity?.position)
          ? { x: bot.entity.position.x, y: parsedTargetY, z: bot.entity.position.z }
          : null
        let depositChest = null
        if (depositSurplus) {
          const supplyChest = spec ? brain.getMineSupplyChest(nearPosForSupply) : null
          const homeChest = brain.getHomeChest()
          const nearby = discoverStorageContainers(bot, { radius: 16 })
          if (supplyChest) {
            depositChest = { x: supplyChest.x, y: supplyChest.y, z: supplyChest.z }
          } else if (homeChest) {
            depositChest = { x: homeChest.x, y: homeChest.y, z: homeChest.z }
          } else if (nearby.length) {
            const np = nearby[0].primaryPos || nearby[0].pos
            if (np) depositChest = { x: np.x, y: np.y, z: np.z }
          } else if (brain.memory?.getStorage?.()?.roomCenter) {
            const rc = brain.memory.getStorage().roomCenter
            depositChest = { x: Math.round(rc.x), y: Math.round(rc.y), z: Math.round(rc.z) }
          }
        }
        // Preserve progress when re-starting / resuming the exact same active work order (e.g. after "carry on")
        const prev = brain.activeOrder
        const sameOrder = Boolean(
          prev &&
          !args.reset &&
          (prev.item === item || (spec && prev.ore === spec.key)) &&
          prev.mode === (spec ? 'strip_mine' : 'gather_blocks')
        )
        const nextOrder = {
          item,
          ore: spec ? spec.key : null,
          mode: spec ? 'strip_mine' : 'gather_blocks',
          targetCount,
          targetY: parsedTargetY ?? (sameOrder ? prev.targetY : null),
          depositThreshold,
          depositSurplus,
          depositChest: depositChest || (sameOrder ? prev.depositChest : null),
          owner: sender || (sameOrder ? prev.owner : null),
          totalDeposited: sameOrder ? (prev.totalDeposited || 0) : 0,
          startedAt: sameOrder ? (prev.startedAt || Date.now()) : Date.now()
        }
        if (typeof brain.setActiveOrder === 'function') brain.setActiveOrder(nextOrder)
        else brain.activeOrder = nextOrder
        brain._idlePausedUntil = 0
        brain._lastCommandAt = 0
        return { ok: true, status: sameOrder ? 'resumed' : 'started', order: brain.activeOrder }
      }
      return { ok: false, error: `Unknown work_order action "${args.action}". Use start, resume, status, or cancel.` }
    }
    case 'obtain_item': {
      const req = normalizeItemAlias(args.item, 'obtain_item')
      if (!req) return { ok: false, error: 'obtain_item requires an item name.' }
      const wantCount = args.count ?? 1
      if (['log', 'logs', 'wood'].includes(req)) {
        const wantLogs = args.count ?? 6
        if (!brain.soak && brain.memory && bot?.entity?.position) {
          const dim = bot.game?.dimension || 'overworld'
          const logLookup = findInStorage(brain.memory, { item: '_log', dimension: dim, origin: bot.entity.position })
          const nearLogLoc = (logLookup.locations || []).find(loc =>
            loc?.at && Math.hypot(loc.at.x - bot.entity.position.x, loc.at.z - bot.entity.position.z) <= 96 &&
            Math.abs((loc.at.y ?? bot.entity.position.y) - bot.entity.position.y) <= 32
          )
          const foundLogName = nearLogLoc
            ? Object.entries(nearLogLoc.items || {}).find(([nm, cnt]) => cnt > 0 && isLogItemName(nm) && !/^stripped_/.test(nm))?.[0]
            : null
          if (foundLogName) {
            const fetchedLog = await fetchFromStorage(agent, {
              memory: brain.memory,
              item: foundLogName,
              count: wantLogs,
              maxDistance: 104,
              rescanOnMiss: false,
              exactOnly: true,
              signal
            }).catch(() => null)
            if (fetchedLog?.ok && fetchedLog.fetched >= wantLogs) {
              return { ok: true, item: fetchedLog.item, count: fetchedLog.fetched, via: 'storage', fromChests: fetchedLog.fromChests }
            }
          }
        }
        return brain.executeTool('gather_blocks', { item: 'log', count: wantLogs }, { sender, signal })
      }
      if (!brain.soak && brain.memory && req) {
        const pulled = await pullMaterialsForObtain(agent, {
          item: req,
          count: wantCount,
          memory: brain.memory,
          signal
        }).catch(() => null)
        if (pulled?.satisfied) {
          return { ok: true, item: req, count: inventory.count(bot, req), via: 'storage', fromChests: pulled.fromChests }
        }
      }
      if (req === 'torch' && (inventory.count(bot, 'coal') > 0 || inventory.count(bot, 'charcoal') > 0)) {
        const wantTorches = Math.max(4, args.count ?? 8)
        const needCrafts = Math.ceil(wantTorches / 4)
        if (inventory.count(bot, 'stick') < needCrafts) {
          await runAgentSkill(agent, 'obtain', { item: 'stick', count: needCrafts }, { signal, timeout: 60000 }).catch(() => {})
        }
        const availCoal = inventory.count(bot, 'coal') + inventory.count(bot, 'charcoal')
        const craftable = Math.min(wantTorches, Math.min(availCoal, inventory.count(bot, 'stick')) * 4)
        if (craftable >= 4) {
          return runAgentSkill(agent, 'craft', { item: 'torch', count: craftable }, { signal, timeout: 60000 })
        }
      }
      const pureWoodCraft = ['stick', 'sticks', 'torch', 'torches', 'crafting_table'].includes(req) || /_planks$/.test(req)
      if (!pureWoodCraft && isStrandedBareHandedUnderground(brain, bot)) {
        await ensureTaskSupplies(agent, {
          needTools: ['pickaxe'],
          minPickaxes: 1,
          scanLiveChests: true,
          memory: brain.memory,
          homeChest: brain.getHomeChest(),
          supplyChest: brain.soak ? null : brain.getMineSupplyChest(),
          signal
        }).catch(() => {})
        if (isStrandedBareHandedUnderground(brain, bot)) {
          return { ok: false, error: NO_HAND_MINING_MSG }
        }
      }
      return runAgentSkill(agent, 'obtain', { item: req, count: wantCount }, { signal, timeout: 300000 })
    }
    case 'mine_blocks': {
      const mineItem = normalizeItemAlias(args.item, 'mine_blocks')
      if (!mineItem) return { ok: false, error: 'mine_blocks requires an item/ore name.' }
      await ensureTaskSupplies(agent, {
        needTools: ['pickaxe'],
        memory: brain.memory,
        homeChest: brain.getHomeChest(),
        supplyChest: brain.soak ? null : brain.getMineSupplyChest(),
        signal
      }).catch(() => {})
      if (isStrandedBareHandedUnderground(brain, bot)) {
        return { ok: false, error: NO_HAND_MINING_MSG }
      }
      const entrance = !brain.soak ? brain.memory?.getMineEntrance?.() : null
      const curDim = bot?.game?.dimension || 'overworld'
      const here = bot?.entity?.position
      if (
        entrance &&
        here &&
        (entrance.dimension || 'overworld') === curDim &&
        !['cobblestone', 'stone', 'andesite', 'diorite', 'granite'].includes(mineItem) &&
        Math.hypot(entrance.x - here.x, entrance.z - here.z) > 12 &&
        here.y > 48
      ) {
        await walkToPosition(agent, entrance, { range: 3, timeout: 90000, signal, allowDigFallback: false }).catch((err) => {
          if (signal?.aborted || /aborted|preempted/i.test(err?.message || '')) throw err
        })
      }
      return runAgentSkill(agent, 'mine', { item: mineItem, count: args.count ?? 4 }, { signal, timeout: 240000 })
    }
    case 'gather_blocks': {
      const gatherTarget = normalizeItemAlias(args.item, 'gather_blocks')
      if (!gatherTarget) return { ok: false, error: 'gather_blocks requires a block/item name.' }
      const gatherCount = args.count ?? 6
      if (gatherTarget === 'log' || isLogItemName(gatherTarget)) {
        // Skip axe provisioning for small log counts (<= 4: faster by hand), and never hunt trees to craft an axe
        if (gatherCount > 4) {
          await ensureTaskSupplies(agent, {
            needTools: ['axe'],
            allowCraft: countSupplyItems(bot).wood >= 6,
            memory: brain.memory,
            homeChest: brain.getHomeChest(),
            signal
          }).catch(() => {})
        }
      } else if (['dirt', 'sand', 'gravel', 'clay', 'mud', 'snow'].includes(gatherTarget)) {
        await ensureTaskSupplies(agent, {
          needTools: ['shovel'],
          memory: brain.memory,
          homeChest: brain.getHomeChest(),
          signal
        }).catch(() => {})
      }
      try {
        return await runAgentSkill(agent, 'gather', { item: gatherTarget, count: gatherCount }, { signal, timeout: 180000 })
      } catch (err) {
        if (err?.code === 'NO_PLAN' && gatherTarget && bot.registry.blocksByName?.[gatherTarget]) {
          return runAgentSkill(agent, 'gather', { blocks: [gatherTarget], count: gatherCount }, { signal, timeout: 180000 })
        }
        throw err
      }
    }
    case 'craft_item': {
      const craftTarget = normalizeItemAlias(args.item, 'craft_item')
      if (!craftTarget) return { ok: false, error: 'craft_item requires an item name.' }
      return runAgentSkill(agent, 'craft', { item: craftTarget, count: args.count ?? 1 }, { signal, timeout: 90000 })
    }
    case 'smelt_item': {
      const smeltTarget = normalizeItemAlias(args.item, 'smelt_item')
      if (!smeltTarget) return { ok: false, error: 'smelt_item requires an output item name.' }
      return runAgentSkill(agent, 'smelt', { item: smeltTarget, count: args.count ?? 1 }, { signal, timeout: 180000 })
    }
    case 'build_structure':
      return runAgentSkill(agent, 'build', { blueprint: args.blueprint || 'house5x5' }, { signal, timeout: 360000 })
    case 'go_to_player': {
      const res = await goToPlayer(agent, { username: args.username || sender, range: args.range ?? 2, signal })
      if (sender && res?.ok !== false && bot?.entity?.position) brain.soak?.setAnchor(bot.entity.position, 'go_to_player')
      return res
    }
    case 'go_to_position': {
      const hasX = args.x !== undefined && args.x !== null && args.x !== '' && Number.isFinite(Number(args.x))
      const hasZ = args.z !== undefined && args.z !== null && args.z !== '' && Number.isFinite(Number(args.z))
      if (!hasX || !hasZ) {
        return { ok: false, error: 'go_to_position requires finite numeric x and z coordinates.' }
      }
      const tx = Number(args.x)
      const tz = Number(args.z)
      const ty = (args.y !== undefined && args.y !== null && args.y !== '' && Number.isFinite(Number(args.y)))
        ? Number(args.y)
        : (bot?.entity?.position?.y ?? 64)
      await surfaceIfNeededFor(agent, { x: tx, y: ty, z: tz }, signal)
      const dist = bot?.entity?.position ? Math.hypot(tx - bot.entity.position.x, tz - bot.entity.position.z) : 0
      const navTimeout = Math.min(480000, Math.max(120000, Math.round(dist * 550)))
      const res = await walkToPosition(agent, { x: tx, y: ty, z: tz }, { range: args.range ?? 2, goal: 'near', timeout: navTimeout, signal })
      if (sender && res?.ok !== false && bot?.entity?.position) brain.soak?.setAnchor(bot.entity.position, 'go_to_position')
      return res
    }
    case 'get_food': {
      const minFoodPts = args.min ?? 12
      if (!brain.soak && brain.memory && Object.keys(brain.memory.getStorage?.()?.chests || {}).length > 0) {
        await ensureTaskSupplies(agent, {
          needFood: Math.max(8, Math.ceil(minFoodPts / 4)),
          allowCraft: false,
          scanLiveChests: false,
          maxChestDistance: 96,
          maxChestVertical: 96,
          memory: brain.memory,
          homeChest: brain.getHomeChest(),
          supplyChest: null,
          signal
        }).catch(() => null)
        const storedPts = carriedEdibleFoodPoints(bot)
        if (storedPts >= minFoodPts) {
          return { ok: true, via: 'storage', foodPoints: storedPts }
        }
      }
      if (!underOpenSkyIgnoringTrees(bot)) {
        await walkUpToSurfaceViaWaypoints(agent, { memory: brain.memory, signal }).catch(() => false)
        if (isStrandedBareHandedUnderground(brain, bot)) {
          return { ok: false, error: NO_HAND_MINING_MSG }
        }
      }
      const { stayNearPlayers, maxWanderRadius } = brain.getProximitySettings()
      const nearest = brain.findNearestPlayer()
      const boundedDist = brain.soak
        ? Math.max(24, brain.soak.radius - 6)
        : (!sender && stayNearPlayers && nearest ? maxWanderRadius : 160)
      const boundedRadius = Math.min(64, boundedDist)
      return runAgentSkill(
        agent,
        'food',
        { min: minFoodPts, stock: true, radius: boundedRadius, exploreDistance: boundedDist },
        { signal, timeout: 150000 }
      )
    }
    case 'hunt_mobs': {
      if (!underOpenSkyIgnoringTrees(bot)) {
        await walkUpToSurfaceViaWaypoints(agent, { memory: brain.memory, signal }).catch(() => false)
        if (isStrandedBareHandedUnderground(brain, bot)) {
          return { ok: false, error: NO_HAND_MINING_MSG }
        }
      }
      return runAgentSkill(agent, 'hunt', { item: args.item, count: args.count ?? 3 }, { signal, timeout: 150000 })
    }
    case 'fish': {
      if (!underOpenSkyIgnoringTrees(bot)) {
        await walkUpToSurfaceViaWaypoints(agent, { memory: brain.memory, signal }).catch(() => false)
        if (isStrandedBareHandedUnderground(brain, bot)) {
          return { ok: false, error: NO_HAND_MINING_MSG }
        }
      }
      return runAgentSkill(agent, 'fish', { count: args.count ?? 2, obtainRod: true }, { signal, timeout: 150000 })
    }
    case 'explore': {
      if (!underOpenSkyIgnoringTrees(bot)) {
        await walkUpToSurfaceViaWaypoints(agent, { memory: brain.memory, signal }).catch(() => false)
        if (isStrandedBareHandedUnderground(brain, bot)) {
          return { ok: false, error: NO_HAND_MINING_MSG }
        }
      }
      const { stayNearPlayers, maxWanderRadius } = brain.getProximitySettings()
      const nearest = brain.findNearestPlayer()
      const maxDist = stayNearPlayers && nearest
        ? Math.min(args.maxDistance ?? 48, maxWanderRadius)
        : (args.maxDistance ?? 96)
      return runAgentSkill(agent, 'explore', { maxDistance: maxDist }, { signal, timeout: 120000 })
    }
    case 'sleep_or_shelter': {
      if (args.claimSpawn) {
        const claimRes = await claimNearbyBed(agent, {
          ...(args.bedPos || {}),
          radius: 16,
          memory: brain.memory,
          stayAsleepAtNight: isNight(bot),
          signal
        })
        if (claimRes?.spawnSet && claimRes.position) {
          brain._claimedBedKey = `${claimRes.position.x},${claimRes.position.y},${claimRes.position.z}`
        }
        return claimRes
      }
      if (args.bedPos && !hasCarriedBed(bot) && !restSkill.bedNear(bot, 32)) {
        await walkToPosition(agent, args.bedPos, {
          range: 4,
          timeout: 45000,
          signal,
          allowDigFallback: !dig.nearStructure(bot)
        }).catch(() => {})
        if (!restSkill.bedNear(bot, 14)) {
          brain.memory?.setLastBed?.(null)
        }
      }
      const restRes = await runAgentSkill(agent, 'rest', { shelter: args.shelter ?? true }, { signal, timeout: 90000 })
      if (restRes?.rested !== 'slept' && restRes?.rested !== 'sheltered') {
        brain._sleepCooldownUntil = Date.now() + 90000
      }
      return restRes
    }
    case 'craft_opportunistic_bed': {
      const woolItem = `${args.woolColor || 'white'}_wool`
      const needSheep = Math.max(0, 3 - inventory.count(bot, woolItem))
      if (needSheep > 0) {
        await runAgentSkill(agent, 'hunt', {
          mobs: ['sheep'],
          item: woolItem,
          count: needSheep,
          radius: 24,
          explore: false,
          timeout: 35000
        }, { signal, timeout: 40000 })
      }
      const bedItem = args.bedItem || resolveBedCraftItem(bot, args.woolColor || 'white')
      const crafted = await runAgentSkill(agent, 'obtain', { item: bedItem, count: 1 }, { signal, timeout: 60000 })
      if (args.sleepAfter && isNight(bot) && hasCarriedBed(bot)) {
        return runAgentSkill(agent, 'rest', { shelter: false }, { signal, timeout: 90000 })
      }
      return crafted
    }
    case 'surface': {
      const climbedStairs = await walkUpToSurfaceViaWaypoints(agent, { memory: brain.memory, signal }).catch(() => false)
      if (climbedStairs && bot?.entity?.position) {
        const p = bot.entity.position
        return { ok: true, via: 'waypoints', position: { x: p.x, y: p.y, z: p.z } }
      }
      if (isStrandedBareHandedUnderground(brain, bot)) {
        await ensureTaskSupplies(agent, {
          needTools: ['pickaxe'],
          minPickaxes: 1,
          scanLiveChests: true,
          memory: brain.memory,
          homeChest: brain.getHomeChest(),
          supplyChest: brain.soak ? null : brain.getMineSupplyChest(),
          signal
        }).catch(() => {})
        if (isStrandedBareHandedUnderground(brain, bot)) {
          return { ok: false, error: NO_HAND_MINING_MSG }
        }
      }
      return runAgentSkill(agent, 'surface', {}, { signal, timeout: 120000 })
    }
    case 'drop_items':
      return brain.withSuppressedToolBreak(() => dropItems(agent, {
        item: args.item,
        items: args.items,
        count: args.count ?? (Array.isArray(args.items) ? 0 : 1),
        toPlayer: args.toPlayer || sender,
        signal
      }))
    case 'farm_crops':
      if (args.till) {
        await ensureTaskSupplies(agent, {
          needTools: ['hoe'],
          memory: brain.memory,
          homeChest: brain.getHomeChest(),
          signal
        }).catch(() => {})
      }
      return farmCrops(agent, {
        crop: args.crop ?? 'any',
        mode: args.mode ?? 'both',
        till: Boolean(args.till),
        count: args.count ?? 16,
        replant: args.replant ?? true,
        signal
      })
    case 'compost_items':
      return compostItems(agent, {
        item: args.item ?? 'leaf_litter',
        count: args.count ?? 16,
        signal
      })
    case 'chest_interact': {
      return brain.withSuppressedToolBreak(async () => {
        let tx = args.x
        let ty = args.y
        let tz = args.z
        const CHEST_ITEM_PRESETS = new Set(['essentials', 'essential', 'basic', 'basics', 'kit', 'gear', 'tools', 'supplies', 'mining_kit', 'food', 'rations', 'surplus', 'all'])
        const rawChestHint = String(args.chest || '').trim().toLowerCase()
        const remappedPreset = (!args.item && CHEST_ITEM_PRESETS.has(rawChestHint)) ? rawChestHint : null
        const chestHint = remappedPreset ? 'nearest' : rawChestHint
        const effectiveItem = args.item ?? remappedPreset ?? 'all'
        const supplyChest = brain.getMineSupplyChest()
        const homeChest = brain.getHomeChest()
        if (!Number.isFinite(tx) && (chestHint === 'dump' || chestHint === 'copper')) {
          const st = brain.memory?.getStorage?.() || {}
          const dumpEntry = st.dumpChestId ? st.chests?.[st.dumpChestId] : null
          if (dumpEntry?.at && Number.isFinite(dumpEntry.at.x)) {
            tx = dumpEntry.at.x
            ty = dumpEntry.at.y
            tz = dumpEntry.at.z
          } else if (bot?.entity?.position) {
            const nearbyCopper = discoverStorageContainers(bot, { radius: 14 }).find(c => c.isCopper)
            const cp = nearbyCopper?.primaryPos || nearbyCopper?.pos
            if (cp) {
              tx = cp.x
              ty = cp.y
              tz = cp.z
            }
          }
        } else if (!Number.isFinite(tx) && chestHint === 'supply' && supplyChest) {
          tx = supplyChest.x
          ty = supplyChest.y
          tz = supplyChest.z
        } else if (!Number.isFinite(tx) && chestHint === 'home' && homeChest) {
          tx = homeChest.x
          ty = homeChest.y
          tz = homeChest.z
        } else if (!Number.isFinite(tx) && bot?.entity?.position) {
          const nearby = discoverStorageContainers(bot, { radius: 12 })
          const nearbySupply = nearby.find(c => /navy\s*supply/i.test(c.sign?.rawText || ''))
          const curY = bot.entity.position.y
          const supplyNear = supplyChest && Math.hypot(supplyChest.x - bot.entity.position.x, supplyChest.z - bot.entity.position.z) <= 24 && Math.abs((supplyChest.y ?? curY) - curY) <= 12
          const effLow = String(effectiveItem).toLowerCase().trim()
          const isMinedOreDeposit = String(args.action ?? '').toLowerCase() === 'deposit' && (
            MINED_VALUABLE_ITEMS.has(effLow) ||
            /^raw_/.test(effLow) ||
            ['iron', 'copper', 'gold', 'coal', 'diamond', 'redstone', 'lapis', 'emerald', 'mined_valuables', 'mined_ores', 'ores_and_gems', 'surplus', 'all'].includes(effLow)
          )
          const supplySameLevel = supplyChest && Math.abs((supplyChest.y ?? curY) - curY) <= 16
          const wantsKit = ['essentials', 'mining_kit', 'food', 'surplus', 'mined_valuables', 'mined_ores', 'ores_and_gems'].includes(effLow)
          if (nearbySupply) {
            const sp = nearbySupply.primaryPos || nearbySupply.pos
            tx = sp.x
            ty = sp.y
            tz = sp.z
          } else if (supplyChest && (supplyNear || (curY <= 32 && supplySameLevel && (isMinedOreDeposit || ['essentials', 'mining_kit', 'food', 'mined_valuables', 'mined_ores', 'ores_and_gems'].includes(effLow))))) {
            tx = supplyChest.x
            ty = supplyChest.y
            tz = supplyChest.z
          } else if (homeChest && (!nearby.length || wantsKit)) {
            tx = homeChest.x
            ty = homeChest.y
            tz = homeChest.z
          }
        }
        const actLower = String(args.action ?? 'inspect').toLowerCase()
        const itemLower = String(effectiveItem).toLowerCase().trim()
        const isResupplyMode = actLower === 'withdraw' && ['essentials', 'essential', 'basic', 'basics', 'kit', 'gear', 'tools', 'supplies', 'mining_kit', 'food', 'rations'].includes(itemLower)
        const invBefore = isResupplyMode ? inventory.counts(bot) : null

        // If resupplying right inside the main chest room (same-level indexed chests nearby) while the remembered
        // mine supply chest is on a different Y-level (e.g. Y=16 underground when standing at Y=74), restock directly
        // from the same-level storage room instead of marching 58 blocks down into the mine first!
        const curPos = bot?.entity?.position
        const curDim = bot?.game?.dimension || 'overworld'
        const allIndexed = Object.values(brain.memory?.getStorage?.()?.chests || {})
        const hasSameLevelIndexed = Boolean(curPos && allIndexed.some(c =>
          c?.at && (c.dimension || 'overworld') === curDim &&
          Math.hypot(c.at.x - curPos.x, c.at.z - curPos.z) <= 48 &&
          Math.abs((c.at.y ?? curPos.y) - curPos.y) <= 16
        ))
        const targetOnDifferentLevel = Boolean(
          curPos && Number.isFinite(ty) && Math.abs(ty - curPos.y) > 16
        )
        const skipFarSupplyDetour = Boolean(
          isResupplyMode && !Number.isFinite(args.x) && hasSameLevelIndexed && targetOnDifferentLevel
        )

        let res = skipFarSupplyDetour
          ? { ok: false, action: 'withdraw', mode: itemLower, withdrew: {} }
          : await containerAction(agent, {
            action: args.action ?? 'inspect',
            item: effectiveItem,
            count: args.count,
            x: tx,
            y: ty,
            z: tz,
            memory: brain.memory,
            signal
          })
        // When resupplying (essentials / mining_kit / food), top up any remaining gaps from ALL indexed storage chests
        if (isResupplyMode && brain.memory && !signal?.aborted) {
          const indexedChests = allIndexed.length
          const isFoodOnly = ['food', 'rations'].includes(itemLower)
          const curSup = countSupplyItems(bot)
          const needsTopUp = isFoodOnly
            ? curSup.food < 12
            : (curSup.pickaxes < (itemLower === 'mining_kit' ? 2 : 1) || curSup.torches < 16 || curSup.food < 8 || curSup.wood < 8)
          if (needsTopUp && indexedChests > 0) {
            await ensureTaskSupplies(agent, {
              needTools: isFoodOnly ? [] : ['pickaxe', 'sword', 'axe', 'shovel'],
              minPickaxes: itemLower === 'mining_kit' ? 2 : 1,
              needTorches: isFoodOnly ? 0 : (itemLower === 'mining_kit' ? 32 : 16),
              needFood: isFoodOnly ? 16 : 8,
              needWood: isFoodOnly ? 0 : 8,
              allowCraft: false,
              scanLiveChests: false,
              maxChestDistance: 96,
              maxChestVertical: skipFarSupplyDetour ? 20 : 96,
              memory: brain.memory,
              homeChest: chestHint === 'home' ? null : homeChest,
              supplyChest: null,
              signal
            }).catch(() => null)
            const invAfter = inventory.counts(bot)
            const totalWithdrew = { ...(res?.withdrew || {}) }
            for (const [k, afterCnt] of Object.entries(invAfter)) {
              const delta = afterCnt - (invBefore?.[k] || 0)
              if (delta > (totalWithdrew[k] || 0)) totalWithdrew[k] = delta
            }
            if (Object.keys(totalWithdrew).length > Object.keys(res?.withdrew || {}).length || Object.values(totalWithdrew).reduce((a, b) => a + b, 0) > Object.values(res?.withdrew || {}).reduce((a, b) => a + b, 0)) {
              res = {
                ...res,
                ok: true,
                withdrew: totalWithdrew,
                restockedFromStorage: true
              }
              delete res.error
            }
          }
          if (skipFarSupplyDetour && !res.ok && Number.isFinite(tx)) {
            res = await containerAction(agent, {
              action: args.action ?? 'inspect',
              item: effectiveItem,
              count: args.count,
              x: tx,
              y: ty,
              z: tz,
              memory: brain.memory,
              signal
            })
          }
        }
        if (actLower === 'deposit' && res?.deposited && brain.activeOrder && typeof sumOrderDeposited === 'function') {
          const addedOrderDep = sumOrderDeposited(res.deposited, brain.activeOrder.item)
          if (addedOrderDep > 0) {
            brain.activeOrder.totalDeposited = (brain.activeOrder.totalDeposited || 0) + addedOrderDep
            if (typeof brain.setActiveOrder === 'function') brain.setActiveOrder(brain.activeOrder)
          }
        }
        if (sender && res?.ok !== false && bot?.entity?.position) brain.soak?.setAnchor(bot.entity.position, 'chest_interact')
        return res
      })
    }
    case 'use_boat': {
      const res = await boatAction(agent, {
        action: args.action ?? 'board',
        username: args.username || sender,
        x: args.x,
        y: args.y,
        z: args.z,
        signal
      })
      if (res?.ok && (res.status === 'boarded' || res.status === 'already_in_boat')) {
        brain._wasInVehicle = true
        brain.standingEscort = null
        brain._idlePausedUntil = Date.now() + 300000
      } else if (res?.ok && res.status === 'dismounted') {
        brain._wasInVehicle = false
        brain.health.lastPhysicsTickAt = Date.now()
      }
      return res
    }
    case 'place_torches':
      return placeTorches(agent, {
        count: args.count,
        spacing: args.spacing,
        radius: args.radius,
        signal
      })
    case 'terraform_area': {
      const tfMode = String(args.mode || 'flatten').trim().toLowerCase()
      if (['quarry', 'pit', 'shaft'].includes(tfMode)) {
        return executeTool(brain, 'dig_quarry', args, { sender, signal })
      }
      const needTools = tfMode === 'fill'
        ? []
        : tfMode === 'tunnel'
          ? ['pickaxe', 'shovel']
          : ['pickaxe', 'shovel', 'axe']
      const needScaffold = (
        tfMode === 'fill' ||
        tfMode === 'flatten' ||
        tfMode === 'level' ||
        ((tfMode === 'clear' || tfMode === 'excavate') && Number(args.height) >= 4)
      ) ? 16 : 0
      await ensureTaskSupplies(agent, {
        needTools,
        needScaffold,
        memory: brain.memory,
        homeChest: brain.getHomeChest(),
        signal
      }).catch(() => {})
      return terraformArea(agent, {
        mode: args.mode,
        width: args.width,
        length: args.length,
        height: args.height,
        direction: args.direction,
        x: args.x,
        y: args.y,
        z: args.z,
        block: args.block,
        sender,
        signal
      })
    }
    case 'dig_quarry': {
      const pos = bot?.entity?.position
      const rawX = Number(args.x)
      const rawY = Number(args.y)
      const rawZ = Number(args.z)
      const origin = {
        x: Number.isFinite(rawX) ? Math.floor(rawX) : Math.floor(pos?.x ?? 0),
        y: Number.isFinite(rawY) ? Math.floor(rawY) : Math.floor(pos?.y ?? 64),
        z: Number.isFinite(rawZ) ? Math.floor(rawZ) : Math.floor(pos?.z ?? 0)
      }
      const width = Math.max(3, Math.min(16, Math.round(Number(args.width) || 9)))
      const length = Math.max(3, Math.min(16, Math.round(Number(args.length) || width)))
      const topY = origin.y - 1
      const parsedTargetY = (args.targetY !== undefined && args.targetY !== null && args.targetY !== '' && Number.isFinite(Number(args.targetY)))
        ? Math.max(-59, Math.min(topY, Math.round(Number(args.targetY))))
        : (Number.isFinite(Number(args.depth))
            ? Math.max(-59, topY - Math.max(1, Math.min(200, Math.round(Number(args.depth)))) + 1)
            : Math.max(-59, Math.min(topY, -58)))
      const staircase = args.staircase !== false
      const supplyChest = brain.soak ? null : brain.getMineSupplyChest?.()
      const homeChest = brain.getHomeChest?.()
      await ensureTaskSupplies(agent, {
        needTools: ['pickaxe', 'shovel'],
        minPickaxes: 2,
        needTorches: 16,
        needFood: 6,
        needWood: 8,
        memory: brain.memory,
        homeChest,
        supplyChest,
        signal
      }).catch(() => {})

      let depositChest = null
      const nearby = discoverStorageContainers(bot, { radius: 20 })
      if (nearby.length) {
        const np = nearby[0].primaryPos || nearby[0].pos
        if (np) depositChest = { x: Math.round(np.x), y: Math.round(np.y), z: Math.round(np.z) }
      } else if (supplyChest) {
        depositChest = { x: supplyChest.x, y: supplyChest.y, z: supplyChest.z }
      } else if (homeChest) {
        depositChest = { x: homeChest.x, y: homeChest.y, z: homeChest.z }
      }

      if (!brain.soak && brain.memory?.saveLandmark && pos) {
        brain.memory.saveLandmark(`quarry_${origin.x}_${origin.z}`, {
          x: origin.x,
          y: origin.y,
          z: origin.z,
          dimension: bot.game?.dimension || 'overworld',
          kind: 'quarry'
        })
      }

      const res = await digQuarry(agent, {
        width,
        length,
        x: origin.x,
        y: origin.y,
        z: origin.z,
        topY,
        currentY: topY,
        targetY: parsedTargetY,
        staircase,
        maxBlocks: 96,
        signal
      })

      if (!res.ok && ['protected_zone', 'pickaxe_depleted'].includes(res.stoppedReason)) {
        return res
      }

      if (!res.completed && !signal?.aborted) {
        const totalLayers = Math.max(1, topY - parsedTargetY + 1)
        const nextOrder = {
          item: 'quarry',
          ore: null,
          mode: 'quarry',
          targetCount: totalLayers,
          targetY: parsedTargetY,
          depositThreshold: 32,
          depositSurplus: true,
          depositChest,
          owner: sender || null,
          totalDeposited: res.layersCleared || 0,
          startedAt: Date.now(),
          quarry: {
            origin,
            width: res.width,
            length: res.length,
            topY,
            currentY: res.currentY,
            targetY: parsedTargetY,
            staircase,
            dimension: bot.game?.dimension || 'overworld',
            layersCompleted: res.layersCleared || 0,
            totalBlocksDug: res.dug || 0
          }
        }
        if (typeof brain.setActiveOrder === 'function') brain.setActiveOrder(nextOrder)
        else brain.activeOrder = nextOrder
        brain._idlePausedUntil = 0
        brain._lastCommandAt = 0
        return { ...res, persistentOrder: true, totalLayers }
      }
      return res
    }
    case 'tend_animals':
      return tendAnimals(agent, {
        action: args.action,
        animal: args.animal,
        count: args.count,
        radius: args.radius,
        signal
      })
    case 'storage_manage': {
      const act = String(args.action || 'scan').trim().toLowerCase()
      return brain.withSuppressedToolBreak(async () => {
        if (['unload', 'deposit', 'sort', 'file_dump', 'scan', 'set_dump', 'set_category', 'label_signs'].includes(act) && !Number.isFinite(args.x)) {
          const searchRadius = args.radius ?? 14
          let nearby = discoverStorageContainers(bot, { radius: searchRadius })
          if (!nearby.length && ['unload', 'deposit', 'sort', 'file_dump', 'scan'].includes(act)) {
            const roomCenter = brain.memory.getStorage?.()?.roomCenter
            if (roomCenter) {
              await walkToPosition(agent, roomCenter, { range: 2, timeout: 90000, signal }).catch(() => null)
              nearby = discoverStorageContainers(bot, { radius: searchRadius })
            }
          }
          if (!nearby.length && sender) {
            await goToPlayer(agent, { username: sender, range: 2, signal }).catch(() => null)
          }
        }
        let res
        if (act === 'unload' || act === 'deposit') {
          res = await unloadToStorageRoom(agent, {
            memory: brain.memory,
            radius: args.radius ?? 14,
            category: args.category || null,
            item: args.item || null,
            signal
          })
        } else if (act === 'sort') {
          res = await sortStorageRoom(agent, {
            memory: brain.memory,
            radius: args.radius ?? 12,
            labelSigns: args.labelSigns === true,
            overwriteSigns: args.overwriteSigns === true,
            signal
          })
        } else if (act === 'file_dump') {
          res = await fileDumpChest(agent, {
            memory: brain.memory,
            x: args.x,
            y: args.y,
            z: args.z,
            radius: args.radius ?? 14,
            signal
          })
        } else if (act === 'scan') {
          res = await scanStorageRoom(agent, {
            memory: brain.memory,
            radius: args.radius ?? 12,
            signal
          })
        } else if (act === 'find') {
          res = findInStorage(brain.memory, { item: args.item, category: args.category })
        } else if (act === 'fetch') {
          const fetched = await fetchFromStorage(agent, {
            memory: brain.memory,
            item: args.item,
            count: args.count ?? 1,
            radius: args.radius ?? 14,
            signal
          })
          if (fetched.ok && args.deliverTo) {
            const dropRes = await dropItems(agent, {
              item: fetched.item,
              count: fetched.fetched,
              toPlayer: args.deliverTo,
              signal
            })
            res = { ...fetched, delivered: dropRes.ok, delivery: dropRes }
          } else {
            res = fetched
          }
        } else if (act === 'set_dump') {
          res = setDumpChest(agent, { memory: brain.memory, x: args.x, y: args.y, z: args.z, radius: args.radius ?? 12 })
        } else if (act === 'set_category') {
          res = setChestCategory(agent, {
            memory: brain.memory,
            category: args.category,
            item: args.item,
            x: args.x,
            y: args.y,
            z: args.z,
            radius: args.radius ?? 12
          })
        } else if (act === 'label_signs') {
          res = await labelStorageSigns(agent, {
            memory: brain.memory,
            radius: args.radius ?? 12,
            overwriteSigns: args.overwriteSigns === true,
            signal
          })
        } else {
          res = { ok: false, error: `Unknown storage_manage action "${args.action}".` }
        }
        if (sender && res?.ok !== false && ['sort', 'file_dump', 'scan'].includes(act) && bot?.entity?.position) {
          brain.soak?.setAnchor(bot.entity.position, `storage:${act}`)
        }
        return res
      })
    }
    case 'remember': {
      if (args.kind === 'nickname') {
        brain.memory.setNickname(args.key, args.value)
      } else if (args.kind === 'rule') {
        brain.memory.setRule(args.key, args.value)
      } else {
        brain.memory.setNote(args.key, args.value)
      }
      let spawnClaim = null
      let mineEntrance = null
      const combined = `${args.key || ''} ${args.value || ''}`
      const isBedNote = args.kind !== 'nickname' && args.kind !== 'rule' && (
        /\b(?:bed|spawn)\b/i.test(combined) ||
        (/\bhome\b/i.test(String(args.key || '')) && Boolean(restSkill.bedNear(bot, 14)))
      )
      if (isBedNote) {
        const coords = extractCoordsFromText(String(args.value || ''))
        spawnClaim = await claimNearbyBed(agent, {
          ...(coords || {}),
          radius: 16,
          memory: brain.memory,
          stayAsleepAtNight: false,
          signal
        }).catch(() => null)
        if (spawnClaim?.spawnSet && spawnClaim.position) {
          brain._claimedBedKey = `${spawnClaim.position.x},${spawnClaim.position.y},${spawnClaim.position.z}`
        }
      }
      if (args.kind !== 'nickname' && args.kind !== 'rule' && /mine[_\s-]*entrance/i.test(combined)) {
        const coords = extractCoordsFromText(String(args.value || ''))
        const fallbackPos = (sender && brain.findNearestPlayer?.()?.entity?.position) || bot?.entity?.position
        const p = coords || fallbackPos
        if (p) {
          mineEntrance = brain.memory.setMineEntrance({
            x: p.x,
            y: p.y ?? 64,
            z: p.z,
            dimension: bot?.game?.dimension || 'overworld'
          })
        }
      }
      if (args.kind !== 'nickname' && args.kind !== 'rule' && /(?:navy[_\s-]*)?(?:supply|mining)[_\s-]*chest/i.test(combined)) {
        const coords = extractCoordsFromText(String(args.value || ''))
        const nearby = bot?.entity?.position ? discoverStorageContainers(bot, { radius: 14 }) : []
        const labeledSupply = nearby.find(c => /navy\s*supply/i.test(c.sign?.rawText || ''))
        const refPos = coords || labeledSupply?.primaryPos || labeledSupply?.pos || nearby[0]?.primaryPos || nearby[0]?.pos || brain.getMineSupplyChest()
        if (refPos) {
          brain.memory.setMineSupplyChest({
            x: refPos.x,
            y: refPos.y ?? (bot?.entity?.position?.y ?? 0),
            z: refPos.z,
            dimension: bot?.game?.dimension || 'overworld',
            label: labeledSupply?.sign?.rawText?.replace(/\s+/g, ' ').trim() || 'Navy Supply Chest'
          })
        }
      }
      let savedLandmark = null
      const noteCoords = args.kind !== 'nickname' && args.kind !== 'rule'
        ? extractCoordsFromText(String(args.value || ''))
        : null
      if (
        noteCoords &&
        args.key &&
        !/^(?:proximity|door)_protocol$/i.test(String(args.key)) &&
        typeof brain.memory?.saveLandmark === 'function'
      ) {
        savedLandmark = brain.memory.saveLandmark({
          name: args.key,
          x: noteCoords.x,
          y: noteCoords.y ?? (bot?.entity?.position?.y ?? 64),
          z: noteCoords.z,
          dimension: bot?.game?.dimension || 'overworld',
          owner: sender || null
        })
      }
      return {
        ok: true,
        remembered: { kind: args.kind, key: args.key, value: args.value },
        ...(savedLandmark ? { landmark: savedLandmark } : {}),
        ...(spawnClaim ? { spawnClaim } : {}),
        ...(mineEntrance ? { mineEntrance } : {}),
        ...(brain.memory.getMineSupplyChest?.() && /(?:supply|mining)[_\s-]*chest/i.test(combined) ? { mineSupplyChest: brain.memory.getMineSupplyChest() } : {})
      }
    }
    case 'manage_zones': {
      const act = String(args.action || 'list').trim().toLowerCase()
      const curDim = bot?.game?.dimension || 'overworld'
      const resolveRefPos = () => {
        if (Number.isFinite(args.x) && Number.isFinite(args.z)) {
          return { x: args.x, y: Number.isFinite(args.y) ? args.y : (bot?.entity?.position?.y ?? 64), z: args.z }
        }
        if (sender && bot?.entities) {
          for (const e of Object.values(bot.entities)) {
            if (e && e.type === 'player' && e.username?.toLowerCase() === sender.toLowerCase() && e.position) {
              if (!bot.entity?.position || e.position.distanceTo(bot.entity.position) <= 32) {
                return e.position
              }
            }
          }
        }
        return bot?.entity?.position || null
      }

      if (act === 'set_mine_entrance' || act === 'set_entrance') {
        const ref = resolveRefPos()
        if (!ref) return { ok: false, error: 'Cannot determine coordinates for mine entrance.' }
        const ent = brain.memory.setMineEntrance({ x: ref.x, y: ref.y, z: ref.z, dimension: curDim })
        return { ok: Boolean(ent), action: 'set_mine_entrance', mineEntrance: ent }
      }
      if (act === 'clear_mine_entrance' || act === 'clear_entrance') {
        brain.memory.setMineEntrance(null)
        return { ok: true, action: 'clear_mine_entrance', mineEntrance: null }
      }
      if (act === 'set_supply_chest' || act === 'set_mine_supply_chest') {
        let target = null
        let label = args.label || 'Navy Supply Chest'
        if (Number.isFinite(args.x) && Number.isFinite(args.z)) {
          const reqPos = { x: Math.floor(args.x), y: Math.floor(Number.isFinite(args.y) ? args.y : (bot?.entity?.position?.y ?? 0)), z: Math.floor(args.z) }
          // Snap to an actual nearby container block if the provided coordinate is off by 1-6 blocks
          const nearReq = bot?.entity?.position ? discoverStorageContainers(bot, { origin: reqPos, radius: 6, maxVertical: 3 }) : []
          if (nearReq.length) {
            nearReq.sort((a, b) => {
              const pa = a.primaryPos || a.pos
              const pb = b.primaryPos || b.pos
              return Math.hypot(pa.x - reqPos.x, pa.y - reqPos.y, pa.z - reqPos.z) - Math.hypot(pb.x - reqPos.x, pb.y - reqPos.y, pb.z - reqPos.z)
            })
            target = nearReq[0].primaryPos || nearReq[0].pos
            if (!args.label && nearReq[0].sign?.rawText) {
              label = nearReq[0].sign.rawText.replace(/\s+/g, ' ').trim() || label
            }
          } else {
            target = reqPos
          }
        } else {
          const nearby = bot?.entity?.position ? discoverStorageContainers(bot, { radius: 14 }) : []
          const labeled = nearby.find(c => /navy\s*supply/i.test(c.sign?.rawText || ''))
          if (labeled) {
            target = labeled.primaryPos || labeled.pos
            label = labeled.sign?.rawText?.replace(/\s+/g, ' ').trim() || label
          } else if (nearby.length) {
            target = nearby[0].primaryPos || nearby[0].pos
            if (!args.label && nearby[0].sign?.rawText) {
              label = nearby[0].sign.rawText.replace(/\s+/g, ' ').trim() || label
            }
          } else {
            const fromMem = brain.getMineSupplyChest()
            if (fromMem) {
              target = fromMem
              label = fromMem.label || label
            }
          }
        }
        if (!target) return { ok: false, error: 'No nearby supply chest found within 14 blocks.' }
        const saved = brain.memory.setMineSupplyChest({ x: target.x, y: target.y, z: target.z, dimension: curDim, label })
        return {
          ok: Boolean(saved),
          action: 'set_supply_chest',
          mineSupplyChest: saved,
          mineSupplyChests: brain.memory.getMineSupplyChests?.(curDim) || (saved ? [saved] : [])
        }
      }
      if (act === 'clear_supply_chest' || act === 'clear_mine_supply_chest') {
        brain.memory.setMineSupplyChest(null)
        return { ok: true, action: 'clear_supply_chest', mineSupplyChest: null }
      }
      if (act === 'add_zone' || act === 'add' || act === 'protect') {
        if (Number.isFinite(args.x1) && Number.isFinite(args.z1) && Number.isFinite(args.x2) && Number.isFinite(args.z2)) {
          const zone = brain.memory.addProtectedZone({
            name: args.name || 'base',
            min: { x: args.x1, y: args.y1, z: args.z1 },
            max: { x: args.x2, y: args.y2, z: args.z2 },
            dimension: curDim
          })
          brain.syncProtectedZonesToAgent()
          return { ok: Boolean(zone), action: 'add_zone', zone }
        }
        const ref = resolveRefPos()
        if (!ref) return { ok: false, error: 'Cannot determine center coordinates for protected zone.' }
        const zone = brain.memory.addProtectedZone({
          name: args.name || 'base',
          center: { x: ref.x, y: ref.y, z: ref.z },
          radius: args.radius ?? 24,
          yRadius: args.yRadius,
          dimension: curDim
        })
        brain.syncProtectedZonesToAgent()
        return { ok: Boolean(zone), action: 'add_zone', zone }
      }
      if (act === 'remove_zone' || act === 'remove' || act === 'delete') {
        const res = brain.memory.removeProtectedZone(args.name || 'base')
        brain.syncProtectedZonesToAgent()
        return {
          ok: res.removed,
          action: 'remove_zone',
          removed: res.zone,
          ...(res.removed ? {} : { error: `No protected zone matching "${args.name || ''}" found.` })
        }
      }
      if (act === 'list') {
        return {
          ok: true,
          action: 'list',
          mineEntrance: brain.memory.getMineEntrance(),
          mineSupplyChest: brain.memory.getMineSupplyChest?.() || null,
          protectedZones: brain.memory.getProtectedZones()
        }
      }
      return { ok: false, error: `Unknown manage_zones action "${args.action}".` }
    }
    case 'follow_player': {
      brain.mode = 'follow'
      const target = args.username || sender
      brain.activeTaskLabel = `following ${target}`
      if (sender && bot?.entity?.position) brain.soak?.setAnchor(bot.entity.position, 'follow_player')
      const res = await followPlayer(agent, {
        username: target,
        range: args.range ?? 3,
        protect: args.protect !== false,
        autoSleep: brain.config.autoSleep !== false,
        memory: brain.memory,
        exitOnDisconnectMs: sender ? 0 : 45000,
        onRequestFood: ({ username: targetName, food }) => {
          const nicknames = brain.memory?.snapshot?.().nicknames || {}
          const display = nicknames[targetName] || targetName
          brain.saySafe(`${display}, my food reserves are depleted (hunger ${food}/20). Could you spare some rations?`)
        },
        onFoodReceived: ({ username: targetName }) => {
          const nicknames = brain.memory?.snapshot?.().nicknames || {}
          const display = nicknames[targetName] || targetName
          brain.saySafe(`Rations received. Thank you, ${display}.`)
        },
        signal
      })
      if (sender && bot?.entity?.position) brain.soak?.setAnchor(bot.entity.position, 'follow_end')
      return res
    }
    case 'guard': {
      brain.mode = 'guard'
      brain.activeTaskLabel = args.username ? `guarding ${args.username}` : 'guarding area'
      return guardArea(agent, { username: args.username, radius: args.radius ?? 14, signal })
    }
    case 'deliver_item': {
      const rawItem = normalizeDeliveryItemName(bot, args.item)
      if (!rawItem) return { ok: false, error: 'deliver_item requires an item name.' }
      const stackSize = getItemStackSize(bot, rawItem)
      const rawCountNum = Number(args.count)
      const count = (args.stacks !== undefined && args.stacks !== null && Number.isFinite(Number(args.stacks)))
        ? Math.max(1, Math.round(Number(args.stacks) * stackSize))
        : (String(args.count ?? '').trim().toLowerCase() === 'all' || (args.count !== undefined && args.count !== null && Number.isFinite(rawCountNum) && rawCountNum <= 0))
            ? -1
            : Math.max(1, Math.round(rawCountNum || 1))
      const res = await deliverItem(agent, {
        item: rawItem,
        count,
        targetType: args.targetType || null,
        toPlayer: args.toPlayer || sender || null,
        landmark: args.landmark || null,
        x: args.x,
        y: args.y,
        z: args.z,
        allowCraft: args.allowCraft !== false,
        memory: brain.memory,
        say: (msg) => brain.saySafe(msg),
        signal
      })
      if (res?.offer) {
        brain.pendingOffer = res.offer
      } else if (res?.ok && res.shortage === 0) {
        brain.pendingOffer = null
      }
      return res
    }
    case 'manage_landmarks': {
      const act = String(args.action || 'list').trim().toLowerCase()
      const curDim = bot?.game?.dimension || 'overworld'
      if (act === 'save' || act === 'add' || act === 'set') {
        const refPos = (Number.isFinite(args.x) && Number.isFinite(args.z))
          ? { x: args.x, y: Number.isFinite(args.y) ? args.y : (bot?.entity?.position?.y ?? 64), z: args.z }
          : (sender && Object.values(bot?.entities || {}).find(e => e?.type === 'player' && e.username?.toLowerCase() === sender.toLowerCase())?.position) ||
            (sender && Object.values(bot?.players || {}).find(p => p?.username?.toLowerCase() === sender.toLowerCase())?.entity?.position) ||
            bot?.entity?.position
        if (!refPos || !args.name) {
          return { ok: false, error: 'Specify landmark name and valid coordinates (or stand there).' }
        }
        const saved = brain.memory.saveLandmark({
          name: args.name,
          x: refPos.x,
          y: refPos.y ?? 64,
          z: refPos.z,
          dimension: curDim,
          kind: args.kind || 'landmark',
          owner: sender || null
        })
        return { ok: Boolean(saved), action: 'save', landmark: saved }
      }
      if (act === 'remove' || act === 'delete') {
        const res = brain.memory.removeLandmark(args.name)
        return { ok: res.removed, action: 'remove', ...(res.removed ? { removed: res.landmark } : { error: `No landmark matching "${args.name || ''}" found.` }) }
      }
      if (act === 'list') {
        return { ok: true, action: 'list', landmarks: brain.memory.listLandmarks({ dimension: curDim, includeBuiltins: true }) }
      }
      if (act === 'go' || act === 'goto' || act === 'visit') {
        const lm = brain.memory.getLandmark(args.name, { dimension: curDim })
        if (!lm) return { ok: false, error: `No saved landmark matching "${args.name || ''}".` }
        await surfaceIfNeededFor(agent, lm, signal)
        const dist = bot?.entity?.position ? Math.hypot(lm.x - bot.entity.position.x, lm.z - bot.entity.position.z) : 0
        const navTimeout = Math.min(480000, Math.max(120000, Math.round(dist * 550)))
        await walkToPosition(agent, lm, { range: 3, goal: 'near', timeout: navTimeout, signal })
        return { ok: true, action: 'go', landmark: lm }
      }
      return { ok: false, error: `Unknown manage_landmarks action "${args.action}". Use save, remove, list, or go.` }
    }
    case 'scan_area':
      return scanArea(agent, {
        kind: args.kind || 'summary',
        query: args.query || '',
        radius: args.radius ?? 64,
        memory: brain.memory
      })
    case 'what_can_i_craft':
      return whatCanICraft(agent, {
        item: args.item || '',
        count: args.count ?? 1,
        includeStorage: args.includeStorage !== false,
        memory: brain.memory
      })
    default:
      return { ok: false, error: `Unknown tool ${name}` }
  }
}

module.exports = { executeTool, normalizeItemAlias }
