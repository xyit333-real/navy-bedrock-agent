'use strict'
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const navigate = require('@bedboo/agent/src/skills/navigate')
const dig = require('@bedboo/agent/src/dig')
const combat = require('@bedboo/agent/src/skills/combat')
const inventory = require('@bedboo/agent/src/inventory')
const world = require('@bedboo/agent/src/world')
const { parseSignLabel, itemMatchesChestRule } = require('../item_catalog')
const { recordOpenedChest } = require('../storage')
const {
  CONTAINER_BLOCKS,
  TOOL_TIER_ORDER,
  MINED_VALUABLE_ITEMS,
  MINED_STONE_ITEMS,
  isProtectedCommunalGear,
  isLogItemName,
  toolTierRank,
  sleep,
  findPlayer,
  createFarmMovements,
  pickFillerItem,
  findPlacementRef
} = require('./common')
const { surfaceIfNeededFor, walkToPosition } = require('./navigation')

async function dropItems (agent, { item, items, count = 1, toPlayer, signal }) {
  const bot = agent.bot
  const specs = []
  if (Array.isArray(items) && items.length) {
    const defaultBatchCount = count === 'all' ? 0 : (Number.isFinite(Number(count)) && arguments[1]?.count !== undefined ? Number(count) : 0)
    for (const entry of items) {
      if (typeof entry === 'string') {
        specs.push({ item: entry, count: defaultBatchCount })
      } else if (entry && typeof entry === 'object' && entry.item) {
        specs.push({ item: entry.item, count: entry.count === 'all' ? 0 : (entry.count ?? defaultBatchCount) })
      }
    }
  } else if (item) {
    specs.push({ item, count: count === 'all' ? 0 : Number(count) })
  }

  if (!specs.length) {
    return { ok: false, error: 'Specify an item or items list to drop.' }
  }

  const backpack = (bot.inventory?.items?.() || []).filter(i => i && (i.slot === undefined || (i.slot >= 9 && i.slot <= 44)))
  const resolved = []
  const missing = []
  for (const spec of specs) {
    const queryLower = String(spec.item || '').toLowerCase()
    const isGenericLog = queryLower === 'log' || queryLower === 'logs' || queryLower === 'wood'
    const matches = isGenericLog
      ? backpack.filter(i => isLogItemName(i.name) && !/^stripped_/.test(i.name))
      : backpack.filter(i => i.name.toLowerCase() === queryLower)
    if (!matches.length) {
      missing.push(spec.item)
      continue
    }
    const grouped = new Map()
    for (const it of matches) {
      const prev = grouped.get(it.name)
      if (prev) prev.total += (it.count || 1)
      else grouped.set(it.name, { type: it.type, name: it.name, total: it.count || 1 })
    }
    const rawCount = Number(spec.count)
    let remaining = !Number.isFinite(rawCount) || rawCount <= 0
      ? [...grouped.values()].reduce((s, g) => s + g.total, 0)
      : rawCount
    for (const g of grouped.values()) {
      if (remaining <= 0) break
      const amount = Math.min(g.total, remaining)
      if (amount > 0 && !resolved.some(r => r.name === g.name)) {
        resolved.push({ type: g.type, name: g.name, amount })
        remaining -= amount
      }
    }
  }

  if (!resolved.length) {
    return { ok: false, error: `I don't have any ${missing.join(', ')}.` }
  }

  if (toPlayer) {
    let player = findPlayer(bot, toPlayer)
    if (!player?.entity) {
      const loc = bot._playerLocator?.getLocation?.(toPlayer)
      if (loc && (!loc.dimension || loc.dimension === (bot.game?.dimension || 'overworld'))) {
        await walkToPosition(agent, { x: loc.x, y: loc.y, z: loc.z }, { range: 3, goal: 'near', timeout: 120000, signal }).catch(() => {})
        player = findPlayer(bot, toPlayer)
      }
    }
    if (!player?.entity) {
      return { ok: false, error: `Player "${toPlayer}" is not visible nearby or tracked closely enough; kept items safely in inventory.` }
    }
    await surfaceIfNeededFor(agent, player.entity.position, signal)
    const fresh = findPlayer(bot, toPlayer)
    if (!fresh?.entity) {
      return { ok: false, error: `Lost sight of "${toPlayer}"; kept items safely in inventory.` }
    }
    const p = fresh.entity.position
    try {
      await walkToPosition(agent, { x: p.x, y: p.y, z: p.z }, { range: 2.5, goal: 'near', timeout: 90000, signal })
    } catch (err) {
      return { ok: false, error: `Could not reach "${toPlayer}" (${err.message}); kept items safely in inventory.` }
    }
    const after = findPlayer(bot, toPlayer)
    if (!after?.entity || after.entity.position.distanceTo(bot.entity.position) > 8) {
      return { ok: false, error: `Too far from "${toPlayer}" to toss items safely; kept items in inventory.` }
    }
    await bot.lookAt(after.entity.position.offset(0, 1.85, 0), true).catch(() => {})
  }

  const dropped = {}
  for (const entry of resolved) {
    if (signal?.aborted) break
    let remaining = entry.amount
    let tossedTotal = 0
    while (remaining > 0 && !signal?.aborted) {
      const chunk = Math.min(remaining, 64)
      await bot.toss(entry.type, null, chunk)
      tossedTotal += chunk
      remaining -= chunk
      if (remaining > 0) await sleep(100, signal)
    }
    if (tossedTotal > 0) dropped[entry.name] = tossedTotal
  }
  if (toPlayer && !signal?.aborted) await sleep(250, signal)

  const totalDropped = Object.values(dropped).reduce((s, n) => s + n, 0)
  return {
    ok: totalDropped > 0,
    dropped,
    count: totalDropped,
    ...(resolved.length === 1 ? { item: resolved[0].name } : {}),
    ...(missing.length ? { missing } : {})
  }
}

