'use strict'
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const dig = require('@bedboo/agent/src/dig')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const { classifyPhobia } = require('../quirks')
const { sleep, createWalkMovements, createFarmMovements, clampInt } = require('./common')

const CROP_SPECS = {
  wheat: { block: 'wheat', seed: 'wheat_seeds' },
  carrots: { block: 'carrots', seed: 'carrot' },
  carrot: { block: 'carrots', seed: 'carrot' },
  potatoes: { block: 'potatoes', seed: 'potato' },
  potato: { block: 'potatoes', seed: 'potato' },
  beetroot: { block: 'beetroot', seed: 'beetroot_seeds' },
  beetroots: { block: 'beetroot', seed: 'beetroot_seeds' }
}

const HOE_NAMES = ['netherite_hoe', 'diamond_hoe', 'iron_hoe', 'copper_hoe', 'stone_hoe', 'golden_hoe', 'wooden_hoe']
const SEED_PRIORITY = ['wheat_seeds', 'carrot', 'potato', 'beetroot_seeds']
const COMPOSTABLE_ITEMS = ['leaf_litter', 'wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'poppy', 'dandelion', 'oak_sapling', 'dark_oak_sapling', 'birch_sapling', 'spruce_sapling', 'wheat', 'carrot', 'potato', 'apple', 'bread', 'sugar_cane', 'kelp']

function isMatureCrop (block) {
  if (!block || !['wheat', 'carrots', 'potatoes', 'beetroot'].includes(block.name)) return false
  const props = block.getProperties?.()
  if (props && typeof props.growth === 'number') return props.growth >= 7
  return Number(block.metadata) >= 7
}

function findBestSeed (bot, crop) {
  const key = String(crop || 'any').toLowerCase()
  if (CROP_SPECS[key]) {
    const specific = inventory.find(bot, CROP_SPECS[key].seed)
    if (specific) return specific
  }
  for (const name of SEED_PRIORITY) {
    const item = inventory.find(bot, name)
    if (item) return item
  }
  return null
}

function findHoe (bot) {
  for (const name of HOE_NAMES) {
    const item = inventory.find(bot, name)
    if (item) return item
  }
  return null
}

/**
 * Harvest mature crops, plant seeds on empty farmland, and optionally till soil with a hoe.
 */
async function farmCrops (agent, { crop = 'any', count = 16, radius = 32, replant = true, mode = 'both', till = false, signal } = {}) {
  const bot = agent.bot
  const key = String(crop || 'any').toLowerCase()
  const targetBlocks = key === 'any' || key === 'all'
    ? ['wheat', 'carrots', 'potatoes', 'beetroot']
    : [CROP_SPECS[key]?.block || key]

  const matchingIds = targetBlocks
    .map(name => bot.registry.blocksByName?.[name]?.id)
    .filter(Boolean)
  if (!matchingIds.length) return { ok: false, error: `Unknown crop "${crop}".` }

  const farmMoves = createFarmMovements(bot)
  const skipped = new Set()
  let harvested = 0
  let replanted = 0
  let planted = 0
  let tilled = 0
  let harvestSincePickup = 0

  if (mode === 'both' || mode === 'harvest') {
    while (!signal?.aborted && harvested < count) {
      if (agent.safety?.busy) {
        await agent.safety.idle(signal).catch(() => {})
        continue
      }
      const candidates = bot.findBlocks({
        matching: (b) => matchingIds.includes(b.type) && isMatureCrop(b) && !skipped.has(`${b.position.x},${b.position.y},${b.position.z}`),
        maxDistance: radius,
        count: 24
      })
      if (!candidates.length) break

      const pos = candidates[0]
      const k = `${pos.x},${pos.y},${pos.z}`
      try {
        await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
          signal,
          movements: farmMoves,
          timeout: 20000,
          attempts: 2,
          legs: false
        })
        const block = bot.blockAt(pos)
        if (!block || !isMatureCrop(block)) {
          skipped.add(k)
          continue
        }
        const cropName = block.name
        await bot.dig(block, true)
        harvested++
        harvestSincePickup++
        await sleep(300, signal)

        if (replant) {
          const spec = CROP_SPECS[cropName]
          const seedItem = spec ? inventory.find(bot, spec.seed) : null
          const below = bot.blockAt(pos.offset(0, -1, 0))
          const nowAt = bot.blockAt(pos)
          if (seedItem && below?.name === 'farmland' && (!nowAt || nowAt.name === 'air')) {
            await bot.equip(seedItem, 'hand').catch(() => {})
            await bot.placeBlock(below, new Vec3(0, 1, 0)).then(() => { replanted++ }).catch(() => {})
          }
        }
        if (harvestSincePickup >= 3) {
          harvestSincePickup = 0
          await dig.pickupNear(bot, pos.offset(0.5, 0.5, 0.5), { signal, radius: 4, wait: 120, timeout: 1500 }).catch(() => {})
        }
      } catch {
        skipped.add(k)
      }
    }
    if (harvestSincePickup > 0 && !signal?.aborted && bot.entity?.position) {
      await dig.pickupNear(bot, bot.entity.position.clone(), { signal, radius: 5, wait: 150, timeout: 1500 }).catch(() => {})
    }
  }

  const farmlandId = bot.registry.blocksByName?.farmland?.id
  if (till && !signal?.aborted) {
    const hoe = findHoe(bot)
    const dirtId = bot.registry.blocksByName?.dirt?.id
    const grassId = bot.registry.blocksByName?.grass_block?.id
    const soilIds = [dirtId, grassId].filter(Boolean)
    if (hoe && soilIds.length) {
      const tillTarget = Math.min(count, 12)
      const tillSkipped = new Set()
      while (!signal?.aborted && tilled < tillTarget) {
        const activeHoe = findHoe(bot)
        if (!activeHoe) break
        if (agent.safety?.busy) {
          await agent.safety.idle(signal).catch(() => {})
          continue
        }
        const candidates = bot.findBlocks({
          matching: (b) => {
            if (!soilIds.includes(b.type)) return false
            if (world.isProtected(bot, b.position)) return false
            const k = `${b.position.x},${b.position.y},${b.position.z}`
            if (tillSkipped.has(k)) return false
            const above = bot.blockAt(b.position.offset(0, 1, 0))
            if (!above || above.name !== 'air') return false
            return true
          },
          maxDistance: Math.min(radius, 16),
          count: 16
        })
        if (!candidates.length) break
        const waterId = bot.registry.blocksByName?.water?.id
        const waters = waterId ? bot.findBlocks({ matching: waterId, maxDistance: Math.min(radius, 20), count: 8 }) : []
        if (waters.length) {
          candidates.sort((a, b) => {
            const da = Math.min(...waters.map(w => Math.max(Math.abs(a.x - w.x), Math.abs(a.z - w.z)) + Math.abs(a.y - w.y) * 3))
            const db = Math.min(...waters.map(w => Math.max(Math.abs(b.x - w.x), Math.abs(b.z - w.z)) + Math.abs(b.y - w.y) * 3))
            return da - db
          })
        }
        const pos = candidates[0]
        const k = `${pos.x},${pos.y},${pos.z}`
        try {
          await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
            signal,
            movements: farmMoves,
            timeout: 15000,
            attempts: 2,
            legs: false
          })
          const soil = bot.blockAt(pos)
          const above = bot.blockAt(pos.offset(0, 1, 0))
          if (!soil || !soilIds.includes(soil.type) || world.isProtected(bot, pos) || above?.name !== 'air') {
            tillSkipped.add(k)
            continue
          }
          const freshHoe = findHoe(bot)
          if (!freshHoe) break
          await bot.equip(freshHoe, 'hand')
          await bot.activateBlock(soil, new Vec3(0, 1, 0))
          await sleep(200, signal)
          const after = bot.blockAt(pos)
          if (after?.name === 'farmland') {
            tilled++
          } else {
            tillSkipped.add(k)
          }
        } catch {
          tillSkipped.add(k)
        }
      }
    }
  }

  if ((mode === 'both' || mode === 'plant' || till) && farmlandId && !signal?.aborted) {
    const plantSkipped = new Set()
    while (!signal?.aborted && planted < count) {
      const seedItem = findBestSeed(bot, crop)
      if (!seedItem) break
      if (agent.safety?.busy) {
        await agent.safety.idle(signal).catch(() => {})
        continue
      }
      const empties = bot.findBlocks({
        matching: (b) => {
          if (b.type !== farmlandId) return false
          const k = `${b.position.x},${b.position.y},${b.position.z}`
          if (plantSkipped.has(k)) return false
          const above = bot.blockAt(b.position.offset(0, 1, 0))
          return above?.name === 'air'
        },
        maxDistance: radius,
        count: 24
      })
      if (!empties.length) break
      const pos = empties[0]
      const k = `${pos.x},${pos.y},${pos.z}`
      try {
        await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
          signal,
          movements: farmMoves,
          timeout: 15000,
          attempts: 2,
          legs: false
        })
        const farm = bot.blockAt(pos)
        const above = bot.blockAt(pos.offset(0, 1, 0))
        if (!farm || farm.type !== farmlandId || above?.name !== 'air') {
          plantSkipped.add(k)
          continue
        }
        const activeSeed = findBestSeed(bot, crop)
        if (!activeSeed) break
        await bot.equip(activeSeed, 'hand')
        await bot.placeBlock(farm, new Vec3(0, 1, 0))
        planted++
        await sleep(150, signal)
      } catch {
        plantSkipped.add(k)
      }
    }
  }

  if ((harvested > 0 || planted > 0) && !signal?.aborted) {
    await sleep(300, signal)
  }
  return { ok: true, crop, harvested, replanted, planted, tilled }
}

