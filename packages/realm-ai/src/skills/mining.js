'use strict'
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const survive = require('@bedboo/agent/src/skills/survive')
const dig = require('@bedboo/agent/src/dig')
const combat = require('@bedboo/agent/src/skills/combat')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const stations = require('@bedboo/agent/src/stations')
const craftMod = require('@bedboo/agent/src/skills/craft')
const smeltMod = require('@bedboo/agent/src/skills/smelt')
const { setPreserveOrePickaxe } = require('@bedboo/agent/src/skill')
const { sleep, clampInt, findPlayer, CONTAINER_BLOCKS, MINED_VALUABLE_ITEMS, MINED_STONE_ITEMS, createWalkMovements, pickFillerItem, findPlacementRef } = require('./common')
const { containerAction, canFitItem, computeTransferDelta, buildMiningKitPlan } = require('./containers')
const { discoverStorageContainers, withContainer, recordOpenedChest } = require('../storage')
const { walkToPosition, goToPlayer } = require('./navigation')
const { maybeAutoPlaceTorch } = require('./lighting')

function yawToCardinal (yaw = 0) {
  const dx = -Math.sin(yaw)
  const dz = -Math.cos(yaw)
  if (Math.abs(dx) >= Math.abs(dz)) return new Vec3(dx >= 0 ? 1 : -1, 0, 0)
  return new Vec3(0, 0, dz >= 0 ? 1 : -1)
}

function directionVector (bot, direction = 'forward') {
  const d = String(direction || 'forward').trim().toLowerCase()
  if (d === 'north' || d === 'n') return new Vec3(0, 0, -1)
  if (d === 'south' || d === 's') return new Vec3(0, 0, 1)
  if (d === 'east' || d === 'e') return new Vec3(1, 0, 0)
  if (d === 'west' || d === 'w') return new Vec3(-1, 0, 0)
  return yawToCardinal(bot?.entity?.yaw ?? 0)
}

function countDiggableAhead (bot, origin, dir, w, h, canDigFn, depth = 3) {
  const right = new Vec3(-dir.z, 0, dir.x)
  const latMin = -Math.floor((w - 1) / 2)
  const latMax = Math.floor(w / 2)
  let count = 0
  for (let step = 1; step <= depth; step++) {
    const center = origin.plus(dir.scaled(step))
    for (let lat = latMin; lat <= latMax; lat++) {
      for (let dy = 0; dy < h; dy++) {
        if (canDigFn(center.plus(right.scaled(lat)).offset(0, dy, 0))) count++
      }
    }
  }
  return count
}

/**
 * Dig, clear, flatten, tunnel, or fill an area while respecting structure protection and liquid safety.
 */
async function terraformArea (agent, { mode = 'flatten', width, length, height, direction = 'forward', x, y, z, block, sender, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const act = String(mode || 'flatten').trim().toLowerCase()
  if (['quarry', 'pit', 'shaft'].includes(act)) {
    return digQuarry(agent, { width, length, x, y, z, signal })
  }
  if (!['clear', 'excavate', 'flatten', 'level', 'tunnel', 'fill'].includes(act)) {
    return { ok: false, error: `Unsupported terraform mode "${mode}". Use clear, flatten, tunnel, fill, or quarry.` }
  }

  const origin = (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))
    ? new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
    : bot.entity.position.floored()

  const walkMoves = createWalkMovements(bot)
  let pillarMoves = null
  const getPillarMoves = () => {
    if (!pillarMoves) {
      navigate.ensurePathfinder(bot)
      pillarMoves = navigate.movements(bot, { canDig: false, allow1by1towers: true, allowSprinting: true, liquidCost: 4 })
    }
    return pillarMoves
  }
  const deadline = Date.now() + 240000
  const maxOps = 250
  let dug = 0
  let placed = 0
  let ops = 0
  let skippedStructure = 0
  let skippedUnsafe = 0
  let skippedUnreachable = 0
  let outOfFiller = false

  const canTerraformDig = (pos, { countSkips = true } = {}) => {
    const b = bot.blockAt(pos)
    if (!b || world.isPassable(b) || world.isLiquid(b) || b.diggable === false) return false
    if (world.isProtected(bot, pos) || navigate.isStructureBlock(b.name) || world.PROTECTED.has(b.name)) {
      if (countSkips) skippedStructure++
      return false
    }
    if (!world.safeToDig(bot, pos) || world.lavaAround(bot, pos)) {
      if (countSkips) skippedUnsafe++
      return false
    }
    return true
  }

  const moveNearCell = async (pos, maxRange = 3.8, { allowPillar = false } = {}) => {
    if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= maxRange) return true
    try {
      await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
        signal,
        movements: allowPillar ? getPillarMoves() : walkMoves,
        timeout: 5000,
        attempts: 0,
        legs: false,
        escape: false,
        allowUnstick: false
      })
      return true
    } catch {
      if (signal?.aborted) return false
      return bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= 4.5
    }
  }

  if (act === 'tunnel') {
    const w = clampInt(width, 1, 5, 2)
    const h = clampInt(height, 2, 5, 3)
    const len = clampInt(length, 1, 24, 8)
    let fwd = directionVector(bot, direction)
    const probeDiggable = (pos) => canTerraformDig(pos, { countSkips: false })
    if (String(direction || 'forward').trim().toLowerCase() === 'forward') {
      if (countDiggableAhead(bot, origin, fwd, w, h, probeDiggable, 12) < 2) {
        const player = sender ? findPlayer(bot, sender) : null
        let picked = null
        if (player?.entity?.yaw !== undefined) {
          const pDir = yawToCardinal(player.entity.yaw)
          if (countDiggableAhead(bot, origin, pDir, w, h, probeDiggable, 12) >= 2) {
            picked = pDir
          }
        }
        if (!picked) {
          let bestCount = 1
          for (const cand of [new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(1, 0, 0), new Vec3(-1, 0, 0)]) {
            const c = countDiggableAhead(bot, origin, cand, w, h, probeDiggable, 12)
            if (c > bestCount) {
              bestCount = c
              picked = cand
            }
          }
        }
        if (picked) fwd = picked
      }
    }
    const right = new Vec3(-fwd.z, 0, fwd.x)
    const latMin = -Math.floor((w - 1) / 2)
    const latMax = Math.floor(w / 2)

    let tunnelBase = origin
    for (let adv = 1; adv <= 16 && !signal?.aborted; adv++) {
      const sliceCenter = origin.plus(fwd.scaled(adv))
      let sliceBlocks = 0
      for (let lat = latMin; lat <= latMax; lat++) {
        for (let dy = 0; dy < h; dy++) {
          if (probeDiggable(sliceCenter.plus(right.scaled(lat)).offset(0, dy, 0))) sliceBlocks++
        }
      }
      if (sliceBlocks > 0) break
      const floorBeneath = bot.blockAt(sliceCenter.offset(0, -1, 0))
      if (!floorBeneath || world.isPassable(floorBeneath) || world.isLiquid(floorBeneath)) break
      tunnelBase = sliceCenter
    }
    if (!tunnelBase.equals(origin)) {
      await navigate.goto(bot, new goals.GoalNear(tunnelBase.x, tunnelBase.y, tunnelBase.z, 1), {
        signal,
        movements: walkMoves,
        timeout: 12000,
        attempts: 1,
        legs: false,
        escape: false
      }).catch(() => {})
    }

    for (let step = 1; step <= len && !signal?.aborted && Date.now() < deadline && ops < maxOps; step++) {
      if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
      await inventory.makeRoom(bot, { min: 2, target: 4 }).catch(() => {})

      const centerFeet = tunnelBase.plus(fwd.scaled(step))
      for (let lat = latMin; lat <= latMax; lat++) {
        for (let dy = h - 1; dy >= 0; dy--) {
          if (signal?.aborted || ops >= maxOps || Date.now() >= deadline) break
          const target = centerFeet.plus(right.scaled(lat)).offset(0, dy, 0)
          for (let settle = 0; settle < 4; settle++) {
            if (!canTerraformDig(target)) break
            const blk = bot.blockAt(target)
            if (!blk) break
            const reached = await moveNearCell(target, 4.2)
            if (!reached) {
              skippedUnreachable++
              break
            }
            try {
              if (await dig.digBlock(bot, blk, signal)) {
                dug++
                ops++
                await sleep(120, signal)
              } else {
                break
              }
            } catch {
              break
            }
          }
        }
      }

      for (let lat = latMin; lat <= latMax; lat++) {
        if (signal?.aborted || ops >= maxOps || Date.now() >= deadline) break
        const floorPos = centerFeet.plus(right.scaled(lat)).offset(0, -1, 0)
        const floorBlk = bot.blockAt(floorPos)
        if (!floorBlk || (world.isPassable(floorBlk) && !world.isLiquid(floorBlk))) {
          const filler = pickFillerItem(bot, block)
          const pr = filler ? findPlacementRef(bot, floorPos) : null
          if (filler && pr) {
            await bot.equip(filler, 'hand').catch(() => {})
            await bot.placeBlock(pr.ref, pr.face).then(() => { placed++; ops++ }).catch(() => {})
          }
        }
      }

      await navigate.goto(bot, new goals.GoalNear(centerFeet.x, centerFeet.y, centerFeet.z, 1), {
        signal,
        movements: walkMoves,
        timeout: 8000,
        attempts: 1,
        legs: false,
        escape: false
      }).catch(() => {})

      await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
    }

    return {
      ok: dug > 0 || placed > 0,
      mode: 'tunnel',
      dug,
      placed,
      skippedStructure,
      skippedUnsafe
    }
  }

  const w = clampInt(width, 1, 15, 5)
  const len = clampInt(length, 1, 15, w)
  const maxH = (act === 'clear' || act === 'excavate') ? 14 : 8
  const h = clampInt(height, 1, maxH, 3)
  const minX = origin.x - Math.floor((w - 1) / 2)
  const maxX = origin.x + Math.floor(w / 2)
  const minZ = origin.z - Math.floor((len - 1) / 2)
  const maxZ = origin.z + Math.floor(len / 2)
  const baseY = origin.y

  if (act !== 'fill') {
    const yOrder = []
    if ((act === 'clear' || act === 'excavate') && h > 4) {
      for (let yPos = Math.min(baseY + 3, baseY + h - 1); yPos >= baseY; yPos--) yOrder.push(yPos)
      for (let yPos = baseY + 4; yPos <= baseY + h - 1; yPos++) yOrder.push(yPos)
    } else {
      for (let yPos = baseY + h - 1; yPos >= baseY; yPos--) yOrder.push(yPos)
    }

    let totalConsecutiveUnreachable = 0
    const placedPillars = new Map()
    for (const yPos of yOrder) {
      if (signal?.aborted || Date.now() >= deadline || ops >= maxOps || totalConsecutiveUnreachable >= 12) break
      const layer = []
      for (let px = minX; px <= maxX; px++) {
        for (let pz = minZ; pz <= maxZ; pz++) {
          const p = new Vec3(px, yPos, pz)
          if (canTerraformDig(p)) layer.push(p)
        }
      }
      layer.sort((a, b) => {
        const bp = bot.entity.position
        return Math.hypot(a.x - bp.x, a.z - bp.z) - Math.hypot(b.x - bp.x, b.z - bp.z)
      })
      let layerUnreachable = 0
      for (const p of layer) {
        if (signal?.aborted || Date.now() >= deadline || ops >= maxOps) break
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
        if (ops % 12 === 0) await inventory.makeRoom(bot, { min: 2, target: 4 }).catch(() => {})
        const blk = bot.blockAt(p)
        if (!blk || world.isPassable(blk) || world.isLiquid(blk) || blk.diggable === false) continue
        if (navigate.isStructureBlock(blk.name) || world.PROTECTED.has(blk.name)) continue
        if (!world.safeToDig(bot, p) || world.lavaAround(bot, p)) continue
        const allowPillar = (act === 'clear' || act === 'excavate') &&
          p.y > bot.entity.position.y + 3.5 &&
          !world.isProtected(bot, p) &&
          !dig.nearStructure(bot) &&
          Boolean(pickFillerItem(bot, block))
        const beforeFeet = allowPillar ? bot.entity.position.floored() : null
        const reached = await moveNearCell(p, 4.2, { allowPillar })
        if (allowPillar && beforeFeet) {
          const afterFeet = bot.entity.position.floored()
          if (afterFeet.y > beforeFeet.y) {
            for (let py = beforeFeet.y; py < afterFeet.y; py++) {
              const pp = new Vec3(afterFeet.x, py, afterFeet.z)
              const pb = bot.blockAt(pp)
              if (pb && !world.isPassable(pb) && canTerraformDig(pp, { countSkips: false })) {
                placedPillars.set(`${pp.x},${pp.y},${pp.z}`, pp)
              }
            }
          }
        }
        if (!reached) {
          skippedUnreachable++
          layerUnreachable++
          totalConsecutiveUnreachable++
          if (layerUnreachable >= 6 || totalConsecutiveUnreachable >= 12) break
          continue
        }
        for (let settle = 0; settle < 6 && !signal?.aborted; settle++) {
          try {
            const fresh = bot.blockAt(p)
            if (!fresh || world.isPassable(fresh)) break
            if (!canTerraformDig(p, { countSkips: false })) break
            const aboveBefore = bot.blockAt(p.offset(0, 1, 0))
            const mightRefill = world.isFalling(fresh) || world.isFalling(aboveBefore)
            if (await dig.digBlock(bot, fresh, signal)) {
              dug++
              ops++
              layerUnreachable = 0
              totalConsecutiveUnreachable = 0
              if (!mightRefill) break
              await sleep(140, signal)
            } else {
              break
            }
          } catch {
            break
          }
        }
      }
    }

    if (placedPillars.size > 0 && !signal?.aborted) {
      const cleanupList = [...placedPillars.values()].sort((a, b) => b.y - a.y)
      for (const pp of cleanupList) {
        if (signal?.aborted || Date.now() >= deadline) break
        if (!canTerraformDig(pp, { countSkips: false })) continue
        const fresh = bot.blockAt(pp)
        if (!fresh || world.isPassable(fresh)) continue
        await moveNearCell(pp, 4.2).catch(() => false)
        await dig.digBlock(bot, fresh, signal).then((ok) => { if (ok) { dug++; ops++ } }).catch(() => {})
      }
    }
  }

  if (act === 'flatten' || act === 'level' || act === 'fill') {
    const fillY = act === 'fill' ? baseY : baseY - 1
    for (let pass = 0; pass < 2 && !signal?.aborted && Date.now() < deadline && ops < maxOps && !outOfFiller; pass++) {
      let passPlaced = 0
      for (let px = minX; px <= maxX && !signal?.aborted && Date.now() < deadline && ops < maxOps; px++) {
        for (let pz = minZ; pz <= maxZ && !signal?.aborted && Date.now() < deadline && ops < maxOps; pz++) {
          const p = new Vec3(px, fillY, pz)
          if (world.isProtected(bot, p)) continue
          const cur = bot.blockAt(p)
          if (!cur || !world.isPassable(cur) || world.isLiquid(cur)) continue
          const filler = pickFillerItem(bot, block)
          if (!filler) {
            outOfFiller = true
            break
          }
          const pr = findPlacementRef(bot, p)
          if (!pr) continue
          if (bot.entity.position.floored().equals(p)) {
            await navigate.goto(bot, new goals.GoalNear(p.x + 1, p.y + 1, p.z, 1), {
              signal,
              movements: walkMoves,
              timeout: 6000,
              attempts: 1,
              legs: false,
              escape: false
            }).catch(() => {})
          }
          if (!(await moveNearCell(p, 3.5))) {
            skippedUnreachable++
            continue
          }
          try {
            await bot.equip(filler, 'hand')
            await bot.placeBlock(pr.ref, pr.face)
            placed++
            passPlaced++
            ops++
          } catch {}
        }
        if (outOfFiller) break
      }
      if (passPlaced === 0) break
    }
  }

  return {
    ok: dug > 0 || placed > 0,
    mode: act,
    dug,
    placed,
    skippedStructure,
    skippedUnsafe,
    skippedUnreachable,
    ...(outOfFiller ? { note: 'ran out of filler blocks' } : {}),
    ...(dug === 0 && placed === 0 && skippedUnreachable > 0 ? { error: 'Target blocks were out of reach (floating or blocked).' } : {})
  }
}

