'use strict'
const fs = require('fs')
const path = require('path')

const DEFAULT_MODELS = {
  gemini: 'gemini-3.5-flash-lite',
  openai: 'gpt-4.1-mini',
  anthropic: 'claude-sonnet-4-20250514'
}

/**
 * Minimal .env loader (does not overwrite variables already set in process.env).
 * @param {string} [filePath]
 */
function loadEnvFile (filePath = path.resolve(__dirname, '..', '.env')) {
  if (!fs.existsSync(filePath)) return
  const raw = fs.readFileSync(filePath, 'utf8')
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (process.env[key] === undefined) process.env[key] = val
  }
}

function parseBool (value, fallback) {
  if (value === undefined || value === '') return fallback
  return /^(1|true|yes|on)$/i.test(String(value).trim())
}

function parseNum (value, fallback) {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function parseList (value) {
  if (!value || !String(value).trim()) return []
  return String(value).split(',').map(s => s.trim()).filter(Boolean)
}

/**
 * Build runtime configuration from environment variables.
 * @param {Record<string, string | undefined>} [env]
 */
function loadConfig (env = process.env) {
  const provider = String(env.LLM_PROVIDER || 'gemini').trim().toLowerCase()
  if (!DEFAULT_MODELS[provider]) {
    throw new Error(`Unsupported LLM_PROVIDER '${provider}'. Expected one of: gemini, openai, anthropic`)
  }
  const auth = String(env.AUTH_MODE || 'microsoft').trim().toLowerCase()
  const transport = env.TRANSPORT ? String(env.TRANSPORT).trim().toLowerCase() : undefined
  const host = env.HOST ? String(env.HOST).trim() : undefined
  const port = parseNum(env.PORT, 19132)

  return {
    auth,
    transport,
    host,
    port,
    username: String(env.BOT_USERNAME || 'BedbooAI').trim(),
    version: String(env.BEDROCK_VERSION || '1.26.60').trim(),
    profilesFolder: path.resolve(__dirname, '..', env.PROFILES_FOLDER || '.auth-cache'),
    realmId: env.REALM_ID ? Number(env.REALM_ID) : undefined,
    realmInvite: env.REALM_INVITE ? String(env.REALM_INVITE).trim() : undefined,
    realmName: env.REALM_NAME ? String(env.REALM_NAME).trim() : undefined,
    beddUrl: env.BEDD_URL ? String(env.BEDD_URL).trim() : undefined,
    beddToken: env.BEDD_TOKEN ? String(env.BEDD_TOKEN).trim() : undefined,
    llm: {
      provider,
      apiKey: env.LLM_API_KEY ? String(env.LLM_API_KEY).trim() : '',
      model: env.LLM_MODEL ? String(env.LLM_MODEL).trim() : DEFAULT_MODELS[provider],
      thinkingLevel: String(env.GEMINI_THINKING_LEVEL || 'low').trim().toLowerCase()
    },
    botTrigger: env.BOT_TRIGGER ? String(env.BOT_TRIGGER).trim() : '',
    botAliases: parseList(env.BOT_ALIASES),
    respondToAllChat: parseBool(env.RESPOND_TO_ALL_CHAT, false),
    owners: parseList(env.OWNER_USERNAMES),
    autonomousPlay: parseBool(env.AUTONOMOUS_PLAY, true),
    idleUseLlm: parseBool(env.IDLE_USE_LLM, false),
    idleDelayMs: parseNum(env.IDLE_DELAY_MS, 8000),
    idleTestMode: parseBool(env.IDLE_TEST_MODE, false) || parseBool(env.IDLE_TEST_BATTERY, false),
    idleTestBattery: parseBool(env.IDLE_TEST_BATTERY, false),
    idleTestRadius: Math.max(16, parseNum(env.IDLE_TEST_RADIUS, parseBool(env.IDLE_TEST_BATTERY, false) ? 72 : 48)),
    idleTestLogMs: Math.max(10000, parseNum(env.IDLE_TEST_LOG_MS, parseBool(env.IDLE_TEST_BATTERY, false) ? 30000 : 60000)),
    joinGreeting: parseBool(env.JOIN_GREETING, true),
    joinStandbyMs: parseNum(env.JOIN_STANDBY_MS, 45000),
    stayNearPlayers: parseBool(env.STAY_NEAR_PLAYERS, true),
    maxWanderRadius: parseNum(env.MAX_WANDER_RADIUS, 48),
    announceErrors: parseBool(env.ANNOUNCE_ERRORS, true),
    autoLight: parseBool(env.AUTO_LIGHT, true),
    autoSortDump: parseBool(env.AUTO_SORT_DUMP, true),
    autoSleep: parseBool(env.AUTO_SLEEP, true),
    autoReconnect: parseBool(env.AUTO_RECONNECT, true)
  }
}

module.exports = { loadEnvFile, loadConfig, DEFAULT_MODELS }
