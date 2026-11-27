'use strict'
const fs = require('fs')
const path = require('path')
const { loadEnvFile, loadConfig } = require('./config')
const { connectAgent } = require('./connect')
const { LLMClient } = require('./llm')
const { RealmBrain } = require('./brain')

const ANSI_RE = /\x1b\[[0-9;]*m/g

/**
 * Create a rotating plain-text log writer backed by `fs.appendFileSync` (no persistent Windows file lock).
 */
function createRotatingLog ({
  filePath = path.resolve(__dirname, '..', 'navy.log'),
  maxBytes = 2 * 1024 * 1024,
  maxFiles = 3
} = {}) {
  let bytesWritten = 0
  try {
    bytesWritten = fs.statSync(filePath).size
  } catch {}

  const rotate = () => {
    try {
      for (let i = maxFiles - 1; i >= 1; i--) {
        const src = `${filePath}.${i}`
        const dst = `${filePath}.${i + 1}`
        if (fs.existsSync(src)) {
          if (i === maxFiles - 1 && fs.existsSync(dst)) fs.rmSync(dst, { force: true })
          fs.renameSync(src, dst)
        }
      }
      if (fs.existsSync(filePath)) fs.renameSync(filePath, `${filePath}.1`)
      bytesWritten = 0
    } catch {}
  }

  const write = (chunk) => {
    if (chunk === undefined || chunk === null) return
    const text = (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)).replace(ANSI_RE, '')
    if (!text) return
    try {
      if (bytesWritten >= maxBytes) rotate()
      fs.appendFileSync(filePath, text, 'utf8')
      bytesWritten += Buffer.byteLength(text, 'utf8')
    } catch {}
  }

  const attachProcess = () => {
    const origOut = process.stdout.write.bind(process.stdout)
    const origErr = process.stderr.write.bind(process.stderr)
    process.stdout.write = (chunk, encoding, cb) => {
      write(chunk)
      return origOut(chunk, encoding, cb)
    }
    process.stderr.write = (chunk, encoding, cb) => {
      write(chunk)
      return origErr(chunk, encoding, cb)
    }
    return () => {
      process.stdout.write = origOut
      process.stderr.write = origErr
    }
  }

  return { filePath, write, rotate, attachProcess, close: () => {} }
}

async function main () {
  const logFile = createRotatingLog()
  const detachLog = logFile.attachProcess()
  logFile.write(`\n=== Navy session started ${new Date().toISOString()} ===\n`)

  loadEnvFile()
  const config = loadConfig()
  const llm = new LLMClient(config.llm)

  let shuttingDown = false
  let activeAgent = null
  let activeBrain = null

  const shutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\n[realm-ai] Shutting down (${signal})...`)
    try { activeBrain?.stop() } catch {}
    try { await activeAgent?.stop('shutdown') } catch {}
    detachLog()
    logFile.close()
    process.exit(0)
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  let backoffMs = 5000
  while (!shuttingDown) {
    try {
      console.log(`[realm-ai] Connecting to ${config.host ? `${config.host}:${config.port}` : 'Minecraft Bedrock Realm'} (version family ${config.version}, auth=${config.auth})...`)
      const agent = await connectAgent(config, (line) => console.log(line))
      activeAgent = agent
      backoffMs = 5000

      const brain = new RealmBrain({ agent, llm, config, log: (line) => console.log(line) })
      activeBrain = brain
      brain.start()

      await new Promise((resolve) => {
        agent.bot.once('end', (reason) => {
          console.log(`[realm-ai] Disconnected: ${reason}`)
          resolve()
        })
      })

      brain.stop()
      activeBrain = null
      activeAgent = null
    } catch (err) {
      console.error(`[realm-ai] Connection/session error: ${err.message}`)
    }

    if (shuttingDown || !config.autoReconnect) break
    console.log(`[realm-ai] Reconnecting in ${Math.round(backoffMs / 1000)}s...`)
    await new Promise((resolve) => setTimeout(resolve, backoffMs))
    backoffMs = Math.min(60000, backoffMs * 2)
  }
  detachLog()
  logFile.close()
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}

module.exports = { main, createRotatingLog }
