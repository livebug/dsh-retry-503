import { randomUUID } from 'node:crypto'

export const name = 'retry-503'

const DEFAULTS = Object.freeze({
  statuses: Object.freeze([503, 429]),
  maxRetries: 10,
  initialDelayMs: 2000,
  maxDelayMs: 60000,
  jitterRatio: 0.2,
})

const MAX_TIMER_DELAY_MS = 2_147_483_647
const CONFIG_KEYS = new Set(Object.keys(DEFAULTS))

function validateConfig(config) {
  if (config === undefined || config === null) config = {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('retry-503: config must be an object')
  }
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`retry-503: unknown config key "${key}"`)
  }

  const statuses = config.statuses ?? DEFAULTS.statuses
  if (!Array.isArray(statuses) || statuses.length === 0) {
    throw new Error('retry-503: statuses must be a non-empty array of HTTP status codes')
  }
  if (statuses.some(status => !Number.isInteger(status) || status < 100 || status > 599)) {
    throw new Error('retry-503: statuses must contain integers from 100 through 599')
  }
  if (new Set(statuses).size !== statuses.length) {
    throw new Error('retry-503: statuses must not contain duplicates')
  }

  const maxRetries = config.maxRetries ?? DEFAULTS.maxRetries
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new Error('retry-503: maxRetries must be a non-negative safe integer')
  }

  const initialDelayMs = config.initialDelayMs ?? DEFAULTS.initialDelayMs
  const maxDelayMs = config.maxDelayMs ?? DEFAULTS.maxDelayMs
  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0 || initialDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`retry-503: initialDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`retry-503: maxDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (initialDelayMs > maxDelayMs) {
    throw new Error('retry-503: initialDelayMs must be less than or equal to maxDelayMs')
  }

  const jitterRatio = config.jitterRatio ?? DEFAULTS.jitterRatio
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new Error('retry-503: jitterRatio must be between 0 and 1')
  }

  return Object.freeze({
    statuses: Object.freeze([...statuses]),
    maxRetries,
    initialDelayMs,
    maxDelayMs,
    jitterRatio,
  })
}

function matchesStatus(failure, statuses) {
  if (typeof failure.status === 'number') return statuses.includes(failure.status)
  if (typeof failure.message !== 'string') return false
  const match = /^(?:HTTP\s+)?(\d{3})(?:\s*:|\s+status\b|\s*$)/i.exec(failure.message)
  return match !== null && statuses.includes(Number(match[1]))
}

function localDelay(policy, retry, random) {
  const exponent = Math.min(retry - 1, 1024)
  const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs)
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random()
  return Math.min(exponential * jitter, policy.maxDelayMs)
}

function retryDelay(policy, failure, retry, random) {
  const providerDelay = failure.providerRetryAfterMs
  if (typeof providerDelay === 'number' && Number.isFinite(providerDelay) && providerDelay > 0) {
    return Math.min(providerDelay, policy.maxDelayMs)
  }
  return localDelay(policy, retry, random)
}

function cancellableDelay(delayMs, signal) {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function normalizePayload(payload) {
  if (payload === null || typeof payload !== 'object') return undefined
  if (payload.agent?.session === undefined || payload.signal === undefined) return undefined

  // DSH 0.4 renamed the failure hook to `agent/request-finish` and moved the
  // provider and failure under `config` and `reason`.
  if ('reason' in payload) {
    const reason = payload.reason
    if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return undefined
    const failure = reason.failure
    const provider = payload.config?.provider
    if (failure === undefined || typeof provider !== 'string') return undefined
    return {
      agent: payload.agent,
      turn: payload.turn,
      step: payload.step,
      provider,
      failure,
      signal: payload.signal,
    }
  }

  if (payload.failure === undefined || typeof payload.provider !== 'string') return undefined
  return {
    agent: payload.agent,
    turn: payload.turn,
    step: payload.step,
    provider: payload.provider,
    failure: payload.failure,
    signal: payload.signal,
  }
}

export function apply(ctx, config) {
  const policy = validateConfig(config)
  const policyKey = JSON.stringify([
    'retry-503',
    policy.statuses,
    policy.maxRetries,
    policy.initialDelayMs,
    policy.maxDelayMs,
    policy.jitterRatio,
  ])
  const lifetime = new AbortController()
  const active = new Set()
  const random = Math.random

  async function readSessionEvents(session) {
    if (typeof session.readEvents === 'function') return await session.readEvents()
    if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
    throw new Error('retry-503: session exposes no event reader')
  }

  async function readRetryState(agent, provider, turn, step) {
    let events
    try {
      events = await readSessionEvents(agent.session)
    } catch (error) {
      ctx.logger.warn('retry-503: could not read session events; starting a fresh retry chain: %o', error)
      return { retry: 0, retryId: undefined }
    }
    let retry = 0
    let retryId
    for (const event of events) {
      if (event.type !== 'llm/retry') continue
      const data = event.data
      if (data.provider !== provider || data.turn !== turn || data.step !== step) continue
      if (data.retry >= retry) {
        retry = data.retry
        retryId = data.retryId
      }
    }
    return { retry, retryId }
  }

  async function recover(payload, next) {
    const { agent, turn, step, provider, failure, signal } = payload
    if (!matchesStatus(failure, policy.statuses)) return next()
    if (policy.maxRetries === 0) return next()
    if (signal.aborted || lifetime.signal.aborted) return next()

    // Let any downstream recovery policy decide first. This makes the budget
    // count retries made by listeners registered before or after this plugin.
    let downstream
    try {
      downstream = await next()
    } catch (error) {
      ctx.logger.warn('retry-503: downstream recovery failed; continuing with 503 recovery: %o', error)
    }
    if (downstream?.kind === 'retry') return downstream
    if (signal.aborted || lifetime.signal.aborted) return downstream

    const state = await readRetryState(agent, provider, turn, step)
    if (signal.aborted || lifetime.signal.aborted) return downstream
    if (state.retry >= policy.maxRetries) return downstream

    const retry = state.retry + 1
    const retryId = state.retryId ?? randomUUID()
    const delayMs = retryDelay(policy, failure, retry, random)
    agent.session.append('llm/retry', {
      retryId,
      turn,
      step,
      provider,
      mode: 'normal',
      policyKey,
      retry,
      maxRetries: policy.maxRetries,
      delayMs,
      failure,
    })

    const fusedSignal = AbortSignal.any([signal, lifetime.signal])
    const waited = await cancellableDelay(delayMs, fusedSignal)
    if (!waited || signal.aborted || lifetime.signal.aborted) return
    agent.session.append('llm/retry-started', { retryId, turn, step, retry })
    return { kind: 'retry' }
  }

  function track(payload, next) {
    const operation = recover(payload, next)
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  function onRequestError(payload, next) {
    const normalized = normalizePayload(payload)
    return normalized === undefined ? next() : track(normalized, next)
  }

  // 0.2 and 0.3 dispatch `agent/request-error`; 0.4 dispatches
  // `agent/request-finish` for every finished attempt. Registering both keeps
  // one implementation working across the supported DSH versions.
  const disposeError = ctx.on('agent/request-error', onRequestError)
  const disposeFinish = ctx.on('agent/request-finish', onRequestError)

  ctx.effect(() => async () => {
    disposeError()
    disposeFinish()
    lifetime.abort(new Error('retry-503 plugin disposed'))
    await Promise.allSettled([...active])
  }, 'retry-503: abort and drain active retries')
}