/**
 * Compost carried organic items (prioritizing leaf_litter or a requested item) into a nearby composter.
 */
async function compostItems (agent, { item = 'leaf_litter', count = 16, radius = 32, signal } = {}) {
  const bot = agent.bot
  const composterId = bot.registry.blocksByName?.composter?.id
  if (!composterId) return { ok: false, error: 'Composter block is unavailable in this registry.' }

  const pos = bot.findBlocks({ matching: composterId, maxDistance: radius, count: 1 })[0]
  if (!pos) {
    return { ok: false, error: 'No composter found within 32 blocks.' }
  }

  const farmMoves = createFarmMovements(bot)
  await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
    signal,
    movements: farmMoves,
    timeout: 30000,
    attempts: 2,
    legs: false
  })

  const priority = [item, ...COMPOSTABLE_ITEMS.filter(n => n !== item)]
  const pickCompostable = () => {
    for (const name of priority) {
      const found = inventory.find(bot, name)
      if (found) return found
    }
    return null
  }

  let deposited = 0
  let bonemealCollected = 0
  for (let i = 0; i < count + 4 && !signal?.aborted && deposited < count; i++) {
    const composter = bot.blockAt(pos)
    if (!composter || composter.type !== composterId) break
    const fill = composter.getProperties?.()?.composter_fill_level ?? composter.metadata ?? 0
    if (fill >= 8) {
      await bot.activateBlock(composter)
      bonemealCollected++
      await sleep(350, signal)
      continue
    }
    const stack = pickCompostable()
    if (!stack) break
    await bot.equip(stack, 'hand')
    await bot.activateBlock(composter)
    deposited++
    await sleep(250, signal)
  }

  const finalBlock = bot.blockAt(pos)
  const finalFill = finalBlock?.getProperties?.()?.composter_fill_level ?? finalBlock?.metadata ?? 0
  if (finalFill >= 8 && !signal?.aborted) {
    await bot.activateBlock(finalBlock).then(() => { bonemealCollected++ }).catch(() => {})
  }

  return { ok: deposited > 0 || bonemealCollected > 0, deposited, bonemealCollected, fillLevel: finalFill }
}