const ORE_STRIP_SPECS = {
  coal: { key: 'coal', item: 'coal', blocks: ['coal_ore', 'deepslate_coal_ore'], targetY: 48, minY: 0, maxY: 320, dimension: 'overworld', minPickTier: 'wooden', aliases: ['coal', 'coal_ore'] },
  copper: { key: 'copper', item: 'raw_copper', blocks: ['copper_ore', 'deepslate_copper_ore'], targetY: 48, minY: -16, maxY: 112, dimension: 'overworld', minPickTier: 'stone', aliases: ['copper', 'raw_copper', 'copper_ore'] },
  iron: { key: 'iron', item: 'raw_iron', blocks: ['iron_ore', 'deepslate_iron_ore'], targetY: 16, minY: -64, maxY: 320, dimension: 'overworld', minPickTier: 'stone', aliases: ['iron', 'raw_iron', 'iron_ore', 'iron_ingot'] },
  lapis: { key: 'lapis', item: 'lapis_lazuli', blocks: ['lapis_ore', 'deepslate_lapis_ore'], targetY: 0, minY: -64, maxY: 64, dimension: 'overworld', minPickTier: 'stone', aliases: ['lapis', 'lapis_lazuli', 'lapis_ore'] },
  gold: { key: 'gold', item: 'raw_gold', blocks: ['gold_ore', 'deepslate_gold_ore'], targetY: -16, minY: -64, maxY: 32, dimension: 'overworld', minPickTier: 'iron', aliases: ['gold', 'raw_gold', 'gold_ore', 'gold_ingot'] },
  redstone: { key: 'redstone', item: 'redstone', blocks: ['redstone_ore', 'deepslate_redstone_ore', 'lit_redstone_ore', 'lit_deepslate_redstone_ore'], targetY: -58, minY: -64, maxY: 16, dimension: 'overworld', minPickTier: 'iron', aliases: ['redstone', 'redstone_ore', 'redstone_dust'] },
  diamond: { key: 'diamond', item: 'diamond', blocks: ['diamond_ore', 'deepslate_diamond_ore'], targetY: -58, minY: -64, maxY: 16, dimension: 'overworld', minPickTier: 'iron', aliases: ['diamond', 'diamonds', 'diamond_ore'] },
  emerald: { key: 'emerald', item: 'emerald', blocks: ['emerald_ore', 'deepslate_emerald_ore'], targetY: 96, minY: -16, maxY: 320, dimension: 'overworld', minPickTier: 'iron', aliases: ['emerald', 'emeralds', 'emerald_ore'] },
  quartz: { key: 'quartz', item: 'quartz', blocks: ['quartz_ore'], targetY: 64, minY: 10, maxY: 117, dimension: 'the_nether', minPickTier: 'wooden', aliases: ['quartz', 'nether_quartz', 'quartz_ore'] },
  nether_gold: { key: 'nether_gold', item: 'gold_nugget', blocks: ['nether_gold_ore'], targetY: 64, minY: 10, maxY: 117, dimension: 'the_nether', minPickTier: 'wooden', aliases: ['nether_gold', 'nether_gold_ore', 'gold_nugget'] },
  ancient_debris: { key: 'ancient_debris', item: 'ancient_debris', blocks: ['ancient_debris'], targetY: 15, minY: 8, maxY: 119, dimension: 'the_nether', minPickTier: 'diamond', aliases: ['ancient_debris', 'netherite', 'debris', 'netherite_scrap'] }
}

const PICKAXE_TIER_RANK = { wooden: 1, golden: 1, stone: 2, copper: 2, iron: 3, diamond: 4, netherite: 5 }

const ALL_ORE_BLOCKS = [...new Set(
  Object.values(ORE_STRIP_SPECS).flatMap(s => s.blocks)
)]

const ORE_BLOCK_MIN_RANK = new Map()
for (const spec of Object.values(ORE_STRIP_SPECS)) {
  const rank = PICKAXE_TIER_RANK[spec.minPickTier] || 1
  for (const blk of spec.blocks) {
    ORE_BLOCK_MIN_RANK.set(blk, rank)
  }
}

ORE_STRIP_SPECS.any = {
  key: 'any',
  item: 'any',
  blocks: ALL_ORE_BLOCKS,
  targetY: null,
  minY: -64,
  maxY: 320,
  dimension: 'overworld',
  minPickTier: 'stone',
  aliases: ['any', 'all', 'ores', 'gems', 'mining', 'valuables']
}

function oreBlockMinRank (blockName) {
  return ORE_BLOCK_MIN_RANK.get(blockName) || 99
}

function resolveOreStripSpec (ore) {
  const clean = String(ore || '').trim().toLowerCase().replace(/\s+/g, '_')
  if (!clean) return null
  if (ORE_STRIP_SPECS[clean]) return ORE_STRIP_SPECS[clean]
  for (const spec of Object.values(ORE_STRIP_SPECS)) {
    if (spec.aliases.includes(clean)) return spec
  }
  return null
}

function bestPickaxeTierRank (bot) {
  const counts = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
  let best = 0
  for (const [name, count] of Object.entries(counts)) {
    if (count <= 0) continue
    const m = name.match(/^([a-z]+)_pickaxe$/)
    if (m && PICKAXE_TIER_RANK[m[1]]) best = Math.max(best, PICKAXE_TIER_RANK[m[1]])
  }
  return best
}

const STRIP_CARDINALS = [
  new Vec3(1, 0, 0),
  new Vec3(0, 0, 1),
  new Vec3(-1, 0, 0),
  new Vec3(0, 0, -1)
]

/**
 * Field-craft replacement stone/iron pickaxes and torches mid-staircase or mid-tunnel from carried materials
 * so deep strip mines never run dark or punch deepslate bare-handed.
 */
async function maintainStripMineKit (bot, { needRank = 1, preserveIronForOre = false, keepItem = null, allowToss = true, autoSmeltCopper = true, signal } = {}) {
  if (signal?.aborted || !bot?.inventory) return
  const freeNow = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
  if (allowToss && freeNow <= 2 && typeof bot.toss === 'function') {
    await inventory.makeRoom(bot, { min: 4, target: 6, keep: keepItem ? [keepItem, 'stone_pickaxe', 'copper_pickaxe'] : ['stone_pickaxe', 'copper_pickaxe'] }).catch(() => {})
  }
  if (typeof bot.recipesFor !== 'function') return
  const counts = inventory.counts(bot)
  const totalPlanks = Object.entries(counts)
    .filter(([k]) => /_planks$/.test(k))
    .reduce((s, [, v]) => s + v, 0)
  const anyLogName = Object.keys(counts).find((k) => counts[k] > 0 && /_(?:log|stem)$/.test(k) && !/^stripped_/.test(k)) || null

  const ensureSticks = async (minSticks = 2) => {
    const cur = inventory.counts(bot)
    if ((cur.stick || 0) >= minSticks) return true
    const curPlanks = Object.entries(cur).filter(([k]) => /_planks$/.test(k)).reduce((s, [, v]) => s + v, 0)
    if (curPlanks < 2) {
      const logKey = Object.keys(cur).find((k) => cur[k] > 0 && /_(?:log|stem)$/.test(k) && !/^stripped_/.test(k))
      if (!logKey) return false
      const plankName = logKey.replace(/_(?:log|stem)$/, '_planks')
      await craftMod.craftItem(bot, plankName, 4, { signal }).catch(() => {})
    }
    const craftsNeeded = Math.max(1, Math.min(3, Math.ceil((minSticks - (cur.stick || 0)) / 4)))
    await craftMod.craftItem(bot, 'stick', craftsNeeded * 4, { signal }).catch(() => {})
    return inventory.count(bot, 'stick') >= minSticks
  }

  const ensureTableAvailable = async () => {
    if (inventory.count(bot, 'crafting_table') > 0 || stations.stationNear(bot, 'crafting_table')) return true
    const cur = inventory.counts(bot)
    let curPlanks = Object.entries(cur).filter(([k]) => /_planks$/.test(k)).reduce((s, [, v]) => s + v, 0)
    if (curPlanks < 4) {
      const logKey = Object.keys(cur).find((k) => cur[k] > 0 && /_(?:log|stem)$/.test(k) && !/^stripped_/.test(k))
      if (!logKey) return false
      await craftMod.craftItem(bot, logKey.replace(/_(?:log|stem)$/, '_planks'), 4, { signal }).catch(() => {})
      curPlanks = Object.entries(inventory.counts(bot)).filter(([k]) => /_planks$/.test(k)).reduce((s, [, v]) => s + v, 0)
    }
    if (curPlanks < 4) return false
    await craftMod.craftItem(bot, 'crafting_table', 1, { signal }).catch(() => {})
    return inventory.count(bot, 'crafting_table') > 0
  }

  const curTorches = (counts.torch || 0) + (counts.soul_torch || 0) + (counts.copper_torch || 0)
  const curCoal = (counts.coal || 0) + (counts.charcoal || 0)
  if (curTorches <= 2 && curCoal >= 1 && ((counts.stick || 0) >= 1 || totalPlanks >= 2 || anyLogName)) {
    if (await ensureSticks(Math.min(4, curCoal))) {
      const makeTorches = Math.min(16, curCoal * 4)
      await craftMod.craftItem(bot, 'torch', makeTorches, { signal }).catch(() => {})
    }
  }

  const latest = inventory.counts(bot)
  const curRank = bestPickaxeTierRank(bot)
  const hasHighPick = (latest.diamond_pickaxe || 0) + (latest.netherite_pickaxe || 0) > 0
  const stoneMat = (latest.cobblestone || 0) + (latest.cobbled_deepslate || 0) + (latest.blackstone || 0)
  let copperMat = latest.copper_ingot || 0

  // Auto-smelt raw_copper -> copper_ingot for faster copper_pickaxes when carrying a furnace + fuel + >= 6 raw_copper
  const hasFurnaceAvail = (latest.furnace || 0) > 0 || Boolean(stations.stationNear(bot, 'furnace'))
  const hasFuelAvail = ((latest.coal || 0) + (latest.charcoal || 0)) >= 1
  if (
    autoSmeltCopper &&
    !hasHighPick &&
    (latest.copper_pickaxe || 0) === 0 &&
    copperMat < 3 &&
    (latest.raw_copper || 0) >= 6 &&
    hasFurnaceAvail &&
    hasFuelAvail &&
    typeof bot.openFurnace === 'function'
  ) {
    const batchSmelt = Math.min(9, latest.raw_copper)
    await smeltMod.smeltItem(bot, { item: 'copper_ingot', count: batchSmelt, furnaces: 1, signal }).catch(() => {})
    copperMat = inventory.count(bot, 'copper_ingot')
  }

  if (curRank < needRank && needRank >= 4 && (latest.diamond || 0) >= 3) {
    if ((await ensureSticks(2)) && (await ensureTableAvailable())) {
      await craftMod.craftItem(bot, 'diamond_pickaxe', 1, { signal }).catch(() => {})
    }
  } else if (curRank < needRank && needRank >= 3 && (latest.iron_ingot || 0) >= 3) {
    if ((await ensureSticks(2)) && (await ensureTableAvailable())) {
      await craftMod.craftItem(bot, 'iron_pickaxe', 1, { signal }).catch(() => {})
    }
  }
  const latestAfterOrePick = inventory.counts(bot)
  const hasCopperPickNow = (latestAfterOrePick.copper_pickaxe || 0) > 0
  const hasWorkhorseNow = (latestAfterOrePick.stone_pickaxe || 0) + (latestAfterOrePick.copper_pickaxe || 0) > 0
  const wantCopperUpgrade = !hasHighPick && !hasCopperPickNow && copperMat >= 3 && (needRank <= 2 || preserveIronForOre)
  const needWorkhorse = bestPickaxeTierRank(bot) === 0 || (preserveIronForOre && !hasHighPick && (latestAfterOrePick.iron_pickaxe || 0) >= 1 && !hasWorkhorseNow)
  if (needWorkhorse || wantCopperUpgrade) {
    if (copperMat >= 3) {
      const batchQty = Math.min(3, Math.max(1, Math.floor(copperMat / 3)))
      if ((await ensureSticks(batchQty * 2)) && (await ensureTableAvailable())) {
        await craftMod.craftItem(bot, 'copper_pickaxe', batchQty, { signal }).catch(() => {})
      }
    } else if (needWorkhorse && stoneMat >= 3) {
      const batchQty = Math.min(3, Math.max(1, Math.floor(stoneMat / 3)))
      if ((await ensureSticks(batchQty * 2)) && (await ensureTableAvailable())) {
        await craftMod.craftItem(bot, 'stone_pickaxe', batchQty, { signal }).catch(() => {})
      }
    }
  }
}

