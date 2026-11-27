'use strict'

/**
 * Unified tool-calling Cloud LLM client for Gemini, OpenAI, and Anthropic using Node's built-in fetch.
 */

const geminiToolsCache = new WeakMap()
const openAIToolsCache = new WeakMap()
const anthropicToolsCache = new WeakMap()

function toGeminiTools (tools) {
  if (Array.isArray(tools) && geminiToolsCache.has(tools)) return geminiToolsCache.get(tools)
  const out = [{
    functionDeclarations: tools.map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters
    }))
  }]
  if (Array.isArray(tools) && tools.length) geminiToolsCache.set(tools, out)
  return out
}

function toOpenAITools (tools) {
  if (Array.isArray(tools) && openAIToolsCache.has(tools)) return openAIToolsCache.get(tools)
  const out = tools.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters
    }
  }))
  if (Array.isArray(tools) && tools.length) openAIToolsCache.set(tools, out)
  return out
}

function toAnthropicTools (tools) {
  if (Array.isArray(tools) && anthropicToolsCache.has(tools)) return anthropicToolsCache.get(tools)
  const out = tools.map(t => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters
  }))
  if (Array.isArray(tools) && tools.length) anthropicToolsCache.set(tools, out)
  return out
}

const DEFAULT_REQUEST_TIMEOUT_MS = 12000
const GEMINI_TOTAL_DEADLINE_MS = 24000
const MODEL_COOLDOWN_MS = 300000
const MODEL_NOT_FOUND_COOLDOWN_MS = 3600000
const modelCooldowns = new Map()

function buildRequestSignal (signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeoutSignal
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal]) : signal
}

function sleepBackoff (ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('aborted'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    function onAbort () {
      clearTimeout(timer)
      reject(signal.reason || new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchWithRetry (url, init, { retries = 2, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal } = {}) {
  let lastErr
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const reqSignal = buildRequestSignal(signal, timeoutMs)
      const res = await fetch(url, { ...init, signal: reqSignal })
      if (res.ok) return await res.json()
      const body = await res.text().catch(() => '')
      const retryable = res.status === 429 || res.status === 503 || (res.status >= 500 && res.status !== 501)
      if (!retryable || attempt === retries) {
        const err = new Error(`LLM HTTP ${res.status}: ${body.slice(0, 300)}`)
        err.status = res.status
        err.retryable = retryable
        throw err
      }
      await sleepBackoff(1000 * (attempt + 1), signal)
    } catch (err) {
      if (signal?.aborted) throw err
      lastErr = err
      if (err?.retryable === false || attempt === retries) throw err
      await sleepBackoff(1000 * (attempt + 1), signal)
    }
  }
  throw lastErr
}

const GEMINI_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.1-flash-lite'
]

async function callGeminiOnce ({ apiKey, model, thinkingLevel, systemPrompt, messages, tools, signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
  const contents = messages.map(m => {
    if (m.role === 'tool_result') {
      return {
        role: 'user',
        parts: m.results.map(r => ({
          functionResponse: {
            name: r.name,
            response: { result: r.output }
          }
        }))
      }
    }
    if (m.role === 'assistant_calls') {
      const parts = []
      if (m.text) parts.push({ text: m.text })
      for (const c of m.calls) {
        const part = { functionCall: { name: c.name, args: c.args } }
        if (c.thoughtSignature) part.thoughtSignature = c.thoughtSignature
        parts.push(part)
      }
      return { role: 'model', parts }
    }
    return {
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }
  })

  const generationConfig = {
    temperature: 0.3,
    maxOutputTokens: 1024
  }
  if (/^gemini-3/i.test(model) && thinkingLevel) {
    generationConfig.thinkingConfig = { thinkingLevel }
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
  const data = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      tools: tools.length ? toGeminiTools(tools) : undefined,
      generationConfig
    })
  }, { retries: 0, timeoutMs, signal })

  const candidate = data?.candidates?.[0]
  const parts = candidate?.content?.parts || []
  const calls = []
  const texts = []
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (p.text && !p.thought) texts.push(p.text)
    if (p.functionCall) {
      calls.push({
        id: `call_${i}_${p.functionCall.name}`,
        name: p.functionCall.name,
        args: p.functionCall.args || {},
        ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {})
      })
    }
  }
  return { text: texts.join('\n').trim(), calls, finishReason: candidate?.finishReason || '' }
}

function rankGeminiCandidates (primaryModel, now = Date.now()) {
  const all = [primaryModel, ...GEMINI_FALLBACK_MODELS.filter(m => m !== primaryModel)]
  const healthy = all.filter(m => (modelCooldowns.get(m) || 0) <= now)
  const cooled = all.filter(m => (modelCooldowns.get(m) || 0) > now)
  return [...healthy, ...cooled]
}

function isTimeoutError (err) {
  const msg = String(err?.message || err || '')
  return err?.name === 'TimeoutError' || /timeout|timed out|aborted due to timeout/i.test(msg)
}