function summarizeContainerItems (items) {
  const counts = {}
  for (const it of items || []) {
    if (!it?.name) continue
    counts[it.name] = (counts[it.name] || 0) + (it.count || 1)
  }
  return counts
}

const NON_STACKABLE_RE = /_(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots|bed|boat)$|^(?:shield|bow|shears|flint_and_steel|bucket|water_bucket|lava_bucket)$/

function canFitItem (bot, itemName, stackSize = 64) {
  if ((bot?.inventory?.emptySlotCount?.() ?? 0) > 0) return true
  if (!itemName || stackSize <= 1 || NON_STACKABLE_RE.test(itemName)) return false
  return (bot?.inventory?.items?.() || []).some(it => it && it.name === itemName && (it.count || 0) < (it.stackSize || stackSize))
}

function computeTransferDelta (bot, beforeCnt, afterCnt, requested, dir = 'withdraw') {
  const raw = dir === 'withdraw' ? (afterCnt - beforeCnt) : (beforeCnt - afterCnt)
  if (raw > 0) return raw
  if (bot?._client || bot?._bedrock) return 0
  return requested
}

function buildMiningKitPlan (bot, contents = [], { mode = 'essentials', allowDiamondGear = false } = {}) {
  const carriedCounts = inventory.counts(bot)
  const slots = bot.inventory?.slots || []
  const wornArmor = [5, 6, 7, 8].map(idx => slots[idx]).filter(Boolean)
  const offhandItem = slots[45] || null
  const desiredList = []
  const allowedGear = (it) => Boolean(it?.name) && (allowDiamondGear || !isProtectedCommunalGear(it.name))
  for (const suffix of ['pickaxe', 'sword', 'axe', 'shovel', 'hoe', 'helmet', 'chestplate', 'leggings', 'boots']) {
    let bestCarriedRank = Infinity
    for (const [k, v] of Object.entries(carriedCounts)) {
      if (v > 0 && k.endsWith(`_${suffix}`)) {
        bestCarriedRank = Math.min(bestCarriedRank, toolTierRank(k))
      }
    }
    for (const w of wornArmor) {
      if (w?.name?.endsWith(`_${suffix}`)) {
        bestCarriedRank = Math.min(bestCarriedRank, toolTierRank(w.name))
      }
    }
    if (offhandItem?.name?.endsWith(`_${suffix}`)) {
      bestCarriedRank = Math.min(bestCarriedRank, toolTierRank(offhandItem.name))
    }
    const bestInChest = contents
      .filter(it => allowedGear(it) && it.name.endsWith(`_${suffix}`))
      .sort((a, b) => toolTierRank(a.name) - toolTierRank(b.name))[0]
    if (bestInChest && toolTierRank(bestInChest.name) < bestCarriedRank) {
      desiredList.push({ stack: bestInChest, want: 1 })
    }
  }
  if (!(carriedCounts.shield > 0) && offhandItem?.name !== 'shield') {
    const sh = contents.find(it => it?.name === 'shield')
    if (sh) desiredList.push({ stack: sh, want: 1 })
  }
  if (mode === 'mining_kit') {
    const isWorkPick = (n) => allowDiamondGear
      ? /^(?:copper|iron|diamond|netherite)_pickaxe$/.test(n || '')
      : /^(?:copper|iron)_pickaxe$/.test(n || '')
    const isCarriedWorkPick = (n) => /^(?:copper|iron|diamond|netherite)_pickaxe$/.test(n || '')
    let workPickCount = Object.entries(carriedCounts)
      .filter(([k]) => isCarriedWorkPick(k))
      .reduce((s, [, v]) => s + v, 0) +
      desiredList.filter(d => isCarriedWorkPick(d.stack?.name)).reduce((s, d) => s + d.want, 0)
    if (workPickCount < 2) {
      const extraPicks = contents
        .filter(it => it && isWorkPick(it.name))
        .sort((a, b) => toolTierRank(a.name) - toolTierRank(b.name))
      for (const st of extraPicks) {
        if (workPickCount >= 2) break
        const alreadyQueued = desiredList.filter(d => d.stack === st).reduce((s, d) => s + d.want, 0)
        const avail = (st.count || 1) - alreadyQueued
        if (avail <= 0) continue
        const take = Math.min(avail, 2 - workPickCount)
        for (let k = 0; k < take; k++) {
          desiredList.push({ stack: st, want: 1 })
        }
        workPickCount += take
      }
    }
    // Also grab a cheap workhorse pickaxe (copper/stone) when using iron pickaxes (no diamond/netherite pick carried)
    const hasHighTierPick = (carriedCounts.diamond_pickaxe || 0) + (carriedCounts.netherite_pickaxe || 0) > 0
    let carriedWorkhorse = (carriedCounts.copper_pickaxe || 0) + (carriedCounts.stone_pickaxe || 0) +
      desiredList.filter(d => d.stack?.name === 'copper_pickaxe' || d.stack?.name === 'stone_pickaxe').reduce((s, d) => s + d.want, 0)
    if (!hasHighTierPick && carriedWorkhorse === 0) {
      const workhorsePick =
        contents.find(it => it && it.name === 'copper_pickaxe' && !desiredList.some(d => d.stack === it)) ||
        contents.find(it => it && it.name === 'stone_pickaxe' && !desiredList.some(d => d.stack === it))
      if (workhorsePick) {
        desiredList.push({ stack: workhorsePick, want: 1 })
        carriedWorkhorse += 1
      }
    }
    // If finished pickaxes are missing from chest, withdraw raw iron/copper ingots so field-crafting can make them
    const totalIronPicks = (carriedCounts.iron_pickaxe || 0) + (carriedCounts.diamond_pickaxe || 0) + (carriedCounts.netherite_pickaxe || 0) +
      desiredList.filter(d => /^(?:iron|diamond|netherite)_pickaxe$/.test(d.stack?.name || '')).reduce((s, d) => s + d.want, 0)
    if (totalIronPicks < 1 && (carriedCounts.iron_ingot || 0) < 6) {
      const needIron = 6 - (carriedCounts.iron_ingot || 0)
      let pulledIron = 0
      for (const st of contents) {
        if (pulledIron >= needIron) break
        if (st?.name !== 'iron_ingot') continue
        const take = Math.min(st.count || 1, needIron - pulledIron)
        if (take > 0) { desiredList.push({ stack: st, want: take }); pulledIron += take }
      }
    }
    if (!hasHighTierPick && (carriedCounts.copper_pickaxe || 0) === 0 && (carriedCounts.copper_ingot || 0) < 6) {
      const needCopper = 6 - (carriedCounts.copper_ingot || 0)
      let pulledCopper = 0
      for (const st of contents) {
        if (pulledCopper >= needCopper) break
        if (st?.name !== 'copper_ingot') continue
        const take = Math.min(st.count || 1, needCopper - pulledCopper)
        if (take > 0) { desiredList.push({ stack: st, want: take }); pulledCopper += take }
      }
      // If chest has raw_copper (and bot has furnace + fuel) instead of smelted copper_ingot, pull up to 9 raw_copper to field-smelt copper pickaxes
      const hasFurnaceAndFuel = ((carriedCounts.furnace || 0) > 0 || contents.some(s => s?.name === 'furnace')) &&
        ((carriedCounts.coal || 0) + (carriedCounts.charcoal || 0) > 0 || contents.some(s => s?.name === 'coal' || s?.name === 'charcoal'))
      if (pulledCopper === 0 && hasFurnaceAndFuel && (carriedCounts.raw_copper || 0) < 9) {
        const needRawCopper = 9 - (carriedCounts.raw_copper || 0)
        let pulledRaw = 0
        for (const st of contents) {
          if (pulledRaw >= needRawCopper) break
          if (st?.name !== 'raw_copper') continue
          const take = Math.min(st.count || 1, needRawCopper - pulledRaw)
          if (take > 0) { desiredList.push({ stack: st, want: take }); pulledRaw += take }
        }
      }
    }
  }
  const supplyQuotas = [
    { re: /^torch$/, max: mode === 'mining_kit' ? 64 : 32 },
    { re: /^(?:cooked_.*|bread|baked_potato|golden_carrot|apple)$/, max: 16 },
    { re: /^(?:coal|charcoal)$/, max: 16 },
    { re: /^(?!stripped_).*_log$/, max: 16 },
    { re: /_planks$/, max: 32 },
    { re: /^stick$/, max: 16 },
    { re: /^crafting_table$/, max: 1 },
    { re: /^furnace$/, max: 1 },
    { re: /^(?:dirt|cobblestone)$/, max: 64 }
  ]
  for (const sq of supplyQuotas) {
    let have = Object.entries(carriedCounts).filter(([k]) => sq.re.test(k)).reduce((s, [, v]) => s + v, 0)
    for (const stItem of contents) {
      if (have >= sq.max) break
      if (!stItem || !sq.re.test(stItem.name)) continue
      const take = Math.min(stItem.count, sq.max - have)
      if (take > 0) {
        desiredList.push({ stack: stItem, want: take })
        have += take
      }
    }
  }
  return desiredList
}