function findBlockingProtectedZone (agent, pos) {
  const zones = agent?.state?.protectedZones
  if (!Array.isArray(zones) || !zones.length || !pos) return null
  const dim = agent?.bot?.game?.dimension || 'overworld'
  const px = Math.floor(pos.x)
  const py = Math.floor(pos.y)
  const pz = Math.floor(pos.z)
  for (const z of zones) {
    if (!z || !z.min || !z.max) continue
    if (z.dimension && z.dimension !== dim) continue
    if (px >= z.min.x && px <= z.max.x && py >= z.min.y && py <= z.max.y && pz >= z.min.z && pz <= z.max.z) {
      return z
    }
  }
  return null
}

/**
 * Simple straight-line 1x2 strip-mining skill at the optimal Bedrock Y-level for any ore.
 */
async function stripMine (agent, { ore = 'any', count = 16, maxLength, direction = 'forward', targetY, mineEntrance = null, supplyChest = null, depositThreshold = 16, depositStone = true, restockFromSupply = true, mineAllOres, onStep = null, say = null, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const spec = resolveOreStripSpec(ore)
  if (!spec) {
    return { ok: false, error: `Unknown ore "${ore}". Supported: ${Object.keys(ORE_STRIP_SPECS).join(', ')}.` }
  }

  const curDim = bot.game?.dimension || 'overworld'
  if (spec.dimension && curDim !== spec.dimension) {
    return { ok: false, error: `${spec.key} spawns in ${spec.dimension} (currently in ${curDim}).` }
  }

  const effectiveMineAll = mineAllOres ?? (spec.key === 'any')
  const needRank = PICKAXE_TIER_RANK[spec.minPickTier] || 1
  const want = clampInt(count, 1, 256, 16)
  const defaultLen = (spec.key === 'diamond' || spec.key === 'ancient_debris') ? 96 : 80
  const limit = clampInt(maxLength, 4, 160, defaultLen)
  const validSupplyChest = (
    supplyChest &&
    Number.isFinite(supplyChest.x) &&
    Number.isFinite(supplyChest.z) &&
    (supplyChest.dimension || 'overworld') === curDim
  ) ? supplyChest : null
  const preserveIronForOre = needRank >= 3 || effectiveMineAll

  const snapshotValuables = () => {
    const out = {}
    for (const itemName of MINED_VALUABLE_ITEMS) {
      out[itemName] = inventory.count(bot, itemName)
    }
    return out
  }
  let startValuables = snapshotValuables()
  const depositedTotals = {}
  const depositedStoneTotals = {}
  let stoneStationFull = false
  let depositTrips = 0

  const getSurplusStonePlan = () => {
    if (!bot?.inventory || typeof bot.inventory.items !== 'function') return []
    const allCarried = bot.inventory.items().filter(Boolean)
    let stoneReserve = 32
    const plan = []
    for (const st of allCarried) {
      if (!MINED_STONE_ITEMS.has(st.name)) continue
      let put = st.count || 0
      if (stoneReserve > 0 && (st.name === 'cobblestone' || st.name === 'cobbled_deepslate')) {
        const keep = Math.min(put, stoneReserve)
        stoneReserve -= keep
        put -= keep
      }
      if (put > 0) plan.push({ stack: st, maxPut: put })
    }
    return plan
  }

  const gainedNow = () => {
    if (spec.item === 'any') {
      let sum = 0
      for (const itemName of MINED_VALUABLE_ITEMS) {
        sum += (depositedTotals[itemName] || 0) + Math.max(0, inventory.count(bot, itemName) - (startValuables[itemName] || 0))
      }
      return sum
    }
    return (depositedTotals[spec.item] || 0) + Math.max(0, inventory.count(bot, spec.item) - (startValuables[spec.item] || 0))
  }

  const needsSupplyRestock = () => {
    if (!bot?.inventory || typeof bot.inventory.items !== 'function') return false
    const items = bot.inventory.items().filter(Boolean)
    const desiredPickRank = (validSupplyChest && Number.isFinite(validSupplyChest.y) && validSupplyChest.y >= 0)
      ? Math.max(needRank, 2)
      : Math.max(needRank, 3)
    const goodPicks = items
      .filter(i => /_pickaxe$/.test(i.name) && (PICKAXE_TIER_RANK[i.name.replace(/_pickaxe$/, '')] || 0) >= desiredPickRank)
      .reduce((s, i) => s + (i.count || 1), 0)
    const missingGoodPick = bestPickaxeTierRank(bot) < desiredPickRank || goodPicks < 1
    const torchCount = items.filter(i => /^(?:torch|soul_torch|copper_torch)$/.test(i.name)).reduce((s, i) => s + (i.count || 1), 0)
    const foodCount = items.filter(i => /^(?:cooked_.*|bread|baked_potato|golden_carrot|apple)$/.test(i.name)).reduce((s, i) => s + (i.count || 1), 0)
    const woodCount = items.filter(i => /_(?:log|planks)$/.test(i.name) || i.name === 'stick').reduce((s, i) => s + (i.count || 1), 0)
    return missingGoodPick || torchCount < 16 || foodCount < 6 || woodCount < 8
  }

  const shouldDepositMined = () => {
    if (!validSupplyChest || depositThreshold <= 0) return false
    for (const itemName of MINED_VALUABLE_ITEMS) {
      const carried = inventory.count(bot, itemName)
      const base = startValuables[itemName] || 0
      if (carried - base >= depositThreshold || (carried >= depositThreshold && carried > base)) {
        return true
      }
    }
    if (spec.item !== 'any') {
      const carried = inventory.count(bot, spec.item)
      const base = startValuables[spec.item] || 0
      if (carried - base >= depositThreshold || (carried >= depositThreshold && carried > base)) {
        return true
      }
    }
    return false
  }

  const getValuablesDepositPlan = () => {
    if (!bot?.inventory || typeof bot.inventory.items !== 'function') return []
    const allCarried = bot.inventory.items().filter(Boolean)
    let coalReserve = 16
    const plan = []
    for (const st of allCarried) {
      if (!MINED_VALUABLE_ITEMS.has(st.name)) continue
      let put = st.count || 0
      if (st.name === 'coal' && coalReserve > 0) {
        const keep = Math.min(put, coalReserve)
        coalReserve -= keep
        put -= keep
      }
      if (put > 0) plan.push({ stack: st, maxPut: put })
    }
    return plan
  }

  const depositOverflowStoneAtAdjacent = async (primaryVec, primaryDeposited = 0) => {
    let depositedCount = primaryDeposited
    let plan = getSurplusStonePlan()
    if (plan.length > 0 && !signal?.aborted) {
      const adjContainers = discoverStorageContainers(bot, { origin: primaryVec, radius: 5, maxVertical: 3 })
        .filter(c => !c.positions.some(p =>
          Math.floor(p.x) === primaryVec.x &&
          Math.floor(p.y) === primaryVec.y &&
          Math.floor(p.z) === primaryVec.z
        ))
      for (const adj of adjContainers) {
        plan = getSurplusStonePlan()
        if (!plan.length || signal?.aborted) break
        await withContainer(agent, adj, async (win) => {
          const cap = Number.isFinite(win?.inventoryStart) ? win.inventoryStart : 27
          const cStacks = (win?.containerItems?.() || []).filter(Boolean)
          const usedSlots = Math.max(cStacks.length, Array.isArray(win?.slots) ? win.slots.slice(0, cap).filter(Boolean).length : 0)
          let emptySlots = Math.max(0, cap - usedSlots)
          if (emptySlots <= 0) return
          for (const { stack, maxPut } of plan) {
            if (signal?.aborted || emptySlots <= 0) break
            const put = Math.min(stack.count || 0, maxPut, emptySlots * 64)
            if (put <= 0) continue
            const stackName = stack.name
            try {
              const beforeCnt = inventory.count(bot, stackName)
              await win.deposit(stack.type, stack.metadata ?? null, put, stack.nbt)
              const afterCnt = inventory.count(bot, stackName)
              const moved = computeTransferDelta(bot, beforeCnt, afterCnt, put, 'deposit')
              if (moved > 0) {
                depositedStoneTotals[stackName] = (depositedStoneTotals[stackName] || 0) + moved
                depositedCount += moved
                emptySlots -= Math.max(1, Math.ceil(moved / 64))
              }
            } catch (err) {
              if (/full|no space|destination full/i.test(err?.message || '')) break
              continue
            }
          }
        }, { signal }).catch(() => {})
      }
    }

    if (depositedCount > 0) {
      stoneStationFull = false
      return true
    }
    if (plan.length > 0) stoneStationFull = true
    return false
  }

  let restockEmpty = false
  const visitSupplyChest = async ({ deposit = true, restock = true } = {}) => {
    if (!validSupplyChest || signal?.aborted) return false
    const here = bot.entity?.position
    if (here && Number.isFinite(validSupplyChest.y) && Math.abs(here.y - validSupplyChest.y) > 24) {
      return false
    }
    const dist = here ? Math.hypot(validSupplyChest.x - here.x, validSupplyChest.z - here.z) : 0
    if (dist > 4.5) {
      agent.event?.('log', { msg: `strip_mine: heading to Navy supply chest at (${Math.round(validSupplyChest.x)}, ${Math.round(validSupplyChest.y ?? here?.y ?? 0)}, ${Math.round(validSupplyChest.z)})` })
      await walkToPosition(agent, validSupplyChest, {
        range: 3,
        timeout: Math.max(120000, Math.min(300000, Math.round(dist * 900))),
        signal,
        allowDigFallback: false
      }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
      })
      const afterWalkPos = bot.entity?.position
      const afterWalkDist = afterWalkPos ? Math.hypot(validSupplyChest.x - afterWalkPos.x, validSupplyChest.z - afterWalkPos.z) : 0
      const afterWalkDy = (afterWalkPos && Number.isFinite(validSupplyChest.y)) ? Math.abs(validSupplyChest.y - afterWalkPos.y) : 0
      if (
        !signal?.aborted &&
        afterWalkPos &&
        afterWalkDist > 5 &&
        afterWalkDist <= 72 &&
        afterWalkDy <= 12 &&
        !world.isProtected(bot, afterWalkPos.floored())
      ) {
        agent.event?.('log', { msg: `strip_mine: walk-only path to supply chest blocked at (${Math.round(afterWalkPos.x)}, ${Math.round(afterWalkPos.y)}, ${Math.round(afterWalkPos.z)}); retrying with tunnel dig-out` })
        await walkToPosition(agent, validSupplyChest, {
          range: 3,
          timeout: 45000,
          signal,
          allowDigFallback: true
        }).catch((err) => {
          if (signal?.aborted || err?.code === 'ABORTED') throw err
        })
      }
    }

    const primaryVec = new Vec3(
      Math.floor(validSupplyChest.x),
      Math.floor(validSupplyChest.y ?? bot.entity?.position?.y ?? 0),
      Math.floor(validSupplyChest.z)
    )
    if (bot.entity?.position && bot.entity.position.distanceTo(primaryVec.offset(0.5, 0.5, 0.5)) > 6.0) {
      return false
    }
    const primaryBlock = typeof bot.blockAt === 'function' ? bot.blockAt(primaryVec) : null
    if (!primaryBlock || !CONTAINER_BLOCKS.includes(primaryBlock.name) || typeof bot.openContainer !== 'function') {
      return false
    }

    // Single-open transaction on the primary supply chest: deposit valuables + deposit surplus stone (reserving 5 slots) + withdraw mining_kit
    let touched = false
    let depositedAny = false
    let primaryStoneDeposited = 0
    let skippedForSpace = false
    const hadSurplusStone = deposit && depositStone !== false && getSurplusStonePlan().length > 0

    const restockFromWindow = async (openWin) => {
      const prevCoal = inventory.count(bot, 'coal')
      const contents = (openWin.containerItems?.() || []).filter(Boolean)
      const desiredList = buildMiningKitPlan(bot, contents, { mode: 'mining_kit' })
      let withdrewCount = 0
      let spaceBlocked = false
      for (const { stack, want } of desiredList) {
        if (signal?.aborted) break
        if (!canFitItem(bot, stack.name, stack.stackSize || 64)) {
          spaceBlocked = true
          continue
        }
        const take = Math.min(stack.count || 1, want)
        if (take <= 0) continue
        const stackName = stack.name
        try {
          const beforeCnt = inventory.count(bot, stackName)
          await openWin.withdraw(stack.type, stack.metadata ?? null, take, stack.nbt)
          const afterCnt = inventory.count(bot, stackName)
          const moved = computeTransferDelta(bot, beforeCnt, afterCnt, take, 'withdraw')
          if (moved > 0) withdrewCount += moved
        } catch {}
      }
      const afterCoal = inventory.count(bot, 'coal')
      if (afterCoal > prevCoal) {
        startValuables.coal = (startValuables.coal || 0) + (afterCoal - prevCoal)
      }
      return { withdrewCount, spaceBlocked }
    }

    let win = null
    try {
      if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
      win = await bot.openContainer(primaryBlock)

      // 1. Deposit mined valuables (reserving 16 coal for torches)
      if (deposit && !signal?.aborted) {
        const valPlan = getValuablesDepositPlan()
        let valMoved = 0
        for (const { stack, maxPut } of valPlan) {
          if (signal?.aborted) break
          const put = Math.min(stack.count || 0, maxPut)
          if (put <= 0) continue
          const stackName = stack.name
          try {
            const beforeCnt = inventory.count(bot, stackName)
            await win.deposit(stack.type, stack.metadata ?? null, put, stack.nbt)
            const afterCnt = inventory.count(bot, stackName)
            const moved = computeTransferDelta(bot, beforeCnt, afterCnt, put, 'deposit')
            if (moved > 0) {
              depositedTotals[stackName] = (depositedTotals[stackName] || 0) + moved
              valMoved += moved
            }
          } catch (err) {
            if (/full|no space|destination full/i.test(err?.message || '')) break
            continue
          }
        }
        if (valMoved > 0) {
          touched = true
          depositedAny = true
          startValuables = snapshotValuables()
        }

        // 2. Deposit surplus stone into primary chest only if >= 13 empty slots remain (reserving 12 slots for ores/tools)
        if (depositStone !== false && !signal?.aborted) {
          const stonePlan = getSurplusStonePlan()
          if (stonePlan.length) {
            const cap = Number.isFinite(win?.inventoryStart) ? win.inventoryStart : 27
            const cStacks = (win?.containerItems?.() || []).filter(Boolean)
            const usedSlots = Math.max(cStacks.length, Array.isArray(win?.slots) ? win.slots.slice(0, cap).filter(Boolean).length : 0)
            const emptySlots = Math.max(0, cap - usedSlots)
            if (emptySlots >= 13) {
              let slotBudget = emptySlots - 12
              for (const { stack, maxPut } of stonePlan) {
                if (signal?.aborted || slotBudget <= 0) break
                const put = Math.min(stack.count || 0, maxPut, slotBudget * 64)
                if (put <= 0) continue
                const stackName = stack.name
                try {
                  const beforeCnt = inventory.count(bot, stackName)
                  await win.deposit(stack.type, stack.metadata ?? null, put, stack.nbt)
                  const afterCnt = inventory.count(bot, stackName)
                  const moved = computeTransferDelta(bot, beforeCnt, afterCnt, put, 'deposit')
                  if (moved > 0) {
                    depositedStoneTotals[stackName] = (depositedStoneTotals[stackName] || 0) + moved
                    primaryStoneDeposited += moved
                    slotBudget -= Math.max(1, Math.ceil(moved / 64))
                  }
                } catch (err) {
                  if (/full|no space|destination full/i.test(err?.message || '')) break
                  continue
                }
              }
            }
          }
        }
      }

      // 3. Restock mining_kit in the exact same open container window
      if (restock && restockFromSupply && !restockEmpty && !signal?.aborted && needsSupplyRestock()) {
        const { withdrewCount, spaceBlocked } = await restockFromWindow(win)
        skippedForSpace = spaceBlocked
        if (withdrewCount > 0) {
          touched = true
        } else if (!spaceBlocked) {
          restockEmpty = true
        }
      }
    } catch {} finally {
      if (win) {
        if (agent?._memory && typeof recordOpenedChest === 'function') {
          try {
            const curItems = win.containerItems?.() || []
            const cap = Number.isFinite(win?.inventoryStart) ? win.inventoryStart : undefined
            const free = Array.isArray(win?.slots) && Number.isFinite(cap)
              ? win.slots.slice(0, cap).filter(s => !s).length
              : undefined
            recordOpenedChest(agent._memory, bot, primaryBlock, curItems, { capacity: cap, freeSlots: free })
          } catch {}
        }
        await Promise.resolve(win.close?.()).catch(() => {})
        await sleep(80, signal)
      }
    }

    // 4. Overflow remaining surplus stone into adjacent chests within 5 blocks (if any)
    let stoneMoved = false
    if (deposit && depositStone !== false && hadSurplusStone && !signal?.aborted) {
      stoneMoved = await depositOverflowStoneAtAdjacent(primaryVec, primaryStoneDeposited)
      if (stoneMoved) {
        touched = true
        depositedAny = true
      }
    } else if (primaryStoneDeposited > 0) {
      stoneStationFull = false
      touched = true
      depositedAny = true
    }

    // 5. If inventory was 100% full before adjacent stone overflow freed slots, complete skipped tool restock now
    if (
      skippedForSpace &&
      stoneMoved &&
      restock &&
      restockFromSupply &&
      !restockEmpty &&
      !signal?.aborted &&
      needsSupplyRestock() &&
      bot.entity?.position &&
      bot.entity.position.distanceTo(primaryVec.offset(0.5, 0.5, 0.5)) <= 6.0
    ) {
      let retryWin = null
      try {
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
        retryWin = await bot.openContainer(primaryBlock)
        const { withdrewCount, spaceBlocked } = await restockFromWindow(retryWin)
        if (withdrewCount > 0) touched = true
        else if (!spaceBlocked) restockEmpty = true
      } catch {} finally {
        if (retryWin) {
          await Promise.resolve(retryWin.close?.()).catch(() => {})
          await sleep(80, signal)
        }
      }
    }

    if (restock && restockFromSupply && !signal?.aborted) {
      await combat.equipForCombat(bot, { armor: true, shield: true }).catch(() => {})
    }

    if (depositedAny) depositTrips++
    return touched
  }

  if (validSupplyChest && restockFromSupply) {
    const here = bot.entity.position
    const distSupply = Math.hypot(validSupplyChest.x - here.x, validSupplyChest.z - here.z)
    const supplySameLevel = !Number.isFinite(validSupplyChest.y) || Math.abs(here.y - validSupplyChest.y) <= 20
    const needDep = shouldDepositMined()
    if (supplySameLevel && (distSupply > 96 || needsSupplyRestock() || needDep)) {
      await visitSupplyChest({ deposit: needDep || (depositStone !== false && getSurplusStonePlan().length > 0), restock: true })
    }
  }

  await maintainStripMineKit(bot, {
    needRank,
    preserveIronForOre,
    keepItem: spec.item === 'any' ? null : spec.item,
    allowToss: !(depositStone !== false && validSupplyChest && !stoneStationFull),
    signal
  }).catch(() => {})
  if (bestPickaxeTierRank(bot) < needRank) {
    return { ok: false, error: `Mining ${spec.key} requires at least a ${spec.minPickTier}_pickaxe.` }
  }

  const sameLevelSupplyY = (validSupplyChest && Number.isFinite(validSupplyChest.y) && Math.abs(bot.entity.position.y - validSupplyChest.y) <= 16)
    ? Math.round(validSupplyChest.y)
    : null
  const undergroundSupplyY = (validSupplyChest && Number.isFinite(validSupplyChest.y) && validSupplyChest.y < 48)
    ? Math.round(validSupplyChest.y)
    : null
  const undergroundEntranceY = (mineEntrance && Number.isFinite(mineEntrance.y) && mineEntrance.y < 48)
    ? Math.round(mineEntrance.y)
    : null
  const sameLevelEntranceY = (undergroundEntranceY !== null && Math.abs(bot.entity.position.y - undergroundEntranceY) <= 20)
    ? undergroundEntranceY
    : null
  const goalY = (targetY !== undefined && targetY !== null && targetY !== '' && Number.isFinite(Number(targetY)))
    ? Math.round(Number(targetY))
    : (spec.targetY ?? sameLevelSupplyY ?? sameLevelEntranceY ?? (bot.entity.position.y < 40 ? Math.round(bot.entity.position.y) : (undergroundSupplyY ?? undergroundEntranceY ?? 16)))

  setPreserveOrePickaxe(bot, preserveIronForOre)
  try {
    // If a supply chest exists at the target mining level and we are currently on a different level (e.g. at Y=-59
    // needing iron at Y=16, or on the surface at Y=74 heading to Y=16/-59), walk there via existing mine stairs first.
    if (
      validSupplyChest &&
      Number.isFinite(validSupplyChest.y) &&
      Math.abs(validSupplyChest.y - goalY) <= 12 &&
      Math.abs(bot.entity.position.y - goalY) > 6 &&
      Math.hypot(validSupplyChest.x - bot.entity.position.x, validSupplyChest.z - bot.entity.position.z) <= 200
    ) {
      const supDist = Math.hypot(
        validSupplyChest.x - bot.entity.position.x,
        validSupplyChest.y - bot.entity.position.y,
        validSupplyChest.z - bot.entity.position.z
      )
      agent.event?.('log', { msg: `strip_mine: moving from Y=${Math.round(bot.entity.position.y)} to target-level supply chest at (${Math.round(validSupplyChest.x)}, ${Math.round(validSupplyChest.y)}, ${Math.round(validSupplyChest.z)}) for Y=${goalY}` })
      await walkToPosition(agent, validSupplyChest, {
        range: 3,
        timeout: Math.max(120000, Math.min(300000, Math.round(supDist * 1200))),
        signal,
        allowDigFallback: false
      }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
      })
      if (!signal?.aborted && Math.abs(bot.entity.position.y - validSupplyChest.y) <= 20) {
        const needDepNow = shouldDepositMined() || (depositStone !== false && getSurplusStonePlan().length > 0)
        if (needDepNow || (restockFromSupply && needsSupplyRestock())) {
          await visitSupplyChest({ deposit: needDepNow, restock: restockFromSupply })
        }
      }
    }

    // If still not near goalY (no supply chest sits at goalY, e.g. Y=-30), walk to the nearest learned 3D staircase
    // waypoint within ±8 blocks of goalY so Navy takes existing stairs instead of building a noob dirt tower or digging inside base!
    if (
      Math.abs(bot.entity.position.y - goalY) > 6 &&
      agent?._memory &&
      typeof agent._memory.getWaypoints === 'function'
    ) {
      const wpList = agent._memory.getWaypoints(curDim)?.nodes || []
      let bestLevelWp = null
      let bestLevelScore = Infinity
      for (const wp of wpList) {
        if (!wp || !Number.isFinite(wp.x) || !Number.isFinite(wp.y) || !Number.isFinite(wp.z)) continue
        const yDiff = Math.abs(wp.y - goalY)
        if (yDiff > 8) continue
        const horiz = Math.hypot(wp.x - bot.entity.position.x, wp.z - bot.entity.position.z)
        if (horiz > 220) continue
        if (findBlockingProtectedZone(agent, new Vec3(Math.floor(wp.x), Math.floor(wp.y), Math.floor(wp.z)))) continue
        const directClose = horiz <= 32 && Math.abs(bot.entity.position.y - wp.y) <= 14
        const hasGraphRoute = directClose || (typeof agent._memory.findWaypointPath === 'function' &&
          agent._memory.findWaypointPath(bot.entity.position, wp, { dimension: curDim }).length > 0)
        const sc = (hasGraphRoute ? 0 : 10000) + yDiff * 8 + horiz * 0.25
        if (sc < bestLevelScore) {
          bestLevelScore = sc
          bestLevelWp = wp
        }
      }
      if (bestLevelWp) {
        const wpDist = Math.hypot(
          bestLevelWp.x - bot.entity.position.x,
          bestLevelWp.y - bot.entity.position.y,
          bestLevelWp.z - bot.entity.position.z
        )
        agent.event?.('log', { msg: `strip_mine: moving from Y=${Math.round(bot.entity.position.y)} to learned Y=${bestLevelWp.y} staircase waypoint at (${bestLevelWp.x}, ${bestLevelWp.y}, ${bestLevelWp.z}) for Y=${goalY}` })
        await walkToPosition(agent, bestLevelWp, {
          range: 2,
          timeout: Math.max(120000, Math.min(300000, Math.round(wpDist * 1200))),
          signal,
          allowDigFallback: false
        }).catch((err) => {
          if (signal?.aborted || err?.code === 'ABORTED') throw err
        })
      }
    }

    const supplyNearY = validSupplyChest && Math.abs(bot.entity.position.y - goalY) <= 12 &&
      Math.hypot(validSupplyChest.x - bot.entity.position.x, validSupplyChest.z - bot.entity.position.z) <= 96
    const inBlockedZoneNow = Boolean(findBlockingProtectedZone(agent, bot.entity.position.floored()))
    const entranceSameLevel = inBlockedZoneNow || !Number.isFinite(mineEntrance?.y) || Math.abs(bot.entity.position.y - mineEntrance.y) <= 24
    if (
      mineEntrance &&
      !supplyNearY &&
      entranceSameLevel &&
      Number.isFinite(mineEntrance.x) &&
      Number.isFinite(mineEntrance.z) &&
      (mineEntrance.dimension || 'overworld') === curDim &&
      (inBlockedZoneNow || bot.entity.position.y > goalY + 4 || Math.hypot(mineEntrance.x - bot.entity.position.x, mineEntrance.z - bot.entity.position.z) > 24) &&
      Math.hypot(mineEntrance.x - bot.entity.position.x, mineEntrance.z - bot.entity.position.z) > 10
    ) {
      const entDist = Math.hypot(mineEntrance.x - bot.entity.position.x, mineEntrance.z - bot.entity.position.z)
      agent.event?.('log', { msg: `strip_mine: walking to designated mine entrance at (${Math.round(mineEntrance.x)}, ${Math.round(mineEntrance.y ?? 64)}, ${Math.round(mineEntrance.z)})` })
      await walkToPosition(agent, mineEntrance, {
        range: 3,
        timeout: Math.max(120000, Math.min(300000, Math.round(entDist * 900))),
        signal,
        allowDigFallback: false
      }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
      })
    }
    const curFeetNow = bot.entity.position.floored()
    const blockingZone = findBlockingProtectedZone(agent, curFeetNow)
    if (blockingZone) {
      const zoneRange = `Y ${blockingZone.min.y}..${blockingZone.max.y}`
      const msg = `Cannot mine here: inside protected zone "${blockingZone.name}" (${zoneRange}).`
      agent.event?.('log', { msg: `strip_mine: ${msg}` })
      if (typeof say === 'function' && !signal?.aborted) {
        say(msg)
      }
      return {
        ok: false,
        ore: spec.key,
        item: spec.item,
        targetY: goalY,
        gained: gainedNow(),
        steps: 0,
        oresMined: 0,
        turns: 0,
        deposited: depositedTotals,
        depositTrips,
        stoppedReason: 'protected_zone',
        protectedZone: blockingZone.name,
        error: msg
      }
    }
    if (dig.nearStructure(bot) || world.isProtected(bot, curFeetNow)) {
      await dig.exitStructure(bot, { signal }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
      })
      const afterFeet = bot.entity.position.floored()
      const stillZone = findBlockingProtectedZone(agent, afterFeet)
      if (stillZone || world.isProtected(bot, afterFeet)) {
        const msg = stillZone
          ? `Cannot mine here: inside protected zone "${stillZone.name}" (Y ${stillZone.min.y}..${stillZone.max.y}).`
          : 'Cannot mine here: surrounded by a protected zone or player structure.'
        agent.event?.('log', { msg: `strip_mine: ${msg}` })
        if (typeof say === 'function' && !signal?.aborted) {
          say(msg)
        }
        return {
          ok: false,
          ore: spec.key,
          item: spec.item,
          targetY: goalY,
          gained: gainedNow(),
          steps: 0,
          oresMined: 0,
          turns: 0,
          deposited: depositedTotals,
          depositTrips,
          stoppedReason: 'protected_zone',
          error: msg
        }
      }
    }

    if (bot.entity.position.y > goalY + 2) {
      let descentMissingPick = false
      await dig.staircaseTo(bot, goalY, {
        signal,
        spiral: true,
        onStepCheck: () => maintainStripMineKit(bot, { needRank, preserveIronForOre, keepItem: spec.item, signal })
      }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
        if (err?.code === 'MISSING') descentMissingPick = true
      })
      if (descentMissingPick && bestPickaxeTierRank(bot) < needRank) {
        return {
          ok: false,
          ore: spec.key,
          item: spec.item,
          gained: gainedNow(),
          totalCarried: inventory.count(bot, spec.item),
          oresMined: 0,
          steps: 0,
          turns: 0,
          stoppedReason: 'pickaxe_depleted',
          error: `Pickaxe broke during descent to Y=${goalY} and no replacement materials remained.`
        }
      }
      if (bot.entity.position.y > spec.maxY) {
        return {
          ok: false,
          ore: spec.key,
          item: spec.item,
          targetY: goalY,
          gained: gainedNow(),
          steps: 0,
          oresMined: 0,
          turns: 0,
          stoppedReason: 'descent_blocked',
          error: `Could not descend into ${spec.key} Y-range (${spec.minY}..${spec.maxY}); stopped at Y=${Math.round(bot.entity.position.y)}.`
        }
      }
    } else if (bot.entity.position.y < goalY - 3) {
      agent.event?.('log', { msg: `strip_mine: currently at Y=${Math.round(bot.entity.position.y)}, ascending to target Y=${goalY}` })
      await survive.climbUp(bot, { targetY: goalY, signal, timeout: 180000 }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
      })
      if (bot.entity.position.y < goalY - 6) {
        const msg = `Could not ascend to target level Y=${goalY} from Y=${Math.round(bot.entity.position.y)} for ${spec.key}.`
        agent.event?.('log', { msg: `strip_mine: ${msg}` })
        if (typeof say === 'function' && !signal?.aborted) {
          say(msg)
        }
        return {
          ok: false,
          ore: spec.key,
          item: spec.item,
          targetY: goalY,
          gained: gainedNow(),
          steps: 0,
          oresMined: 0,
          turns: 0,
          deposited: depositedTotals,
          depositedStone: depositedStoneTotals,
          depositTrips,
          stoppedReason: 'ascent_blocked',
          error: msg
        }
      }
    }

    const oreBlockSet = new Set(effectiveMineAll ? ALL_ORE_BLOCKS : spec.blocks)
    if (curDim === 'overworld') {
      oreBlockSet.add('coal_ore')
      oreBlockSet.add('deepslate_coal_ore')
    }
    const isTargetOreBlock = (name) => {
      if (!oreBlockSet.has(name)) return false
      return oreBlockMinRank(name) <= bestPickaxeTierRank(bot)
    }
    const isSafeTunnelCell = (p) => {
      if (world.isProtected(bot, p)) return false
      const b = bot.blockAt(p)
      if (!b) return false
      if (world.isLiquid(b) || world.lavaAround(bot, p)) return false
      if (world.isPassable(b)) return true
      if (b.diggable === false || navigate.isStructureBlock(b.name) || world.PROTECTED.has(b.name)) return false
      return world.safeToDig(bot, p)
    }

    // Spatial memory (20 min TTL) of blocked/flooded headings and explored parallel branch cells
    const MINE_MEM_TTL = 20 * 60 * 1000
    const mineMem = bot._stripMineMemory || (bot._stripMineMemory = { blockedHeadings: new Map(), visitedBranches: new Map() })
    const nowMem = Date.now()
    for (const [k, until] of mineMem.blockedHeadings) if (until <= nowMem) mineMem.blockedHeadings.delete(k)
    for (const [k, until] of mineMem.visitedBranches) if (until <= nowMem) mineMem.visitedBranches.delete(k)
    const headingKey = (p, idx) => `${Math.floor(p.x / 8)},${Math.floor(p.y / 6)},${Math.floor(p.z / 8)}|${idx}`
    const branchKey = (p) => `${Math.floor(p.x / 3)},${Math.floor(p.y / 6)},${Math.floor(p.z / 3)}`
    const isBlockedHeading = (p, idx) => (mineMem.blockedHeadings.get(headingKey(p, idx)) || 0) > Date.now()
    const markBlockedHeading = (p, idx) => {
      if (mineMem.blockedHeadings.size > 128) mineMem.blockedHeadings.clear()
      mineMem.blockedHeadings.set(headingKey(p, idx), Date.now() + MINE_MEM_TTL)
    }
    const markVisitedBranch = (p) => {
      if (mineMem.visitedBranches.size > 512) mineMem.visitedBranches.clear()
      mineMem.visitedBranches.set(branchKey(p), Date.now() + MINE_MEM_TTL)
    }

    let dirIdx = 0
    const dirStr = String(direction || 'forward').toLowerCase()
    if (dirStr === 'east') dirIdx = 0
    else if (dirStr === 'south') dirIdx = 1
    else if (dirStr === 'west') dirIdx = 2
    else if (dirStr === 'north') dirIdx = 3
    else {
      const yaw = bot.entity.yaw ?? 0
      const fx = -Math.sin(yaw)
      const fz = -Math.cos(yaw)
      let bestDot = -Infinity
      for (let i = 0; i < STRIP_CARDINALS.length; i++) {
        const dot = STRIP_CARDINALS[i].x * fx + STRIP_CARDINALS[i].z * fz
        if (dot > bestDot) { bestDot = dot; dirIdx = i }
      }
      const startFeet = bot.entity.position.floored()
      const scoreCardinal = (idx) => {
        const d = STRIP_CARDINALS[idx]
        let solid = 0
        let nearHazard = isBlockedHeading(startFeet, idx) ? 2 : 0
        let visitedPenalty = 0
        for (let k = 1; k <= 6; k++) {
          const pf = startFeet.plus(d.scaled(k))
          if ((mineMem.visitedBranches.get(branchKey(pf)) || 0) > Date.now()) visitedPenalty++
          const ph = pf.offset(0, 1, 0)
          for (const p of [pf, ph]) {
            if (!isSafeTunnelCell(p)) {
              if (k <= 2) nearHazard++
              continue
            }
            const b = bot.blockAt(p)
            if (b && !world.isPassable(b)) solid++
          }
        }
        return { solid: Math.max(0, solid - visitedPenalty), nearHazard }
      }
      const facingScore = scoreCardinal(dirIdx)
      if (facingScore.nearHazard > 0 || facingScore.solid < 6) {
        let bestIdx = dirIdx
        let bestSolid = facingScore.nearHazard === 0 ? facingScore.solid : -1
        for (let i = 0; i < STRIP_CARDINALS.length; i++) {
          if (i === dirIdx) continue
          const sc = scoreCardinal(i)
          if (sc.nearHazard === 0 && sc.solid > bestSolid) {
            bestSolid = sc.solid
            bestIdx = i
          }
        }
        if (bestSolid >= 4) dirIdx = bestIdx
      }
    }

    const scoreFreshBranch = (origin, idx) => {
      if (validSupplyChest && Math.hypot(origin.x - validSupplyChest.x, origin.z - validSupplyChest.z) < 5) {
        return { solid: 0, flankSolid: 0, nearHazard: 1 }
      }
      const d = STRIP_CARDINALS[idx]
      const right = STRIP_CARDINALS[(idx + 1) % 4]
      let solid = 0
      let flankSolid = 0
      let nearHazard = isBlockedHeading(origin, idx) ? 2 : 0
      let visitedPenalty = 0
      for (let k = 1; k <= 4; k++) {
        const pf = origin.plus(d.scaled(k))
        if ((mineMem.visitedBranches.get(branchKey(pf)) || 0) > Date.now()) visitedPenalty++
        const ph = pf.offset(0, 1, 0)
        for (const p of [pf, ph]) {
          if (!isSafeTunnelCell(p)) {
            if (k <= 2) nearHazard++
            continue
          }
          const b = bot.blockAt(p)
          if (b && !world.isPassable(b)) solid++
        }
        if (k >= 2) {
          for (const side of [1, -1]) {
            const fp = pf.plus(right.scaled(side))
            const fb = bot.blockAt(fp)
            if (fb && !world.isPassable(fb) && !navigate.isStructureBlock(fb.name)) flankSolid++
          }
        }
      }
      return { solid: Math.max(0, solid - visitedPenalty), flankSolid, nearHazard }
    }

    const pickBestTurnDir = (origin, curIdx) => {
      let bestTry = -1
      let bestRank = -Infinity
      for (const offset of [1, 3, 2]) {
        const tryIdx = (curIdx + offset) % 4
        const tryDir = STRIP_CARDINALS[tryIdx]
        const tf = origin.plus(tryDir)
        const th = tf.offset(0, 1, 0)
        if (!isSafeTunnelCell(tf) || !isSafeTunnelCell(th)) continue
        const tfFloor = bot.blockAt(tf.offset(0, -1, 0))
        if (tfFloor && world.isLava(tfFloor)) continue
        const aheadProbe = origin.plus(tryDir.scaled(4))
        const blockedPen = isBlockedHeading(origin, tryIdx) ? -20 : 0
        const visitedPen = (mineMem.visitedBranches.get(branchKey(aheadProbe)) || 0) > Date.now() ? -4 : 0
        const sidePref = offset === 2 ? -2 : 0
        const rank = blockedPen + visitedPen + sidePref
        if (rank > bestRank) {
          bestRank = rank
          bestTry = tryIdx
        }
      }
      return bestTry
    }

    let steps = 0
    let dugSteps = 0
    let airWalkSteps = 0
    const maxAirWalk = 48
    let oresMined = 0
    let turns = 0
    let consecutiveStepFails = 0
    let stoppedReason = 'completed'
    let lastMineCrumbPos = null
    let lastMineCrumbId = null
    let lastSupplyVisitStep = -99
    let lastObservedFightAt = 0
    const fightTimestamps = []
    const deadline = Date.now() + 240000

    const recordCombatIfAny = () => {
      const intervened = Boolean(agent.safety?.busy || agent.safety?.recentlyIntervened?.(3500))
      if (!intervened) return false
      const now = Date.now()
      if (now - lastObservedFightAt >= 4500) {
        lastObservedFightAt = now
        fightTimestamps.push(now)
        while (fightTimestamps.length && now - fightTimestamps[0] > 90000) fightTimestamps.shift()
      }
      return true
    }

    const sealBreachAndTurn = async (originFeet) => {
      await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
      const breachDir = STRIP_CARDINALS[dirIdx]
      const filler = pickFillerItem(bot)
      if (filler) {
        for (const dy of [0, 1]) {
          const cell = originFeet.plus(breachDir).offset(0, dy, 0)
          const b = bot.blockAt?.(cell)
          if (b && world.isPassable(b) && !world.isProtected(bot, cell)) {
            const pr = findPlacementRef(bot, cell)
            if (pr) {
              await bot.equip(filler, 'hand').catch(() => {})
              await bot.placeBlock(pr.ref, pr.face).catch(() => {})
            }
          }
        }
      }
      markBlockedHeading(originFeet, dirIdx)
      const nextTurn = pickBestTurnDir(originFeet, dirIdx)
      dirIdx = nextTurn !== -1 ? nextTurn : (dirIdx + 1) % 4
      turns++
      fightTimestamps.length = 0
      agent.event?.('log', { msg: `strip_mine: sealed hostile cave breach at (${originFeet.x}, ${originFeet.y}, ${originFeet.z}) and turned into solid rock` })
    }

    const mineAdjacentVein = async (centerFeet) => {
      const queue = []
      const seen = new Set()
      const underFeet = centerFeet.offset(0, -1, 0)
      const enqueueNeighbors = (origin) => {
        for (const off of [
          new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1),
          new Vec3(0, 1, 0), new Vec3(0, -1, 0)
        ]) {
          const p = origin.plus(off)
          if (p.equals(underFeet) || p.y < goalY - 1) continue
          const k = `${p.x},${p.y},${p.z}`
          if (seen.has(k)) continue
          seen.add(k)
          const b = bot.blockAt(p)
          if (b && isTargetOreBlock(b.name) && world.safeToDig(bot, p) && !world.lavaAround(bot, p)) {
            queue.push(p)
          }
        }
      }
      enqueueNeighbors(centerFeet)
      enqueueNeighbors(centerFeet.offset(0, 1, 0))
      let veinCount = 0
      while (queue.length && veinCount < 12 && !signal?.aborted && Date.now() < deadline && gainedNow() < want) {
        const p = queue.shift()
        const b = bot.blockAt(p)
        if (!b || !isTargetOreBlock(b.name)) continue
        if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.2) continue
        try {
          if (await dig.digBlock(bot, b, signal)) {
            oresMined++
            veinCount++
            enqueueNeighbors(p)
            // Ceiling ore (>=2 blocks above tunnel floor): clear the single rock block directly below so the drop falls to floor level instead of stranding on a ledge
            if (p.y >= centerFeet.y + 2) {
              const belowPos = p.offset(0, -1, 0)
              const belowBlk = bot.blockAt(belowPos)
              if (
                belowBlk &&
                !world.isPassable(belowBlk) &&
                !world.isLiquid(belowBlk) &&
                !isTargetOreBlock(belowBlk.name) &&
                !navigate.isStructureBlock(belowBlk.name) &&
                !world.isProtected(bot, belowPos) &&
                world.safeToDig(bot, belowPos) &&
                !world.lavaAround(bot, belowPos) &&
                bot.entity.position.distanceTo(belowPos.offset(0.5, 0.5, 0.5)) <= 4.2
              ) {
                await dig.digBlock(bot, belowBlk, signal).catch((err) => {
                  if (signal?.aborted || err?.code === 'ABORTED') throw err
                })
              }
            }
          }
        } catch (err) {
          if (signal?.aborted || err?.code === 'ABORTED') throw err
        }
      }
      if (veinCount > 0) {
        await dig.pickupNear(bot, centerFeet.offset(0.5, 0.5, 0.5), { signal, radius: 5, wait: 350, timeout: 2200, item: spec.item === 'any' ? undefined : spec.item }).catch(() => {})
      }
    }

    let lastSafeTunnelPos = bot.entity.position.floored()

    for (let i = 0; dugSteps < limit && airWalkSteps < maxAirWalk && i < limit + maxAirWalk && !signal?.aborted && Date.now() < deadline; i++) {
      if (bot.health <= 0 || !bot.entity) {
        stoppedReason = 'died'
        break
      }
      if (gainedNow() >= want) break
      if (agent.safety?.busy) {
        recordCombatIfAny()
        await agent.safety.idle(signal).catch(() => {})
      } else {
        recordCombatIfAny()
      }
      if (bot.health <= 0 || !bot.entity) {
        stoppedReason = 'died'
        break
      }
      if (fightTimestamps.length >= 3 && bot.entity) {
        await sealBreachAndTurn(bot.entity.position.floored())
        continue
      }
      const curBlockAtFeet = typeof bot.blockAt === 'function' ? bot.blockAt(bot.entity.position.floored()) : null
      if (bot.entity.isInWater || (curBlockAtFeet && world.isWater(curBlockAtFeet))) {
        if (lastSafeTunnelPos && bot.entity.position.distanceTo(lastSafeTunnelPos) > 1.2) {
          await walkToPosition(agent, lastSafeTunnelPos, { range: 1, timeout: 15000, signal, allowDigFallback: false }).catch(() => {})
        }
        stoppedReason = 'water_hazard'
        break
      }
      const preferChestOverToss = Boolean(
        depositStone !== false &&
        validSupplyChest &&
        !stoneStationFull &&
        (!Number.isFinite(validSupplyChest.y) || Math.abs(bot.entity.position.y - validSupplyChest.y) <= 20) &&
        Math.hypot(validSupplyChest.x - bot.entity.position.x, validSupplyChest.z - bot.entity.position.z) <= 64
      )
      await maintainStripMineKit(bot, {
        needRank,
        preserveIronForOre,
        keepItem: spec.item === 'any' ? null : spec.item,
        allowToss: !preferChestOverToss,
        signal
      }).catch(() => {})
      if (bestPickaxeTierRank(bot) < needRank || !dig.hasAnyPickaxe(bot)) {
        if (validSupplyChest && restockFromSupply && !restockEmpty) {
          const resumePos = bot.entity.position.floored()
          await visitSupplyChest({ deposit: true, restock: true })
          if (bestPickaxeTierRank(bot) >= needRank && dig.hasAnyPickaxe(bot)) {
            await walkToPosition(agent, resumePos, { range: 2, timeout: 120000, signal, allowDigFallback: false }).catch(() => {})
          }
        }
        if (bestPickaxeTierRank(bot) < needRank || !dig.hasAnyPickaxe(bot)) {
          stoppedReason = 'pickaxe_depleted'
          break
        }
      }
      const freeSlots = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
      if (freeSlots <= 3 && validSupplyChest && (steps - lastSupplyVisitStep >= 8 || lastSupplyVisitStep < 0)) {
        const supplySameY = !Number.isFinite(validSupplyChest.y) || Math.abs(bot.entity.position.y - validSupplyChest.y) <= 20
        const supplyHoriz = Math.hypot(validSupplyChest.x - bot.entity.position.x, validSupplyChest.z - bot.entity.position.z) <= 64
        const hasValuables = [...MINED_VALUABLE_ITEMS].some(n => inventory.count(bot, n) > 0)
        const hasSurplusStone = depositStone !== false && !stoneStationFull && getSurplusStonePlan().length > 0
        if (supplySameY && (hasValuables || (supplyHoriz && hasSurplusStone))) {
          const resumePos = bot.entity.position.floored()
          lastSupplyVisitStep = steps
          await visitSupplyChest({ deposit: true, restock: true })
          if (!signal?.aborted && gainedNow() < want && dugSteps + 1 < limit) {
            await walkToPosition(agent, resumePos, { range: 2, timeout: 120000, signal, allowDigFallback: false }).catch(() => {})
          }
        }
      }
      const freeBeforeToss = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
      if (freeBeforeToss <= 3 || ((i === 0 || i % 8 === 0) && !preferChestOverToss)) {
        const keepArgs = [spec.item !== 'any' ? spec.item : null, 'stone_pickaxe', 'copper_pickaxe'].filter(Boolean)
        await inventory.makeRoom(bot, { min: 4, target: 6, keep: keepArgs }).catch(() => {})
      }
      const freeAfter = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
      if (freeAfter <= 1) {
        stoppedReason = 'inventory_full'
        break
      }

      const curFeet = bot.entity.position.floored()
      let dir = STRIP_CARDINALS[dirIdx]
      let nextFeet = curFeet.plus(dir)
      let nextHead = nextFeet.offset(0, 1, 0)

      if (!isSafeTunnelCell(nextFeet) || !isSafeTunnelCell(nextHead)) {
        markBlockedHeading(curFeet, dirIdx)
        const pickedTurn = pickBestTurnDir(curFeet, dirIdx)
        if (pickedTurn === -1) {
          stoppedReason = 'blocked_by_hazard'
          break
        }
        dirIdx = pickedTurn
        dir = STRIP_CARDINALS[dirIdx]
        nextFeet = curFeet.plus(dir)
        nextHead = nextFeet.offset(0, 1, 0)
        turns++
      }

      const isCellAir = (p) => {
        const b = bot.blockAt(p)
        return Boolean(b && world.isPassable(b))
      }
      if (isCellAir(nextFeet) && isCellAir(nextHead)) {
        let branched = false
        if (airWalkSteps >= 2) {
          let bestSideIdx = -1
          let bestSideScore = -1
          for (const offset of [1, 3]) {
            const candIdx = (dirIdx + offset) % 4
            const sc = scoreFreshBranch(curFeet, candIdx)
            if (sc.nearHazard === 0 && sc.solid >= 6) {
              const rank = sc.solid * 2 + sc.flankSolid
              if (rank > bestSideScore) {
                bestSideScore = rank
                bestSideIdx = candIdx
              }
            }
          }
          if (bestSideIdx !== -1) {
            dirIdx = bestSideIdx
            dir = STRIP_CARDINALS[dirIdx]
            nextFeet = curFeet.plus(dir)
            nextHead = nextFeet.offset(0, 1, 0)
            turns++
            branched = true
          }
        }
        if (!branched && isCellAir(nextFeet) && isCellAir(nextHead)) {
          let runLen = 0
          for (let adv = 1; adv <= 12; adv++) {
            const pf = curFeet.plus(dir.scaled(adv))
            const ph = pf.offset(0, 1, 0)
            const pb = pf.offset(0, -1, 0)
            if (!isSafeTunnelCell(pf) || !isSafeTunnelCell(ph)) break
            if (!isCellAir(pf) || !isCellAir(ph)) break
            const below = bot.blockAt(pb)
            if (!below || world.isPassable(below) || world.isLiquid(below)) break
            const subBelow = bot.blockAt(pb.offset(0, -1, 0))
            if (world.isFalling(below) && (!subBelow || world.isPassable(subBelow) || world.isLiquid(subBelow))) break
            runLen = adv
          }
          if (runLen >= 3) {
            const fastTarget = curFeet.plus(dir.scaled(runLen))
            const fastRes = await walkToPosition(agent, fastTarget, { range: 1, timeout: 15000, signal, allowDigFallback: false }).catch(() => ({ reached: false }))
            if (fastRes?.reached) {
              steps += runLen
              airWalkSteps += runLen
              consecutiveStepFails = 0
              continue
            }
          }
        }
      }

      let dugThisStep = 0
      for (const cell of [nextHead, nextFeet]) {
        for (let g = 0; g < 6 && !signal?.aborted; g++) {
          if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
          const blk = bot.blockAt(cell)
          if (!blk || world.isPassable(blk)) break
          if (!isSafeTunnelCell(cell)) break
          const wasTarget = isTargetOreBlock(blk.name)
          const dugOk = await dig.digBlock(bot, blk, signal).catch((err) => {
            if (signal?.aborted || err?.code === 'ABORTED') throw err
            return false
          })
          if (dugOk) {
            dugThisStep++
            if (wasTarget) oresMined++
          }
          if (!dugOk) {
            if (agent.safety?.busy || agent.safety?.recentlyIntervened?.(2500)) continue
            break
          }
        }
      }
      if (dugThisStep > 0) {
        dugSteps++
        airWalkSteps = 0
      } else {
        airWalkSteps++
      }

      const floorPos = nextFeet.offset(0, -1, 0)
      const floorBlk = bot.blockAt(floorPos)
      const subFloorBlk = bot.blockAt(floorPos.offset(0, -1, 0))
      if (floorBlk && (world.isLava(floorBlk) || (world.isFalling(floorBlk) && (!subFloorBlk || world.isPassable(subFloorBlk) || world.isLiquid(subFloorBlk))))) {
        markBlockedHeading(curFeet, dirIdx)
        const nextTurn = pickBestTurnDir(curFeet, dirIdx)
        dirIdx = nextTurn !== -1 ? nextTurn : (dirIdx + 1) % 4
        turns++
        continue
      }
      if (floorBlk && world.isWater(floorBlk)) {
        const filler = pickFillerItem(bot)
        const pr = filler ? findPlacementRef(bot, floorPos) : null
        let pluggedWater = false
        if (filler && pr) {
          await bot.equip(filler, 'hand').catch(() => {})
          await bot.placeBlock(pr.ref, pr.face).catch(() => {})
          const afterFloor = bot.blockAt(floorPos)
          pluggedWater = Boolean(afterFloor && !world.isPassable(afterFloor) && !world.isLiquid(afterFloor))
        }
        if (!pluggedWater) {
          markBlockedHeading(curFeet, dirIdx)
          const nextTurn = pickBestTurnDir(curFeet, dirIdx)
          dirIdx = nextTurn !== -1 ? nextTurn : (dirIdx + 1) % 4
          turns++
          continue
        }
      } else if (!floorBlk || world.isPassable(floorBlk)) {
        const filler = pickFillerItem(bot)
        const pr = filler ? findPlacementRef(bot, floorPos) : null
        if (filler && pr) {
          await bot.equip(filler, 'hand').catch(() => {})
          await bot.placeBlock(pr.ref, pr.face).catch(() => {})
        } else {
          markBlockedHeading(curFeet, dirIdx)
          const nextTurn = pickBestTurnDir(curFeet, dirIdx)
          dirIdx = nextTurn !== -1 ? nextTurn : (dirIdx + 1) % 4
          turns++
          continue
        }
      }

      if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
      const stepped = await navigate.stepTo(bot, nextFeet, signal, { ticks: 25 }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
        return false
      })
      if (stepped) {
        steps++
        consecutiveStepFails = 0
        markVisitedBranch(nextFeet)
        if (!bot.entity.isInWater) {
          lastSafeTunnelPos = bot.entity.position.floored()
        }
        // Record connected underground tunnel breadcrumbs every ~18 blocks so return-to-chest & staircase walks always have a live path
        const wpMem = agent?._memory
        if (wpMem && typeof wpMem.recordWaypoint === 'function') {
          const curP = bot.entity.position
          if (!lastMineCrumbPos) {
            const nearExisting = wpMem.getWaypoints?.(curDim)?.nodes?.find(n =>
              Math.hypot(n.x - curP.x, n.y - curP.y, n.z - curP.z) <= 16
            )
            lastMineCrumbPos = curP.clone()
            lastMineCrumbId = nearExisting?.id || wpMem.recordWaypoint({
              x: curP.x, y: curP.y, z: curP.z, dimension: curDim, kind: 'crumb', saveNow: false
            })?.id || null
          } else if (Math.hypot(curP.x - lastMineCrumbPos.x, curP.z - lastMineCrumbPos.z) >= 18 || Math.abs(curP.y - lastMineCrumbPos.y) >= 8) {
            const wp = wpMem.recordWaypoint({
              x: curP.x, y: curP.y, z: curP.z, dimension: curDim, kind: 'crumb', connectFromId: lastMineCrumbId
            })
            if (wp) {
              lastMineCrumbPos = curP.clone()
              lastMineCrumbId = wp.id
            }
          }
        }
      } else if (agent.safety?.busy || agent.safety?.recentlyIntervened?.(2500)) {
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
        continue
      } else {
        consecutiveStepFails++
        if (consecutiveStepFails >= 4) {
          stoppedReason = 'blocked'
          break
        }
        if (consecutiveStepFails === 2) {
          dirIdx = (dirIdx + 1) % 4
          turns++
        }
      }

      await mineAdjacentVein(bot.entity.position.floored())

      if (shouldDepositMined() && (steps - lastSupplyVisitStep >= 6 || lastSupplyVisitStep < 0)) {
        const resumePos = bot.entity.position.floored()
        lastSupplyVisitStep = steps
        await visitSupplyChest({ deposit: true, restock: true })
        if (!signal?.aborted && gainedNow() < want && dugSteps < limit) {
          await walkToPosition(agent, resumePos, { range: 2, timeout: 120000, signal, allowDigFallback: false }).catch(() => {})
        }
      }

      if (steps > 0 && steps % 8 === 0) {
        await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
      }

      if (typeof onStep === 'function' && !signal?.aborted) {
        const stopRes = await onStep({ steps, dugSteps, oresMined, pos: bot.entity.position.floored() }).catch(() => null)
        if (stopRes?.stop) {
          stoppedReason = stopRes.reason || 'stopped'
          break
        }
      }
    }

    if (bot.health <= 0) {
      stoppedReason = 'died'
    }
    return {
      ok: gainedNow() > 0 || (stoppedReason !== 'pickaxe_depleted' && stoppedReason !== 'died'),
      ore: spec.key,
      item: spec.item,
      targetY: goalY,
      gained: gainedNow(),
      steps,
      oresMined,
      turns,
      deposited: depositedTotals,
      depositedStone: depositedStoneTotals,
      depositTrips,
      stoppedReason,
      ...(stoppedReason === 'died'
        ? { error: `Died while mining ${spec.key}.` }
        : stoppedReason === 'pickaxe_depleted' && gainedNow() === 0
          ? { error: `Pickaxe depleted while mining ${spec.key}.` }
          : {})
    }
  } finally {
    setPreserveOrePickaxe(bot, false)
  }
}