async function callGemini (payload) {
  const candidates = rankGeminiCandidates(payload.model)
  const deadline = Date.now() + (payload.totalDeadlineMs ?? GEMINI_TOTAL_DEADLINE_MS)
  let timeoutCount = 0
  let lastErr = new Error('Gemini request deadline exceeded')
  for (const model of candidates) {
    const remaining = deadline - Date.now()
    if (remaining <= 500) break
    try {
      const timeoutMs = Math.min(payload.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, remaining)
      const result = await callGeminiOnce({ ...payload, model, timeoutMs })
      modelCooldowns.delete(model)
      return result
    } catch (err) {
      if (payload.signal?.aborted) throw err
      const wrapped = new Error(`[${model}] ${err?.message || err}`)
      const timedOut = isTimeoutError(err)
      if (timedOut) {
        wrapped.name = 'TimeoutError'
        timeoutCount++
      }
      lastErr = wrapped
      const msg = String(err?.message || '')
      const is404 = /LLM HTTP 404\b/.test(msg)
      const recoverable = is404 || /LLM HTTP (?:429|500|502|503|504)\b/.test(msg) || /ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed/i.test(msg) || timedOut
      if (!recoverable) throw wrapped
      modelCooldowns.set(model, Date.now() + (is404 ? MODEL_NOT_FOUND_COOLDOWN_MS : MODEL_COOLDOWN_MS))
      if (timeoutCount >= 2 || Date.now() >= deadline) break
    }
  }
  throw lastErr
}

async function callOpenAI ({ apiKey, model, systemPrompt, messages, tools, signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
  const mapped = [{ role: 'system', content: systemPrompt }]
  for (const m of messages) {
    if (m.role === 'assistant_calls') {
      mapped.push({
        role: 'assistant',
        content: m.text || null,
        tool_calls: m.calls.map(c => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args || {}) }
        }))
      })
    } else if (m.role === 'tool_result') {
      for (const r of m.results) {
        mapped.push({
          role: 'tool',
          tool_call_id: r.id,
          content: JSON.stringify(r.output)
        })
      }
    } else {
      mapped.push({ role: m.role, content: m.content })
    }
  }

  const data = await fetchWithRetry('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages: mapped,
      tools: tools.length ? toOpenAITools(tools) : undefined,
      temperature: 0.3
    })
  }, { signal, timeoutMs })

  const msg = data?.choices?.[0]?.message || {}
  const calls = []
  for (const tc of (msg.tool_calls || [])) {
    let args = {}
    if (tc.function?.arguments) {
      try {
        args = JSON.parse(tc.function.arguments)
      } catch {
        continue
      }
    }
    if (tc.function?.name) {
      calls.push({ id: tc.id, name: tc.function.name, args: args && typeof args === 'object' ? args : {} })
    }
  }
  return { text: (msg.content || '').trim(), calls }
}

async function callAnthropic ({ apiKey, model, systemPrompt, messages, tools, signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
  const mapped = []
  for (const m of messages) {
    if (m.role === 'assistant_calls') {
      const content = []
      if (m.text) content.push({ type: 'text', text: m.text })
      for (const c of m.calls) {
        content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args || {} })
      }
      mapped.push({ role: 'assistant', content })
    } else if (m.role === 'tool_result') {
      mapped.push({
        role: 'user',
        content: m.results.map(r => ({
          type: 'tool_result',
          tool_use_id: r.id,
          content: JSON.stringify(r.output)
        }))
      })
    } else {
      mapped.push({ role: m.role, content: m.content })
    }
  }

  const data = await fetchWithRetry('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      system: systemPrompt,
      messages: mapped,
      tools: tools.length ? toAnthropicTools(tools) : undefined,
      temperature: 0.3
    })
  }, { signal, timeoutMs })

  const blocks = data?.content || []
  const calls = []
  const texts = []
  for (const b of blocks) {
    if (b.type === 'text') texts.push(b.text)
    if (b.type === 'tool_use') {
      calls.push({ id: b.id, name: b.name, args: b.input || {} })
    }
  }
  return { text: texts.join('\n').trim(), calls }
}

class LLMClient {
  /**
   * @param {{ provider: 'gemini'|'openai'|'anthropic', apiKey: string, model: string }} config
   */
  constructor (config) {
    this.provider = config.provider
    this.apiKey = config.apiKey
    this.model = config.model
    this.thinkingLevel = config.thinkingLevel || 'low'
  }

  get configured () {
    return Boolean(this.apiKey)
  }

  /**
   * Run a single tool-capable turn against the configured Cloud LLM.
   */
  async complete ({ systemPrompt, messages, tools = [], signal, timeoutMs, totalDeadlineMs }) {
    if (!this.apiKey) {
      throw new Error('LLM_API_KEY is not configured')
    }
    const payload = { apiKey: this.apiKey, model: this.model, thinkingLevel: this.thinkingLevel, systemPrompt, messages, tools, signal, timeoutMs, totalDeadlineMs }
    if (this.provider === 'gemini') return callGemini(payload)
    if (this.provider === 'openai') return callOpenAI(payload)
    if (this.provider === 'anthropic') return callAnthropic(payload)
    throw new Error(`Unsupported LLM provider: ${this.provider}`)
  }
}

module.exports = {
  LLMClient,
  callGemini,
  toGeminiTools,
  toOpenAITools,
  toAnthropicTools,
  rankGeminiCandidates,
  modelCooldowns
}
