'use strict'
const { Agent } = require('@bedboo/agent')

/**
 * Pick a Realm from the Microsoft account's Realms list.
 * Matches REALM_ID, REALM_NAME, or falls back to the first open Realm.
 */
function createRealmPicker ({ realmName, log = console.log } = {}) {
  return (realms) => {
    if (!Array.isArray(realms) || !realms.length) {
      throw new Error('No Minecraft Realms found for this Microsoft account. Make sure the bot account owns or accepted an invite to the Realm.')
    }
    log('[realms] Available Realms:')
    for (const r of realms) {
      log(`  - id=${r.id} name="${r.name}" state=${r.state} owner=${r.owner}`)
    }
    if (realmName) {
      const lower = realmName.toLowerCase()
      const exact = realms.find(r => String(r.name || '').toLowerCase() === lower)
      const partial = realms.find(r => String(r.name || '').toLowerCase().includes(lower))
      const match = exact || partial
      if (!match) {
        throw new Error(`No Realm matched REALM_NAME="${realmName}". See available Realms listed above.`)
      }
      log(`[realms] Selected Realm "${match.name}" (id=${match.id})`)
      return match
    }
    const open = realms.find(r => String(r.state || '').toUpperCase() === 'OPEN') || realms[0]
    log(`[realms] Selected Realm "${open.name}" (id=${open.id})`)
    return open
  }
}

/**
 * Build Agent.create(...) options for either a Bedrock Realm, a Be.D.D. real client, or a direct BDS.
 * @param {ReturnType<import('./config').loadConfig>} config
 * @param {(line: string) => void} [log]
 */
function buildAgentOptions (config, log = console.log) {
  const botOptions = {
    auth: config.auth,
    version: config.version,
    profilesFolder: config.profilesFolder,
    onMsaCode: (data) => {
      log('\n=== MICROSOFT SIGN-IN REQUIRED FOR BOT ACCOUNT ===')
      log(`1. Open: ${data.verification_uri}`)
      log(`2. Enter code: ${data.user_code}`)
      log('==================================================\n')
    }
  }

  if (config.transport) {
    botOptions.transport = config.transport
  }

  if (config.transport === 'bedd') {
    botOptions.bedd = (config.beddUrl && config.beddToken)
      ? { url: config.beddUrl, token: config.beddToken }
      : {}
  } else if (!config.host) {
    // Realm mode via bedrock-protocol's prismarine-realms integration
    if (config.auth !== 'microsoft') {
      throw new Error("Connecting to a Realm requires AUTH_MODE=microsoft (set HOST=<ip> only for offline BDS).")
    }
    if (config.realmId) {
      botOptions.realms = { realmId: config.realmId }
    } else if (config.realmInvite) {
      botOptions.realms = { realmInvite: config.realmInvite }
    } else {
      botOptions.realms = { pickRealm: createRealmPicker({ realmName: config.realmName, log }) }
    }
  }

  return {
    host: config.host,
    port: config.port,
    username: config.username,
    botOptions,
    safety: true,
    autoEat: true,
    keepFed: true,
    recoverItems: true,
    rest: config.autoSleep,
    shelter: false,
    log
  }
}

/**
 * Connect and spawn the @bedboo/agent instance.
 * @param {ReturnType<import('./config').loadConfig>} config
 * @param {(line: string) => void} [log]
 */
async function connectAgent (config, log = console.log) {
  const opts = buildAgentOptions(config, log)
  return Agent.create(opts)
}

module.exports = { createRealmPicker, buildAgentOptions, connectAgent }