const SPAWNER_BLOCK_NAMES = ['mob_spawner', 'spawner']

function unwrapNbtValue (val, depth = 0) {
  if (val === null || val === undefined || depth > 4) return val
  if (typeof val === 'object' && 'value' in val && Object.keys(val).length <= 2) {
    return unwrapNbtValue(val.value, depth + 1)
  }
  return val
}

function normalizeSpawnerMobType (raw = 'any') {
  const clean = String(raw || 'any')
    .trim()
    .toLowerCase()
    .replace(/^minecraft:/, '')
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
  if (!clean || clean === 'any' || clean === 'all' || clean === 'mob' || clean === 'monster' || clean === 'dungeon') {
    return 'any'
  }
  if (/^skel(?:e|a)?tons?$/.test(clean)) return 'skeleton'
  if (/^zombies?$/.test(clean)) return 'zombie'
  if (/^cave_?spiders?$/.test(clean)) return 'cave_spider'
  if (/^spiders?$/.test(clean)) return 'spider'
  if (/^blazes?$/.test(clean)) return 'blaze'
  if (/^silverfish(?:es)?$/.test(clean)) return 'silverfish'
  if (/^magma_?cubes?$/.test(clean)) return 'magma_cube'
  return clean.replace(/s$/, '')
}

function readSpawnerMobType (block) {
  const beRaw = block?.blockEntity || block?.entity
  const be = unwrapNbtValue(beRaw)
  if (!be || typeof be !== 'object') return 'unknown'
  const spawnData = unwrapNbtValue(be.SpawnData ?? be.spawnData)
  const spawnEntity = unwrapNbtValue(spawnData?.entity ?? spawnData?.Entity)
  const raw =
    unwrapNbtValue(be.EntityIdentifier) ??
    unwrapNbtValue(be.entityIdentifier) ??
    unwrapNbtValue(be.EntityId) ??
    unwrapNbtValue(spawnData?.id) ??
    unwrapNbtValue(spawnEntity?.id) ??
    unwrapNbtValue(be.mobType) ??
    null
  if (!raw || typeof raw !== 'string') return 'unknown'
  const norm = normalizeSpawnerMobType(raw)
  return norm === 'any' ? 'unknown' : norm
}