/**
 * Inspect, withdraw from, or deposit into a nearby/targeted chest, barrel, or container.
 */
async function containerAction (agent, { action = 'inspect', item = 'all', count, x, y, z, radius = 32, memory = null, signal } = {}) {
  const bot = agent.bot
  if (!bot?.entity) return { ok: false, error: 'Bot is not spawned.' }
  const mem = memory || agent?._memory || null

  let pos = null
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
  } else {
    const ids = CONTAINER_BLOCKS.map(n => bot.registry.blocksByName?.[n]?.id).filter(Boolean)
    if (ids.length && typeof bot.findBlocks === 'function') {
      pos = bot.findBlocks({ matching: ids, maxDistance: radius, count: 1 })[0] || null
    }
  }
  if (!pos) return { ok: false, error: `No chest or container found within ${radius} blocks.` }

  const here = bot.entity?.position
  const distXZ = here ? Math.hypot(pos.x - here.x, pos.z - here.z) : 0
  const distY = here ? Math.abs(pos.y - here.y) : 0
  if (distXZ > 16 || distY > 8) {
    await walkToPosition(agent, pos, {
      range: 3,
      goal: 'near',
      timeout: Math.max(45000, Math.min(180000, Math.round(Math.hypot(distXZ, distY) * 1000))),
      signal,
      allowDigFallback: false
    })
  } else {
    const containerMoves = createFarmMovements(bot)
    await navigate.goto(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), {
      signal,
      movements: containerMoves,
      timeout: 30000,
      attempts: 2,
      legs: false
    })
  }

  const block = bot.blockAt(pos)
  if (!block || !CONTAINER_BLOCKS.includes(block.name)) {
    return { ok: false, error: `No container found at (${pos.x}, ${pos.y}, ${pos.z}).` }
  }

  let win = null
  try {
    win = await bot.openContainer(block)
    const contents = win.containerItems() || []
    const act = String(action || 'inspect').toLowerCase()

    if (act === 'inspect') {
      return {
        ok: true,
        action: 'inspect',
        container: block.name,
        position: { x: pos.x, y: pos.y, z: pos.z },
        items: summarizeContainerItems(contents)
      }
    }

    if (act === 'withdraw') {
      const withdrew = {}
      const targetName = item && item !== 'all' ? String(item).toLowerCase().trim() : null

      if (targetName && ['food', 'rations', 'eat', 'meal', 'snacks'].includes(targetName)) {
        const withdrewFood = {}
        const readyRe = /^(?:cooked_.*|bread|baked_potato|golden_carrot|apple|sweet_berries|melon_slice|pumpkin_pie|mushroom_stew|rabbit_stew|beetroot_soup|golden_apple)$/
        const rawRe = /^(?:beef|porkchop|mutton|chicken|rabbit|cod|salmon|potato|kelp)$/
        let remainingFood = count ? Math.max(1, Number(count)) : 16
        let tookReady = 0
        for (const st of contents.filter(it => it && readyRe.test(it.name))) {
          if (signal?.aborted || remainingFood <= 0) break
          if (!canFitItem(bot, st.name, st.stackSize || 64)) continue
          const take = Math.min(st.count, remainingFood)
          const stName = st.name
          if (take <= 0) continue
          try {
            const beforeCnt = inventory.count(bot, stName)
            await win.withdraw(st.type, st.metadata ?? null, take, st.nbt)
            const afterCnt = inventory.count(bot, stName)
            const moved = computeTransferDelta(bot, beforeCnt, afterCnt, take, 'withdraw')
            if (moved > 0) {
              withdrewFood[stName] = (withdrewFood[stName] || 0) + moved
              remainingFood -= moved
              tookReady += moved
            }
          } catch {}
        }
        let tookRaw = 0
        for (const st of contents.filter(it => it && rawRe.test(it.name))) {
          if (signal?.aborted || remainingFood <= 0) break
          if (!canFitItem(bot, st.name, st.stackSize || 64)) continue
          const take = Math.min(st.count, remainingFood)
          const stName = st.name
          if (take <= 0) continue
          try {
            const beforeCnt = inventory.count(bot, stName)
            await win.withdraw(st.type, st.metadata ?? null, take, st.nbt)
            const afterCnt = inventory.count(bot, stName)
            const moved = computeTransferDelta(bot, beforeCnt, afterCnt, take, 'withdraw')
            if (moved > 0) {
              withdrewFood[stName] = (withdrewFood[stName] || 0) + moved
              remainingFood -= moved
              tookRaw += moved
            }
          } catch {}
        }
        if (tookRaw > 0 && inventory.count(bot, 'coal') + inventory.count(bot, 'charcoal') < 4) {
          for (const st of contents.filter(it => it && (it.name === 'coal' || it.name === 'charcoal'))) {
            if (signal?.aborted) break
            if (!canFitItem(bot, st.name, st.stackSize || 64)) continue
            const take = Math.min(st.count, 8)
            const stName = st.name
            if (take <= 0) continue
            try {
              const beforeCnt = inventory.count(bot, stName)
              await win.withdraw(st.type, st.metadata ?? null, take, st.nbt)
              const afterCnt = inventory.count(bot, stName)
              const moved = computeTransferDelta(bot, beforeCnt, afterCnt, take, 'withdraw')
              if (moved > 0) {
                withdrewFood[stName] = (withdrewFood[stName] || 0) + moved
                break
              }
            } catch {}
          }
        }
        return {
          ok: Object.keys(withdrewFood).length > 0,
          action: 'withdraw',
          mode: 'food',
          container: block.name,
          withdrew: withdrewFood,
          needsCooking: tookRaw > 0 && tookReady === 0,
          ...(Object.keys(withdrewFood).length === 0 ? { error: `No edible or cookable food found in ${block.name}.` } : {})
        }
      }

      if (targetName && ['essentials', 'essential', 'basic', 'basics', 'kit', 'gear', 'tools', 'supplies', 'mining_kit'].includes(targetName)) {
        const desiredList = buildMiningKitPlan(bot, contents, { mode: targetName === 'mining_kit' ? 'mining_kit' : 'essentials' })
        for (const { stack, want } of desiredList) {
          if (signal?.aborted) break
          if (!canFitItem(bot, stack.name, stack.stackSize || 64)) continue
          const take = Math.min(stack.count, want)
          if (take <= 0) continue
          const stackName = stack.name
          try {
            const beforeCnt = inventory.count(bot, stackName)
            await win.withdraw(stack.type, stack.metadata ?? null, take, stack.nbt)
            const afterCnt = inventory.count(bot, stackName)
            const moved = computeTransferDelta(bot, beforeCnt, afterCnt, take, 'withdraw')
            if (moved > 0) withdrew[stackName] = (withdrew[stackName] || 0) + moved
          } catch {}
        }
        await combat.equipForCombat(bot, { armor: true, shield: true }).catch(() => {})
        return {
          ok: Object.keys(withdrew).length > 0,
          action: 'withdraw',
          mode: 'essentials',
          container: block.name,
          withdrew,
          ...(Object.keys(withdrew).length === 0 ? { error: 'No needed tools or basic supplies found in container.' } : {})
        }
      }

      let remainingBudget = count ? Math.max(1, Number(count)) : Infinity
      const matches = contents.filter(it => it && (!targetName || it.name.toLowerCase() === targetName))
      if (!matches.length) {
        return {
          ok: false,
          error: targetName ? `No ${targetName} found in ${block.name}.` : `The ${block.name} is empty.`,
          items: summarizeContainerItems(contents)
        }
      }

      for (const stack of matches) {
        if (signal?.aborted || remainingBudget <= 0) break
        if (!canFitItem(bot, stack.name, stack.stackSize || 64)) continue
        const take = Math.min(stack.count, remainingBudget)
        const stackName = stack.name
        try {
          const beforeCnt = inventory.count(bot, stackName)
          await win.withdraw(stack.type, stack.metadata ?? null, take, stack.nbt)
          const afterCnt = inventory.count(bot, stackName)
          const moved = computeTransferDelta(bot, beforeCnt, afterCnt, take, 'withdraw')
          if (moved > 0) {
            withdrew[stackName] = (withdrew[stackName] || 0) + moved
            remainingBudget -= moved
          }
        } catch (err) {
          if (Object.keys(withdrew).length === 0) {
            return { ok: false, error: err.message }
          }
          break
        }
      }

      return {
        ok: Object.keys(withdrew).length > 0,
        action: 'withdraw',
        container: block.name,
        withdrew,
        remainingInContainer: summarizeContainerItems(win.containerItems())
      }
    }

    if (act === 'deposit') {
      const deposited = {}
      const targetName = item && item !== 'all' && item !== 'surplus' ? String(item).toLowerCase() : null
      const keepRegex = /(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots|shield|bow|arrow|torch|bread|apple|bed)$|^cooked_/
      const allCarried = bot.inventory.items().filter(Boolean)
      let depositPlan = []
      if (targetName === 'mined_valuables' || targetName === 'mined_ores' || targetName === 'ores_and_gems') {
        let coalReserve = 16
        for (const st of allCarried) {
          if (!MINED_VALUABLE_ITEMS.has(st.name)) continue
          let put = st.count || 0
          if (st.name === 'coal' && coalReserve > 0) {
            const keep = Math.min(put, coalReserve)
            coalReserve -= keep
            put -= keep
          }
          if (put > 0) depositPlan.push({ stack: st, maxPut: put })
        }
      } else if (targetName === 'mined_stone' || targetName === 'stones') {
        let stoneReserve = 32
        for (const st of allCarried) {
          if (!MINED_STONE_ITEMS.has(st.name)) continue
          let put = st.count || 0
          if (stoneReserve > 0 && (st.name === 'cobblestone' || st.name === 'cobbled_deepslate')) {
            const keep = Math.min(put, stoneReserve)
            stoneReserve -= keep
            put -= keep
          }
          if (put > 0) depositPlan.push({ stack: st, maxPut: put })
        }
      } else if (targetName) {
        let matches = allCarried.filter(it => it.name.toLowerCase() === targetName)
        if (!matches.length) {
          const cleanedTerm = targetName.replace(/[_-]+/g, ' ').replace(/\b(?:materials?|items?|stuff)\b/g, '').trim()
          const parsedRule = cleanedTerm ? parseSignLabel(cleanedTerm) : null
          if (parsedRule && (parsedRule.role === 'category' || parsedRule.role === 'group')) {
            matches = allCarried.filter(it => itemMatchesChestRule(it.name, parsedRule) && !keepRegex.test(it.name))
          }
        }
        depositPlan = matches.map(st => ({ stack: st, maxPut: st.count }))
      } else if (item === 'surplus') {
        const gearRank = (n) => {
          const m = String(n || '').match(/^([a-z]+)_/)
          const idx = m ? TOOL_TIER_ORDER.indexOf(m[1]) : -1
          return idx === -1 ? 99 : idx
        }
        const slots = bot.inventory?.slots || []
        const wornArmor = [5, 6, 7, 8].map(idx => slots[idx]).filter(Boolean)
        const offhandItem = slots[45] || null
        const keepBestGear = new Set()
        for (const suffix of ['pickaxe', 'sword', 'axe', 'shovel', 'hoe', 'helmet', 'chestplate', 'leggings', 'boots']) {
          const bestWornRank = wornArmor
            .filter(w => w?.name?.endsWith(`_${suffix}`))
            .reduce((m, w) => Math.min(m, gearRank(w.name)), Infinity)
          const best = allCarried
            .filter(it => it.name.endsWith(`_${suffix}`))
            .sort((a, b) => gearRank(a.name) - gearRank(b.name))[0]
          if (best && gearRank(best.name) < bestWornRank) keepBestGear.add(best)
        }
        const keepBudget = {
          log: 8,
          planks: 64,
          stick: 8,
          coal: 8,
          crafting_table: 1,
          furnace: 1,
          shield: offhandItem?.name === 'shield' ? 0 : 1,
          bow: 1,
          bed: 1
        }
        const alwaysKeepRe = /(?:^arrow$|^torch$|^soul_torch$|^copper_torch$|^cooked_|^bread$|^apple$|^baked_potato$|^golden_carrot$)/
        const isGear = (n) => /_(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots)$/.test(n)
        for (const st of allCarried) {
          const n = st.name
          if (isGear(n)) {
            if (!keepBestGear.has(st)) depositPlan.push({ stack: st, maxPut: 1 })
            continue
          }
          if (alwaysKeepRe.test(n)) continue
          let keepKey = null
          if (/_log$/.test(n) && !/^stripped_/.test(n)) keepKey = 'log'
          else if (/_planks$/.test(n)) keepKey = 'planks'
          else if (n === 'stick') keepKey = 'stick'
          else if (n === 'coal' || n === 'charcoal') keepKey = 'coal'
          else if (n === 'crafting_table') keepKey = 'crafting_table'
          else if (n === 'furnace') keepKey = 'furnace'
          else if (n === 'shield') keepKey = 'shield'
          else if (n === 'bow') keepKey = 'bow'
          else if (n === 'bed' || /_bed$/.test(n)) keepKey = 'bed'

          if (keepKey) {
            const keepN = Math.min(st.count, keepBudget[keepKey])
            keepBudget[keepKey] -= keepN
            const extra = st.count - keepN
            if (extra > 0) depositPlan.push({ stack: st, maxPut: extra })
          } else {
            depositPlan.push({ stack: st, maxPut: st.count })
          }
        }
      } else {
        depositPlan = allCarried.map(st => ({ stack: st, maxPut: st.count }))
      }
      if (!depositPlan.length) {
        return { ok: false, error: targetName ? `No ${targetName} carried to deposit.` : 'No items to deposit.' }
      }
      let remainingBudget = count ? Math.max(1, Number(count)) : Infinity
      for (const { stack, maxPut } of depositPlan) {
        if (signal?.aborted || remainingBudget <= 0) break
        const put = Math.min(stack.count, maxPut, remainingBudget)
        if (put <= 0) continue
        const stackName = stack.name
        try {
          const beforeCnt = inventory.count(bot, stackName)
          await win.deposit(stack.type, stack.metadata ?? null, put, stack.nbt)
          const afterCnt = inventory.count(bot, stackName)
          const moved = computeTransferDelta(bot, beforeCnt, afterCnt, put, 'deposit')
          if (moved > 0) {
            deposited[stackName] = (deposited[stackName] || 0) + moved
            remainingBudget -= moved
          }
        } catch (err) {
          if (/full|no space|destination full/i.test(err?.message || '')) break
          continue
        }
      }
      return {
        ok: Object.keys(deposited).length > 0,
        action: 'deposit',
        container: block.name,
        deposited
      }
    }

    return { ok: false, error: `Unsupported container action "${action}". Use inspect, withdraw, or deposit.` }
  } finally {
    if (win) {
      if (mem) {
        try {
          const curItems = win.containerItems?.() || []
          const capacity = Number.isFinite(win?.inventoryStart) ? win.inventoryStart : undefined
          const freeSlots = Array.isArray(win?.slots) && Number.isFinite(capacity)
            ? win.slots.slice(0, capacity).filter(s => !s).length
            : undefined
          recordOpenedChest(mem, bot, block, curItems, { capacity, freeSlots })
        } catch {}
      }
      await Promise.resolve(win.close?.()).catch(() => {})
      await sleep(80, signal)
    }
  }
}