const BREED_FOODS = {
  cow: ['wheat'],
  mooshroom: ['wheat'],
  sheep: ['wheat'],
  goat: ['wheat'],
  pig: ['carrot', 'potato', 'beetroot'],
  chicken: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'torchflower_seeds', 'pitcher_pod'],
  rabbit: ['carrot', 'golden_carrot', 'dandelion'],
  horse: ['golden_apple', 'golden_carrot'],
  donkey: ['golden_apple', 'golden_carrot'],
  llama: ['hay_block']
}

function normalizeAnimalTarget (animal) {
  const raw = String(animal || 'any').trim().toLowerCase()
  if (raw === 'wolves') return 'wolf'
  if (raw === 'sheep') return 'sheep'
  return raw.replace(/s$/, '')
}

/**
 * Care for nearby farm animals: breed/feed, shear sheep, or milk cows/goats (strictly refuses cats/dogs).
 */
async function tendAnimals (agent, { action = 'breed', animal = 'any', count = 10, radius = 32, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const act = String(action || 'breed').trim().toLowerCase()
  if (!['breed', 'feed', 'shear', 'milk', 'all'].includes(act)) {
    return { ok: false, error: `Unsupported tend_animals action "${action}". Use breed, feed, shear, milk, or all.` }
  }

  const targetAnimal = normalizeAnimalTarget(animal)
  if (['cat', 'ocelot', 'wolf', 'dog'].includes(targetAnimal)) {
    return { ok: false, error: 'Refused: feline and canine entities violate my phobia safety directives.' }
  }

  const maxOps = clampInt(count, 1, 24, 10)
  const rad = clampInt(radius, 4, 48, 32)
  const walkMoves = createWalkMovements(bot)
  const fed = {}
  let sheared = 0
  let milked = 0

  const findFarmAnimals = (filterFn) => {
    const pos = bot.entity.position
    const list = []
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === bot.entity || !e.position) continue
      if (e.health !== undefined && e.health <= 0) continue
      if (classifyPhobia(e)) continue
      const d = e.position.distanceTo(pos)
      if (d > rad) continue
      if (filterFn(e)) list.push({ entity: e, dist: d })
    }
    list.sort((a, b) => a.dist - b.dist)
    return list.map(x => x.entity)
  }

  const interactAnimal = async (entity, itemToEquip) => {
    if (entity.position.distanceTo(bot.entity.position) > 3.0) {
      await navigate.goto(bot, new goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, 2), {
        signal,
        movements: walkMoves,
        timeout: 12000,
        attempts: 1,
        legs: false,
        escape: false
      }).catch(() => {})
    }
    if (!entity.position || entity.position.distanceTo(bot.entity.position) > 4.2) return false
    await bot.equip?.(itemToEquip, 'hand')
    if (typeof bot.activateEntity === 'function') {
      await bot.activateEntity(entity)
    } else if (typeof bot.useOn === 'function') {
      await bot.useOn(entity)
    } else {
      return false
    }
    await sleep(350, signal)
    return true
  }

  if (act === 'breed' || act === 'feed' || act === 'all') {
    if (targetAnimal !== 'any' && !BREED_FOODS[targetAnimal]) {
      return { ok: false, error: `Unknown or unbreedable farm animal "${animal}".` }
    }
    const species = targetAnimal === 'any' ? Object.keys(BREED_FOODS) : [targetAnimal]
    const findFoodFor = (name) => {
      for (const foodName of (BREED_FOODS[name] || [])) {
        const it = inventory.find(bot, foodName)
        if (it) return it
      }
      return null
    }

    if (targetAnimal !== 'any' && !findFoodFor(targetAnimal) && act !== 'all') {
      return { ok: false, error: `No breeding food (${BREED_FOODS[targetAnimal].join('/')}) in inventory for ${targetAnimal}.` }
    }

    const handled = new Set()
    let fedCount = 0
    while (!signal?.aborted && fedCount < maxOps) {
      if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
      const candidates = findFarmAnimals(e => !handled.has(e.id) && species.includes(e.name) && Boolean(findFoodFor(e.name)))
      if (!candidates.length) break
      const target = candidates[0]
      handled.add(target.id)
      const foodItem = findFoodFor(target.name)
      if (!foodItem) continue
      try {
        if (await interactAnimal(target, foodItem)) {
          fed[target.name] = (fed[target.name] || 0) + 1
          fedCount++
        }
      } catch {}
    }
  }

  if ((act === 'shear' || act === 'all') && !signal?.aborted) {
    const shears = inventory.find(bot, 'shears')
    if (!shears) {
      if (act === 'shear') return { ok: false, error: 'No shears in inventory. Craft shears first with obtain_item.' }
    } else {
      const handledShear = new Set()
      while (!signal?.aborted && sheared < maxOps) {
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
        const candidates = findFarmAnimals(e => !handledShear.has(e.id) && (e.name === 'sheep' || (targetAnimal === 'mooshroom' && e.name === 'mooshroom')))
        if (!candidates.length) break
        const target = candidates[0]
        handledShear.add(target.id)
        try {
          if (await interactAnimal(target, shears)) sheared++
        } catch {}
      }
    }
  }

  if ((act === 'milk' || act === 'all') && !signal?.aborted) {
    const bucket = inventory.find(bot, 'bucket')
    if (!bucket) {
      if (act === 'milk') return { ok: false, error: 'No empty bucket in inventory. Craft a bucket first with obtain_item.' }
    } else {
      const handledMilk = new Set()
      const milkCap = Math.min(maxOps, inventory.count(bot, 'bucket'))
      while (!signal?.aborted && milked < milkCap) {
        const curBucket = inventory.find(bot, 'bucket')
        if (!curBucket) break
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
        const candidates = findFarmAnimals(e => {
          if (handledMilk.has(e.id)) return false
          if (targetAnimal !== 'any') return e.name === targetAnimal && ['cow', 'mooshroom', 'goat'].includes(e.name)
          return ['cow', 'mooshroom', 'goat'].includes(e.name)
        })
        if (!candidates.length) break
        const target = candidates[0]
        handledMilk.add(target.id)
        try {
          if (await interactAnimal(target, curBucket)) milked++
        } catch {}
      }
    }
  }

  const total = Object.values(fed).reduce((a, b) => a + b, 0) + sheared + milked
  let zeroReason = ''
  if (total === 0) {
    const knownSpecies = new Set([...Object.keys(BREED_FOODS), 'goat'])
    const seen = {}
    for (const e of findFarmAnimals(x => targetAnimal === 'any' ? knownSpecies.has(x.name) : x.name === targetAnimal)) {
      seen[e.name] = (seen[e.name] || 0) + 1
    }
    const seenList = Object.entries(seen).map(([k, v]) => `${v} ${k}`).join(', ')
    zeroReason = seenList
      ? `Found ${seenList} within ${rad} blocks, but carrying no matching breeding food, shears, or empty bucket.`
      : `No ${targetAnimal === 'any' ? 'farm animals' : targetAnimal} found within ${rad} blocks.`
  }
  return {
    ok: total > 0,
    action: act,
    fed,
    sheared,
    milked,
    ...(total === 0 ? { error: zeroReason } : {})
  }
}

module.exports = {
  CROP_SPECS,
  HOE_NAMES,
  SEED_PRIORITY,
  COMPOSTABLE_ITEMS,
  BREED_FOODS,
  isMatureCrop,
  findBestSeed,
  findHoe,
  farmCrops,
  compostItems,
  tendAnimals
}