function scanNearbySpawners (bot, { maxDistance = 56, mobType = 'any', count = 16 } = {}) {
  if (!bot?.entity || typeof bot.findBlocks !== 'function') {
    return { all: [], matches: [], unknown: [] }
  }
  const wantMob = normalizeSpawnerMobType(mobType)
  const ids = SPAWNER_BLOCK_NAMES
    .map(name => bot.registry?.blocksByName?.[name]?.id)
    .filter(id => id !== undefined && id !== null)
  const matching = ids.length ? ids : (b) => Boolean(b && SPAWNER_BLOCK_NAMES.includes(b.name))
  const foundPositions = bot.findBlocks({ matching, maxDistance, count }) || []
  const origin = bot.entity.position
  const all = []
  for (const p of foundPositions) {
    const blk = bot.blockAt?.(p)
    const bx = Math.floor(p.x)
    const by = Math.floor(p.y)
    const bz = Math.floor(p.z)
    const detectedMob = readSpawnerMobType(blk)
    const distance = Math.round(Math.hypot(bx - origin.x, by - origin.y, bz - origin.z) * 10) / 10
    all.push({
      pos: { x: bx, y: by, z: bz },
      mobType: detectedMob,
      distance,
      blockName: blk?.name || 'mob_spawner'
    })
  }
  all.sort((a, b) => a.distance - b.distance)
  const matches = all.filter(s => wantMob === 'any' || s.mobType === wantMob)
  const unknown = wantMob === 'any' ? [] : all.filter(s => s.mobType === 'unknown')
  return { all, matches, unknown }
}

