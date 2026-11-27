'use strict'
const fs = require('fs')
const path = require('path')
const { loadEnvFile, loadConfig } = require('./config')
const { connectAgent } = require('./connect')
const { LLMClient } = require('./llm')
const { RealmBrain } = require('./brain')

const ANSI_RE = /\x1b\[[0-9;]*m/g

/**
 * Create a rotating plain-text log writer with async buffered flushes, sync flush on close,
 * and Windows-safe rotation backoff (never holds a persistent file lock or thrashes on EBUSY).
 */
function createRotatingLog ({
  filePath = path.resolve(__dirname, '..', 'navy.log'),
  maxBytes = 2 * 1024 * 1024,
  maxFiles = 3,
  flushIntervalMs = 250
} = {}) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
  } catch {}

  let bytesWritten = 0
  try {
    bytesWritten = fs.statSync(filePath).size
  } catch {}

  let rotateCooldownUntil = 0
  const queue = []
  let flushTimer = null
  let flushing = false
  let closed = false

  const rotate = () => {
    const now = Date.now()
    if (now < rotateCooldownUntil) return false
    try {
      for (let i = maxFiles - 1; i >= 1; i--) {
        const src = `${filePath}.${i}`
        const dst = `${filePath}.${i + 1}`
        if (fs.existsSync(src)) {
          if (fs.existsSync(dst)) fs.rmSync(dst, { force: true })
          fs.renameSync(src, dst)
        }
      }
      if (fs.existsSync(filePath)) {
        const firstArchive = `${filePath}.1`
        if (fs.existsSync(firstArchive)) fs.rmSync(firstArchive, { force: true })
        fs.renameSync(filePath, firstArchive)
      }
      bytesWritten = 0
      return true
    } catch {
      rotateCooldownUntil = now + 60000
      return false
    }
  }

  const flushSync = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (!queue.length) return
    const items = queue.splice(0)
    let batch = ''
    const commitBatch = () => {
      if (!batch) return
      try {
        fs.appendFileSync(filePath, batch, 'utf8')
        bytesWritten += Buffer.byteLength(batch, 'utf8')
      } catch {}
      batch = ''
    }
    for (const text of items) {
      if (bytesWritten + Buffer.byteLength(batch, 'utf8') >= maxBytes) {
        commitBatch()
        rotate()
      }
      batch += text
    }
    commitBatch()
  }

  const flushAsync = async () => {
    flushTimer = null
    if (flushing || closed || !queue.length) return
    flushing = true
    try {
      while (queue.length && !closed) {
        if (bytesWritten >= maxBytes) rotate()
        let batch = ''
        let projected = bytesWritten
        while (queue.length) {
          if (projected >= maxBytes && batch.length > 0) break
          const next = queue.shift()
          batch += next
          projected += Buffer.byteLength(next, 'utf8')
        }
        if (batch) {
          try {
            await fs.promises.appendFile(filePath, batch, 'utf8')
            bytesWritten += Buffer.byteLength(batch, 'utf8')
          } catch {}
        }
      }
    } finally {
      flushing = false
      if (queue.length && !closed && !flushTimer) {
        flushTimer = setTimeout(flushAsync, flushIntervalMs)
        flushTimer.unref?.()
      }
    }
  }

  const write = (chunk, encoding) => {
    if (closed || chunk === undefined || chunk === null) return
    const raw = Buffer.isBuffer(chunk)
      ? chunk.toString(typeof encoding === 'string' && encoding !== 'buffer' ? encoding : 'utf8')
      : String(chunk)
    const text = raw.replace(ANSI_RE, '')
    if (!text) return
    queue.push(text)
    if (flushIntervalMs <= 0) {
      flushSync()
    } else if (!flushTimer && !flushing) {
      flushTimer = setTimeout(flushAsync, flushIntervalMs)
      flushTimer.unref?.()
    }
  }

  const attachProcess = () => {
    const origOut = process.stdout.write.bind(process.stdout)
    const origErr = process.stderr.write.bind(process.stderr)
    process.stdout.write = (chunk, encoding, cb) => {
      write(chunk, encoding)
      return origOut(chunk, encoding, cb)
    }
    process.stderr.write = (chunk, encoding, cb) => {
      write(chunk, encoding)
      return origErr(chunk, encoding, cb)
    }
    return () => {
      process.stdout.write = origOut
      process.stderr.write = origErr
    }
  }

  const close = () => {
    flushSync()
    closed = true
  }

  return { filePath, write, rotate, flushSync, attachProcess, close }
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
  let reconnectAbort = null

  const shutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    reconnectAbort?.abort()
    const hardExit = setTimeout(() => {
      try { logFile.close() } catch {}
      process.exit(1)
    }, 5000)
    hardExit.unref?.()
    console.log(`\n[realm-ai] Shutting down (${signal})...`)
    try { activeBrain?.stop() } catch {}
    try { activeBrain?.memory?.flush?.() } catch {}
    try { await activeAgent?.stop('shutdown') } catch {}
    clearTimeout(hardExit)
    detachLog()
    logFile.close()
    process.exit(0)
  }

  const onUncaught = (err) => {
    console.error(`[realm-ai] Uncaught exception: ${err?.stack || err}`)
    logFile.flushSync()
  }
  const onUnhandled = (reason) => {
    console.error(`[realm-ai] Unhandled rejection: ${reason?.stack || reason}`)
    logFile.flushSync()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)

  let backoffMs = 5000
  while (!shuttingDown) {
    let agent = null
    let brain = null
    const sessionStartedAt = Date.now()
    try {
      console.log(`[realm-ai] Connecting to ${config.host ? `${config.host}:${config.port}` : 'Minecraft Bedrock Realm'} (version family ${config.version}, auth=${config.auth})...`)
      agent = await connectAgent(config, (line) => console.log(line))
      activeAgent = agent

      brain = new RealmBrain({ agent, llm, config, log: (line) => console.log(line) })
      activeBrain = brain
      brain.start()

      if (!agent.bot?._client?.ended) {
        await new Promise((resolve) => {
          const onEnd = (reason) => {
            console.log(`[realm-ai] Disconnected: ${reason}`)
            resolve()
          }
          agent.bot.once('end', onEnd)
          if (agent.bot?._client?.ended) {
            agent.bot.removeListener('end', onEnd)
            resolve()
          }
        })
      }

      if (Date.now() - sessionStartedAt >= 30000) {
        backoffMs = 5000
      }
    } catch (err) {
      console.error(`[realm-ai] Connection/session error: ${err.message}`)
    } finally {
      try { brain?.stop() } catch {}
      try { brain?.memory?.flush?.() } catch {}
      try { await agent?.stop('disconnected') } catch {}
      if (activeBrain === brain) activeBrain = null
      if (activeAgent === agent) activeAgent = null
    }

    if (shuttingDown || !config.autoReconnect) break
    console.log(`[realm-ai] Reconnecting in ${Math.round(backoffMs / 1000)}s...`)
    reconnectAbort = new AbortController()
    const abortCtrl = reconnectAbort
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        abortCtrl.signal.removeEventListener('abort', onAbort)
        resolve()
      }, backoffMs)
      function onAbort () {
        clearTimeout(t)
        resolve()
      }
      abortCtrl.signal.addEventListener('abort', onAbort, { once: true })
    })
    reconnectAbort = null
    backoffMs = Math.min(60000, backoffMs * 2)
  }
  process.removeListener('uncaughtException', onUncaught)
  process.removeListener('unhandledRejection', onUnhandled)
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
