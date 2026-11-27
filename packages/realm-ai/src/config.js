'use strict'
const fs = require('fs')
const path = require('path')

const DEFAULT_MODELS = {
  gemini: 'gemini-3.5-flash-lite',
  openai: 'gpt-4.1-mini',
  anthropic: 'claude-sonnet-4-20250514'
}

const VALID_AUTH_MODES = new Set(['microsoft', 'offline'])
const VALID_TRANSPORTS = new Set(['raknet', 'bedd', 'nethernet'])
const VALID_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'none', 'off'])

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
  if (!VALID_AUTH_MODES.has(auth)) {
    throw new Error(`Unsupported AUTH_MODE '${auth}'. Expected one of: microsoft, offline`)
  }
  const transport = env.TRANSPORT ? String(env.TRANSPORT).trim().toLowerCase() : undefined
  if (transport !== undefined && !VALID_TRANSPORTS.has(transport)) {
    throw new Error(`Unsupported TRANSPORT '${transport}'. Expected one of: raknet, bedd, nethernet`)
  }
  const host = env.HOST ? String(env.HOST).trim() : undefined

  let port = 19132
  if (env.PORT !== undefined && String(env.PORT).trim() !== '') {
    const parsedPort = Number(String(env.PORT).trim())
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error(`Invalid PORT '${env.PORT}'. Expected an integer between 1 and 65535`)
    }
    port = parsedPort
  }

  let realmId
  if (env.REALM_ID !== undefined && String(env.REALM_ID).trim() !== '') {
    const parsedRealmId = Number(String(env.REALM_ID).trim())
    if (!Number.isInteger(parsedRealmId) || parsedRealmId <= 0) {
      throw new Error(`Invalid REALM_ID '${env.REALM_ID}'. Expected a positive integer`)
    }
    realmId = parsedRealmId
  }

  const beddUrl = env.BEDD_URL ? String(env.BEDD_URL).trim() : undefined
  const beddToken = env.BEDD_TOKEN ? String(env.BEDD_TOKEN).trim() : undefined
  if (Boolean(beddUrl) !== Boolean(beddToken)) {
    throw new Error('BEDD_URL and BEDD_TOKEN must both be set together when specifying an explicit BeDD endpoint')
  }

  const thinkingLevel = String(env.GEMINI_THINKING_LEVEL || 'low').trim().toLowerCase()
  if (!VALID_THINKING_LEVELS.has(thinkingLevel)) {
    throw new Error(`Unsupported GEMINI_THINKING_LEVEL '${thinkingLevel}'. Expected one of: minimal, low, medium, high, none, off`)
  }

  return {
    auth,
    transport,
    host,
    port,
    username: String(env.BOT_USERNAME || 'BedbooAI').trim(),
    version: String(env.BEDROCK_VERSION || '1.26.60').trim(),
    profilesFolder: path.resolve(__dirname, '..', env.PROFILES_FOLDER || '.auth-cache'),
    realmId,
    realmInvite: env.REALM_INVITE ? String(env.REALM_INVITE).trim() : undefined,
    realmName: env.REALM_NAME ? String(env.REALM_NAME).trim() : undefined,
    beddUrl,
    beddToken,
    llm: {
      provider,
      apiKey: env.LLM_API_KEY ? String(env.LLM_API_KEY).trim() : '',
      model: env.LLM_MODEL ? String(env.LLM_MODEL).trim() : DEFAULT_MODELS[provider],
      thinkingLevel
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
    supplyAlertIntervalMs: Math.max(0, parseNum(env.SUPPLY_ALERT_INTERVAL_MS, 600000)),
    autoLight: parseBool(env.AUTO_LIGHT, true),
    autoSortDump: parseBool(env.AUTO_SORT_DUMP, true),
    autoSleep: parseBool(env.AUTO_SLEEP, true),
    autoReconnect: parseBool(env.AUTO_RECONNECT, true)
  }
}

module.exports = { loadEnvFile, loadConfig, DEFAULT_MODELS }