/**
 * Locate a monster spawner (any or specific mob type such as skeleton/zombie/spider) by scanning loaded chunks
 * and strip mining until one is found, then recording its coordinates and reporting back to the player.
 */
async function findSpawner (agent, {
  mobType = 'any',
  maxDistance = 56,
  maxLength = 96,
  targetY,
  direction = 'forward',
  reportTo = null,
  returnToPlayer = true,
  mineEntrance = null,
  supplyChest = null,
  memory = null,
  say = null,
  signal
} = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }

  const wantMob = normalizeSpawnerMobType(mobType)
  const scanDist = clampInt(maxDistance, 16, 96, 56)
  const searchLen = clampInt(maxLength, 12, 128, 96)
  const curDim = bot.game?.dimension || 'overworld'
  const otherSpawners = new Map()
  const inspectedUnknown = new Set()

  const recordOther = (entry) => {
    const key = `${entry.pos.x},${entry.pos.y},${entry.pos.z}`
    if (!otherSpawners.has(key)) {
      otherSpawners.set(key, entry)
      const label = entry.mobType === 'unknown' ? 'monster' : entry.mobType.replace(/_/g, ' ')
      agent.event?.('log', { msg: `find_spawner: spotted ${label} spawner at (${entry.pos.x}, ${entry.pos.y}, ${entry.pos.z})` })
      memory?.setNote?.(`spawner_${entry.pos.x}_${entry.pos.y}_${entry.pos.z}`, `${label} spawner at (${entry.pos.x}, ${entry.pos.y}, ${entry.pos.z}) in ${curDim}`)
    }
  }

  const checkForSpawner = async () => {
    const scan = scanNearbySpawners(bot, { maxDistance: scanDist, mobType: wantMob })
    for (const s of scan.all) {
      if (wantMob !== 'any' && s.mobType !== wantMob) {
        recordOther(s)
      }
    }
    if (scan.matches.length > 0) return scan.matches[0]

    // If a spawner block was found without hydrated block-entity NBT yet, move closer once to inspect it
    for (const unk of scan.unknown) {
      if (signal?.aborted) break
      const key = `${unk.pos.x},${unk.pos.y},${unk.pos.z}`
      if (inspectedUnknown.has(key)) continue
      inspectedUnknown.add(key)
      if (unk.distance > 12) {
        await walkToPosition(agent, unk.pos, { range: 8, timeout: 30000, signal, allowDigFallback: false }).catch(() => {})
      }
      const blk = bot.blockAt?.(new Vec3(unk.pos.x, unk.pos.y, unk.pos.z))
      const hydrated = readSpawnerMobType(blk)
      const updated = { ...unk, mobType: hydrated }
      if (hydrated === wantMob) return updated
      recordOther(updated)
    }
    return null
  }

  const finalizeFound = async (found, { steps = 0, oresMined = 0 } = {}) => {
    const label = found.mobType === 'unknown' ? 'monster' : found.mobType.replace(/_/g, ' ')
    const coords = `(${found.pos.x}, ${found.pos.y}, ${found.pos.z})`
    agent.event?.('log', { msg: `find_spawner: located ${label} spawner at ${coords}` })
    memory?.setNote?.(`spawner_${found.pos.x}_${found.pos.y}_${found.pos.z}`, `${label} spawner at ${coords} in ${curDim}`)

    if (typeof say === 'function' && !signal?.aborted) {
      const targetSuffix = (returnToPlayer && reportTo) ? ` Returning to ${reportTo}.` : ''
      say(`Located a ${label} spawner at ${coords}.${targetSuffix}`)
    }

    let returnedToPlayer = false
    if (returnToPlayer && reportTo && !signal?.aborted) {
      const ret = await goToPlayer(agent, { username: reportTo, range: 3, signal }).catch(() => null)
      returnedToPlayer = Boolean(ret?.reached)
      if (returnedToPlayer && typeof say === 'function' && !signal?.aborted) {
        say(`Reporting back, ${reportTo}: ${label} spawner is at ${coords}.`)
      }
    }

    return {
      ok: true,
      found: true,
      mobType: wantMob,
      spawner: found,
      otherSpawners: [...otherSpawners.values()],
      steps,
      oresMined,
      reportedTo: reportTo,
      returnedToPlayer,
      stoppedReason: 'spawner_found'
    }
  }

  const immediate = await checkForSpawner()
  if (immediate) {
    return finalizeFound(immediate, { steps: 0, oresMined: 0 })
  }

  const searchY = Number.isFinite(Number(targetY))
    ? Math.round(Number(targetY))
    : (bot.entity.position.y < 40
        ? Math.round(bot.entity.position.y)
        : (mineEntrance?.y ?? supplyChest?.y ?? -24))

  let matched = null
  const mineRes = await stripMine(agent, {
    ore: 'any',
    count: 256,
    maxLength: searchLen,
    direction,
    targetY: searchY,
    mineEntrance,
    supplyChest,
    depositThreshold: 16,
    restockFromSupply: true,
    signal,
    onStep: async ({ steps }) => {
      if (steps % 4 !== 0) return null
      const hit = await checkForSpawner()
      if (hit) {
        matched = hit
        return { stop: true, reason: 'spawner_found' }
      }
      return null
    }
  })

  if (!matched && !signal?.aborted) {
    matched = await checkForSpawner()
  }
  if (matched) {
    return finalizeFound(matched, { steps: mineRes?.steps ?? 0, oresMined: mineRes?.oresMined ?? 0 })
  }

  return {
    ok: mineRes?.ok !== false,
    found: false,
    mobType: wantMob,
    spawner: null,
    otherSpawners: [...otherSpawners.values()],
    steps: mineRes?.steps ?? 0,
    oresMined: mineRes?.oresMined ?? 0,
    stoppedReason: mineRes?.stoppedReason || 'not_found',
    ...(mineRes?.error ? { error: mineRes.error } : {})
  }
}

