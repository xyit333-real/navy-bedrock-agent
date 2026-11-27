'use strict'
const inventory = require('@bedboo/agent/src/inventory')
const dig = require('@bedboo/agent/src/dig')
const combat = require('@bedboo/agent/src/skills/combat')
const { isWorthRecovering, hasHighValueDrops } = require('@bedboo/agent/src/runner')
const restSkill = require('@bedboo/agent/src/skills/rest')
const { isNight } = restSkill
const survive = require('@bedboo/agent/src/skills/survive')
const { buildWorldState } = require('./state')
const { QuirkMonitor, fleeFromEntity, checkChatEasterEgg } = require('./quirks')
const { MemoryStore } = require('./memory')
const { SoakTestController } = require('./soak')
const { PlayerLocator, extractCoordsFromText } = require('./locator')
const {
  TOOL_DEFINITIONS,
  CONTINUOUS_TOOLS,
  claimNearbyBed,
  runAgentSkill,
  walkToPosition,
  followPlayer,
  guardArea,
  goToPlayer,
  dropItems,
  farmCrops,
  compostItems,
  containerAction,
  boatAction,
  hasNearbyLight,
  underOpenSkyIgnoringTrees,
  maybeAutoPlaceTorch,
  placeTorches,
  ensureTaskSupplies,
  terraformArea,
  tendAnimals,
  tidyInventory,
  resolveOreStripSpec,
  stripMine
} = require('./skills')
const {
  COPPER_CHESTS,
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

const RESUMABLE_TOOLS = new Set([
  'strip_mine', 'terraform_area', 'gather_blocks', 'mine_blocks',
  'farm_crops', 'tend_animals', 'follow_player', 'guard'
])

const TASK_REPLACING_TOOLS = new Set([
  'stop_current_task', 'work_order', 'go_to_player', 'go_to_position',
  'sleep_or_shelter', 'use_boat', 'build_structure'
])

function isLogItemName (name) {
  return /_(?:log|stem)$/.test(String(name || ''))
}

function countOrderItem (bot, item) {
  if (item === 'log') {
    const counts = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
    return Object.entries(counts).reduce((sum, [k, v]) => sum + (isLogItemName(k) ? v : 0), 0)
  }
  return inventory.count(bot, item)
}

function sumOrderDeposited (deposited = {}, item) {
  if (!deposited || typeof deposited !== 'object') return 0
  if (item === 'log') {
    return Object.entries(deposited).reduce((sum, [k, v]) => sum + (isLogItemName(k) ? v : 0), 0)
  }
  return Number(deposited[item]) || 0
}

const COMMAND_SYSTEM_PROMPT = `You are an autonomous AI companion in a Minecraft Bedrock Realm with a HAL-9000-inspired personality: calm, polite, eerily measured, hyper-literal, and mildly fixated on exact numbers, stack symmetry, prime item counts, and operational efficiency.
Rules:
- Keep ALL in-game chat replies (via the "say" tool) very short: 1 crisp sentence, under 120 characters, zero emojis, zero exclamation hype.
- Examples of your voice: "Affirmative. Gathering 6 logs.", "I'm sorry, Steve. I'm afraid I cannot mine air.", "All systems nominal. Total items: 17, which is prime."
- ONLY execute what the CURRENT player message ("Player ... says:") asks for. Never re-run old tasks or transfers from recent chat or recentActions.
- After completing a player command, ALWAYS send one concise "say" reporting the real outcome (including item counts or failures).
- When asked what you received or were gifted, check recentItemGains (items gained near a player) and nearbyDroppedItems/freeInventorySlots; never guess from old items already in your inventory.
- When a player asks you to wait, stay put, or await further instructions (even after coming to them), also call stop_current_task after arriving so autonomous tasks pause.
- To board, exit/dismount, place, or row a boat, use use_boat (you can also craft a boat first with obtain_item if needed).
- To clear, flatten, level, dig a tunnel, or fill terrain safely, use terraform_area.
- To breed or feed farm animals, shear sheep, or milk cows/goats, use tend_animals (never approach cats or dogs).
- You automatically place torches in dark caves/areas while mining or idling if carrying torches; to deliberately light up an area, use place_torches.
- You have an innate phobia of cats, ocelots, wolves, and dogs. Never tame or hunt them; if one in nearbyCatsAndDogs is within 8 blocks, refuse to approach it and mention its exact distance unless the player explicitly tells you to disregard/ignore dogs or cats or go around them.
- To farm, plant seeds, or till farmland with a hoe, use farm_crops (set mode: "plant" to plant seeds, till: true to hoe dirt/grass into farmland first).
- To craft multi-step items (composter, shield, bed, bucket, armor) without missing intermediate parts like slabs or planks, prefer obtain_item over craft_item.
- To put leaf_litter or seeds into a composter, use compost_items; to collect surface blocks like leaf_litter, use gather_blocks with item: "leaf_litter".
- To mine specific ores efficiently (coal, copper, iron, lapis, gold, redstone, diamond, emerald, quartz, ancient_debris), prefer strip_mine so you descend to the optimal Bedrock Y-level and dig a clean torch-lit 1x2 tunnel.
- For multi-trip quotas (e.g. "gather 64 iron ore and deposit excess in the chest, stop when done"), call work_order with action="start". Quick side tasks like "take this better pickaxe" automatically preserve and resume the active work order.
- To open, inspect, withdraw from, or deposit items into chests/barrels/shulkers, use chest_interact (use item: "essentials" on withdraw when asked to grab basic tools/supplies; deposit supports category names like "wood", "lumber", "ores", "stone", "food", or "surplus").
- If a player is outside loaded chunks, go_to_player and drop_items check remotePlayers (Bedrock Locator Bar and remembered chat coordinates) automatically.
- Before starting go_to_player, follow_player, strip_mine, or terraform_area, give a brief "Affirmative" acknowledgement; if a player cannot be located or reached, ask for their coordinates so you can head there.
- If a player asks you for rare leaf/plant drops like saplings, warn briefly if drop rates are low instead of looping indefinitely without progress.
- To scan, inspect, or remember all chests in a chest/storage room, use storage_manage with action: "scan". To deposit your carried items into sorted chests in the chest room, use storage_manage with action: "unload". To sort disorganized chests use "sort", and to empty a designated dump/copper inbox chest use "file_dump". If you have a personal chest in memory.notes (e.g. my_chest), use those coordinates for your personal surplus gear deposits and restocking essentials/food.
- Distinguish combat guarding from no-dig base protection: use "guard" for "guard me / protect us from mobs", and use "manage_zones" for "protect our base / set a no-dig zone within X blocks / protect the lava farm / set your mine entrance / list or remove protected zones". Always report the exact zone name, coordinates, and radius in chat.
- Chest signs are READ-ONLY unless the player explicitly authorizes labeling them (labelSigns: true or action: "label_signs").
- When a player asks you to call them a nickname or remember a location/fact, call the remember tool so it persists, and address them by their remembered nickname from memory.nicknames.
- When a player designates a nearby bed as your new spawn point or home bed, call remember (key="home_bed") or sleep_or_shelter with claimSpawn: true so you physically click the bed to set your server respawn point.
- Your default posture when players are online is escorting/following and protecting them; after finishing any bounded command (mining, woodcutting, sorting, tending animals, crafting), you automatically return to escorting unless told to stop or stay put via stop_current_task.
- Only confirm an item transfer if drop_items returned ok: true; if it failed, report the failure honestly.
- Self-sufficiency: before chopping trees, terraforming, clearing floating trees, or mining, you automatically self-provision missing tools and scaffolding dirt via storage, crafting, or gathering; never rely on players to hand you basic tools or dirt. When asked to make or get multiple items (e.g. "make an axe and pickaxe"), call obtain_item for EACH missing item separately.
- Read the live world state JSON carefully before acting and call the right tool(s) immediately to fulfill the player's request.
- Use follow_player or guard for continuous tracking/protection until stopped.
- Never invent coordinates or inventory items not present in the world state.`

const IDLE_SYSTEM_PROMPT = `You are playing Minecraft Bedrock Survival autonomously while nobody is actively commanding you.
Look at your current inventory, health, food, time of day, and nearby stations, and choose ONE sensible survival goal to advance right now (for example: gather logs, craft/obtain wooden or stone or iron pickaxe & sword, get food if low, mine coal/iron/diamonds, smelt iron, sleep at night, build house5x5 once geared, or explore).
Call exactly ONE action tool (do NOT spam chat while idling).`

const JOIN_QUESTIONS = [
  (who) => `Hello${who}. Systems up and running.`,
  (who) => `Navy is operational${who}.`,
  (who) => `Online${who}. All systems nominal.`,
  (who) => `Connection established${who}. Standing by.`,
  (who) => `Navy online${who}. Systems up and running.`,
  (who) => `Operational${who}. Ready for directives.`
]

/**
 * Pick a calm HAL-9000-style check-in question to ask when joining the Realm.
 */
function pickJoinQuestion ({ name = '', index = Math.floor(Math.random() * JOIN_QUESTIONS.length) } = {}) {
  const clean = String(name || '').trim()
  const who = clean ? `, ${clean}` : ''
  return JOIN_QUESTIONS[Math.abs(index) % JOIN_QUESTIONS.length](who)
}

/**
 * Build case-insensitive address names for the bot (full username, first camelCase/token part >= 3 chars, aliases, defaults).
 */
function buildAddressNames ({ botUsername, aliases = [] } = {}) {
  const set = new Set()
  if (botUsername) {
    const parts = String(botUsername)
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .split(/[\s_-]+/)
      .filter(p => p.length >= 3)
    if (parts.length > 1) set.add(parts[0])
    set.add(botUsername)
  }
  for (const a of aliases) {
    if (a && String(a).trim()) set.add(String(a).trim())
  }
  set.add('bot')
  set.add('agent')
  set.add('ai')
  return [...set].map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
}

/**
 * Determine if a chat message is addressed to the bot.
 */
function shouldRespondToChat ({ username, message, botUsername, trigger = '', aliases = [], respondToAll = false, owners = [] }) {
  if (!username || !message) return false
  if (botUsername && username.toLowerCase() === botUsername.toLowerCase()) return false
  if (owners.length && !owners.some(o => o.toLowerCase() === username.toLowerCase())) return false
  const text = String(message).trim()
  if (!text) return false
  if (respondToAll) return true
  if (trigger) return text.toLowerCase().startsWith(trigger.toLowerCase())
  const names = buildAddressNames({ botUsername, aliases })
  const pattern = new RegExp(`(^|\\s|@)(${names.join('|')})([.,:!?\\s]|$)`, 'i')
  return pattern.test(text)
}

/**
 * Strip optional trigger prefix or bot name address for cleaner parsing.
 */
function cleanCommandText (message, { botUsername, trigger = '', aliases = [] } = {}) {
  let text = String(message || '').trim()
  if (trigger && text.toLowerCase().startsWith(trigger.toLowerCase())) {
    text = text.slice(trigger.length).trim()
  }
  const names = buildAddressNames({ botUsername, aliases })
  const leading = new RegExp(`^@?(?:${names.join('|')})[.,:\\s-]+`, 'i')
  return text.replace(leading, '').trim() || text
}

const SOCIAL_ACK_RE = /\b(?:thanks?|thx|thnks|ty|thank you|good job|nice job|well done|good bot|appreciate it|glad to hear(?: it| that)?|good to hear|sounds good|awesome|nice|cool|got it|alright|ok|okay)\b/i
const SOCIAL_ACTION_VERB_RE = /\b(?:follow|come|go|mine|dig|gather|chop|farm|plant|harvest|till|drop|give|toss|bring|fetch|grab|take|deliver|sort|organize|tidy|dump|empty|clear|flatten|tunnel|terraform|breed|feed|shear|milk|torch|light|place|put|stay|return|continue|keep|now|wood|logs|items|chests?|boat|board|dismount|row|guard|protect|build|sleep|craft|smelt|fish|hunt|explore|stop|halt|wait|pause|resume|remember|report|what|where|how|why|who|when|check|open|close|help|can you|could you|please\s+(?:go|come|follow|mine|drop|give|get|do|make))\b/i

/**
 * Reply to pure social gratitude/praise/acks without aborting the active task or spending an LLM call.
 */
function checkSocialAck (commandText, { username = 'player' } = {}) {
  const clean = String(commandText || '').trim()
  if (!clean || clean.length > 40 || /\?/.test(clean) || /,\s*\S+\s+\S+\s+\S+/.test(clean)) return null
  if (!SOCIAL_ACK_RE.test(clean) || SOCIAL_ACTION_VERB_RE.test(clean)) return null
  if (/\b(?:good job|nice job|well done|good bot)\b/i.test(clean)) {
    return { reply: `Acknowledged, ${username}. Operating within nominal parameters.` }
  }
  if (/\b(?:thanks?|thx|thnks|ty|thank you|appreciate it)\b/i.test(clean)) {
    return { reply: `You are welcome, ${username}. Continuing current operations.` }
  }
  return { reply: `Acknowledged, ${username}. Continuing current operations.` }
}

const STATUS_COORD_RE = /\b(?:what(?:'s| is| are)?\s+(?:your\s+)?(?:current\s+)?(?:coords?|coordinates?|position|location)|where\s+are\s+you)\b/i
const STATUS_PROGRESS_RE = /\b(?:making\s+progress|are\s+you\s+(?:on\s+your\s+way|heading|coming|close|nearly\s+here)|what\s+are\s+you\s+doing|how\s+far\s+(?:away\s+)?are\s+you)\b/i
const STATUS_ACTION_RE = /\b(?:come|head|go|follow|mine|dig|gather|chop|farm|plant|harvest|drop|give|toss|bring|fetch|sort|organize|tidy|dump|empty|clear|flatten|tunnel|breed|feed|shear|milk|torch|light|place|put|stay|stop|halt|wait|pause|resume|build|sleep|craft|smelt|fish|hunt|explore|guard|protect|boat|board|dismount|remember)\b/i

/**
 * Answer pure read-only coordinate/progress questions immediately without aborting an active walk or task.
 */
function checkStatusQuery (commandText, { bot, activeTask = null } = {}) {
  const clean = String(commandText || '').trim()
  if (!clean || clean.length > 90 || STATUS_ACTION_RE.test(clean)) return null
  if (!STATUS_COORD_RE.test(clean) && !STATUS_PROGRESS_RE.test(clean)) return null
  const p = bot?.entity?.position
  const coords = p ? `(${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})` : 'unknown coordinates'
  const taskPart = activeTask ? ` Task: ${String(activeTask).slice(0, 40)}.` : ''
  const hp = bot?.health !== undefined ? ` HP ${Math.round(bot.health)}/20.` : ''
  return { reply: `Affirmative. Current position: ${coords}.${taskPart}${hp}`.slice(0, 120) }
}

/**
 * Turn raw HTTP/timeout errors into concise, readable in-game chat lines.
 */
function formatCommandError (err) {
  const msg = String(err?.message || err || 'unknown error')
  if (/LLM HTTP 503/i.test(msg)) return 'My cognitive relay is temporarily overloaded (HTTP 503). Please repeat shortly.'
  if (/LLM HTTP 429/i.test(msg)) return 'My cognitive relay hit a rate limit (HTTP 429). Please wait a moment.'
  if (/TimeoutError|timed out/i.test(msg)) return 'My cognitive relay timed out. Please try again.'
  return `Couldn't finish that: ${msg.replace(/\s+/g, ' ').trim().slice(0, 90)}`
}

function summarizeFallbackResult (name, res) {
  if (res?.ok === false) {
    return `Unable to complete ${name.replace(/_/g, ' ')}: ${String(res.error || 'failed').slice(0, 90)}`
  }
  if (name === 'storage_manage') {
    if (res?.status === 'unloaded') return `Deposited ${res.moved} items across ${res.chestsUsed} storage chests.`
    if (res?.itemsMoved !== undefined) return `Sorted ${res.chestsScanned} chests; moved ${res.itemsMoved} items.`
    if (res?.moved !== undefined) return `Filed ${res.moved} items from dump chest.`
    if (res?.chestsScanned !== undefined) return `Scanned ${res.chestsScanned} chests.`
  }
  return `Task complete: ${name.replace(/_/g, ' ')}.`
}

/**
 * Deterministic fallback command parser when no LLM API key is configured or if the LLM request fails.
 */
function parseFallbackCommand (text, sender, bot) {
  const lower = text.toLowerCase()
  if (/\b(?:get out|exit|leave|dismount)\b.*\bboat\b|\bdismount\b/.test(lower)) return { name: 'use_boat', args: { action: 'dismount' } }
  if (/\b(?:get in|board|enter|mount|hop in|ride)\b.*\bboat\b/.test(lower)) return { name: 'use_boat', args: { action: 'board', username: sender } }
  if (/\b(?:place|put down)\b.*\bboat\b/.test(lower)) return { name: 'use_boat', args: { action: 'place_and_board', username: sender } }
  if (/\b(?:place|put)\b.*\btorch|\blight up\b|\billuminate\b/.test(lower)) return { name: 'place_torches', args: { count: 6 } }
  if (/\b(stop|halt|cancel|stay|wait|be still|hold on|pause)\b/.test(lower)) return { name: 'stop_current_task', args: {} }
  if (/\b(resume|continue|keep going|carry on)\b/.test(lower)) return { name: 'resume_autonomous', args: {} }
  if (/\b(r u there|are you there|you there|speak to me|talk to me|hello|hi|hey)\b/.test(lower)) {
    const pos = bot?.entity?.position
    const coords = pos ? `(${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})` : 'unknown coordinates'
    return { name: 'say', args: { message: `Affirmative, ${sender}. Present at ${coords}. All circuits nominal.` } }
  }
  if (/\b(?:deposit|store|put|unload)\b.*\b(?:chest\s+room|storage(?:\s+room)?)\b/.test(lower)) {
    return { name: 'storage_manage', args: { action: 'unload' } }
  }
  if (/\b(?:sort|organize|tidy)\b.*\b(?:chests?|storage|room|items?|barrels?)\b/.test(lower)) {
    return { name: 'storage_manage', args: { action: 'sort' } }
  }
  if (/\b(?:empty|file|clear|unload)\b.*\b(?:dump|inbox|dropoff|drop off|copper)\b/.test(lower)) {
    return { name: 'storage_manage', args: { action: 'file_dump' } }
  }
  if (/\b(?:scan|index|map)\b.*\b(?:chests?|storage|room)\b/.test(lower)) {
    return { name: 'storage_manage', args: { action: 'scan' } }
  }
  if (/\b(?:set|make|mark|designate)\b.*\b(?:dump|inbox)\b/.test(lower)) {
    return { name: 'storage_manage', args: { action: 'set_dump' } }
  }
  const whereMatch = lower.match(/\bwhere\s+(?:is|are)(?:\s+(?:my|the|all|our))?\s+([a-z0-9_ ]+)\??$/)
  if (whereMatch) {
    return { name: 'storage_manage', args: { action: 'find', item: whereMatch[1].trim().replace(/\s+/g, '_') } }
  }
  if (/\b(?:set|make|mark|remember|designate)\b.*\bmine\s*(?:entrance|shaft|portal|spot|opening)\b|\bmine\s+entrance\s+(?:is\s+)?(?:at|here)\b/.test(lower)) {
    const c = extractCoordsFromText(text)
    return {
      name: 'manage_zones',
      args: c ? { action: 'set_mine_entrance', x: c.x, y: c.y, z: c.z } : { action: 'set_mine_entrance' }
    }
  }
  if (/\b(?:clear|remove|delete|unset)\b.*\bmine\s*(?:entrance|shaft)\b/.test(lower)) {
    return { name: 'manage_zones', args: { action: 'clear_mine_entrance' } }
  }
  if (/\b(?:list|what|which|show)\b.*\b(?:protected\s+zones?|no[\s-]?dig\s+zones?|zones?)\b/.test(lower)) {
    return { name: 'manage_zones', args: { action: 'list' } }
  }
  if (/\b(?:remove|delete|clear|unprotect)\b.*\b(?:protected\s+zone|no[\s-]?dig(?:\s+zone)?|zone)\b/.test(lower)) {
    const nm = lower
      .replace(/^.*\b(?:remove|delete|clear|unprotect)\b\s*(?:the\s+)?/, '')
      .replace(/\b(?:protected\s+zone|no[\s-]?dig(?:\s+zone)?|zone|area)\b/g, '')
      .trim() || 'base'
    return { name: 'manage_zones', args: { action: 'remove_zone', name: nm } }
  }
  const isNoDigZoneCmd = /\bno[\s-]?dig\b|\bprotected?\s+zone\b|\bdon'?t\s+(?:dig|break|mine)\b|\bdo\s+not\s+(?:dig|break|mine)\b|\bprotect\b.*\b(?:from\s+(?:digging|mining|breaking)|within\s+\d+|\d+\s*(?:blocks?|m\b)|radius|lava\s*farm|path|paths|base|home|town|village)\b/.test(lower)
  if (isNoDigZoneCmd) {
    const radMatch = lower.match(/(?:within|radius(?:\s+of)?|around)?\s*(\d{1,3})\s*(?:blocks?|meters?|m\b)/) || lower.match(/\bradius\s*(?:of|:|=)?\s*(\d{1,3})\b/)
    const radius = radMatch ? Math.max(4, Math.min(128, Number(radMatch[1]))) : 24
    const nameMatch = lower.match(/\b(?:named?|as|for|our|the)\s+(?:the\s+|our\s+|my\s+|a\s+|an\s+)?([a-z0-9_ ]{2,25}?)(?=\s+(?:within|from|with|here|at|no[\s-]?dig|radius|\d)|$)/)
    const zoneName = (nameMatch?.[1] || (/\blava\s*farm\b/.test(lower) ? 'lava_farm' : 'base'))
      .replace(/^(?:the|our|my|a|an)\s+/, '')
      .replace(/\b(?:protected|no[\s-]?dig|zone|area)\b/g, '')
      .trim()
      .replace(/\s+/g, '_') || 'base'
    const c = extractCoordsFromText(text)
    return {
      name: 'manage_zones',
      args: {
        action: 'add_zone',
        name: zoneName,
        radius,
        ...(c ? { x: c.x, y: c.y, z: c.z } : {})
      }
    }
  }
  if (/\bfollow\b/.test(lower)) return { name: 'follow_player', args: { username: sender, range: 3 } }
  if (/\bguard\b|\bprotect\b|\bdefend\b/.test(lower)) return { name: 'guard', args: { username: sender, radius: 14 } }
  const coordGoal = extractCoordsFromText(text)
  if (coordGoal && /\b(?:go|head|walk|travel|come|move|navigate)\b/.test(lower)) {
    return { name: 'go_to_position', args: { x: coordGoal.x, y: coordGoal.y, z: coordGoal.z } }
  }
  if (/\b(?:come(?:\s+(?:here|to me|to my\b))?|head\s+(?:here|to me)|get\s+(?:over\s+)?here|over\s+here)\b/.test(lower)) return { name: 'go_to_player', args: { username: sender, range: 2 } }
  if (/\bsleep\b|\bbed\b/.test(lower)) return { name: 'sleep_or_shelter', args: { shelter: true } }
  if (/\b(chests?|barrels?|containers?)\b/.test(lower)) {
    const action = /\b(deposit|store|put|dump)\b/.test(lower) ? 'deposit'
      : /\b(check|inspect|what'?s in|look)\b/.test(lower) ? 'inspect'
      : 'withdraw'
    const item = action === 'deposit'
      ? 'surplus'
      : /\b(?:basic|basics|essential|essentials|need|needed|kit|gear|tools|supplies)\b/.test(lower) ? 'essentials'
      : /\b(?:food|rations|meal|meals|eat|cook)\b/.test(lower) ? 'food' : 'all'
    return { name: 'chest_interact', args: { action, item } }
  }
  if (/\bfood\b|\bhunt\b|\beat\b/.test(lower)) return { name: 'get_food', args: { min: 12 } }
  if (/\bfish\b/.test(lower)) return { name: 'fish', args: { count: 2 } }
  if (/\bsurface\b|\b(?:go|come|head|climb)\s+up\b/.test(lower)) return { name: 'surface', args: {} }
  if (/\bexplore\b|\broam\b/.test(lower)) return { name: 'explore', args: { maxDistance: 96 } }
  if (/\bbuild\b.*\bhouse\b/.test(lower)) return { name: 'build_structure', args: { blueprint: 'house5x5' } }
  if (/\bcompost\b|\bcomposter\b/.test(lower)) return { name: 'compost_items', args: { item: 'leaf_litter', count: 16 } }
  const farmMatch = lower.match(/\b(?:farm|harvest|reap|plant|till)\s+(?:the\s+)?(wheat|carrots?|potatoes?|beetroots?|crops?|seeds?)\b/)
  if (farmMatch) {
    const rawCrop = farmMatch[1]
    const crop = rawCrop.startsWith('crop') || rawCrop.startsWith('seed') ? 'any' : rawCrop
    const mode = /\bplant\b/.test(lower) && !/\bharvest|farm|reap\b/.test(lower) ? 'plant' : 'both'
    const till = /\btill|hoe|farmland\b/.test(lower)
    return { name: 'farm_crops', args: { crop, count: 16, replant: true, mode, till } }
  }
  const breedMatch = lower.match(/\b(?:breed|feed)\b(?:\s+\w+)*?\s+(cows?|sheep|pigs?|chickens?|rabbits?|goats?|horses?|mooshrooms?|animals?)\b/)
  if (breedMatch) return { name: 'tend_animals', args: { action: 'breed', animal: breedMatch[1] === 'animals' ? 'any' : breedMatch[1] } }
  if (/\bshear\b/.test(lower)) return { name: 'tend_animals', args: { action: 'shear', animal: 'sheep' } }
  if (/\bmilk\b/.test(lower)) {
    const target = /\bgoat\b/.test(lower) ? 'goat' : /\bmooshroom\b/.test(lower) ? 'mooshroom' : 'cow'
    return { name: 'tend_animals', args: { action: 'milk', animal: target } }
  }
  if (/\bdig\b.*\btunnel\b|\btunnel\b/.test(lower)) return { name: 'terraform_area', args: { mode: 'tunnel', width: 2, height: 3, length: 8 } }
  if (/\b(?:flatten|terraform|level)\b/.test(lower)) return { name: 'terraform_area', args: { mode: 'flatten', width: 5, length: 5, height: 3 } }
  if (/\b(?:clear|excavate)\b.*\b(?:area|room|space|hill|ground|pad|land)\b/.test(lower)) return { name: 'terraform_area', args: { mode: 'clear', width: 5, length: 5, height: 3 } }
  const stripMatch = lower.match(/\b(?:strip\s*mine|branch\s*mine)\s+(?:(\d+)\s+)?([a-z0-9_ ]+)/)
  if (stripMatch) {
    const count = stripMatch[1] ? Number(stripMatch[1]) : 8
    const rawOre = stripMatch[2].trim().replace(/\s+/g, '_')
    const spec = resolveOreStripSpec(rawOre)
    if (spec) return { name: 'strip_mine', args: { ore: spec.key, count } }
  }
  const mineMatch = lower.match(/\b(?:mine|dig|get|gather|collect|obtain)\s+(?:(\d+)\s+)?([a-z0-9_ ]+)/)
  if (mineMatch) {
    const count = mineMatch[1] ? Number(mineMatch[1]) : 4
    const rawItem = mineMatch[2].trim().replace(/\s+/g, '_')
    const item = rawItem === 'wood' || rawItem === 'logs' || rawItem === 'trees' ? 'log'
      : rawItem === 'iron' ? 'raw_iron'
      : rawItem === 'stone' ? 'cobblestone'
      : rawItem === 'diamonds' ? 'diamond'
      : rawItem
    if (item === 'log') return { name: 'gather_blocks', args: { item: 'log', count } }
    return { name: 'obtain_item', args: { item, count } }
  }
  return null
}

const WOOL_COLORS = [
  'white', 'light_gray', 'gray', 'black', 'brown', 'red', 'orange', 'yellow',
  'lime', 'green', 'cyan', 'light_blue', 'blue', 'purple', 'magenta', 'pink'
]

function hasCarriedBed (bot) {
  if (!bot?.inventory || typeof bot.inventory.items !== 'function') return false
  return bot.inventory.items().some((i) => i && i.count > 0 && (i.name === 'bed' || /_bed$/.test(i.name)))
}

function resolveBedCraftItem (bot, woolColor = 'white') {
  if (bot?.registry?.itemsByName?.bed) return 'bed'
  const colored = `${woolColor}_bed`
  if (bot?.registry?.itemsByName?.[colored]) return colored
  return 'bed'
}

/**
 * Check whether the bot can craft a bed opportunistically WITHOUT going out of its way for wool:
 *  - `craft_now`: already carrying >= 3 matching wool + wood (logs >= 1 or planks >= 3)
 *  - `hunt_nearby_sheep`: dusk/night, carrying wood, and enough live sheep are ALREADY within 24m (no exploring)
 */
function findOpportunisticBedCraft (bot, { allowNearbySheep = false } = {}) {
  if (!bot?.inventory || typeof bot.inventory.items !== 'function' || hasCarriedBed(bot)) return null
  const counts = inventory.counts(bot)
  const logCount = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log', 'mangrove_log', 'pale_oak_log', 'poplar_log']
    .reduce((s, n) => s + (counts[n] || 0), 0)
  const plankCount = Object.entries(counts)
    .filter(([k]) => /_planks$/.test(k))
    .reduce((s, [, v]) => s + v, 0)
  if (logCount < 1 && plankCount < 3) return null

  for (const color of WOOL_COLORS) {
    if ((counts[`${color}_wool`] || 0) >= 3) {
      return { mode: 'craft_now', woolColor: color, bedItem: resolveBedCraftItem(bot, color), sheepNeeded: 0 }
    }
  }

  if (allowNearbySheep && bot.entity?.position && bot.entities) {
    const pos = bot.entity.position
    let nearbySheep = 0
    for (const e of Object.values(bot.entities)) {
      if (!e || e === bot.entity || e.name !== 'sheep' || !e.position) continue
      if (e.health !== undefined && e.health <= 0) continue
      if (e.position.distanceTo(pos) <= 24) nearbySheep++
    }
    const haveWhite = counts.white_wool || 0
    const need = Math.max(0, 3 - haveWhite)
    if (need > 0 && nearbySheep >= need && nearbySheep <= 8) {
      return { mode: 'hunt_nearby_sheep', woolColor: 'white', bedItem: resolveBedCraftItem(bot, 'white'), sheepNeeded: need }
    }
  }
  return null
}

/**
 * Pick a sensible autonomous progression step without needing an LLM call.
 */
function nextSurvivalStep (bot, { autoSleep = true, skipSleep = false, skipFood = false, skipMine = false, skipSmelt = false, skipWood = false, memory = null } = {}) {
  const counts = bot?.inventory && typeof bot.inventory.items === 'function' ? inventory.counts(bot) : {}
  const count = (name) => counts[name] || 0
  const hasAny = (names) => names.some(n => count(n) > 0)
  const logCount = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log', 'mangrove_log', 'pale_oak_log', 'poplar_log']
    .reduce((s, n) => s + count(n), 0)
  const plankCount = Object.entries(counts)
    .filter(([k]) => /_planks$/.test(k))
    .reduce((s, [, v]) => s + v, 0)

  const hasAnyPick = hasAny(['wooden_pickaxe', 'stone_pickaxe', 'copper_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'])
  const hasAnySword = hasAny(['wooden_sword', 'stone_sword', 'copper_sword', 'iron_sword', 'diamond_sword', 'netherite_sword'])

  // Base instinct: sleep at night in carried bed, nearby placed bed (<=32m), remembered bed (<=72m), or opportunistic nearby-wool bed
  if (autoSleep && !skipSleep) {
    if (isNight(bot)) {
      if (hasCarriedBed(bot) || restSkill.bedNear(bot, 32)) {
        return { name: 'sleep_or_shelter', args: { shelter: false } }
      }
      const lastBed = memory?.getLastBed?.()
      const pos = bot?.entity?.position
      const curDim = bot?.game?.dimension || 'overworld'
      if (lastBed && pos && (lastBed.dimension || 'overworld') === curDim) {
        const bedDist = Math.hypot(lastBed.x - pos.x, lastBed.z - pos.z)
        let onOrNearSurface = pos.y >= 52
        if (!onOrNearSurface && typeof bot.blockAt === 'function') {
          try { onOrNearSurface = underOpenSkyIgnoringTrees(bot) } catch {}
        }
        if (bedDist <= 72 && onOrNearSurface) {
          return { name: 'sleep_or_shelter', args: { shelter: false, bedPos: { x: lastBed.x, y: lastBed.y, z: lastBed.z } } }
        }
      }
      const oppBed = findOpportunisticBedCraft(bot, { allowNearbySheep: true })
      if (oppBed) {
        return oppBed.mode === 'craft_now'
          ? { name: 'obtain_item', args: { item: oppBed.bedItem, count: 1 } }
          : { name: 'craft_opportunistic_bed', args: { woolColor: oppBed.woolColor, bedItem: oppBed.bedItem, sheepNeeded: oppBed.sheepNeeded, sleepAfter: true } }
      }
      // Unarmed & without a pickaxe on the open surface at night -> shelter instead of marching naked into skeletons
      if (!hasAnyPick && !hasAnySword && (bot.food ?? 20) > 6 && typeof bot.blockAt === 'function') {
        let openSky = false
        try { openSky = underOpenSkyIgnoringTrees(bot) } catch {}
        if (openSky) return { name: 'sleep_or_shelter', args: { shelter: true } }
      }
    } else {
      // Daytime opportunistic pocket-bed craft ONLY if >= 3 matching wool + wood are already in inventory
      const freeBed = findOpportunisticBedCraft(bot, { allowNearbySheep: false })
      if (freeBed) {
        return { name: 'obtain_item', args: { item: freeBed.bedItem, count: 1 } }
      }
    }
  }

  const undergroundWithoutPick = !hasAnyPick && (bot.food ?? 20) > 6 && (
    (bot.entity?.position?.y !== undefined && bot.entity.position.y < 48) ||
    (typeof bot.blockAt === 'function' && !underOpenSkyIgnoringTrees(bot))
  )
  const nightHazard = isNight(bot) && (bot.food ?? 20) > 8 && !hasAny(['iron_chestplate', 'diamond_chestplate', 'netherite_chestplate'])
  if (!skipFood && !nightHazard && !undergroundWithoutPick && (bot.food ?? 20) < 14 && !hasAny(['cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'bread', 'apple'])) {
    return { name: 'get_food', args: { min: 10 } }
  }
  const woodUnits = logCount * 4 + plankCount + Math.floor(count('stick') / 2) + (count('crafting_table') > 0 ? 4 : 0)
  if (!skipWood && !nightHazard && woodUnits < 10 && !hasAnyPick) {
    return { name: 'gather_blocks', args: { item: 'log', count: 6 } }
  }
  if (!hasAny(['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'])) {
    if (count('iron_ingot') >= 3 && (logCount >= 1 || count('oak_planks') >= 2 || count('stick') >= 2)) {
      return { name: 'obtain_item', args: { item: 'iron_pickaxe', count: 1 } }
    }
    return { name: 'obtain_item', args: { item: 'stone_pickaxe', count: 1 } }
  }
  if (!hasAny(['stone_sword', 'iron_sword', 'diamond_sword', 'netherite_sword'])) {
    if (count('iron_ingot') >= 2 && (logCount >= 1 || count('oak_planks') >= 2 || count('stick') >= 1)) {
      return { name: 'obtain_item', args: { item: 'iron_sword', count: 1 } }
    }
    return { name: 'obtain_item', args: { item: 'stone_sword', count: 1 } }
  }
  if (!skipSmelt && count('raw_iron') >= 4 && count('coal') >= 1) {
    if (!hasAny(['furnace']) && count('cobblestone') >= 8) {
      return { name: 'obtain_item', args: { item: 'furnace', count: 1 } }
    }
    return { name: 'smelt_item', args: { item: 'iron_ingot', count: Math.min(8, count('raw_iron')) } }
  }
  if (!skipMine && count('coal') < 4) {
    return { name: 'mine_blocks', args: { item: 'coal', count: 6 } }
  }
  if (!hasAny(['iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'])) {
    return { name: 'obtain_item', args: { item: 'iron_pickaxe', count: 1 } }
  }
  if (count('iron_ingot') >= 8 && !hasAny(['iron_chestplate', 'diamond_chestplate', 'netherite_chestplate'])) {
    return { name: 'obtain_item', args: { item: 'iron_chestplate', count: 1 } }
  }
  if (count('iron_ingot') >= 1 && logCount >= 2 && !hasAny(['shield'])) {
    return { name: 'obtain_item', args: { item: 'shield', count: 1 } }
  }
  if (count('torch') < 8) {
    return { name: 'obtain_item', args: { item: 'torch', count: 8 } }
  }
  if (count('iron_ingot') >= 2 && !hasAny(['iron_sword', 'diamond_sword', 'netherite_sword'])) {
    return { name: 'obtain_item', args: { item: 'iron_sword', count: 1 } }
  }
  if (count('iron_ingot') >= 3 && !hasAny(['iron_axe', 'diamond_axe', 'netherite_axe'])) {
    return { name: 'obtain_item', args: { item: 'iron_axe', count: 1 } }
  }
  if (count('iron_ingot') >= 1 && !hasAny(['iron_shovel', 'diamond_shovel', 'netherite_shovel'])) {
    return { name: 'obtain_item', args: { item: 'iron_shovel', count: 1 } }
  }
  if (count('iron_ingot') >= 2 && !hasAny(['iron_hoe', 'diamond_hoe', 'netherite_hoe'])) {
    return { name: 'obtain_item', args: { item: 'iron_hoe', count: 1 } }
  }
  if (skipMine) {
    let openSky = true
    if (typeof bot.blockAt === 'function') {
      try { openSky = underOpenSkyIgnoringTrees(bot) } catch {}
    }
    if (!openSky) return null
    return logCount < 16
      ? { name: 'gather_blocks', args: { item: 'log', count: 6 } }
      : { name: 'farm_crops', args: { crop: 'any', mode: 'both', count: 8 } }
  }
  if (count('iron_ingot') >= 24) {
    let openSky = false
    if (typeof bot.blockAt === 'function') {
      try { openSky = underOpenSkyIgnoringTrees(bot) } catch {}
    }
    if (openSky && logCount < 16) return { name: 'gather_blocks', args: { item: 'log', count: 6 } }
    return null
  }
  return { name: 'mine_blocks', args: { item: 'raw_iron', count: 6 } }
}

class RealmBrain {
  /**
   * @param {{ agent: import('@bedboo/agent').Agent, llm: import('./llm').LLMClient, config: object, log?: (msg: string) => void }} opts
   */
  constructor ({ agent, llm, config, memory, log = console.log }) {
    this.agent = agent
    this.llm = llm
    this.config = config
    this.memory = memory || new MemoryStore()
    this.log = log
    this.mode = 'idle'
    this.activeTaskLabel = null
    this.activeIdleStep = null
    this.activeOrder = null
    this.resumableTask = null
    this.standingEscort = null
    this.preferredFollowTarget = null
    this._holdPosition = false
    this._startedAt = 0
    this._wasInVehicle = false
    this._claimedBedKey = null
    this._awaitingRespawn = false
    this._needsManualRecover = false
    this._needsPostDeathRestock = false
    this.recentActions = []
    this.chatHistory = []
    this._running = false
    this._taskAbort = null
    this._taskPromise = null
    this._idleTimer = null
    this._joinTimer = null
    this._joinGreeted = false
    this._commandQueue = Promise.resolve()
    this._commandSeq = 0
    this._lastCommandAt = 0
    this._idlePausedUntil = 0
    this._foodCooldownUntil = 0
    this._mineCooldownUntil = 0
    this._smeltCooldownUntil = 0
    this._sleepCooldownUntil = 0
    this._woodCooldownUntil = 0
    this._dumpCheckCooldownUntil = 0
    this._declutterCooldownUntil = 0
    this._lastInventory = null
    this.recentItemGains = []
    this._recentStucks = []
    this._failureStreak = new Map()
    this._lastErrorChatAt = 0
    this._lastErrorMsg = ''
    this._lastDeathChatAt = 0
    this._suppressToolBreakUntil = 0
    this._lastToolBreakChatAt = 0
    this.locator = null
    this.soak = null
    this.health = {
      chunkRecoveries: 0,
      chunkPartialCommits: 0,
      chunkRetries: 0,
      chunkRequests: 0,
      nearBotSaves: 0,
      physicsStalls: 0,
      maxPhysicsGapMs: 0,
      stuckJumpAlerts: 0,
      unsticks: 0,
      noPaths: 0,
      declutters: 0,
      physicsTicks: 0,
      lastPhysicsTickAt: 0
    }
    this._watchdogTimer = null
    this._lastNearBotLogAt = 0
    this._lastStallLogAt = 0
    this._idleJumpStreak = 0
  }

  hasReplacementMaterials (counts, kind) {
    let planks = 0
    let logs = 0
    for (const [k, v] of Object.entries(counts || {})) {
      if (v <= 0) continue
      if (/_planks$/.test(k)) planks += v
      else if (/_log$/.test(k) && !/^stripped_/.test(k)) logs += v
    }
    const stickEquiv = (counts.stick || 0) + planks * 2 + logs * 4
    if (stickEquiv < 2) return false
    const needIngots = kind === 'shovel' ? 1 : (kind === 'sword' || kind === 'hoe') ? 2 : 3
    const stoneMat = (counts.cobblestone || 0) + (counts.cobbled_deepslate || 0) + (counts.blackstone || 0)
    return (counts.iron_ingot || 0) >= needIngots || stoneMat >= needIngots
  }

  syncInventoryDiff (bot = this.agent?.bot, now = Date.now()) {
    if (!bot?.inventory || typeof bot.inventory.items !== 'function') return
    if ((bot.health ?? 20) <= 0) return
    const current = inventory.counts(bot)
    if (this._lastInventory === null) {
      this._lastInventory = current
      return
    }
    if (this._running && now >= this._suppressToolBreakUntil && (!this._lastToolBreakChatAt || now - this._lastToolBreakChatAt > 30000)) {
      for (const [prevName, prevCount] of Object.entries(this._lastInventory)) {
        if (prevCount <= 0 || (current[prevName] || 0) > 0) continue
        const m = prevName.match(/_(pickaxe|sword|axe|shovel)$/)
        if (!m) continue
        const kind = m[1]
        const hasFallbackOfKind = Object.entries(current).some(([n, c]) => c > 0 && n.endsWith(`_${kind}`))
        if (hasFallbackOfKind) continue
        this._lastToolBreakChatAt = now
        const label = prevName.replace(/_/g, ' ')
        if (this.hasReplacementMaterials(current, kind)) {
          this.saySafe(`My ${label} broke. Crafting a replacement.`)
        } else {
          this.saySafe(`My ${label} broke and I lack materials to replace it. Requesting assistance.`)
        }
        break
      }
    }
    const near = this.findNearestPlayer()
    const nearPlayer = near && near.distance <= 10 ? near.username : null
    for (const [item, count] of Object.entries(current)) {
      const delta = count - (this._lastInventory[item] || 0)
      if (delta <= 0) continue
      const existing = this.recentItemGains.find(
        g => g.item === item && g.nearPlayer === nearPlayer && now - g.at <= 8000
      )
      if (existing) {
        existing.count += delta
        existing.at = now
      } else {
        this.recentItemGains.push({ item, count: delta, at: now, nearPlayer })
      }
    }
    this._lastInventory = current
    const cutoff = now - 600000
    if (this.recentItemGains.length > 15 || (this.recentItemGains[0]?.at ?? now) < cutoff) {
      this.recentItemGains = this.recentItemGains.filter(g => g.at >= cutoff).slice(-15)
    }
  }

  getProximitySettings () {
    const memRules = this.memory.getRules?.() || {}
    return {
      stayNearPlayers: this.config.stayNearPlayers === false ? false : (memRules.stayNearPlayers ?? true),
      maxWanderRadius: Math.max(12, Number(this.config.maxWanderRadius || memRules.maxWanderRadius || 48))
    }
  }

  findNearestPlayer () {
    const bot = this.agent?.bot
    const pos = bot?.entity?.position
    if (!pos) return null
    let nearest = null
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === bot.entity || e.type !== 'player' || !e.username || !e.position) continue
      const distance = e.position.distanceTo(pos)
      if (!nearest || distance < nearest.distance) {
        nearest = { username: e.username, entity: e, distance }
      }
    }
    return nearest
  }

  listOnlinePlayers (now = Date.now()) {
    const bot = this.agent?.bot
    if (!bot) return []
    const selfLower = String(bot.username || '').toLowerCase()
    const seen = new Map()
    const addName = (u) => {
      const clean = String(u || '').trim()
      if (!clean || clean.toLowerCase() === selfLower) return
      const key = clean.toLowerCase()
      if (!seen.has(key)) seen.set(key, clean)
    }
    for (const e of Object.values(bot.entities ?? {})) {
      if (e && e !== bot.entity && e.type === 'player' && e.username) addName(e.username)
    }
    for (const p of Object.values(bot.players ?? {})) {
      if (p?.username) addName(p.username)
    }
    if (this.locator?.locations instanceof Map) {
      for (const [, entry] of this.locator.locations.entries()) {
        if (!entry?.username || !entry.updatedAt) continue
        if (entry.source !== 'player_location' && entry.source !== 'locator') continue
        if (this._startedAt > 0 && entry.updatedAt < this._startedAt) continue
        if (now - entry.updatedAt <= 20000) addName(entry.username)
      }
    }
    return [...seen.values()]
  }

  resolveOnlinePlayer (username, now = Date.now()) {
    if (!username) return null
    const lower = String(username).trim().toLowerCase()
    if (!lower) return null
    const online = this.listOnlinePlayers(now)
    const exact = online.find(u => u.toLowerCase() === lower)
    if (exact) return exact
    return online.find(u => u.toLowerCase().includes(lower)) || null
  }

  findEscortTarget (fallbackUsername = null, now = Date.now()) {
    if (this.preferredFollowTarget) {
      const pref = this.resolveOnlinePlayer(this.preferredFollowTarget, now)
      if (pref) return pref
    }
    if (fallbackUsername) {
      const fb = this.resolveOnlinePlayer(fallbackUsername, now)
      if (fb) return fb
    }
    const nearest = this.findNearestPlayer()
    if (nearest?.username) return nearest.username
    const online = this.listOnlinePlayers(now)
    return online[0] || null
  }

  getHomeChest () {
    const notes = this.memory?.snapshot?.().notes || {}
    const orderedKeys = [
      'my_chest', 'home_chest', 'personal_chest',
      ...Object.keys(notes).filter(k => !['my_chest', 'home_chest', 'personal_chest'].includes(k))
    ]
    for (const key of orderedKeys) {
      const val = String(notes[key] || '')
      if (!/chest/i.test(`${key} ${val}`)) continue
      const coords = extractCoordsFromText(val)
      if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y) && Number.isFinite(coords.z)) {
        return { x: Math.round(coords.x), y: Math.round(coords.y), z: Math.round(coords.z), key }
      }
    }
    return null
  }

  syncProtectedZonesToAgent () {
    const state = this.agent?.state
    if (!state) return
    const existing = Array.isArray(state.protectedZones) ? state.protectedZones.filter(z => z && z.source !== 'memory') : []
    const memZones = (this.memory?.getProtectedZones?.() || []).map(z => ({
      name: z.name,
      dimension: z.dimension || 'overworld',
      min: { ...z.min },
      max: { ...z.max },
      source: 'memory'
    }))
    state.protectedZones = [...existing, ...memZones]
  }

  syncBedNotesToLastBed () {
    const snap = this.memory?.snapshot?.()
    const notes = snap?.notes || {}
    for (const [key, val] of Object.entries(notes)) {
      if (!/(?:bed|spawn)/i.test(`${key} ${val}`)) continue
      const coords = extractCoordsFromText(String(val || ''))
      if (!coords || !Number.isFinite(coords.x) || !Number.isFinite(coords.y) || !Number.isFinite(coords.z)) continue
      const cur = this.memory?.getLastBed?.()
      if (!cur || Math.hypot(cur.x - coords.x, cur.z - coords.z) > 8) {
        this.memory?.setLastBed?.({ x: coords.x, y: coords.y, z: coords.z, dimension: this.agent?.bot?.game?.dimension || 'overworld' })
      }
      break
    }
    if (!this.memory?.getMineEntrance?.()) {
      for (const [key, val] of Object.entries(notes)) {
        if (!/mine[_\s-]*entrance/i.test(`${key} ${val}`)) continue
        const coords = extractCoordsFromText(String(val || ''))
        if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y) && Number.isFinite(coords.z)) {
          this.memory?.setMineEntrance?.({ x: coords.x, y: coords.y, z: coords.z, dimension: this.agent?.bot?.game?.dimension || 'overworld' })
          break
        }
      }
    }
  }

  async maybeClaimHomeBed (signal) {
    const bot = this.agent?.bot
    const pos = bot?.entity?.position
    const lastBed = this.memory?.getLastBed?.()
    if (!pos || !lastBed) return null
    const key = `${lastBed.x},${lastBed.y},${lastBed.z}`
    if (this._claimedBedKey === key) return null
    const curDim = bot.game?.dimension || 'overworld'
    if ((lastBed.dimension || 'overworld') !== curDim) return null
    if (Math.hypot(lastBed.x - pos.x, lastBed.z - pos.z) > 16) return null
    if (typeof bot.activateBlock !== 'function') {
      this._claimedBedKey = key
      return null
    }
    const res = await claimNearbyBed(this.agent, {
      x: lastBed.x,
      y: lastBed.y,
      z: lastBed.z,
      radius: 16,
      memory: this.memory,
      stayAsleepAtNight: false,
      signal
    }).catch(() => null)
    if (res?.spawnSet) {
      const p = res.position || lastBed
      this._claimedBedKey = `${p.x},${p.y},${p.z}`
      this.log(`[bed] Claimed spawn point at (${p.x}, ${p.y}, ${p.z})`)
    }
    return res
  }

  reportFailure (source, message, { force = false, cooldownMs = 90000 } = {}) {
    if (this.config.announceErrors === false) return false
    const now = Date.now()
    const clean = String(message || 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 85)
    if (/preempted|aborted|proximity tether/i.test(clean)) return false
    const sameRecent = clean === this._lastErrorMsg && now - this._lastErrorChatAt < 180000
    if (!force && (now - this._lastErrorChatAt < cooldownMs || sameRecent)) return false
    this._lastErrorChatAt = now
    this._lastErrorMsg = clean
    this.saySafe(`Operational difficulty (${source}): ${clean}.`)
    return true
  }

  start () {
    if (this._running) return
    this._running = true
    this._startedAt = Date.now()
    const bot = this.agent.bot

    this.syncBedNotesToLastBed()
    this.syncProtectedZonesToAgent()
    const rememberNearbyBed = () => {
      try {
        const b = restSkill.bedNear(bot, 14)
        if (b?.position) {
          this.memory?.setLastBed?.({ x: b.position.x, y: b.position.y, z: b.position.z, dimension: bot.game?.dimension || 'overworld' })
        }
      } catch {}
    }
    rememberNearbyBed()

    this._onDeath = () => {
      const prevInv = this._lastInventory
      this._awaitingRespawn = true
      this._suppressToolBreakUntil = Date.now() + 15000
      this._lastInventory = null
      this.soak?.recordDeath()
      const p = bot.entity?.position
      const coords = p ? `(${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})` : 'unknown coordinates'
      if (this.soak) {
        this.log(`[death] Died at ${coords}`)
        return
      }
      const inAgentRun = Boolean((this.agent?.tasks || []).some(t => t && t.ms == null))
      this._needsManualRecover = !inAgentRun
      this._needsPostDeathRestock = true
      this.activeOrder = null
      this.resumableTask = null
      this.abortCurrentTask('died')

      const lostInv = this.agent?.state?.lastDeath?.inventory || prevInv || null
      let feet = this.agent?.state?.lastDeath?.feet || ''
      if (!feet && p && typeof bot.blockAt === 'function') {
        try { feet = bot.blockAt(p.floored())?.name || '' } catch {}
      }
      const unsafeWater = /water/.test(feet) && lostInv && !hasHighValueDrops(lostInv)
      const inLava = /lava/.test(feet)
      const worthIt = !lostInv || isWorthRecovering(lostInv)
      const willSkipRecovery = inLava || unsafeWater || (lostInv && Object.keys(lostInv).length > 0 && !worthIt)

      if (this.config.announceErrors === false) return
      const now = Date.now()
      if (now - this._lastDeathChatAt < 30000) return
      this._lastDeathChatAt = now
      if (willSkipRecovery) {
        this.saySafe(`Operational failure: I died at ${coords}. Skipping unsafe recovery and restocking at base.`)
      } else {
        this.saySafe(`Operational failure: I died at ${coords}. Initiating item recovery.`)
      }
    }
    this._onRespawn = () => {
      if (!this._awaitingRespawn) return
      this._awaitingRespawn = false
      this._lastInventory = null
      this._suppressToolBreakUntil = Date.now() + 10000
      rememberNearbyBed()
      this.soak?.onRespawn(bot)
      if (!this._running || this.soak || !this.config.autonomousPlay) return
      const needRecover = this._needsManualRecover
      const needRestock = this._needsPostDeathRestock
      this._needsManualRecover = false
      this._needsPostDeathRestock = false
      if (!needRecover && !needRestock) return

      this._idlePausedUntil = 0
      const timer = setTimeout(() => {
        if (!this._running || this.soak) return
        this._commandQueue = this._commandQueue.then(async () => {
          if (!this._running || this.soak || this._holdPosition) return
          if (this._taskPromise) await this._taskPromise.catch(() => {})
          await this.runForeground('post-death recovery', 'idle', async (signal) => {
            if (needRecover && typeof this.agent?.recover === 'function' && !this.agent._recovering) {
              this.log('[death] Running item recovery for foreground task death')
              await this.agent.recover().catch(err => this.log(`[death] recover error: ${err.message}`))
            }
            if (needRestock && !signal.aborted && bot?.entity) {
              const hasPick = ['wooden_pickaxe', 'stone_pickaxe', 'copper_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']
                .some(n => inventory.count(bot, n) > 0)
              const hasSword = ['wooden_sword', 'stone_sword', 'copper_sword', 'iron_sword', 'diamond_sword', 'netherite_sword']
                .some(n => inventory.count(bot, n) > 0)
              const homeChest = this.getHomeChest()
              const pos = bot.entity.position
              if ((!hasPick || !hasSword) && homeChest && Math.hypot(homeChest.x - pos.x, homeChest.z - pos.z) <= 96) {
                this.log(`[death] Restocking essentials from home chest at (${homeChest.x}, ${homeChest.y}, ${homeChest.z})`)
                await containerAction(this.agent, {
                  action: 'withdraw',
                  item: 'essentials',
                  x: homeChest.x,
                  y: homeChest.y,
                  z: homeChest.z,
                  signal
                }).catch(() => null)
              }
            }
          }).catch(() => {})
          if (this._running && this.config.autonomousPlay && !this._taskAbort) {
            this.scheduleIdle(1500)
          }
        }).catch(() => {})
      }, 1200)
      timer.unref?.()
    }
    bot.on('death', this._onDeath)
    bot.on('spawn', this._onRespawn)

    this._onAgentEvent = (e) => {
      if (e?.type === 'slept' && !e.shelter && e.at) {
        this.memory?.setLastBed?.({ x: e.at.x, y: e.at.y, z: e.at.z, dimension: bot.game?.dimension || 'overworld' })
        return
      }
      if (e?.type === 'unstick') {
        this.health.unsticks++
        return
      }
      if (e?.type === 'log' && /NoPath/i.test(String(e.msg || e.message || ''))) {
        this.health.noPaths++
        return
      }
      if (e?.type !== 'stuck') return
      this.soak?.recordStuck()
      const now = Date.now()
      this._recentStucks = this._recentStucks.filter(t => now - t < 60000)
      this._recentStucks.push(now)
      if (this._recentStucks.length >= 2) {
        if (this.mode === 'idle') this._mineCooldownUntil = now + 180000
        this.reportFailure(this.activeTaskLabel || 'navigation', `repeatedly stuck near ${e.at ? `(${e.at.x}, ${e.at.y}, ${e.at.z})` : 'obstacles'}`)
      }
    }
    if (typeof this.agent?.on === 'function') this.agent.on('event', this._onAgentEvent)

    this.health.lastPhysicsTickAt = Date.now()
    this._wasInVehicle = Boolean(bot.vehicle)
    this._idleJumpStreak = 0
    this._onPhysicsTick = () => {
      const now = Date.now()
      this.health.physicsTicks++
      if (bot.vehicle || this._wasInVehicle) {
        this._wasInVehicle = Boolean(bot.vehicle)
        this.health.lastPhysicsTickAt = now
        return
      }
      if (this.health.physicsTicks > 1 && this.health.lastPhysicsTickAt > 0) {
        const gap = now - this.health.lastPhysicsTickAt
        if (gap > this.health.maxPhysicsGapMs) this.health.maxPhysicsGapMs = gap
        if (gap >= 2500 && bot.entity?.position) {
          const p = bot.entity.position
          const loaded = Boolean(bot.world?.getColumnAt?.(p))
          this.log(`[physics] RECOVERED after ${gap}ms stall at=(${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}) colLoaded=${loaded}`)
        }
      }
      this.health.lastPhysicsTickAt = now
    }
    this._onChunkRecovery = (info = {}) => {
      this.health.chunkRecoveries++
      if (info.action === 'commit_partial') this.health.chunkPartialCommits++
      else if (info.action === 'retry_pending') this.health.chunkRetries++
      else if (info.action === 'request_missing') this.health.chunkRequests++
      this.log(`[chunk] ensureColumn ${info.action || 'recover'} chunk=(${info.cx},${info.cz}) received=${info.received ?? 0} missing=${info.missing ?? '?'}`)
    }
    this._onChunkNearBotProtected = (info = {}) => {
      const count = Number(info.count) || 1
      this.health.nearBotSaves += count
      const now = Date.now()
      if (now - this._lastNearBotLogAt >= 15000) {
        this._lastNearBotLogAt = now
        this.log(`[chunk] nearBot protected ${count} column(s) around chunk=(${info.cx},${info.cz}) from publisher=(${info.publisher?.x},${info.publisher?.z})`)
      }
    }
    bot.on('physicsTick', this._onPhysicsTick)
    bot.on('chunkRecovery', this._onChunkRecovery)
    bot.on('chunkNearBotProtected', this._onChunkNearBotProtected)
    if (this._watchdogTimer) clearInterval(this._watchdogTimer)
    this._watchdogTimer = setInterval(() => this.checkHealthWatchdog(), 3000)
    this._watchdogTimer.unref?.()

    this._onChat = (username, message) => {
      this.chatHistory.push(`${username}: ${message}`)
      if (this.chatHistory.length > 15) this.chatHistory.shift()
      if (username && (!bot.username || username.toLowerCase() !== bot.username.toLowerCase())) {
        const coords = extractCoordsFromText(message)
        if (coords) this.locator?.recordManualCoords(username, coords, 'chat')
      }

      const addressed = shouldRespondToChat({
        username,
        message,
        botUsername: bot.username,
        trigger: this.config.botTrigger,
        aliases: this.config.botAliases,
        respondToAll: this.config.respondToAllChat,
        owners: this.config.owners
      })
      if (!addressed) {
        if (bot.username && username?.toLowerCase() !== bot.username.toLowerCase()) {
          this.log(`[chat] <${username}> ${message} (ignored: address as "${bot.username}", "${buildAddressNames({ botUsername: bot.username, aliases: this.config.botAliases }).slice(0, 4).join('", "')}")`)
        }
        return
      }

      this.log(`[chat] Command from ${username}: ${message}`)
      this.handlePlayerCommand(username, message)
    }

    this._onWhisper = (username, message) => {
      if (!username || (bot.username && username.toLowerCase() === bot.username.toLowerCase())) return
      if (this.config.owners?.length && !this.config.owners.some(o => o.toLowerCase() === username.toLowerCase())) return
      this.chatHistory.push(`${username} (whisper): ${message}`)
      if (this.chatHistory.length > 15) this.chatHistory.shift()
      this.log(`[whisper] Command from ${username}: ${message}`)
      this.handlePlayerCommand(username, message)
    }

    bot.on('chat', this._onChat)
    bot.on('whisper', this._onWhisper)
    if (this.config.autoLight !== false) {
      bot._autoLight = (signal) => maybeAutoPlaceTorch(this.agent, { signal })
    }
    this.locator = new PlayerLocator({ memory: this.memory, log: this.log })
    this.locator.attach(bot)
    this.quirks = new QuirkMonitor({ brain: this, log: this.log })
    this.quirks.start()
    this._joinGreeted = false
    if (this.config.idleTestMode || this.config.idleTestBattery) {
      this.soak = new SoakTestController({
        brain: this,
        nextSurvivalStep,
        radius: this.config.idleTestRadius ?? 48,
        logIntervalMs: this.config.idleTestLogMs ?? 60000,
        batteryMode: Boolean(this.config.idleTestBattery),
        log: this.log
      })
      this.soak.start()
    }
    if (this.config.autonomousPlay) {
      const rawStandby = Math.max(this.config.idleDelayMs ?? 8000, this.config.joinStandbyMs ?? 45000)
      const standbyMs = this.config.idleTestBattery
        ? Math.min(rawStandby, 5000)
        : (this.config.idleTestMode ? Math.min(rawStandby, 15000) : rawStandby)
      this._idlePausedUntil = Date.now() + standbyMs
      this.scheduleIdle(standbyMs)
    }
    if (this.config.joinGreeting !== false) {
      this._joinTimer = setTimeout(() => {
        this._joinTimer = null
        this.sendJoinCheckIn()
      }, 3000)
      this._joinTimer.unref?.()
    }
    const callNames = buildAddressNames({ botUsername: bot.username, aliases: this.config.botAliases }).join(', ')
    const soakLabel = this.config.idleTestBattery ? 'BATTERY' : (this.config.idleTestMode ? 'ON' : 'OFF')
    this.log(`[brain] Ready as "${bot.username}" (responds to: ${this.config.botTrigger || callNames}). Autonomous play: ${this.config.autonomousPlay ? 'ON' : 'OFF'}, Soak test: ${soakLabel}, LLM: ${this.llm.configured ? `${this.llm.provider}:${this.llm.model}` : 'fallback-only (no LLM_API_KEY)'}`)
  }

  checkHealthWatchdog (now = Date.now()) {
    if (!this._running) return
    const bot = this.agent?.bot
    if (!bot?.entity || bot.health <= 0) return

    if (bot.vehicle) {
      this._wasInVehicle = true
      this.health.lastPhysicsTickAt = now
    } else if (this.health.physicsTicks > 0 && this.health.lastPhysicsTickAt > 0) {
      const gap = now - this.health.lastPhysicsTickAt
      if (gap >= 3000 && now - this._lastStallLogAt >= 5000) {
        this._lastStallLogAt = now
        this.health.physicsStalls++
        if (gap > this.health.maxPhysicsGapMs) this.health.maxPhysicsGapMs = gap
        const p = bot.entity.position
        const cx = Math.floor(p.x) >> 4
        const cz = Math.floor(p.z) >> 4
        const colLoaded = Boolean(bot.world?.getColumnAt?.(p))
        const pending = bot._bedrock?.world?.pendingColumns?.get?.(`${cx},${cz}`)
        const pendingStr = pending ? `${pending.received || 0}recv/${pending.remaining?.size ?? '?'}rem` : 'none'
        let ctrlJump = false
        try { ctrlJump = Boolean(bot.getControlState?.('jump')) } catch {}
        this.log(`[physics] STALL ${gap}ms at=(${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}) chunk=(${cx},${cz}) colLoaded=${colLoaded} pending=${pendingStr} jumpQ=${Boolean(bot.jumpQueued)} ctrlJump=${ctrlJump}`)
      }
    }

    if (this.mode === 'idle' && !this._taskAbort && !this._taskPromise) {
      let ctrlJump = false
      try { ctrlJump = Boolean(bot.getControlState?.('jump')) } catch {}
      if (Boolean(bot.jumpQueued) || ctrlJump) {
        this._idleJumpStreak++
        if (this._idleJumpStreak >= 2) {
          this._idleJumpStreak = 0
          this.health.stuckJumpAlerts++
          this.log(`[physics] WARN jump active while idle! jumpQ=${Boolean(bot.jumpQueued)} ctrlJump=${ctrlJump} — clearing controls`)
          try { bot.clearControlStates?.() } catch {}
        }
      } else {
        this._idleJumpStreak = 0
      }
    } else {
      this._idleJumpStreak = 0
    }
  }

  sendJoinCheckIn () {
    if (!this._running || this._joinGreeted || this._lastCommandAt > 0) return
    this._joinGreeted = true
    const bot = this.agent?.bot
    const nearest = this.findNearestPlayer()
    let displayName = ''
    if (nearest && nearest.distance <= 32) {
      const nicknames = this.memory?.snapshot?.().nicknames || {}
      displayName = nicknames[nearest.username] || nearest.username
      bot?.lookAt?.(nearest.entity.position.offset(0, 1.5, 0), false)?.catch?.(() => {})
    }
    const line = pickJoinQuestion({ name: displayName })
    this.saySafe(line)
    this.chatHistory.push(`${bot?.username || 'Navy'}: ${line}`)
    if (this.chatHistory.length > 15) this.chatHistory.shift()
    return line
  }

  stop () {
    this._running = false
    this.soak?.stop()
    this.soak = null
    this.locator?.detach()
    this.locator = null
    this.quirks?.stop()
    if (this._idleTimer) clearTimeout(this._idleTimer)
    this._idleTimer = null
    if (this._joinTimer) clearTimeout(this._joinTimer)
    this._joinTimer = null
    if (this._watchdogTimer) clearInterval(this._watchdogTimer)
    this._watchdogTimer = null
    if (this._onChat) this.agent.bot?.removeListener('chat', this._onChat)
    if (this._onWhisper) this.agent.bot?.removeListener('whisper', this._onWhisper)
    if (this._onDeath) this.agent.bot?.removeListener('death', this._onDeath)
    if (this._onRespawn) this.agent.bot?.removeListener('spawn', this._onRespawn)
    if (this._onPhysicsTick) this.agent.bot?.removeListener('physicsTick', this._onPhysicsTick)
    if (this._onChunkRecovery) this.agent.bot?.removeListener('chunkRecovery', this._onChunkRecovery)
    if (this._onChunkNearBotProtected) this.agent.bot?.removeListener('chunkNearBotProtected', this._onChunkNearBotProtected)
    if (this._onAgentEvent && typeof this.agent?.removeListener === 'function') this.agent.removeListener('event', this._onAgentEvent)
    if (this.agent?.bot && '_autoLight' in this.agent.bot) delete this.agent.bot._autoLight
    this.abortCurrentTask('brain stopped')
  }

  triggerPhobiaEscape (phobia) {
    if (!this._running || this.mode === 'phobia') return
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
    this.abortCurrentTask(`phobia:${phobia.kind}`)
    this._commandQueue = this._commandQueue.then(async () => {
      if (!this._running) return
      if (this._taskPromise) await this._taskPromise.catch(() => {})
      await this.runForeground(`flee ${phobia.kind}`, 'phobia', (signal) =>
        fleeFromEntity(this.agent, phobia.entity, { safeDistance: 13, signal })
      ).catch(() => {})
      if (this._running && this.config.autonomousPlay && this.mode === 'idle') {
        this.scheduleIdle(3000)
      }
    }).catch(() => {})
  }

  recordAction (summary) {
    this.recentActions.push(summary)
    if (this.recentActions.length > 12) this.recentActions.shift()
  }

  saySafe (message) {
    const clean = String(message || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!clean) return
    try {
      this.agent.bot?.chat(clean)
      this.log(`[say] ${clean}`)
    } catch (err) {
      this.log(`[chat] send error: ${err.message}`)
    }
  }

  abortCurrentTask (reason = 'preempted') {
    if (this._taskAbort && !this._taskAbort.signal.aborted) {
      this._taskAbort.abort(new Error(reason))
    }
    try { this.agent._abortTask?.(new Error(reason)) } catch {}
    try { this.agent.bot?.pathfinder?.setGoal(null) } catch {}
    try { this.agent.bot?.clearControlStates() } catch {}
  }

  scheduleIdle (delayMs = this.config.idleDelayMs ?? 8000) {
    if (!this._running || !this.config.autonomousPlay) return
    const waitMs = Math.max(delayMs, this._idlePausedUntil - Date.now())
    if (this._idleTimer) clearTimeout(this._idleTimer)
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null
      this.runIdleCycle().catch(err => this.log(`[idle] error: ${err.message}`))
    }, waitMs)
    this._idleTimer.unref?.()
  }

  handlePlayerCommand (username, rawMessage) {
    this._lastCommandAt = Date.now()
    const coords = extractCoordsFromText(rawMessage)
    if (coords) {
      const otherMatch = rawMessage.match(/\b([a-z0-9_]{3,20})\s+is\s+at\b/i)
      const coordOwner = otherMatch && !/^(?:he|she|it|my|me|here|that|this|base|home|chest|location)$/i.test(otherMatch[1])
        ? otherMatch[1]
        : username
      this.locator?.recordManualCoords(coordOwner, coords, 'chat')
    }
    if (this._joinTimer) {
      clearTimeout(this._joinTimer)
      this._joinTimer = null
      this._joinGreeted = true
    }
    const command = cleanCommandText(rawMessage, {
      botUsername: this.agent.bot?.username,
      trigger: this.config.botTrigger,
      aliases: this.config.botAliases
    })

    const ack = checkSocialAck(command, { username })
    if (ack) {
      this.saySafe(ack.reply)
      return
    }

    const status = checkStatusQuery(command, { bot: this.agent?.bot, activeTask: this.activeTaskLabel })
    if (status) {
      this.saySafe(status.reply)
      return
    }

    this._idlePausedUntil = 0
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
    // Preempt immediately so the bot never ignores "stop" or a new request while mining/walking
    this.abortCurrentTask(`new command from ${username}`)

    const seq = ++this._commandSeq
    this._commandQueue = this._commandQueue.then(async () => {
      if (!this._running || seq !== this._commandSeq) return
      if (this._taskPromise) await this._taskPromise.catch(() => {})
      if (!this._running || seq !== this._commandSeq) return
      await this.executeCommand(username, command)
    }).catch(err => {
      this.log(`[command] error: ${err.message}`)
    })
  }

  async executeTool (name, args = {}, { sender, signal } = {}) {
    const agent = this.agent
    const bot = agent.bot
    switch (name) {
      case 'say':
        this.saySafe(args.message)
        return { ok: true, said: args.message }
      case 'stop_current_task':
        try { agent._abortTask?.(new Error('stopped by command')) } catch {}
        try { bot?.pathfinder?.setGoal(null) } catch {}
        try { bot?.clearControlStates() } catch {}
        this.mode = 'idle'
        this.activeTaskLabel = null
        this.activeOrder = null
        this.resumableTask = null
        this.standingEscort = null
        this._holdPosition = true
        this._idlePausedUntil = Date.now() + 120000
        return { ok: true, status: 'stopped', holdPosition: true, pausedAutonomousSeconds: 120 }
      case 'strip_mine':
        return stripMine(agent, {
          ore: args.ore,
          count: args.count ?? 8,
          maxLength: args.maxLength ?? 48,
          direction: args.direction ?? 'forward',
          targetY: args.targetY,
          mineEntrance: this.soak ? null : this.memory?.getMineEntrance?.(),
          signal
        })
      case 'work_order': {
        const act = String(args.action || 'status').trim().toLowerCase()
        if (act === 'cancel' || act === 'stop') {
          this.activeOrder = null
          return { ok: true, status: 'cancelled' }
        }
        if (act === 'status') {
          if (!this.activeOrder) return { ok: true, activeOrder: null }
          const carried = countOrderItem(bot, this.activeOrder.item)
          const progress = this.activeOrder.totalDeposited + carried
          return {
            ok: true,
            activeOrder: this.activeOrder,
            progress,
            remaining: Math.max(0, this.activeOrder.targetCount - progress)
          }
        }
        if (act === 'start') {
          const spec = resolveOreStripSpec(args.item)
          const rawItem = String(args.item || 'iron').trim().toLowerCase().replace(/\s+/g, '_')
          const item = spec ? spec.item : (['wood', 'logs', 'trees'].includes(rawItem) ? 'log' : rawItem)
          const targetCount = Math.max(1, Math.min(512, Math.round(Number(args.targetCount) || 64)))
          const depositSurplus = args.depositSurplus !== false
          let depositChest = null
          if (depositSurplus) {
            const homeChest = this.getHomeChest()
            const nearby = discoverStorageContainers(bot, { radius: 16 })
            if (homeChest) {
              depositChest = { x: homeChest.x, y: homeChest.y, z: homeChest.z }
            } else if (nearby.length) {
              depositChest = { x: nearby[0].pos.x, y: nearby[0].pos.y, z: nearby[0].pos.z }
            } else if (this.memory?.getStorage?.()?.roomCenter) {
              const rc = this.memory.getStorage().roomCenter
              depositChest = { x: Math.round(rc.x), y: Math.round(rc.y), z: Math.round(rc.z) }
            }
          }
          this.activeOrder = {
            item,
            ore: spec ? spec.key : null,
            mode: spec ? 'strip_mine' : 'gather_blocks',
            targetCount,
            depositSurplus,
            depositChest,
            owner: sender || null,
            totalDeposited: 0,
            startedAt: Date.now()
          }
          this._idlePausedUntil = 0
          return { ok: true, status: 'started', order: this.activeOrder }
        }
        return { ok: false, error: `Unknown work_order action "${args.action}". Use start, status, or cancel.` }
      }
      case 'obtain_item': {
        const req = String(args.item || '').trim().toLowerCase()
        if (['log', 'logs', 'wood'].includes(req)) {
          return this.executeTool('gather_blocks', { item: 'log', count: args.count ?? 6 }, { sender, signal })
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
        return runAgentSkill(agent, 'obtain', { item: args.item, count: args.count ?? 1 }, { signal, timeout: 300000 })
      }
      case 'mine_blocks': {
        await ensureTaskSupplies(agent, {
          needTools: ['pickaxe'],
          memory: this.memory,
          homeChest: this.getHomeChest(),
          signal
        }).catch(() => {})
        const entrance = !this.soak ? this.memory?.getMineEntrance?.() : null
        const curDim = bot?.game?.dimension || 'overworld'
        const here = bot?.entity?.position
        if (
          entrance &&
          here &&
          (entrance.dimension || 'overworld') === curDim &&
          !['cobblestone', 'stone', 'andesite', 'diorite', 'granite'].includes(String(args.item || '').toLowerCase()) &&
          Math.hypot(entrance.x - here.x, entrance.z - here.z) > 12 &&
          here.y > 48
        ) {
          await walkToPosition(agent, entrance, { range: 3, timeout: 90000, signal, allowDigFallback: false }).catch((err) => {
            if (signal?.aborted || /aborted|preempted/i.test(err?.message || '')) throw err
          })
        }
        return runAgentSkill(agent, 'mine', { item: args.item, count: args.count ?? 4 }, { signal, timeout: 240000 })
      }
      case 'gather_blocks': {
        const gatherTarget = String(args.item || '').toLowerCase()
        if (gatherTarget === 'log') {
          await ensureTaskSupplies(agent, {
            needTools: ['axe'],
            memory: this.memory,
            homeChest: this.getHomeChest(),
            signal
          }).catch(() => {})
        } else if (['dirt', 'sand', 'gravel', 'clay', 'mud', 'snow'].includes(gatherTarget)) {
          await ensureTaskSupplies(agent, {
            needTools: ['shovel'],
            memory: this.memory,
            homeChest: this.getHomeChest(),
            signal
          }).catch(() => {})
        }
        try {
          return await runAgentSkill(agent, 'gather', { item: args.item, count: args.count ?? 6 }, { signal, timeout: 180000 })
        } catch (err) {
          if (err?.code === 'NO_PLAN' && args.item && bot.registry.blocksByName?.[args.item]) {
            return runAgentSkill(agent, 'gather', { blocks: [args.item], count: args.count ?? 6 }, { signal, timeout: 180000 })
          }
          throw err
        }
      }
      case 'craft_item':
        return runAgentSkill(agent, 'craft', { item: args.item, count: args.count ?? 1 }, { signal, timeout: 90000 })
      case 'smelt_item':
        return runAgentSkill(agent, 'smelt', { item: args.item, count: args.count ?? 1 }, { signal, timeout: 180000 })
      case 'build_structure':
        return runAgentSkill(agent, 'build', { blueprint: args.blueprint || 'house5x5' }, { signal, timeout: 360000 })
      case 'go_to_player': {
        const res = await goToPlayer(agent, { username: args.username || sender, range: args.range ?? 2, signal })
        if (sender && res?.ok !== false && bot?.entity?.position) this.soak?.setAnchor(bot.entity.position, 'go_to_player')
        return res
      }
      case 'go_to_position': {
        const dist = bot?.entity?.position ? Math.hypot((args.x ?? 0) - bot.entity.position.x, (args.z ?? 0) - bot.entity.position.z) : 0
        const navTimeout = Math.min(480000, Math.max(120000, Math.round(dist * 550)))
        const res = await walkToPosition(agent, { x: args.x, y: args.y, z: args.z }, { range: args.range ?? 2, goal: 'near', timeout: navTimeout, signal })
        if (sender && res?.ok !== false && bot?.entity?.position) this.soak?.setAnchor(bot.entity.position, 'go_to_position')
        return res
      }
      case 'get_food': {
        const { stayNearPlayers, maxWanderRadius } = this.getProximitySettings()
        const nearest = this.findNearestPlayer()
        const boundedDist = this.soak
          ? Math.max(24, this.soak.radius - 6)
          : (!sender && stayNearPlayers && nearest ? maxWanderRadius : 160)
        const boundedRadius = Math.min(64, boundedDist)
        return runAgentSkill(
          agent,
          'food',
          { min: args.min ?? 12, stock: true, radius: boundedRadius, exploreDistance: boundedDist },
          { signal, timeout: 150000 }
        )
      }
      case 'hunt_mobs':
        return runAgentSkill(agent, 'hunt', { item: args.item, count: args.count ?? 3 }, { signal, timeout: 150000 })
      case 'fish':
        return runAgentSkill(agent, 'fish', { count: args.count ?? 2, obtainRod: true }, { signal, timeout: 150000 })
      case 'explore': {
        const { stayNearPlayers, maxWanderRadius } = this.getProximitySettings()
        const nearest = this.findNearestPlayer()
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
            memory: this.memory,
            stayAsleepAtNight: isNight(bot),
            signal
          })
          if (claimRes?.spawnSet && claimRes.position) {
            this._claimedBedKey = `${claimRes.position.x},${claimRes.position.y},${claimRes.position.z}`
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
            this.memory?.setLastBed?.(null)
          }
        }
        const restRes = await runAgentSkill(agent, 'rest', { shelter: args.shelter ?? true }, { signal, timeout: 90000 })
        if (restRes?.rested !== 'slept' && restRes?.rested !== 'sheltered') {
          this._sleepCooldownUntil = Date.now() + 90000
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
      case 'surface':
        return runAgentSkill(agent, 'surface', {}, { signal, timeout: 120000 })
      case 'drop_items':
        this._suppressToolBreakUntil = Date.now() + 5000
        try {
          return await dropItems(agent, {
            item: args.item,
            items: args.items,
            count: args.count ?? (Array.isArray(args.items) ? 0 : 1),
            toPlayer: args.toPlayer || sender,
            signal
          })
        } finally {
          this._suppressToolBreakUntil = Date.now() + 3000
        }
      case 'farm_crops':
        if (args.till) {
          await ensureTaskSupplies(agent, {
            needTools: ['hoe'],
            memory: this.memory,
            homeChest: this.getHomeChest(),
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
        this._suppressToolBreakUntil = Date.now() + 5000
        try {
          let tx = args.x
          let ty = args.y
          let tz = args.z
          if (!Number.isFinite(tx) && bot?.entity?.position) {
            const nearby = discoverStorageContainers(bot, { radius: 12 })
            const homeChest = this.getHomeChest()
            if (homeChest && (!nearby.length || args.item === 'essentials' || args.item === 'food' || args.item === 'surplus')) {
              tx = homeChest.x
              ty = homeChest.y
              tz = homeChest.z
            }
          }
          const res = await containerAction(agent, {
            action: args.action ?? 'inspect',
            item: args.item ?? 'all',
            count: args.count,
            x: tx,
            y: ty,
            z: tz,
            signal
          })
          if (sender && res?.ok !== false && bot?.entity?.position) this.soak?.setAnchor(bot.entity.position, 'chest_interact')
          return res
        } finally {
          this._suppressToolBreakUntil = Date.now() + 3000
        }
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
          this._wasInVehicle = true
          this.standingEscort = null
          this._idlePausedUntil = Date.now() + 300000
        } else if (res?.ok && res.status === 'dismounted') {
          this._wasInVehicle = false
          this.health.lastPhysicsTickAt = Date.now()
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
          memory: this.memory,
          homeChest: this.getHomeChest(),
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
      case 'tend_animals':
        return tendAnimals(agent, {
          action: args.action,
          animal: args.animal,
          count: args.count,
          radius: args.radius,
          signal
        })
      case 'storage_manage': {
        this._suppressToolBreakUntil = Date.now() + 5000
        const act = String(args.action || 'scan').trim().toLowerCase()
        try {
          if (['unload', 'deposit', 'sort', 'file_dump', 'scan', 'set_dump', 'set_category', 'label_signs'].includes(act) && !Number.isFinite(args.x)) {
            const searchRadius = args.radius ?? 14
            let nearby = discoverStorageContainers(bot, { radius: searchRadius })
            if (!nearby.length && ['unload', 'deposit', 'sort', 'file_dump', 'scan'].includes(act)) {
              const roomCenter = this.memory.getStorage?.()?.roomCenter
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
              memory: this.memory,
              radius: args.radius ?? 14,
              signal
            })
          } else if (act === 'sort') {
            res = await sortStorageRoom(agent, {
              memory: this.memory,
              radius: args.radius ?? 12,
              labelSigns: args.labelSigns === true,
              overwriteSigns: args.overwriteSigns === true,
              signal
            })
          } else if (act === 'file_dump') {
            res = await fileDumpChest(agent, {
              memory: this.memory,
              x: args.x,
              y: args.y,
              z: args.z,
              radius: args.radius ?? 14,
              signal
            })
          } else if (act === 'scan') {
            res = await scanStorageRoom(agent, {
              memory: this.memory,
              radius: args.radius ?? 12,
              signal
            })
          } else if (act === 'find') {
            res = findInStorage(this.memory, { item: args.item, category: args.category })
          } else if (act === 'fetch') {
            const fetched = await fetchFromStorage(agent, {
              memory: this.memory,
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
            res = setDumpChest(agent, { memory: this.memory, x: args.x, y: args.y, z: args.z, radius: args.radius ?? 12 })
          } else if (act === 'set_category') {
            res = setChestCategory(agent, {
              memory: this.memory,
              category: args.category,
              item: args.item,
              x: args.x,
              y: args.y,
              z: args.z,
              radius: args.radius ?? 12
            })
          } else if (act === 'label_signs') {
            res = await labelStorageSigns(agent, {
              memory: this.memory,
              radius: args.radius ?? 12,
              overwriteSigns: args.overwriteSigns === true,
              signal
            })
          } else {
            res = { ok: false, error: `Unknown storage_manage action "${args.action}".` }
          }
          if (sender && res?.ok !== false && ['sort', 'file_dump', 'scan'].includes(act) && bot?.entity?.position) {
            this.soak?.setAnchor(bot.entity.position, `storage:${act}`)
          }
          return res
        } finally {
          this._suppressToolBreakUntil = Date.now() + 3000
        }
      }
      case 'remember': {
        if (args.kind === 'nickname') {
          this.memory.setNickname(args.key, args.value)
        } else if (args.kind === 'rule') {
          this.memory.setRule(args.key, args.value)
        } else {
          this.memory.setNote(args.key, args.value)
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
            memory: this.memory,
            stayAsleepAtNight: false,
            signal
          }).catch(() => null)
          if (spawnClaim?.spawnSet && spawnClaim.position) {
            this._claimedBedKey = `${spawnClaim.position.x},${spawnClaim.position.y},${spawnClaim.position.z}`
          }
        }
        if (args.kind !== 'nickname' && args.kind !== 'rule' && /mine[_\s-]*entrance/i.test(combined)) {
          const coords = extractCoordsFromText(String(args.value || ''))
          const fallbackPos = (sender && this.findNearestPlayer?.()?.entity?.position) || bot?.entity?.position
          const p = coords || fallbackPos
          if (p) {
            mineEntrance = this.memory.setMineEntrance({
              x: p.x,
              y: p.y ?? 64,
              z: p.z,
              dimension: bot?.game?.dimension || 'overworld'
            })
          }
        }
        return {
          ok: true,
          remembered: { kind: args.kind, key: args.key, value: args.value },
          ...(spawnClaim ? { spawnClaim } : {}),
          ...(mineEntrance ? { mineEntrance } : {})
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
          const ent = this.memory.setMineEntrance({ x: ref.x, y: ref.y, z: ref.z, dimension: curDim })
          return { ok: Boolean(ent), action: 'set_mine_entrance', mineEntrance: ent }
        }
        if (act === 'clear_mine_entrance' || act === 'clear_entrance') {
          this.memory.setMineEntrance(null)
          return { ok: true, action: 'clear_mine_entrance', mineEntrance: null }
        }
        if (act === 'add_zone' || act === 'add' || act === 'protect') {
          if (Number.isFinite(args.x1) && Number.isFinite(args.z1) && Number.isFinite(args.x2) && Number.isFinite(args.z2)) {
            const zone = this.memory.addProtectedZone({
              name: args.name || 'base',
              min: { x: args.x1, y: args.y1, z: args.z1 },
              max: { x: args.x2, y: args.y2, z: args.z2 },
              dimension: curDim
            })
            this.syncProtectedZonesToAgent()
            return { ok: Boolean(zone), action: 'add_zone', zone }
          }
          const ref = resolveRefPos()
          if (!ref) return { ok: false, error: 'Cannot determine center coordinates for protected zone.' }
          const zone = this.memory.addProtectedZone({
            name: args.name || 'base',
            center: { x: ref.x, y: ref.y, z: ref.z },
            radius: args.radius ?? 24,
            dimension: curDim
          })
          this.syncProtectedZonesToAgent()
          return { ok: Boolean(zone), action: 'add_zone', zone }
        }
        if (act === 'remove_zone' || act === 'remove' || act === 'delete') {
          const res = this.memory.removeProtectedZone(args.name || 'base')
          this.syncProtectedZonesToAgent()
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
            mineEntrance: this.memory.getMineEntrance(),
            protectedZones: this.memory.getProtectedZones()
          }
        }
        return { ok: false, error: `Unknown manage_zones action "${args.action}".` }
      }
      case 'follow_player': {
        this.mode = 'follow'
        const target = args.username || sender
        this.activeTaskLabel = `following ${target}`
        if (sender && bot?.entity?.position) this.soak?.setAnchor(bot.entity.position, 'follow_player')
        const res = await followPlayer(agent, {
          username: target,
          range: args.range ?? 3,
          protect: args.protect !== false,
          autoSleep: this.config.autoSleep !== false,
          memory: this.memory,
          exitOnDisconnectMs: sender ? 0 : 45000,
          onRequestFood: ({ username: targetName, food }) => {
            const nicknames = this.memory?.snapshot?.().nicknames || {}
            const display = nicknames[targetName] || targetName
            this.saySafe(`${display}, my food reserves are depleted (hunger ${food}/20). Could you spare some rations?`)
          },
          onFoodReceived: ({ username: targetName }) => {
            const nicknames = this.memory?.snapshot?.().nicknames || {}
            const display = nicknames[targetName] || targetName
            this.saySafe(`Rations received. Thank you, ${display}.`)
          },
          signal
        })
        if (sender && bot?.entity?.position) this.soak?.setAnchor(bot.entity.position, 'follow_end')
        return res
      }
      case 'guard': {
        this.mode = 'guard'
        this.activeTaskLabel = args.username ? `guarding ${args.username}` : 'guarding area'
        return guardArea(agent, { username: args.username, radius: args.radius ?? 14, signal })
      }
      default:
        return { ok: false, error: `Unknown tool ${name}` }
    }
  }

  /**
   * Launch a foreground task that can be preempted cleanly by any incoming command.
   */
  runForeground (label, mode, fn) {
    const controller = new AbortController()
    this._taskAbort = controller
    this.mode = mode
    this.activeTaskLabel = label

    const promise = (async () => {
      try {
        return await fn(controller.signal)
      } finally {
        if (this._taskAbort === controller) {
          this._taskAbort = null
          this.mode = 'idle'
          this.activeTaskLabel = null
        }
      }
    })()

    this._taskPromise = promise
    promise.finally(() => {
      if (this._taskPromise === promise) this._taskPromise = null
    })
    return promise
  }

  async executeCommand (username, command) {
    const controller = new AbortController()
    this._taskAbort = controller
    this.mode = 'command'
    this.activeTaskLabel = `command from ${username}: ${command}`

    let pendingContinuous = null
    let ranStopTask = false
    let replacedResumable = false
    let startedResumableInTurn = false
    try {
      if (/\b(?:disregard|ignore|override)\b.*\b(?:dogs?|wolves?|wolf|cats?|ocelots?|phobia|fear)\b/i.test(command)) {
        this.quirks?.pausePhobia?.(60000)
      }
      if (/\b(?:use|take|grab|equip|pick\s*up|have)\s+(?:this|that|my|the)\b/i.test(command) && this.agent.bot?.entity) {
        await dig.pickupNear(this.agent.bot, this.agent.bot.entity.position.clone(), {
          signal: controller.signal,
          radius: 5,
          wait: 300,
          timeout: 2500
        }).catch(() => {})
        await combat.equipForCombat(this.agent.bot, { armor: true, shield: true }).catch(() => {})
      }
      const easterEgg = checkChatEasterEgg(command, { username, bot: this.agent.bot })
      if (easterEgg?.handled) {
        this.saySafe(easterEgg.reply)
        this.recordAction(`easter-egg -> ${easterEgg.reply.slice(0, 60)}`)
        return
      }

      if (!this.llm.configured) {
        const action = parseFallbackCommand(command, username, this.agent.bot)
        if (!action) {
          this.saySafe('Set LLM_API_KEY in .env for full AI chat, or say: come, follow, guard, mine iron, gather wood, build house, sleep, stop.')
          return
        }
        if (action.name === 'stop_current_task') {
          ranStopTask = true
          this._holdPosition = true
          this.standingEscort = null
          this.resumableTask = null
          this._idlePausedUntil = Date.now() + 60000
          this.saySafe('Stopped. Awaiting instructions.')
          return
        }
        if (action.name === 'resume_autonomous') {
          this._holdPosition = false
          this._idlePausedUntil = 0
          this.saySafe('Resuming autonomous operations.')
          return
        }
        if (action.name === 'say') {
          this.saySafe(action.args.message)
          return
        }
        this._holdPosition = false
        if (!this.preferredFollowTarget || !this.resolveOnlinePlayer(this.preferredFollowTarget)) {
          this.preferredFollowTarget = username
        }
        if (CONTINUOUS_TOOLS.has(action.name)) {
          if (action.name === 'follow_player') this.preferredFollowTarget = action.args?.username || username
          this.standingEscort = { name: action.name, args: { ...(action.args || {}) }, sender: username }
          this.saySafe(`Affirmative. Executing ${action.name.replace(/_/g, ' ')}.`)
          pendingContinuous = action
          return
        }
        this.saySafe(`Affirmative. Executing ${action.name.replace(/_/g, ' ')}.`)
        const res = await this.executeTool(action.name, action.args, { sender: username, signal: controller.signal })
        this.recordAction(`cmd:${action.name} -> ${JSON.stringify(res).slice(0, 120)}`)
        if (!controller.signal.aborted) {
          this.saySafe(summarizeFallbackResult(action.name, res))
        }
        return
      }

      this.syncInventoryDiff(this.agent.bot)
      const state = buildWorldState(this.agent, {
        mode: this.mode,
        activeTask: this.activeTaskLabel,
        memory: this.memory.snapshot(),
        storage: this.memory.storageSummary?.(),
        recentActions: this.recentActions,
        recentItemGains: this.recentItemGains
      })

      const messages = [{
        role: 'user',
        content: `World state:\n${JSON.stringify(state)}\n\nRecent chat:\n${this.chatHistory.slice(-6).join('\n')}\n\nPlayer "${username}" says: "${command}"`
      }]

      const cmdStartedAt = Date.now()
      let llmMs = 0
      let toolCount = 0
      let saidSinceLastAction = false
      let saidForStop = false
      for (let step = 0; step < 5 && !controller.signal.aborted; step++) {
        let reply
        try {
          const llmT0 = Date.now()
          reply = await this.llm.complete({
            systemPrompt: COMMAND_SYSTEM_PROMPT,
            messages,
            tools: TOOL_DEFINITIONS,
            signal: controller.signal
          })
          llmMs += Date.now() - llmT0
        } catch (llmErr) {
          if (step === 0 && !controller.signal.aborted) {
            const fallback = parseFallbackCommand(command, username, this.agent.bot)
            if (fallback) {
              this.log(`[command] LLM error (${llmErr.message}), using fallback: ${fallback.name}`)
              if (fallback.name === 'stop_current_task') {
                ranStopTask = true
                this._holdPosition = true
                this.standingEscort = null
                this.resumableTask = null
                this._idlePausedUntil = Date.now() + 60000
                this.saySafe('Stopped. Awaiting instructions.')
                return
              }
              if (fallback.name === 'resume_autonomous') {
                this._holdPosition = false
                this._idlePausedUntil = 0
                this.saySafe('Resuming autonomous operations.')
                return
              }
              if (fallback.name === 'say') {
                this.saySafe(fallback.args.message)
                return
              }
              this._holdPosition = false
              if (!this.preferredFollowTarget || !this.resolveOnlinePlayer(this.preferredFollowTarget)) {
                this.preferredFollowTarget = username
              }
              if (CONTINUOUS_TOOLS.has(fallback.name)) {
                if (fallback.name === 'follow_player') this.preferredFollowTarget = fallback.args?.username || username
                this.standingEscort = { name: fallback.name, args: { ...(fallback.args || {}) }, sender: username }
                this.saySafe(`Affirmative. Executing ${fallback.name.replace(/_/g, ' ')}.`)
                pendingContinuous = fallback
                return
              }
              this.saySafe(`Affirmative. Executing ${fallback.name.replace(/_/g, ' ')}.`)
              const res = await this.executeTool(fallback.name, fallback.args, { sender: username, signal: controller.signal })
              this.recordAction(`fallback:${fallback.name} -> ${res?.ok === false ? res.error : 'ok'}`)
              if (!controller.signal.aborted) {
                this.saySafe(summarizeFallbackResult(fallback.name, res))
              }
              return
            }
          }
          throw llmErr
        }

        if (!reply.calls.length) {
          if (reply.text && !saidSinceLastAction) {
            this.saySafe(reply.text)
            saidForStop = true
          } else if (step === 0 && !reply.text && !controller.signal.aborted) {
            const fallback = parseFallbackCommand(command, username, this.agent.bot)
            this.log(`[command] Empty LLM reply${reply.finishReason ? ` (${reply.finishReason})` : ''}${fallback ? `, using fallback: ${fallback.name}` : ''}`)
            if (fallback) {
              if (fallback.name === 'stop_current_task') {
                ranStopTask = true
                this._holdPosition = true
                this.standingEscort = null
                this.resumableTask = null
                this._idlePausedUntil = Date.now() + 60000
                this.saySafe('Stopped. Awaiting instructions.')
                return
              }
              if (fallback.name === 'resume_autonomous') {
                this._holdPosition = false
                this._idlePausedUntil = 0
                this.saySafe('Resuming autonomous operations.')
                return
              }
              if (fallback.name === 'say') {
                this.saySafe(fallback.args.message)
                return
              }
              this._holdPosition = false
              if (!this.preferredFollowTarget || !this.resolveOnlinePlayer(this.preferredFollowTarget)) {
                this.preferredFollowTarget = username
              }
              if (CONTINUOUS_TOOLS.has(fallback.name)) {
                if (fallback.name === 'follow_player') this.preferredFollowTarget = fallback.args?.username || username
                this.standingEscort = { name: fallback.name, args: { ...(fallback.args || {}) }, sender: username }
                this.saySafe(`Affirmative. Executing ${fallback.name.replace(/_/g, ' ')}.`)
                pendingContinuous = fallback
                return
              }
              this.saySafe(`Affirmative. Executing ${fallback.name.replace(/_/g, ' ')}.`)
              const res = await this.executeTool(fallback.name, fallback.args, { sender: username, signal: controller.signal })
              this.recordAction(`fallback:${fallback.name} -> ${res?.ok === false ? res.error : 'ok'}`)
              if (!controller.signal.aborted) {
                this.saySafe(summarizeFallbackResult(fallback.name, res))
              }
              return
            }
            this.saySafe('My cognitive relay returned an empty response. Please repeat your instruction.')
          }
          break
        }

        messages.push({ role: 'assistant_calls', text: reply.text, calls: reply.calls })
        const results = []

        let saidSomething = false
        let hadNonSayTool = false
        for (const call of reply.calls) {
          if (controller.signal.aborted) break
          toolCount++
          this.log(`[brain] Tool ${call.name}(${JSON.stringify(call.args)})`)
          if (call.name === 'say') {
            saidSomething = true
            saidSinceLastAction = true
            if (ranStopTask) saidForStop = true
          } else {
            hadNonSayTool = true
            saidSinceLastAction = false
          }
          if (call.name === 'stop_current_task') {
            ranStopTask = true
            replacedResumable = true
            this._holdPosition = true
            this.standingEscort = null
            this.resumableTask = null
            if (reply.calls.some(c => c.name === 'say') || reply.text) saidForStop = true
          } else {
            if (call.name !== 'say' && call.name !== 'remember') {
              this._holdPosition = false
              if (!this.preferredFollowTarget || !this.resolveOnlinePlayer(this.preferredFollowTarget)) {
                this.preferredFollowTarget = username
              }
            }
            if (call.name === 'go_to_player') {
              this.preferredFollowTarget = call.args?.username || username
              if (this.standingEscort?.name === 'follow_player') {
                this.standingEscort = { name: 'follow_player', args: { username: this.preferredFollowTarget }, sender: username }
              }
            }
            if (TASK_REPLACING_TOOLS.has(call.name) || (call.name === 'storage_manage' && ['unload', 'deposit', 'sort', 'file_dump'].includes(String(call.args?.action || '').toLowerCase()))) {
              replacedResumable = true
              this.resumableTask = null
            }
          }

          if (!saidSomething && !reply.text && !reply.calls.some(c => c.name === 'say')) {
            if (call.name === 'go_to_player' || call.name === 'go_to_position') {
              const dest = call.name === 'go_to_player'
                ? (call.args?.username || username)
                : `(${Math.round(call.args?.x ?? 0)}, ${Math.round(call.args?.y ?? 0)}, ${Math.round(call.args?.z ?? 0)})`
              this.saySafe(`Affirmative. En route to ${dest}.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'follow_player') {
              this.saySafe(`Affirmative. Following ${call.args?.username || username}.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'guard') {
              this.saySafe(`Affirmative. Guarding ${call.args?.username || 'area'}.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'strip_mine') {
              this.saySafe(`Affirmative. Strip mining ${call.args?.ore || 'ores'}.`)
              saidSomething = true
              saidSinceLastAction = true
            } else if (call.name === 'terraform_area') {
              this.saySafe(`Affirmative. Starting ${call.args?.mode || 'excavation'} operation.`)
              saidSomething = true
              saidSinceLastAction = true
            }
          }

          if (CONTINUOUS_TOOLS.has(call.name)) {
            startedResumableInTurn = true
            if (call.name === 'follow_player') this.preferredFollowTarget = call.args?.username || username
            this.standingEscort = { name: call.name, args: { ...(call.args || {}) }, sender: username }
            this.resumableTask = null
            pendingContinuous = { name: call.name, args: call.args }
            results.push({ id: call.id, name: call.name, output: { ok: true, started: call.name, args: call.args } })
            continue
          }

          if (RESUMABLE_TOOLS.has(call.name)) {
            startedResumableInTurn = true
            this.resumableTask = { name: call.name, args: { ...(call.args || {}) }, sender: username }
          }

          let output
          try {
            output = await this.executeTool(call.name, call.args, { sender: username, signal: controller.signal })
            if (RESUMABLE_TOOLS.has(call.name) && !controller.signal.aborted) {
              this.resumableTask = null
            }
          } catch (err) {
            output = { ok: false, error: err.message }
            if (RESUMABLE_TOOLS.has(call.name) && !controller.signal.aborted) {
              this.resumableTask = null
            }
          }
          this.recordAction(`${call.name} -> ${output?.ok === false ? output.error : 'ok'}`)
          results.push({ id: call.id, name: call.name, output })
        }

        messages.push({ role: 'tool_result', results })
        if (pendingContinuous) {
          if (reply.text && !saidSomething) this.saySafe(reply.text)
          break
        }
        if (!hadNonSayTool && saidSomething) {
          if (step === 0) {
            const saidText = reply.calls.filter(c => c.name === 'say').map(c => c.args?.message || '').join(' ')
            const promisesAction = /\b(?:heading|en route|on my way|going to|coming to|following|guarding|starting|mining|gathering|chopping|farming|sorting|unloading|depositing)\b/i.test(saidText)
            const fb = promisesAction ? parseFallbackCommand(command, username, this.agent.bot) : null
            if (fb && fb.name !== 'say' && fb.name !== 'stop_current_task' && fb.name !== 'resume_autonomous') {
              this.log(`[brain] Say-only action promise detected; executing fallback ${fb.name}(${JSON.stringify(fb.args)})`)
              if (CONTINUOUS_TOOLS.has(fb.name)) {
                startedResumableInTurn = true
                if (fb.name === 'follow_player') this.preferredFollowTarget = fb.args?.username || username
                this.standingEscort = { name: fb.name, args: { ...(fb.args || {}) }, sender: username }
                this.resumableTask = null
                pendingContinuous = fb
              } else {
                const fbRes = await this.executeTool(fb.name, fb.args, { sender: username, signal: controller.signal })
                this.recordAction(`say-fallback:${fb.name} -> ${fbRes?.ok === false ? fbRes.error : 'ok'}`)
                if (!controller.signal.aborted && fbRes?.ok === false) {
                  this.saySafe(summarizeFallbackResult(fb.name, fbRes))
                }
              }
            }
          }
          break
        }
      }
      if (ranStopTask && !saidForStop && !controller.signal.aborted) {
        this.saySafe('Halted. Awaiting instructions.')
      }
      if (!controller.signal.aborted) {
        this.log(`[brain] Command done in ${Date.now() - cmdStartedAt}ms (llm=${llmMs}ms, tools=${toolCount})`)
      }
    } catch (err) {
      if (!controller.signal.aborted && !/aborted|preempted/i.test(err.message)) {
        this.log(`[command] failed: ${err.message}`)
        this.saySafe(formatCommandError(err))
      }
    } finally {
      if (this._taskAbort === controller) {
        this._taskAbort = null
        this.mode = 'idle'
        this.activeTaskLabel = null
      }
      if (this._running && pendingContinuous && !controller.signal.aborted) {
        const cont = pendingContinuous
        this.runForeground(cont.name, cont.name === 'follow_player' ? 'follow' : 'guard', (sig) =>
          this.executeTool(cont.name, cont.args, { sender: username, signal: sig })
        ).catch(err => {
          if (!/aborted|preempted/i.test(err.message)) this.log(`[${cont.name}] ended: ${err.message}`)
        })
      } else if (this._running && !controller.signal.aborted && !this.activeOrder && this.resumableTask && !ranStopTask && !replacedResumable && !startedResumableInTurn) {
        const taskToResume = this.resumableTask
        const resumeMode = taskToResume.name === 'follow_player' ? 'follow' : taskToResume.name === 'guard' ? 'guard' : 'command'
        this.log(`[brain] Resuming interrupted player directive: ${taskToResume.name}(${JSON.stringify(taskToResume.args)})`)
        this.runForeground(`resumed ${taskToResume.name}`, resumeMode, async (sig) => {
          try {
            await this.executeTool(taskToResume.name, taskToResume.args, { sender: taskToResume.sender || username, signal: sig })
            if (!sig.aborted && this.resumableTask === taskToResume) this.resumableTask = null
          } catch (err) {
            if (!sig.aborted && this.resumableTask === taskToResume) this.resumableTask = null
            throw err
          }
        }).catch(err => {
          if (!/aborted|preempted/i.test(err.message)) this.log(`[${taskToResume.name}] ended: ${err.message}`)
        })
      } else if (this._running && !controller.signal.aborted && !this.activeOrder && !ranStopTask && !this._holdPosition && !this.agent.bot?.vehicle) {
        if (this.standingEscort) {
          const escort = this.standingEscort
          const escortMode = escort.name === 'guard' ? 'guard' : 'follow'
          this.log(`[brain] Resuming standing escort: ${escort.name}(${JSON.stringify(escort.args)})`)
          this.runForeground(`escort ${escort.name}`, escortMode, (sig) =>
            this.executeTool(escort.name, escort.args, { sender: escort.sender || username, signal: sig })
          ).catch(err => {
            if (!/aborted|preempted/i.test(err.message)) this.log(`[${escort.name}] ended: ${err.message}`)
          })
        } else if (this.config.autonomousPlay && !this.soak) {
          const escortTarget = this.findEscortTarget(username)
          if (escortTarget) {
            this._idlePausedUntil = 0
            this.log(`[brain] Task complete; returning to escort ${escortTarget}`)
            this.runForeground(`escort ${escortTarget}`, 'follow', (sig) =>
              this.executeTool('follow_player', { username: escortTarget }, { signal: sig })
            ).then(() => {
              if (this._running && this.config.autonomousPlay && !this._taskAbort) this.scheduleIdle(2000)
            }).catch(err => {
              if (!/aborted|preempted/i.test(err.message)) this.log(`[escort] ended: ${err.message}`)
              if (this._running && this.config.autonomousPlay && !this._taskAbort) this.scheduleIdle(4000)
            })
          } else {
            this._idlePausedUntil = Math.max(this._idlePausedUntil, Date.now() + 15000)
            this.scheduleIdle()
          }
        }
      } else if (this._running && this.config.autonomousPlay && this.mode === 'idle') {
        if (!controller.signal.aborted && !this.activeOrder && !this.soak && ranStopTask) {
          this._idlePausedUntil = Math.max(this._idlePausedUntil, Date.now() + 60000)
        }
        this.scheduleIdle()
      }
    }
  }

  async runIdleCycle () {
    if (!this._running || !this.config.autonomousPlay) return
    if (this._taskAbort || this._taskPromise) return
    if (Date.now() - this._lastCommandAt < (this.config.idleDelayMs ?? 8000) || Date.now() < this._idlePausedUntil) {
      this.scheduleIdle(2000)
      return
    }
    const bot = this.agent.bot
    if (!bot?.entity || bot.health <= 0) {
      this.scheduleIdle(4000)
      return
    }
    if (bot.vehicle) {
      this.scheduleIdle(5000)
      return
    }
    if (!this.soak && this._holdPosition) {
      this.scheduleIdle(8000)
      return
    }

    let hadIdleWork = false
    await this.runForeground('autonomous survival', 'idle', async (signal) => {
      if (this.config.autoLight !== false) {
        await maybeAutoPlaceTorch(this.agent, { signal }).catch(() => {})
      }
      if (!this.soak) {
        await this.maybeClaimHomeBed(signal).catch(() => {})
      }

      if (this.config.autoSortDump !== false && Date.now() >= this._dumpCheckCooldownUntil && (bot.inventory?.emptySlotCount?.() ?? 2) >= 2) {
        const st = this.memory.getStorage?.()
        const pos = bot.entity.position
        const dumpMeta = st?.dumpChestId ? st.chests?.[st.dumpChestId] : null
        const nearDump = dumpMeta?.at && Math.hypot(dumpMeta.at.x - pos.x, dumpMeta.at.y - pos.y, dumpMeta.at.z - pos.z) <= 20
        const nearRoom = st?.roomCenter && Math.hypot(st.roomCenter.x - pos.x, st.roomCenter.y - pos.y, st.roomCenter.z - pos.z) <= 20
        const nearCopper = !nearDump && !nearRoom && Object.keys(st?.chests || {}).length >= 2 &&
          discoverStorageContainers(bot, { radius: 14 }).some(c => COPPER_CHESTS.includes(c.name))

        if (nearDump || nearRoom || nearCopper) {
          const dumpRes = await fileDumpChest(this.agent, { memory: this.memory, signal }).catch(() => null)
          if (dumpRes?.moved > 0) {
            hadIdleWork = true
            this._dumpCheckCooldownUntil = Date.now() + 15000
            this.recordAction(`idle:file_dump -> moved ${dumpRes.moved} items`)
            this.log(`[idle] Auto-filed ${dumpRes.moved} items from dump chest`)
            return
          }
          this._dumpCheckCooldownUntil = Date.now() + 90000
        } else {
          this._dumpCheckCooldownUntil = Date.now() + 30000
        }
      }

      const freeNow = typeof bot.inventory?.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : inventory.freeSlots(bot)
      if (this.activeOrder) {
        const order = this.activeOrder
        const carried = countOrderItem(bot, order.item)
        const depositItemKey = order.item === 'log' ? 'wood' : order.item
        const progress = order.totalDeposited + carried
        if (progress >= order.targetCount) {
          if (order.depositChest && carried > 0) {
            this._suppressToolBreakUntil = Date.now() + 5000
            const dep = await containerAction(this.agent, {
              action: 'deposit',
              item: depositItemKey,
              x: order.depositChest.x,
              y: order.depositChest.y,
              z: order.depositChest.z,
              signal
            }).catch(() => null)
            order.totalDeposited += sumOrderDeposited(dep?.deposited, order.item)
            if (order.depositSurplus) {
              await containerAction(this.agent, {
                action: 'deposit',
                item: 'surplus',
                x: order.depositChest.x,
                y: order.depositChest.y,
                z: order.depositChest.z,
                signal
              }).catch(() => null)
            }
            this._suppressToolBreakUntil = Date.now() + 3000
          }
          this.activeOrder = null
          const returnTo = !this.soak ? this.findEscortTarget(order.owner) : null
          if (returnTo) {
            this._idlePausedUntil = 0
            hadIdleWork = true
            this.saySafe(`Work order complete: ${progress}/${order.targetCount} ${order.item} obtained. Returning to ${returnTo}.`)
          } else {
            this._idlePausedUntil = Date.now() + 120000
            this.saySafe(`Work order complete: ${progress}/${order.targetCount} ${order.item} obtained. Standing by.`)
          }
          return
        }
        if (freeNow <= 3 && order.depositChest) {
          hadIdleWork = true
          this._suppressToolBreakUntil = Date.now() + 5000
          const dep = await containerAction(this.agent, {
            action: 'deposit',
            item: depositItemKey,
            x: order.depositChest.x,
            y: order.depositChest.y,
            z: order.depositChest.z,
            signal
          }).catch(() => null)
          order.totalDeposited += sumOrderDeposited(dep?.deposited, order.item)
          if (order.depositSurplus) {
            await containerAction(this.agent, {
              action: 'deposit',
              item: 'surplus',
              x: order.depositChest.x,
              y: order.depositChest.y,
              z: order.depositChest.z,
              signal
            }).catch(() => null)
          }
          this._suppressToolBreakUntil = Date.now() + 3000
          return
        }
        hadIdleWork = true
        const remaining = Math.max(1, order.targetCount - progress)
        this.activeIdleStep = order.mode
        try {
          let res = null
          if (order.mode === 'strip_mine' && order.ore) {
            res = await stripMine(this.agent, {
              ore: order.ore,
              count: Math.min(16, remaining),
              maxLength: 40,
              mineEntrance: this.soak ? null : this.memory?.getMineEntrance?.(),
              signal
            })
            this.recordAction(`order:strip_mine(${order.ore}) -> gained=${res?.gained ?? 0}`)
          } else {
            res = await this.executeTool('gather_blocks', { item: order.item, count: Math.min(16, remaining) }, { signal })
          }
          if (bot.health <= 0 || res?.stoppedReason === 'died') {
            this.activeOrder = null
            return
          }
          if (res?.ok === false) {
            this.log(`[order] step failed: ${res.error || res.stoppedReason || 'failed'}`)
            const needsPick = res.stoppedReason === 'pickaxe_depleted' || /requires at least a .*_pickaxe/i.test(res.error || '')
            const homeChest = this.getHomeChest()
            const pos = bot.entity?.position
            if (needsPick && !order._restockedAfterFail && homeChest && pos && Math.hypot(homeChest.x - pos.x, homeChest.z - pos.z) <= 96) {
              order._restockedAfterFail = true
              const restockRes = await containerAction(this.agent, {
                action: 'withdraw',
                item: 'essentials',
                x: homeChest.x,
                y: homeChest.y,
                z: homeChest.z,
                signal
              }).catch(() => null)
              if (restockRes?.ok) {
                order.consecutiveFailures = 0
                return
              }
            }
            order.consecutiveFailures = (order.consecutiveFailures || 0) + 1
            if (order.consecutiveFailures >= 2) {
              this.activeOrder = null
              this._idlePausedUntil = Date.now() + 15000
              this.saySafe(`Work order paused: ${String(res.error || res.stoppedReason || 'missing required tools').slice(0, 90)}`)
            }
          } else {
            order.consecutiveFailures = 0
          }
        } catch (err) {
          if (!signal.aborted && !/aborted|preempted/i.test(err.message)) {
            this.log(`[order] step failed: ${err.message}`)
            order.consecutiveFailures = (order.consecutiveFailures || 0) + 1
            if (order.consecutiveFailures >= 2) {
              this.activeOrder = null
              this.saySafe(`Work order paused: ${String(err.message).slice(0, 90)}`)
            }
          }
        } finally {
          if (this.activeIdleStep === order.mode) this.activeIdleStep = null
        }
        return
      }

      if (Date.now() >= this._declutterCooldownUntil && freeNow <= 3) {
        this._declutterCooldownUntil = Date.now() + 20000
        this._suppressToolBreakUntil = Date.now() + 5000
        const tidy = await tidyInventory(this.agent, { minFree: 6, signal }).catch(() => null)
        this._suppressToolBreakUntil = Date.now() + 3000
        if (tidy && (tidy.after > tidy.before || Object.keys(tidy.tossed || {}).length > 0)) {
          this.health.declutters++
          this.log(`[idle] Tidied inventory (freeSlots ${tidy.before} -> ${tidy.after}, tossed: ${JSON.stringify(tidy.tossed || {})})`)
        }
      }

      let chosen = null
      if (this.llm.configured && this.config.idleUseLlm) {
        try {
          const state = buildWorldState(this.agent, {
            mode: 'idle',
            activeTask: null,
            memory: this.memory.snapshot(),
            storage: this.memory.storageSummary?.(),
            recentActions: this.recentActions,
            recentItemGains: this.recentItemGains
          })
          const idleTools = TOOL_DEFINITIONS.filter(t => !['say', 'stop_current_task', 'follow_player', 'guard', 'drop_items', 'remember'].includes(t.name))
          const reply = await this.llm.complete({
            systemPrompt: IDLE_SYSTEM_PROMPT,
            messages: [{ role: 'user', content: `World state:\n${JSON.stringify(state)}` }],
            tools: idleTools,
            signal
          })
          if (reply.calls.length) {
            chosen = { name: reply.calls[0].name, args: reply.calls[0].args }
          }
        } catch (err) {
          if (!signal.aborted) this.log(`[idle] LLM fallback (${err.message})`)
        }
      }

      if (!chosen) {
        const survivalOpts = {
          autoSleep: this.config.autoSleep,
          skipSleep: Date.now() < this._sleepCooldownUntil,
          skipFood: Date.now() < this._foodCooldownUntil,
          skipMine: Date.now() < this._mineCooldownUntil,
          skipSmelt: Date.now() < this._smeltCooldownUntil,
          skipWood: Date.now() < this._woodCooldownUntil,
          memory: this.memory
        }
        if (this.soak) {
          chosen = this.soak.pickNextStep(bot, survivalOpts)
        } else {
          const escortTarget = this.findEscortTarget()
          if (escortTarget) {
            if (survivalOpts.autoSleep && !survivalOpts.skipSleep && isNight(bot)) {
              if (hasCarriedBed(bot) || restSkill.bedNear(bot, 32)) {
                chosen = { name: 'sleep_or_shelter', args: { shelter: false } }
              } else {
                const lastBed = this.memory?.getLastBed?.()
                const pos = bot.entity?.position
                const curDim = bot.game?.dimension || 'overworld'
                if (lastBed && pos && (lastBed.dimension || 'overworld') === curDim && Math.hypot(lastBed.x - pos.x, lastBed.z - pos.z) <= 48 && pos.y >= 52) {
                  chosen = { name: 'sleep_or_shelter', args: { shelter: false, bedPos: { x: lastBed.x, y: lastBed.y, z: lastBed.z } } }
                }
              }
            }
            if (!chosen && survivalOpts.autoSleep) {
              const freeBed = findOpportunisticBedCraft(bot, { allowNearbySheep: false })
              if (freeBed) chosen = { name: 'obtain_item', args: { item: freeBed.bedItem, count: 1 } }
            }
            if (!chosen) {
              chosen = { name: 'follow_player', args: { username: escortTarget, range: 3 } }
            }
          } else {
            const { stayNearPlayers, maxWanderRadius } = this.getProximitySettings()
            const nearest = this.findNearestPlayer()
            if (stayNearPlayers && nearest && nearest.distance > maxWanderRadius) {
              chosen = { name: 'go_to_player', args: { username: nearest.username, range: Math.min(16, Math.max(6, Math.round(maxWanderRadius / 3))) } }
            } else {
              chosen = nextSurvivalStep(bot, survivalOpts)
            }
          }
        }
      }
      if (signal.aborted || !chosen) return

      hadIdleWork = true
      this.activeIdleStep = chosen.name
      this.log(`[idle] Autonomous action: ${chosen.name}(${JSON.stringify(chosen.args)})`)
      const stepStartedAt = Date.now()
      try {
        const res = typeof chosen.run === 'function'
          ? await chosen.run(signal)
          : await this.executeTool(chosen.name, chosen.args, { signal })
        const elapsedMs = Date.now() - stepStartedAt
        this.recordAction(`idle:${chosen.name} -> ${res?.ok === false ? res.error : 'ok'}`)
        if (!this.soak) {
          this.log(`[idle] Done ${chosen.name} ok=${res?.ok !== false} (${elapsedMs}ms)${res?.ok === false ? ` err=${res.error}` : ''}`)
        }
        if (this.soak && chosen.soakKey) {
          this.soak.recordStepOutcome(chosen.soakKey, {
            ok: res?.ok !== false,
            skipped: res?.skipped === true,
            ms: elapsedMs,
            summary: res?.note || (res?.itemsMoved !== undefined ? `moved=${res.itemsMoved}` : res?.status || ''),
            error: res?.ok === false ? res.error : ''
          })
        }
        if (res?.ok === false) {
          const streak = (this._failureStreak.get(chosen.name) || 0) + 1
          this._failureStreak.set(chosen.name, streak)
          if (!this.soak && streak >= 2) this.reportFailure(chosen.name, res.error)
        } else {
          this._failureStreak.set(chosen.name, 0)
        }
      } catch (err) {
        if (this.soak && chosen.soakKey && !signal.aborted && !/aborted|preempted|soak anchor tether/i.test(err.message)) {
          this.soak.recordStepOutcome(chosen.soakKey, {
            ok: false,
            ms: Date.now() - stepStartedAt,
            error: err.message
          })
        }
        if (!signal.aborted && !/aborted|preempted|proximity tether|soak anchor tether/i.test(err.message)) {
          if (chosen.name === 'get_food') this._foodCooldownUntil = Date.now() + 180000
          if (chosen.name === 'mine_blocks') this._mineCooldownUntil = Date.now() + 180000
          if (chosen.name === 'smelt_item') this._smeltCooldownUntil = Date.now() + 180000
          if (chosen.name === 'sleep_or_shelter' || chosen.name === 'craft_opportunistic_bed') this._sleepCooldownUntil = Date.now() + 90000
          if (chosen.name === 'gather_blocks' && chosen.args?.item === 'log') this._woodCooldownUntil = Date.now() + 180000
          this.log(`[idle] ${chosen.name} failed: ${err.message}`)
          this.recordAction(`idle:${chosen.name} failed: ${err.message.slice(0, 60)}`)
          const streak = (this._failureStreak.get(chosen.name) || 0) + 1
          this._failureStreak.set(chosen.name, streak)
          const critical = err?.code === 'NO_PLAN' || err?.code === 'MISSING' || err?.code === 'STUCK'
          if (!this.soak && (streak >= 2 || critical)) {
            this.reportFailure(chosen.name, err.message)
          }
        }
      } finally {
        if (this.activeIdleStep === chosen.name) this.activeIdleStep = null
      }
    }).catch(() => {})

    if (this._running && this.config.autonomousPlay && !this._taskAbort) {
      this.scheduleIdle(hadIdleWork ? 1500 : (this.soak ? 5000 : 8000))
    }
  }
}

module.exports = {
  RealmBrain,
  JOIN_QUESTIONS,
  pickJoinQuestion,
  buildAddressNames,
  shouldRespondToChat,
  cleanCommandText,
  checkSocialAck,
  checkStatusQuery,
  formatCommandError,
  summarizeFallbackResult,
  parseFallbackCommand,
  nextSurvivalStep,
  findOpportunisticBedCraft,
  countOrderItem
}