/**
 * Equip best carried armor/shield and declutter excess junk/filler when backpack slots run low.
 */
async function tidyInventory (agent, { minFree = 6, signal } = {}) {
  const bot = agent?.bot
  if (signal?.aborted || !bot?.entity || bot.health <= 0 || bot.vehicle || agent?.safety?.busy) {
    return { ok: false, skipped: true }
  }
  const freeNow = () => (typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot))
  const before = freeNow()
  if (typeof bot.equip === 'function') {
    await combat.equipForCombat(bot, { armor: true, shield: true }).catch(() => {})
  }
  const afterEquip = freeNow()
  let tossed = {}
  if (afterEquip <= 3 && typeof bot.toss === 'function') {
    let cubbyMouth = null
    const aim = inventory.findDumpDirection?.(bot) || null
    if (aim && (aim.kind === 'stair_up' || aim.clear >= 3) && typeof bot.look === 'function') {
      await bot.look(aim.yaw, aim.pitch, true).catch(() => {})
    } else if (typeof bot.blockAt === 'function' && typeof bot.dig === 'function' && typeof bot.look === 'function' && !dig.nearStructure(bot) && dig.hasAnyPickaxe(bot)) {
      const feet = bot.entity.position.floored ? bot.entity.position.floored() : new Vec3(Math.floor(bot.entity.position.x), Math.floor(bot.entity.position.y), Math.floor(bot.entity.position.z))
      for (const [dx, dz] of [[0, -1], [0, 1], [1, 0], [-1, 0]]) {
        const p1 = feet.offset(dx, 1, dz)
        const p2 = feet.offset(dx * 2, 1, dz * 2)
        const p3 = feet.offset(dx * 3, 1, dz * 3)
        const b1 = bot.blockAt(p1)
        const b2 = bot.blockAt(p2)
        const b3 = bot.blockAt(p3)
        const safeCell = (p, b) => b && !world.isLiquid(b) && !navigate.isStructureBlock(b.name) && !world.PROTECTED.has(b.name) && world.safeToDig(bot, p) && !world.lavaAround(bot, p)
        if (safeCell(p1, b1) && safeCell(p2, b2) && (world.isSolid(b1) || world.isSolid(b2))) {
          if (world.isSolid(b1)) await dig.digBlock(bot, b1, signal).catch(() => {})
          const freshB2 = bot.blockAt(p2)
          if (freshB2 && world.isSolid(freshB2)) await dig.digBlock(bot, freshB2, signal).catch(() => {})
          if (safeCell(p3, b3)) {
            const freshB3 = bot.blockAt(p3)
            if (freshB3 && world.isSolid(freshB3)) await dig.digBlock(bot, freshB3, signal).catch(() => {})
          }
          await bot.look(Math.atan2(-dx, -dz), 0.05, true).catch(() => {})
          cubbyMouth = p1
          break
        }
      }
      if (!cubbyMouth && aim) {
        await bot.look(aim.yaw, aim.pitch, true).catch(() => {})
      }
    } else if (aim && typeof bot.look === 'function') {
      await bot.look(aim.yaw, aim.pitch, true).catch(() => {})
    }
    const keepList = [
      'oak_sapling', 'birch_sapling', 'spruce_sapling', 'jungle_sapling',
      'acacia_sapling', 'dark_oak_sapling', 'cherry_sapling', 'mangrove_sapling',
      'pale_oak_sapling', 'poplar_sapling'
    ]
    if (inventory.count(bot, 'iron_pickaxe') === 1 && !inventory.count(bot, 'diamond_pickaxe') && !inventory.count(bot, 'netherite_pickaxe')) {
      keepList.push('stone_pickaxe', 'copper_pickaxe')
    }
    tossed = await inventory.declutter(bot, {
      minFree,
      turnBehind: false,
      keep: keepList
    }).catch(() => ({}))
    if (cubbyMouth && Object.keys(tossed).length > 0 && typeof bot.placeBlock === 'function') {
      const plug = pickFillerItem(bot)
      const pr = plug ? findPlacementRef(bot, cubbyMouth) : null
      if (plug && pr) {
        await bot.equip(plug, 'hand').catch(() => {})
        await bot.placeBlock(pr.ref, pr.face).catch(() => {})
      }
    }
  }
  return { ok: true, before, after: freeNow(), tossed }
}

module.exports = {
  dropItems,
  summarizeContainerItems,
  canFitItem,
  computeTransferDelta,
  buildMiningKitPlan,
  containerAction,
  tidyInventory
}