/**
 * Ordered clockwise perimeter coordinates around [minX..maxX] x [minZ..maxZ] for a continuous quarry spiral staircase.
 */
function buildQuarryPerimeter (minX, maxX, minZ, maxZ) {
  const ring = []
  for (let x = minX; x <= maxX; x++) ring.push({ x, z: minZ })
  for (let z = minZ + 1; z <= maxZ; z++) ring.push({ x: maxX, z })
  for (let x = maxX - 1; x >= minX; x--) ring.push({ x, z: maxZ })
  for (let z = maxZ - 1; z >= minZ + 1; z--) ring.push({ x: minX, z })
  return ring
}

/**
 * Excavate a downward open-pit mine / quarry layer by layer with a walkable perimeter spiral staircase.
 */
async function digQuarry (agent, {
  width = 9,
  length = width,
  x,
  y,
  z,
  topY: rawTopY,
  currentY: rawCurrentY,
  targetY: rawTargetY,
  depth,
  staircase = true,
  block,
  maxBlocks = 160,
  timeoutMs = 180000,
  signal
} = {}) {
  const bot = agent?.bot
  if (!bot?.entity?.position) return { ok: false, error: 'Bot is not spawned.' }

  const w = clampInt(width, 3, 16, 9)
  const len = clampInt(length, 3, 16, w)
  const origin = (Number.isFinite(Number(x)) && Number.isFinite(Number(y)) && Number.isFinite(Number(z)))
    ? new Vec3(Math.floor(Number(x)), Math.floor(Number(y)), Math.floor(Number(z)))
    : bot.entity.position.floored()

  const topY = Number.isFinite(Number(rawTopY)) ? Math.floor(Number(rawTopY)) : origin.y - 1
  const currentY = Number.isFinite(Number(rawCurrentY)) ? Math.floor(Number(rawCurrentY)) : topY
  const targetY = Number.isFinite(Number(rawTargetY))
    ? clampInt(Number(rawTargetY), -59, topY, -58)
    : (Number.isFinite(Number(depth))
        ? Math.max(-59, topY - clampInt(Number(depth), 1, 200, 32) + 1)
        : Math.max(-59, Math.min(topY, -58)))

  if (currentY < targetY) {
    return {
      ok: true,
      completed: true,
      width: w,
      length: len,
      origin: { x: origin.x, y: origin.y, z: origin.z },
      topY,
      currentY,
      targetY,
      staircase: Boolean(staircase),
      dug: 0,
      layersCleared: 0,
      skippedStructure: 0,
      skippedUnsafe: 0,
      skippedUnreachable: 0,
      stoppedReason: 'completed'
    }
  }

  const minX = origin.x - Math.floor((w - 1) / 2)
  const maxX = origin.x + Math.floor(w / 2)
  const minZ = origin.z - Math.floor((len - 1) / 2)
  const maxZ = origin.z + Math.floor(len / 2)
  const useStair = staircase !== false && w >= 3 && len >= 3
  const ring = useStair ? buildQuarryPerimeter(minX, maxX, minZ, maxZ) : []
  const stairCellForY = (yPos) => {
    if (!ring.length) return null
    const idx = Math.max(0, topY - yPos) % ring.length
    return ring[idx]
  }

  if (currentY === topY) {
    let protectedCount = 0
    for (let px = minX; px <= maxX; px++) {
      for (let pz = minZ; pz <= maxZ; pz++) {
        const p = new Vec3(px, topY, pz)
        const b = bot.blockAt?.(p)
        if (world.isProtected(bot, p) || (b && (navigate.isStructureBlock(b.name) || world.PROTECTED.has(b.name)))) {
          protectedCount++
        }
      }
    }
    if (protectedCount >= Math.ceil(w * len * 0.5)) {
      return {
        ok: false,
        completed: false,
        width: w,
        length: len,
        origin: { x: origin.x, y: origin.y, z: origin.z },
        topY,
        currentY,
        targetY,
        staircase: useStair,
        dug: 0,
        layersCleared: 0,
        skippedStructure: protectedCount,
        skippedUnsafe: 0,
        skippedUnreachable: 0,
        stoppedReason: 'protected_zone',
        error: 'Quarry footprint overlaps a protected zone or player structure. Move outside the protected area and try again.'
      }
    }
  }

  if (bestPickaxeTierRank(bot) < 1 && currentY < 60) {
    return {
      ok: false,
      completed: false,
      width: w,
      length: len,
      origin: { x: origin.x, y: origin.y, z: origin.z },
      topY,
      currentY,
      targetY,
      staircase: useStair,
      dug: 0,
      layersCleared: 0,
      skippedStructure: 0,
      skippedUnsafe: 0,
      skippedUnreachable: 0,
      stoppedReason: 'pickaxe_depleted',
      error: 'No pickaxe available for quarry excavation.'
    }
  }

  const walkMoves = createWalkMovements(bot)
  const deadline = Date.now() + Math.max(15000, timeoutMs)
  const blockBudget = Math.max(16, Math.min(500, Math.round(Number(maxBlocks) || 160)))
  let dug = 0
  let layersCleared = 0
  let skippedStructure = 0
  let skippedUnsafe = 0
  let skippedUnreachable = 0
  let stoppedReason = null
  let resumeY = currentY

  const freeSlotsNow = () => (typeof bot.inventory?.emptySlotCount === 'function'
    ? bot.inventory.emptySlotCount()
    : inventory.freeSlots(bot))

  const moveNearQuarryCell = async (pos, maxRange = 4.2) => {
    if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= maxRange) return true
    try {
      await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y + 1, pos.z, 3), {
        signal,
        movements: walkMoves,
        timeout: 4500,
        attempts: 0,
        legs: false,
        escape: false,
        allowUnstick: false
      })
    } catch {}
    return bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= 4.6
  }

  const canDigQuarryCell = (p, { countSkips = true, stairAbove = null } = {}) => {
    const b = bot.blockAt?.(p)
    if (!b || world.isPassable(b) || b.diggable === false || b.name === 'bedrock') return false
    if (world.isLiquid(b) || world.lavaAround(bot, p)) {
      if (countSkips) skippedUnsafe++
      return false
    }
    if (world.isProtected(bot, p) || navigate.isStructureBlock(b.name) || world.PROTECTED.has(b.name)) {
      if (countSkips) skippedStructure++
      return false
    }
    if (!world.safeToDig(bot, p)) {
      if (countSkips) skippedUnsafe++
      return false
    }
    if (stairAbove && p.x === stairAbove.x && p.z === stairAbove.z) {
      const above = bot.blockAt?.(p.offset(0, 1, 0))
      if (above && world.isFalling(above)) {
        if (countSkips) skippedUnsafe++
        return false
      }
    }
    return true
  }

  setPreserveOrePickaxe(bot, true)
  try {
  for (let yPos = currentY; yPos >= targetY; yPos--) {
    if (signal?.aborted) { stoppedReason = 'aborted'; break }
    if (Date.now() >= deadline) { stoppedReason = 'timeout'; break }
    if (dug >= blockBudget) { stoppedReason = 'batch_limit'; break }
    if (freeSlotsNow() <= 2) {
      await inventory.makeRoom(bot, { min: 2, target: 4 }).catch(() => {})
      if (freeSlotsNow() <= 2) {
        stoppedReason = 'inventory_full'
        break
      }
    }

    const stair = stairCellForY(yPos)
    const stairAbove = stairCellForY(yPos + 1)

    // Keep the perimeter staircase tread continuous even across natural caves or gaps
    if (stair && typeof bot.placeBlock === 'function') {
      const stairPos = new Vec3(stair.x, yPos, stair.z)
      const sb = bot.blockAt?.(stairPos)
      if (sb && (world.isPassable(sb) || world.isLiquid(sb)) && !world.isProtected(bot, stairPos)) {
        const filler = pickFillerItem(bot, block)
        const pr = filler ? findPlacementRef(bot, stairPos) : null
        if (filler && pr && (await moveNearQuarryCell(stairPos, 4.0))) {
          await bot.equip(filler, 'hand').catch(() => {})
          await bot.placeBlock(pr.ref, pr.face).catch(() => {})
        }
      }
    }

    const layerTargets = []
    for (let px = minX; px <= maxX; px++) {
      for (let pz = minZ; pz <= maxZ; pz++) {
        if (stair && px === stair.x && pz === stair.z) continue
        const p = new Vec3(px, yPos, pz)
        if (canDigQuarryCell(p, { countSkips: true, stairAbove })) {
          layerTargets.push(p)
        }
      }
    }

    let layerAbortedEarly = false
    if (layerTargets.length > 0) {
      const feet = bot.entity.position.floored()
      layerTargets.sort((a, b) => {
        const aUnder = (a.x === feet.x && a.z === feet.z && feet.y === yPos + 1) ? 1 : 0
        const bUnder = (b.x === feet.x && b.z === feet.z && feet.y === yPos + 1) ? 1 : 0
        if (aUnder !== bUnder) return aUnder - bUnder
        const da = Math.hypot(a.x - bot.entity.position.x, a.z - bot.entity.position.z)
        const db = Math.hypot(b.x - bot.entity.position.x, b.z - bot.entity.position.z)
        return da - db
      })

      for (const p of layerTargets) {
        if (signal?.aborted) { stoppedReason = 'aborted'; layerAbortedEarly = true; break }
        if (Date.now() >= deadline) { stoppedReason = 'timeout'; layerAbortedEarly = true; break }
        if (dug >= blockBudget) { stoppedReason = 'batch_limit'; layerAbortedEarly = true; break }
        if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
        if (dug > 0 && dug % 12 === 0 && freeSlotsNow() <= 2) {
          await inventory.makeRoom(bot, { min: 2, target: 4 }).catch(() => {})
          if (freeSlotsNow() <= 2) {
            stoppedReason = 'inventory_full'
            layerAbortedEarly = true
            break
          }
        }

        const fresh = bot.blockAt?.(p)
        if (!fresh || !canDigQuarryCell(p, { countSkips: false, stairAbove })) continue
        if (/stone|deepslate|ore|andesite|diorite|granite|tuff|basalt/.test(fresh.name) && bestPickaxeTierRank(bot) < 1) {
          stoppedReason = 'pickaxe_depleted'
          layerAbortedEarly = true
          break
        }

        // Never drop into an open cave beneath our own feet; step aside onto a solid tread first
        const curFeet = bot.entity.position.floored()
        if (curFeet.x === p.x && curFeet.z === p.z && curFeet.y === yPos + 1) {
          const twoBelow = bot.blockAt?.(p.offset(0, -1, 0))
          if (!twoBelow || world.isPassable(twoBelow) || world.isLiquid(twoBelow)) {
            if (stair) {
              await moveNearQuarryCell(new Vec3(stair.x, yPos, stair.z), 1.8).catch(() => {})
              const afterStep = bot.entity.position.floored()
              if (afterStep.x === p.x && afterStep.z === p.z) {
                skippedUnsafe++
                continue
              }
            } else {
              skippedUnsafe++
              continue
            }
          }
        }

        if (!(await moveNearQuarryCell(p, 4.2))) {
          skippedUnreachable++
          continue
        }

        for (let settle = 0; settle < 4 && !signal?.aborted; settle++) {
          const blk = bot.blockAt?.(p)
          if (!blk || !canDigQuarryCell(p, { countSkips: false, stairAbove })) break
          const aboveBefore = bot.blockAt?.(p.offset(0, 1, 0))
          const mightRefill = world.isFalling(blk) || (aboveBefore && world.isFalling(aboveBefore))
          try {
            if (await dig.digBlock(bot, blk, signal)) {
              dug++
              if (!mightRefill) break
              await sleep(120, signal)
            } else {
              break
            }
          } catch (err) {
            if (signal?.aborted) { stoppedReason = 'aborted'; layerAbortedEarly = true }
            break
          }
        }
        if (layerAbortedEarly) break
      }
    }

    if (layerAbortedEarly) {
      resumeY = yPos
      break
    }

    layersCleared++
    resumeY = yPos - 1
    if (layersCleared % 4 === 0 && !signal?.aborted) {
      await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
    }
    if (yPos > targetY && stair && !signal?.aborted && dug < blockBudget) {
      await moveNearQuarryCell(new Vec3(stair.x, yPos, stair.z), 2.5).catch(() => {})
    }
  }
  } finally {
    setPreserveOrePickaxe(bot, false)
  }

  let completed = resumeY < targetY
  if (!completed && resumeY <= -59) {
    let diggableLeft = 0
    const stairLast = stairCellForY(resumeY)
    for (let px = minX; px <= maxX; px++) {
      for (let pz = minZ; pz <= maxZ; pz++) {
        if (stairLast && px === stairLast.x && pz === stairLast.z) continue
        if (canDigQuarryCell(new Vec3(px, resumeY, pz), { countSkips: false })) diggableLeft++
      }
    }
    if (diggableLeft === 0) {
      completed = true
      resumeY = targetY - 1
    }
  }

  return {
    ok: dug > 0 || completed || layersCleared > 0,
    completed,
    width: w,
    length: len,
    origin: { x: origin.x, y: origin.y, z: origin.z },
    topY,
    currentY: resumeY,
    targetY,
    staircase: useStair,
    dug,
    layersCleared,
    skippedStructure,
    skippedUnsafe,
    skippedUnreachable,
    stoppedReason: completed
      ? 'completed'
      : (stoppedReason || (dug >= blockBudget ? 'batch_limit' : (dug === 0 ? 'blocked' : 'paused')))
  }
}

module.exports = {
  yawToCardinal,
  directionVector,
  countDiggableAhead,
  terraformArea,
  buildQuarryPerimeter,
  digQuarry,
  ORE_STRIP_SPECS,
  ALL_ORE_BLOCKS,
  PICKAXE_TIER_RANK,
  resolveOreStripSpec,
  bestPickaxeTierRank,
  maintainStripMineKit,
  stripMine,
  SPAWNER_BLOCK_NAMES,
  normalizeSpawnerMobType,
  readSpawnerMobType,
  scanNearbySpawners,
  findSpawner
}
