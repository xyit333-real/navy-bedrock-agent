'use strict'
const { resolveOreStripSpec, buildSitrep, parseItemQuantity, normalizeDeliveryItemName } = require('./skills')
const { extractCoordsFromText } = require('./locator')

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

const STATUS_COORD_RE = /\b(?:what(?:'s| is| are)?\s+(?:your\s+)?(?:current\s+)?(?:coords?|coordinates?|position|location)|where\s+are\s+you(?!\s+(?:going|heading|walking|running|off\s+to)))\b/i
const STATUS_PROGRESS_RE = /\b(?:making\s+progress|are\s+you\s+(?:on\s+your\s+way|heading|coming|close|nearly\s+here)|what\s+are\s+you\s+doing|how\s+far\s+(?:away\s+)?are\s+you)\b/i
const STATUS_ACTION_RE = /\b(?:come|head|go|follow|mine|dig|quarry|gather|chop|farm|plant|harvest|drop|give|toss|bring|fetch|sort|organize|tidy|dump|empty|clear|flatten|tunnel|breed|feed|shear|milk|torch|light|place|put|stay|stop|halt|wait|pause|resume|build|sleep|craft|smelt|fish|hunt|explore|guard|protect|boat|board|dismount|remember)\b/i
const SITREP_RE = /\b(?:how(?:'s|\s+is|\s+are)\s+(?:it\s+going|things|you(?:\s+doing)?)|how\s+you\s+doing|what(?:'s|\s+is)\s+the\s+sitrep|\bsitrep\b|status\s+report|situation\s+report|report\s+in|what(?:'s|\s+is)\s+around\s+you|what\s+biome(?:\s+(?:are\s+(?:we|you)|is\s+this))?|any\s+(?:creatures?|animals?|mobs?|hostiles?)\s+(?:around|nearby))\b/i
const SITREP_BLOCKING_ACTION_RE = /\b(?:come|head|go|follow|mine|dig|quarry|gather|chop|farm|plant|harvest|drop|toss|bring|deliver|fetch|sort|dump|clear|flatten|tunnel|build|sleep|craft|smelt|fish|hunt|explore|guard|protect|stop|halt|wait|pause|resume)\b/i

const OFFER_ACCEPT_RE = /^(?:yes(?:\s+(?:please|sir|do\s+it|go\s+ahead))?|yeah(?:\s+please)?|yep|yup|sure(?:\s+thing)?|please(?:\s+do)?|ok(?:ay)?|alright|sounds\s+good|go\s+(?:ahead|for\s+it|mine(?:\s+it)?|get(?:\s+it)?)|do\s+it|mine\s+it|gather\s+it|aff(?:irmative)?|bet)$/i
const OFFER_DECLINE_RE = /^(?:no(?:\s+(?:thanks|thank\s+you|need))?|nah|nope|never\s*mind|don'?t\s+(?:worry|bother)|skip(?:\s+it)?|cancel(?:\s+that)?|i'?m\s+good|all\s+good|i'?ll\s+(?:get|do)\s+it(?:\s+myself)?)$/i

/**
 * Evaluate a reply when Navy has an active pending offer (`gather_and_deliver`).
 */
function checkPendingOfferResponse (commandText, offer) {
  if (!offer) return null
  if (offer.expiresAt && Date.now() >= offer.expiresAt) return null
  const clean = String(commandText || '').trim().replace(/[.!?]+$/g, '').trim()
  if (!clean || clean.length > 48) return null
  if (OFFER_ACCEPT_RE.test(clean)) return 'accept'
  if (OFFER_DECLINE_RE.test(clean)) return 'decline'
  return null
}

/**
 * Answer pure read-only coordinate/progress questions or sitrep requests immediately via scout.js without aborting an active walk or task.
 */
function checkStatusQuery (commandText, { bot, agent = null, activeTask = null, activeOrder = null, memory = null } = {}) {
  const clean = String(commandText || '').trim()
  if (!clean || clean.length > 100) return null
  if (SITREP_RE.test(clean) && !SITREP_BLOCKING_ACTION_RE.test(clean)) {
    const sitrep = buildSitrep(agent || { bot }, { activeTask, activeOrder, memory })
    return { reply: sitrep.reply }
  }
  if (STATUS_ACTION_RE.test(clean)) return null
  if (!STATUS_COORD_RE.test(clean) && !STATUS_PROGRESS_RE.test(clean)) return null
  const p = bot?.entity?.position
  const coords = p ? `(${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})` : 'unknown coordinates'
  const taskPart = activeTask ? ` Task: ${String(activeTask).slice(0, 40)}.` : ''
  const hp = bot?.health !== undefined ? ` HP ${Math.round(bot.health)}/20.` : ''
  return { reply: `Affirmative. Current position: ${coords}.${taskPart}${hp}`.slice(0, 120) }
}

const READ_ONLY_QUERY_RE = /^(?:what|where|how|why|who|when|which|do you|did you|are you|have you|is there|are there|any\s+.+\s+nearby|can\s+we\s+(?:craft|make)|tell me|list|show|inventory|status|progress|report|sitrep)\b|\?$/i
const READ_ONLY_MUTATION_RE = /\b(?:(?:can|could|would|will)\s+you\s+(?!tell|show|list|check\s+(?:if|whether)|craft\b\s*(?:\?|$))|please|come|head|go|walk|move|travel|follow|escort|return|mine|dig|gather|chop|farm|plant|harvest|till|drop|give|toss|bring|fetch|grab|take|deliver|get|make(?!\s+sure)|find|locate|search|look\s+for|check\s+(?:the\s+|my\s+|your\s+)?(?:chests?|barrels?|containers?|furnaces?)|sort|organize|tidy|dump|empty|file|clear|flatten|tunnel|terraform|breed|feed|shear|milk|compost|torch|light|place|put|stay|stop|halt|wait|pause|resume|build|sleep|wake|claim|craft(?!\b)|\bsmelt|cook|bake|eat|equip|wear|hold|use|open|close|climb|ascend|descend|surface|fish|hunt|kill|attack|fight|slay|shoot|help|assist|explore|guard|protect|defend|boat|board|dismount|row|remember|save|register|set|mark|designate|remove|delete|unprotect|scan|index|restock|resupply|withdraw|deposit|store|unload|cancel|start)\b/i

/**
 * True when a chat message is a pure read-only question/conversation that can be answered without preempting the bot's active task.
 */
function isReadOnlyQuery (commandText) {
  const clean = String(commandText || '').trim()
  if (!clean || clean.length > 160) return false
  if (/^(?:what\s+(?:did\s+you|have\s+you(?:\s+been)?)|how\s+(?:much|many)\b.*\b(?:have\s+you|did\s+you))\b/i.test(clean)) {
    return true
  }
  if (/\b(?:can\s+we\s+(?:craft|make)\b|what\s+can\s+(?:we|you)\s+(?:craft|make)|is\s+there\s+any\b.*\bnearby|any\s+.+\s+nearby|what\s+(?:biome|landmarks?|places?)\b)/i.test(clean) && !/\b(?:go|come|bring|deliver|craft\s+me|make\s+me|get\s+me)\b/i.test(clean)) {
    return true
  }
  if (READ_ONLY_MUTATION_RE.test(clean)) return false
  return READ_ONLY_QUERY_RE.test(clean)
}

/**
 * Turn raw HTTP/timeout errors into concise, readable in-game chat lines.
 */
function formatCommandError (err) {
  const msg = String(err?.message || err || 'unknown error')
  if (/LLM HTTP 404/i.test(msg)) return 'My cognitive relay hit a retired model endpoint (HTTP 404). Please retry.'
  if (/LLM HTTP 503/i.test(msg)) return 'My cognitive relay is temporarily overloaded (HTTP 503). Please repeat shortly.'
  if (/LLM HTTP 429/i.test(msg)) return 'My cognitive relay hit a rate limit (HTTP 429). Please wait a moment.'
  if (/TimeoutError|timed out/i.test(msg)) return 'My cognitive relay timed out. Please try again.'
  return `Couldn't finish that: ${msg.replace(/\s+/g, ' ').trim().slice(0, 90)}`
}

function summarizeFallbackResult (name, res) {
  if (res?.ok === false) {
    return `Unable to complete ${name.replace(/_/g, ' ')}: ${String(res.error || 'failed').slice(0, 90)}`
  }
  if (name === 'deliver_item') {
    return res?.summary || `Delivered ${res?.delivered ?? 0} ${(res?.item || 'items').replace(/_/g, ' ')}.`
  }
  if (name === 'manage_landmarks') {
    if (res?.action === 'save' && res.landmark) return `Landmark "${res.landmark.name}" saved at (${res.landmark.x}, ${res.landmark.y}, ${res.landmark.z}).`
    if (res?.action === 'remove') return res.removed ? `Removed landmark "${res.removed.name}".` : (res.error || 'Landmark not found.')
    if (res?.action === 'go' && res.landmark) return `Arrived at ${res.landmark.name} (${res.landmark.x}, ${res.landmark.y}, ${res.landmark.z}).`
    if (res?.action === 'list') {
      const names = (res.landmarks || []).slice(0, 6).map(l => `${l.name} (${l.x},${l.y},${l.z})`).join(', ')
      return names ? `Landmarks: ${names}`.slice(0, 120) : 'No landmarks saved yet.'
    }
  }
  if (name === 'scan_area') {
    if (res?.kind === 'blocks') {
      if (!res.count || !res.nearest) return `No ${res.query} found within ${res.radius}m.`
      return `Found ${res.count} ${res.query}; nearest ${res.nearest.distance}m ${res.nearest.direction} at (${res.nearest.x}, ${res.nearest.y}, ${res.nearest.z}).`
    }
    if (res?.kind === 'biome') {
      const cur = res.currentBiome ? `Current: ${res.currentBiome.replace(/_/g, ' ')}.` : ''
      if (res.matched?.length) {
        const m = res.matched[0]
        return `${cur} Nearest match: ${m.name.replace(/_/g, ' ')} (${m.distance}m ${m.direction}).`.trim().slice(0, 120)
      }
      return `${cur || 'Biome data unavailable.'}`.slice(0, 120)
    }
    return buildSitrep(null, {})?.reply || `Scanned area (${res?.totalCreatures ?? 0} creatures nearby).`
  }
  if (name === 'what_can_i_craft') {
    if (res?.item) {
      return res.canCraft
        ? `Affirmative. Can craft up to ${res.craftableTotal} ${res.item.replace(/_/g, ' ')} (carried: ${res.craftableCarried}).`
        : `Cannot craft ${res.requestedCount} ${res.item.replace(/_/g, ' ')} (max ${res.craftableTotal}).`
    }
    const items = (res?.craftableWithStorage || []).slice(0, 5).map(e => `${e.item.replace(/_/g, ' ')} x${e.maxCount}`).join(', ')
    return items ? `Craftable: ${items}` : 'Nothing craftable from current inventory or storage.'
  }
  if (name === 'storage_manage') {
    if (res?.status === 'unloaded') return `Deposited ${res.moved} items across ${res.chestsUsed} storage chests.`
    if (res?.itemsMoved !== undefined) return `Sorted ${res.chestsScanned} chests; moved ${res.itemsMoved} items.`
    if (res?.moved !== undefined) return `Filed ${res.moved} items from dump chest.`
    if (res?.chestsScanned !== undefined) return `Scanned ${res.chestsScanned} chests.`
  }
  if (name === 'dig_quarry') {
    const dims = `${res?.width || 9}x${res?.length || 9}`
    if (res?.completed) return `Quarry complete: excavated ${dims} (${res?.dug ?? 0} blocks) down to Y=${res?.targetY ?? -58}.`
    if (res?.persistentOrder) return `Quarry started: ${dims} toward Y=${res?.targetY ?? -58} with spiral stairs (${res?.dug ?? 0} blocks cleared so far).`
    return `Excavated ${dims} quarry (${res?.dug ?? 0} blocks) down to Y=${res?.currentY ?? -58}.`
  }
  if (name === 'find_spawner') {
    if (res?.found && res.spawner?.pos) {
      const lbl = res.spawner.mobType && res.spawner.mobType !== 'unknown' ? `${res.spawner.mobType.replace(/_/g, ' ')} ` : ''
      return `Found ${lbl}spawner at (${res.spawner.pos.x}, ${res.spawner.pos.y}, ${res.spawner.pos.z}).`
    }
    const others = Array.isArray(res?.otherSpawners) && res.otherSpawners.length
      ? ` Spotted ${res.otherSpawners.length} other spawner(s).`
      : ''
    return `No matching spawner found after ${res?.steps ?? 0} steps.${others}`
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
  const spawnerMatch = lower.match(/\b(?:find|locate|search\s+for|look\s+for|hunt\s+for|strip\s*mine\s+.*\bfind)\b[^.!?\n]*?\b(?:(skel(?:e|a)?tons?|zombies?|cave[\s_]?spiders?|spiders?|blazes?|silverfish(?:es)?|magma[\s_]?cubes?)\s+)?spawners?\b|\b(?:(skel(?:e|a)?tons?|zombies?|cave[\s_]?spiders?|spiders?|blazes?|silverfish(?:es)?|magma[\s_]?cubes?)\s+)?spawner\b.*\b(?:find|locate|search|look)\b/)
  if (spawnerMatch) {
    const rawMob = spawnerMatch[1] || spawnerMatch[2] || 'any'
    const mobType = /^skel/i.test(rawMob) ? 'skeleton'
      : /^zombie/i.test(rawMob) ? 'zombie'
      : /^cave/i.test(rawMob) ? 'cave_spider'
      : /^spider/i.test(rawMob) ? 'spider'
      : /^blaze/i.test(rawMob) ? 'blaze'
      : /^silverfish/i.test(rawMob) ? 'silverfish'
      : /^magma/i.test(rawMob) ? 'magma_cube'
      : 'any'
    return { name: 'find_spawner', args: { mobType, returnToPlayer: true } }
  }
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
  if (/(?:navy\s+)?supply\s*chest.*(?:yours|operations|memory|remember|deposit|mining|\buse\b|save|register)|\b(?:set|mark|remember|register|save|add)\b.*(?:navy\s+)?supply\s*chest/.test(lower)) {
    return { name: 'manage_zones', args: { action: 'set_supply_chest' } }
  }
  if (/\b(?:rest[ro]+ck|resupply|gear\s*up)\b/.test(lower)) {
    return {
      name: 'chest_interact',
      args: {
        action: 'withdraw',
        item: 'essentials',
        ...(/\bsupply\b/.test(lower) ? { chest: 'supply' } : {})
      }
    }
  }
  if (/\b(?:set|make|mark|remember|designate)\b.*\bmine\s*(?:entrance|shaft|portal|spot|opening)\b|\bmine\s+entrance\s+(?:is\s+)?(?:at|here)\b|(?:this\s+(?:zone|area|spot)|strip\s*mine\s*(?:area|zone|spot))\b.*\b(?:strip\s*mine\s*(?:area|zone)|mining\s*operations)\b/.test(lower)) {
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
    const yRadMatch = lower.match(/\by(?:[\s-]*(?:coordinate|coord))?\s*radius\s*(?:of|:|=|-)?\s*(\d{1,3})\b/)
    const yRadius = yRadMatch ? Math.max(2, Math.min(256, Number(yRadMatch[1]))) : undefined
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
        ...(yRadius !== undefined ? { yRadius } : {}),
        ...(c ? { x: c.x, y: c.y, z: c.z } : {})
      }
    }
  }
  const resolveMentionedPlayer = (phrase) => {
    const clean = String(phrase || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    if (!clean || clean === 'me' || clean === 'here' || clean === 'us') return sender
    const candidates = new Set()
    for (const k of Object.keys(bot?.players || {})) candidates.add(k)
    for (const p of Object.values(bot?.players || {})) if (p?.username) candidates.add(p.username)
    for (const e of Object.values(bot?.entities || {})) if (e?.type === 'player' && e.username) candidates.add(e.username)
    const botSelf = String(bot?.username || '').toLowerCase()
    const list = [...candidates].filter(u => u && u.toLowerCase() !== botSelf)
    const exact = list.find(u => u.toLowerCase().replace(/[^a-z0-9]/g, '') === clean)
    if (exact) return exact
    if (clean.length >= 3) {
      const partial = list.find(u => {
        const nu = u.toLowerCase().replace(/[^a-z0-9]/g, '')
        return nu.includes(clean) || clean.includes(nu)
      })
      if (partial) return partial
    }
    return null
  }
  const followMatch = lower.match(/\bfollow(?:\s+(?:after|along\s+with))?\s+([a-z0-9_ ]{2,24}?)(?:\s+(?:please|now|around|good\s+sir|sir))?$/)
  if (/\bfollow\b/.test(lower)) {
    const targetUser = (followMatch ? resolveMentionedPlayer(followMatch[1]) : null) || sender
    return { name: 'follow_player', args: { username: targetUser, range: 3 } }
  }
  if (/\bguard\b|\bprotect\b|\bdefend\b/.test(lower)) return { name: 'guard', args: { username: sender, radius: 14 } }
  const coordGoal = extractCoordsFromText(text)
  if (coordGoal && /\b(?:go|head|walk|travel|come|move|navigate)\b/.test(lower)) {
    return { name: 'go_to_position', args: { x: coordGoal.x, y: coordGoal.y, z: coordGoal.z } }
  }
  const saveLmMatch = text.match(/\b(?:remember|save|mark)\s+(?:this(?:\s+(?:place|spot|area|location))?|here)\s+as\s+(?:the\s+)?([a-z0-9_' -]{2,40}?)(?:\s*[.!?]|$)/i)
  if (saveLmMatch && !/\b(?:supply\s*chest|mine\s*entrance|no[\s-]?dig|protected)\b/i.test(lower)) {
    const lmName = saveLmMatch[1].trim()
    const kind = /\bquarry\b/i.test(lmName) ? 'quarry'
      : /\bfarm\b/i.test(lmName) ? 'farm'
      : /\bchest\b/i.test(lmName) ? 'delivery_chest'
      : /\b(?:project|build)\b/i.test(lmName) ? 'project_site'
      : 'landmark'
    const c = extractCoordsFromText(text)
    return {
      name: 'manage_landmarks',
      args: { action: 'save', name: lmName, kind, ...(c ? { x: c.x, y: c.y, z: c.z } : {}) }
    }
  }
  if (/\b(?:list|what|show)\b.*\b(?:landmarks?|places?)\b/.test(lower)) {
    return { name: 'manage_landmarks', args: { action: 'list' } }
  }
  const remLmMatch = text.match(/\b(?:remove|delete|forget)\s+(?:the\s+)?landmark\s+(?:named\s+)?([a-z0-9_' -]{2,40}?)(?:\s*[.!?]|$)/i)
  if (remLmMatch) {
    return { name: 'manage_landmarks', args: { action: 'remove', name: remLmMatch[1].trim() } }
  }
  const scanBlocksMatch = lower.match(/\b(?:scan|scout|look)\s+(?:the\s+area\s+)?for\s+(?:any\s+)?([a-z0-9_ ]+?)(?:\s+nearby)?\??$/)
  if (scanBlocksMatch && !/\bspawner\b/.test(lower)) {
    const q = scanBlocksMatch[1].trim()
    const isBiome = /\bbiome\b/.test(q)
    return {
      name: 'scan_area',
      args: { kind: isBiome ? 'biome' : 'blocks', query: q.replace(/\bbiome\b/g, '').trim() }
    }
  }
  const craftCheckMatch = lower.match(/\bcan\s+(?:we|you)\s+(?:craft|make)\s+(?:(\d+)\s+)?([a-z0-9_ ]+?)\??$/)
  if (craftCheckMatch) {
    return {
      name: 'what_can_i_craft',
      args: { item: craftCheckMatch[2].trim().replace(/\s+/g, '_'), count: craftCheckMatch[1] ? Number(craftCheckMatch[1]) : 1 }
    }
  }
  if (/\bwhat\s+can\s+(?:we|you)\s+(?:craft|make)\b/.test(lower)) {
    return { name: 'what_can_i_craft', args: {} }
  }

  const isDeliveryCmd = /\b(?:bring|deliver)\b/.test(lower) ||
    /\b(?:fetch|get|grab)\b.*\b(?:stacks?|half\s+(?:a\s+)?stack|to\s+(?:this|that|the|my|same|project)\s+chest|(?:for|to)\s+me)\b/.test(lower)
  if (isDeliveryCmd && !/\bfood\b|\bwater\b/.test(lower)) {
    const bodyMatch = lower.match(/\b(?:bring|deliver|fetch|get|grab)\s+(?:(?:to\s+)?(?:me|us)\s+)?(.+)$/)
    if (bodyMatch) {
      let rest = bodyMatch[1].replace(/[?!.]+$/g, '').replace(/(?:\s+(?:please|thanks|right\s+now|now|quickly|navy|bot|agent|ai))+$/gi, '').trim()
      let targetType = 'player'
      let toPlayer = sender
      let landmark = null

      const chestDestMatch = rest.match(/\s+(?:to|in|into|at)\s+(?:(?:this|that|the|my|same|project)\s+)?chest\b.*$/)
      const playerOrLmDestMatch = !chestDestMatch && rest.match(/\s+(?:to|for)\s+([a-z0-9_' -]{2,32})$/)
      if (chestDestMatch) {
        targetType = 'chest'
        rest = rest.slice(0, chestDestMatch.index).trim()
      } else if (playerOrLmDestMatch) {
        const destPhrase = playerOrLmDestMatch[1].trim()
        rest = rest.slice(0, playerOrLmDestMatch.index).trim()
        if (['me', 'us', 'here'].includes(destPhrase)) {
          targetType = 'player'
          toPlayer = sender
        } else {
          const matchedP = resolveMentionedPlayer(destPhrase)
          if (matchedP) {
            targetType = 'player'
            toPlayer = matchedP
          } else {
            targetType = 'landmark'
            landmark = destPhrase
          }
        }
      } else {
        const leadPlayerMatch = rest.match(/^([a-z0-9_'-]{2,30})\s+(.+)$/)
        if (leadPlayerMatch) {
          const leadP = resolveMentionedPlayer(leadPlayerMatch[1])
          if (leadP) {
            targetType = 'player'
            toPlayer = leadP
            rest = leadPlayerMatch[2].trim()
          }
        }
      }

      const rawItem = rest
        .replace(/^(?:some|a\s+few|a\s+couple(?:\s+of)?|half\s+(?:a\s+)?stack(?:\s+of)?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?half)?\s+stacks?(?:\s+of)?|(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen)\s+(?:and\s+(?:a\s+)?half\s+)?stacks?(?:\s+of)?|(?:a\s+)?stacks?\s+and\s+(?:a\s+)?half(?:\s+of)?|\d{1,4}\s+|(?:blocks?|pieces?|items?)\s+of\s+)\s*/gi, '')
        .replace(/^\b(?:of|the|a|an|some)\s+/i, '')
        .trim()
      const normItem = normalizeDeliveryItemName(bot, rawItem)
      if (normItem) {
        const qty = parseItemQuantity(rest, normItem, bot)
        const count = qty ? qty.count : 1
        return {
          name: 'deliver_item',
          args: {
            item: normItem,
            count,
            targetType,
            toPlayer,
            ...(landmark ? { landmark } : {})
          }
        }
      }
    }
  }

  const usePickMatch = lower.match(/\b(?:min(?:e|ing)\s+with|use|switch\s+to)\s+(?:your\s+)?(copper|iron|diamond|stone)(?:\s+pickaxes?)?\b/)
  if (usePickMatch && /\b(?:pickaxe|mining|mine|faster)\b/.test(lower) && !/\?\s*$/.test(lower)) {
    return { name: 'obtain_item', args: { item: `${usePickMatch[1]}_pickaxe`, count: 2 } }
  }
  const giveAllMatch = lower.match(/\b(?:give|hand|drop|pass)\s+(?:me\s+)?all\s+(?:of\s+)?(?:your\s+)?([a-z0-9_ ]+?)(?:\s+please|\s+now)?$/)
  if (giveAllMatch) {
    const rawGive = giveAllMatch[1].trim()
    const normGive = normalizeDeliveryItemName(bot, rawGive)
    if (normGive) {
      return {
        name: 'deliver_item',
        args: { item: normGive, count: -1, targetType: 'player', toPlayer: sender }
      }
    }
  }

  const goToPlayerMatch = lower.match(/\b(?:go|head|walk|move|come|travel|run)\s+(?:over\s+)?to\s+([a-z0-9_' -]{2,30}?)(?:\s+(?:please|now|right\s+now))?$/)
  if (goToPlayerMatch) {
    const destPhrase = goToPlayerMatch[1].trim()
    const matchedPlayer = resolveMentionedPlayer(destPhrase)
    if (matchedPlayer) return { name: 'go_to_player', args: { username: matchedPlayer, range: 2 } }
    if (
      !/\b(?:me|my|location|here|position|coords?|coordinates?|disregard|ignore|override)\b/i.test(destPhrase) &&
      !/\band\b|\b(?:mine|dig|gather|chop|harvest|farm|fish|hunt|sort|unload|restock|deliver|bring|fetch|get|obtain)\b/i.test(destPhrase)
    ) {
      const cleanLm = destPhrase.replace(/^(?:the|my|your)\s+/i, '').trim()
      if (cleanLm) return { name: 'manage_landmarks', args: { action: 'go', name: cleanLm } }
    }
  }
  if (/\b(?:come(?:\s+(?:here|to me|to my\b))?|head\s+(?:here|to me)|get\s+(?:over\s+)?here|over\s+here)\b/.test(lower)) return { name: 'go_to_player', args: { username: sender, range: 2 } }
  if (/\bsleep\b|\bbed\b/.test(lower)) return { name: 'sleep_or_shelter', args: { shelter: true } }
  if (/\b(?:strip\s*mine|branch\s*mine)\b/.test(lower)) {
    const yMatch = lower.match(/\b(?:at\s+)?y(?:[\s-]*level)?\s*[:=]?\s*(-?\d{1,3})\b/)
    const depMatch = lower.match(/\bevery\s+(\d{1,3})\s*(?:items?|ores?|blocks?)?\b/)
    const totalMatch = lower.match(/\b(?:total\s+of|until\s+you\s+have(?:\s+a\s+total\s+of)?|quota\s+of|need)\s+(\d{1,4})\b/)
    const untilStopped = /\buntil\s+(?:commanded|told|asked|ordered|instructed|stopped|i\s+say)\b|\bkeep\s+strip\s*mining\b/.test(lower)
    const oreMatch = lower.match(/\b(?:for|mine)\s+(?:(\d{1,4})\s+)?(all\s+ores?|any|iron|diamond|diamonds|coal|copper|gold|redstone|lapis|emerald|quartz|debris|ancient_debris)\b/)
    const rawOre = oreMatch ? oreMatch[2].replace(/^all\s+ores?$/, 'any') : null
    const spec = rawOre ? resolveOreStripSpec(rawOre) : null
    const stackQty = /\bstacks?\b/.test(lower) ? parseItemQuantity(lower, spec?.item || 'cobblestone', bot) : null
    const explicitQty = stackQty ? stackQty.count : (totalMatch ? Number(totalMatch[1]) : (oreMatch?.[1] ? Number(oreMatch[1]) : null))
    if (untilStopped || (explicitQty && explicitQty > 32)) {
      return {
        name: 'work_order',
        args: {
          action: 'start',
          item: spec ? (spec.key === 'any' ? 'any' : spec.key) : 'any',
          targetCount: untilStopped ? 512 : explicitQty,
          depositSurplus: true,
          ...(yMatch ? { targetY: Number(yMatch[1]) } : {}),
          ...(depMatch ? { depositThreshold: Math.max(1, Number(depMatch[1])) } : {})
        }
      }
    }
    if (yMatch || depMatch || spec) {
      return {
        name: 'strip_mine',
        args: {
          ore: spec ? spec.key : 'any',
          ...(explicitQty ? { count: explicitQty } : {}),
          ...(yMatch ? { targetY: Number(yMatch[1]) } : {}),
          ...(depMatch ? { depositThreshold: Math.max(1, Number(depMatch[1])) } : {})
        }
      }
    }
    if (/\bstrip\s+mine\s+(?:down\s+here|ores|gems|all|any)\b|^\s*(?:okay\s+)?(?:strip\s*mine|branch\s*mine)\s*$/.test(lower)) {
      return { name: 'strip_mine', args: { ore: 'any' } }
    }
  }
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
  const isQuarryCmd = /\b(?:quarry|pit\s*mine|open[\s-]?pit|vertical\s+shaft)\b/.test(lower) ||
    (/\b(?:dig|excavate|mine|build|make)\b/.test(lower) && /\b(?:straight\s+down|down\s+to\s+(?:bedrock|y\s*[:=]?\s*-?\d+)|\d{1,2}\s*[x×]\s*\d{1,2}\s*(?:pit|shaft|hole|tunnel\s+(?:straight\s+)?down))\b/.test(lower))
  if (isQuarryCmd) {
    const dimMatch = lower.match(/\b(\d{1,2})\s*[x×]\s*(\d{1,2})\b/)
    const defaultSize = /\b(?:giant|huge|massive|big|large)\b/.test(lower) ? 12 : 9
    const width = dimMatch ? Math.max(3, Math.min(16, Number(dimMatch[1]))) : defaultSize
    const length = dimMatch ? Math.max(3, Math.min(16, Number(dimMatch[2]))) : defaultSize
    const yMatch = lower.match(/\by\s*[:=]?\s*(-?\d{1,3})\b/)
    const depthMatch = lower.match(/\b(\d{1,3})\s*(?:blocks?|layers?)\s*deep\b/)
    const targetY = yMatch ? Math.max(-59, Math.min(310, Number(yMatch[1]))) : (/\bbedrock\b/.test(lower) || !depthMatch ? -58 : null)
    const depth = (!yMatch && depthMatch) ? Math.max(1, Math.min(200, Number(depthMatch[1]))) : null
    const c = extractCoordsFromText(text)
    return {
      name: 'dig_quarry',
      args: {
        width,
        length,
        ...(targetY !== null ? { targetY } : {}),
        ...(depth !== null ? { depth } : {}),
        ...(c ? { x: c.x, y: c.y, z: c.z } : {}),
        staircase: true
      }
    }
  }
  if (/\bdig\b.*\btunnel\b|\btunnel\b/.test(lower)) return { name: 'terraform_area', args: { mode: 'tunnel', width: 2, height: 3, length: 8 } }
  if (/\b(?:flatten|terraform|level)\b/.test(lower)) return { name: 'terraform_area', args: { mode: 'flatten', width: 5, length: 5, height: 3 } }
  if (/\b(?:clear|excavate)\b.*\b(?:area|room|space|hill|ground|pad|land)\b/.test(lower)) return { name: 'terraform_area', args: { mode: 'clear', width: 5, length: 5, height: 3 } }
  if (/\b(?:go|start|begin|resume|do)\s+(?:strip\s*)?mining(?:\s+operations?)?\b|\bstrip\s+mine\s+(?:down\s+here|ores|gems|all|any)\b/.test(lower)) {
    return { name: 'work_order', args: { action: 'start', item: 'any', targetCount: 128, depositSurplus: true } }
  }
  const stripMatch = lower.match(/\b(?:strip\s*mine|branch\s*mine)\s+(?:(\d+)\s+)?([a-z0-9_ ]+)/)
  if (stripMatch) {
    const count = stripMatch[1] ? Number(stripMatch[1]) : 8
    const rawOre = stripMatch[2].trim().replace(/\s+/g, '_')
    const spec = resolveOreStripSpec(rawOre)
    if (spec) return { name: 'strip_mine', args: { ore: spec.key, count } }
  }
  const isQuestionLike = /^(?:what|where|how|why|who|when|which|did\s+you|have\s+you)\b/i.test(lower) || /\?\s*$/.test(lower)
  const mineAsNoun = !/\band\s+(?:mine|dig)\b/.test(lower) && /\b(?:to|at|from|in|into|of)\s+(?:(?:the|my|our|your|this|that|a)\s+(?:(?:diamond|iron|gold|coal|copper|strip|pit|main)\s+)?|(?:diamond|iron|gold|coal|copper|strip|pit|main)\s+)mine\b/.test(lower)
  if (!isQuestionLike && mineAsNoun && /\b(?:return|go|head|walk|back)\b/.test(lower)) {
    return { name: 'manage_landmarks', args: { action: 'go', name: 'mine' } }
  }
  const mineMatch = (!isQuestionLike && !mineAsNoun) ? lower.match(/\b(mine|dig|get|gather|collect|obtain|harvest)\s+(.+)$/) : null
  if (mineMatch) {
    const verb = mineMatch[1]
    const explicitMineTrip = /^(?:and\s+(?:mine|dig)\s+|to\s+(?:the\s+)?mine\s+and\s+(?:mine|dig)\s+|(?:(?:the|a)\s+)?mine\s+and\s+(?:mine|dig)\s+)/i.test(mineMatch[2])
    const body = mineMatch[2]
      .replace(/^(?:and\s+(?:mine|dig)\s+|to\s+(?:the\s+)?mine\s+and\s+(?:mine|dig)\s+|(?:(?:the|a)\s+)?mine\s+and\s+(?:mine|dig)\s+)/i, '')
      .replace(/^for\s+/i, '')
      .replace(/\s+(?:in\s+this\s+area|around\s+here|nearby|please|now|right\s+now)\b/gi, '')
      .replace(/[?!.]+$/g, '')
      .trim()
    const cleanItemText = body
      .replace(/^(?:some|a\s+few|a\s+couple(?:\s+of)?|half\s+(?:a\s+)?stack(?:\s+of)?|\d+(?:\.\d+)?(?:\s+and\s+(?:a\s+)?half)?\s+stacks?(?:\s+of)?|(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen)\s+(?:and\s+(?:a\s+)?half\s+)?stacks?(?:\s+of)?|(?:a\s+)?stacks?\s+and\s+(?:a\s+)?half(?:\s+of)?|\d{1,4}\s+)\s*/gi, '')
      .replace(/^\b(?:of|the|a|an|some|for)\s+/i, '')
      .trim()
      .replace(/\s+/g, '_')
    const item = cleanItemText === 'wood' || cleanItemText === 'logs' || cleanItemText === 'trees' ? 'log'
      : cleanItemText === 'iron' ? 'raw_iron'
      : cleanItemText === 'stone' ? 'cobblestone'
      : cleanItemText === 'diamonds' ? 'diamond'
      : normalizeDeliveryItemName(bot, cleanItemText)
    const stackQty = /\bstacks?\b|\bhalf\s+a\s+stack\b/.test(body) ? parseItemQuantity(body, item, bot) : null
    const simpleNum = body.match(/^(\d{1,4})\b/)
    const hasExplicitNum = Boolean(stackQty || simpleNum)
    const count = stackQty ? stackQty.count : (simpleNum ? Number(simpleNum[1]) : 4)
    if (item === 'log') {
      if (count > 64) return { name: 'work_order', args: { action: 'start', item: 'log', targetCount: count, depositSurplus: true } }
      return { name: 'gather_blocks', args: { item: 'log', count } }
    }
    const oreSpec = verb === 'mine' ? resolveOreStripSpec(cleanItemText) : null
    if (oreSpec && (explicitMineTrip || count > 32 || /\b(?:for\s+diamonds?|prepare\s+to\s+mine)\b/.test(lower))) {
      if (count > 32) return { name: 'work_order', args: { action: 'start', item: oreSpec.key, targetCount: count, depositSurplus: true } }
      return { name: 'strip_mine', args: { ore: oreSpec.key, count: hasExplicitNum ? count : 16 } }
    }
    const itemsByName = bot?.registry?.itemsByName
    const blocksByName = bot?.registry?.blocksByName
    const hasPopulatedRegistry = Boolean(itemsByName && Object.keys(itemsByName).length > 10)
    const looksLikeSentence = item.split('_').length > 3 || /^(?:for_|to_|from_|in_|the_|my_|our_|your_)/.test(item)
    const knownInReg = !hasPopulatedRegistry || Boolean(itemsByName[item] || blocksByName?.[item] || oreSpec || ['log', 'raw_iron', 'cobblestone', 'diamond'].includes(item))
    if (item && !looksLikeSentence && knownInReg) return { name: 'obtain_item', args: { item, count } }
  }
  return null
}

module.exports = {
  buildAddressNames,
  shouldRespondToChat,
  cleanCommandText,
  checkSocialAck,
  checkStatusQuery,
  checkPendingOfferResponse,
  isReadOnlyQuery,
  formatCommandError,
  summarizeFallbackResult,
  parseFallbackCommand
}
