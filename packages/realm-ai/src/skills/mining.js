'use strict'
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const dig = require('@bedboo/agent/src/dig')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const stations = require('@bedboo/agent/src/stations')
const craftMod = require('@bedboo/agent/src/skills/craft')
const { setPreserveOrePickaxe } = require('@bedboo/agent/src/skill')
const { sleep, clampInt, createWalkMovements, pickFillerItem, findPlacementRef } = require('./common')
const { findPlayer, walkToPosition } = require('./navigation')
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
  if (!['clear', 'excavate', 'flatten', 'level', 'tunnel', 'fill'].includes(act)) {
    return { ok: false, error: `Unsupported terraform mode "${mode}". Use clear, flatten, tunnel, or fill.` }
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
async function maintainStripMineKit (bot, { needRank = 1, preserveIronForOre = false, keepItem = null, signal } = {}) {
  if (signal?.aborted || !bot?.inventory) return
  const freeNow = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
  if (freeNow <= 2 && typeof bot.toss === 'function') {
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
    await craftMod.craftItem(bot, 'stick', 4, { signal }).catch(() => {})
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
  const hasWorkhorseStone = (latest.stone_pickaxe || 0) + (latest.copper_pickaxe || 0) > 0
  const stoneMat = (latest.cobblestone || 0) + (latest.cobbled_deepslate || 0) + (latest.blackstone || 0)

  if (curRank < needRank && needRank >= 4 && (latest.diamond || 0) >= 3) {
    if ((await ensureSticks(2)) && (await ensureTableAvailable())) {
      await craftMod.craftItem(bot, 'diamond_pickaxe', 1, { signal }).catch(() => {})
    }
  } else if (curRank < needRank && needRank >= 3 && (latest.iron_ingot || 0) >= 3) {
    if ((await ensureSticks(2)) && (await ensureTableAvailable())) {
      await craftMod.craftItem(bot, 'iron_pickaxe', 1, { signal }).catch(() => {})
    }
  } else if ((curRank === 0 || (preserveIronForOre && !hasHighPick && (latest.iron_pickaxe || 0) === 1 && !hasWorkhorseStone)) && stoneMat >= 3) {
    if ((await ensureSticks(2)) && (await ensureTableAvailable())) {
      await craftMod.craftItem(bot, 'stone_pickaxe', 1, { signal }).catch(() => {})
    }
  }
}

/**
 * Simple straight-line 1x2 strip-mining skill at the optimal Bedrock Y-level for any ore.
 */
async function stripMine (agent, { ore = 'iron', count = 8, maxLength = 48, direction = 'forward', targetY, mineEntrance = null, signal } = {}) {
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

  const needRank = PICKAXE_TIER_RANK[spec.minPickTier] || 1
  const preserveIronForOre = needRank >= 3
  await maintainStripMineKit(bot, { needRank, preserveIronForOre, keepItem: spec.item, signal }).catch(() => {})
  if (bestPickaxeTierRank(bot) < needRank) {
    return { ok: false, error: `Mining ${spec.key} requires at least a ${spec.minPickTier}_pickaxe.` }
  }

  const goalY = Number.isFinite(Number(targetY)) ? Math.round(Number(targetY)) : spec.targetY
  const want = clampInt(count, 1, 128, 8)
  const limit = clampInt(maxLength, 4, 128, 48)
  const startHave = inventory.count(bot, spec.item)
  const gainedNow = () => Math.max(0, inventory.count(bot, spec.item) - startHave)

  setPreserveOrePickaxe(bot, preserveIronForOre)
  try {
    if (
      mineEntrance &&
      Number.isFinite(mineEntrance.x) &&
      Number.isFinite(mineEntrance.z) &&
      (mineEntrance.dimension || 'overworld') === curDim &&
      bot.entity.position.y > goalY + 4 &&
      Math.hypot(mineEntrance.x - bot.entity.position.x, mineEntrance.z - bot.entity.position.z) > 10
    ) {
      agent.event?.('log', { msg: `strip_mine: walking to designated mine entrance at (${Math.round(mineEntrance.x)}, ${Math.round(mineEntrance.y ?? 64)}, ${Math.round(mineEntrance.z)})` })
      await walkToPosition(agent, mineEntrance, {
        range: 3,
        timeout: 90000,
        signal,
        allowDigFallback: false
      }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
      })
    }
    const curFeetNow = bot.entity.position.floored()
    if (dig.nearStructure(bot) || world.isProtected(bot, curFeetNow)) {
      await dig.exitStructure(bot, { signal }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
      })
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
    }

    const oreBlockSet = new Set(spec.blocks)
    const isSafeTunnelCell = (p) => {
      if (world.isProtected(bot, p)) return false
      const b = bot.blockAt(p)
      if (!b) return false
      if (world.isLiquid(b) || world.lavaAround(bot, p)) return false
      if (world.isPassable(b)) return true
      if (b.diggable === false || navigate.isStructureBlock(b.name) || world.PROTECTED.has(b.name)) return false
      return world.safeToDig(bot, p)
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
        let nearHazard = 0
        for (let k = 1; k <= 6; k++) {
          const pf = startFeet.plus(d.scaled(k))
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
        return { solid, nearHazard }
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

    let steps = 0
    let oresMined = 0
    let turns = 0
    let consecutiveStepFails = 0
    let stoppedReason = 'completed'
    const deadline = Date.now() + 240000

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
          if (p.equals(underFeet)) continue
          const k = `${p.x},${p.y},${p.z}`
          if (seen.has(k)) continue
          seen.add(k)
          const b = bot.blockAt(p)
          if (b && oreBlockSet.has(b.name) && world.safeToDig(bot, p) && !world.lavaAround(bot, p)) {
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
        if (!b || !oreBlockSet.has(b.name)) continue
        if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.2) continue
        try {
          if (await dig.digBlock(bot, b, signal)) {
            oresMined++
            veinCount++
            enqueueNeighbors(p)
          }
        } catch (err) {
          if (signal?.aborted || err?.code === 'ABORTED') throw err
        }
      }
      if (veinCount > 0) {
        await dig.pickupNear(bot, centerFeet.offset(0.5, 0.5, 0.5), { signal, radius: 4, wait: 400, timeout: 2500, item: spec.item }).catch(() => {})
      }
    }

    for (let i = 0; i < limit && !signal?.aborted && Date.now() < deadline; i++) {
      if (bot.health <= 0 || !bot.entity) {
        stoppedReason = 'died'
        break
      }
      if (gainedNow() >= want) break
      if (agent.safety?.busy) await agent.safety.idle(signal).catch(() => {})
      if (bot.health <= 0 || !bot.entity) {
        stoppedReason = 'died'
        break
      }
      if (bot.entity.isInWater) {
        stoppedReason = 'water_hazard'
        break
      }
      await maintainStripMineKit(bot, { needRank, preserveIronForOre, keepItem: spec.item, signal }).catch(() => {})
      if (bestPickaxeTierRank(bot) < needRank || !dig.hasAnyPickaxe(bot)) {
        stoppedReason = 'pickaxe_depleted'
        break
      }
      if (i === 0 || i % 8 === 0) {
        await inventory.makeRoom(bot, { min: 4, target: 6, keep: [spec.item, 'stone_pickaxe', 'copper_pickaxe'] }).catch(() => {})
      }
      const freeSlots = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
      if (freeSlots <= 1) {
        stoppedReason = 'inventory_full'
        break
      }

      const curFeet = bot.entity.position.floored()
      let dir = STRIP_CARDINALS[dirIdx]
      let nextFeet = curFeet.plus(dir)
      let nextHead = nextFeet.offset(0, 1, 0)

      if (!isSafeTunnelCell(nextFeet) || !isSafeTunnelCell(nextHead)) {
        let rotated = false
        for (const offset of [1, 3, 2]) {
          const tryIdx = (dirIdx + offset) % 4
          const tryDir = STRIP_CARDINALS[tryIdx]
          const tf = curFeet.plus(tryDir)
          const th = tf.offset(0, 1, 0)
          if (isSafeTunnelCell(tf) && isSafeTunnelCell(th)) {
            dirIdx = tryIdx
            dir = tryDir
            nextFeet = tf
            nextHead = th
            turns++
            rotated = true
            break
          }
        }
        if (!rotated) {
          stoppedReason = 'blocked_by_hazard'
          break
        }
      }

      for (const cell of [nextHead, nextFeet]) {
        for (let g = 0; g < 6 && !signal?.aborted; g++) {
          const blk = bot.blockAt(cell)
          if (!blk || world.isPassable(blk)) break
          if (!isSafeTunnelCell(cell)) break
          const wasTarget = oreBlockSet.has(blk.name)
          const dugOk = await dig.digBlock(bot, blk, signal).catch((err) => {
            if (signal?.aborted || err?.code === 'ABORTED') throw err
            return false
          })
          if (dugOk && wasTarget) oresMined++
          if (!dugOk) break
        }
      }

      const floorPos = nextFeet.offset(0, -1, 0)
      const floorBlk = bot.blockAt(floorPos)
      if (!floorBlk || (world.isPassable(floorBlk) && !world.isLiquid(floorBlk))) {
        const filler = pickFillerItem(bot)
        const pr = filler ? findPlacementRef(bot, floorPos) : null
        if (filler && pr) {
          await bot.equip(filler, 'hand').catch(() => {})
          await bot.placeBlock(pr.ref, pr.face).catch(() => {})
        } else {
          dirIdx = (dirIdx + 1) % 4
          turns++
          continue
        }
      }

      const stepped = await navigate.stepTo(bot, nextFeet, signal, { ticks: 25 }).catch((err) => {
        if (signal?.aborted || err?.code === 'ABORTED') throw err
        return false
      })
      if (stepped) {
        steps++
        consecutiveStepFails = 0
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

      if (steps > 0 && steps % 8 === 0) {
        await maybeAutoPlaceTorch(agent, { signal }).catch(() => {})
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

module.exports = {
  yawToCardinal,
  directionVector,
  countDiggableAhead,
  terraformArea,
  ORE_STRIP_SPECS,
  PICKAXE_TIER_RANK,
  resolveOreStripSpec,
  bestPickaxeTierRank,
  maintainStripMineKit,
  stripMine
}
