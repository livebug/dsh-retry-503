import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'

function createHarness() {
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    effect(factory) {
      cleanups.push(factory())
    },
    logger: {
      warn() {},
    },
  }
  return {
    ctx,
    async dispose() {
      while (cleanups.length > 0) await cleanups.pop()()
    },
    listener(event) {
      const listener = listeners.get(event)
      assert.ok(listener, `listener for ${event}`)
      return listener
    },
  }
}

function createSession(id) {
  const events = []
  return {
    id,
    events,
    get seq() {
      return events.length
    },
    async readEvents() {
      return [...events]
    },
    append(type, data) {
      const event = { type, data, seq: events.length, time: Date.now() }
      events.push(event)
      return event
    },
  }
}

function createLegacySession(id) {
  const session = createSession(id)
  delete session.readEvents
  session.snapshotEvents = () => [...session.events]
  return session
}

function failure(overrides = {}) {
  return {
    message: '503: {"message":"The service is temporarily unavailable.","type":"invalid_request_error","code":"21201"}',
    code: 'INVALID_REQUEST',
    status: 503,
    ...overrides,
  }
}

function payloadFor(session, overrides = {}) {
  return {
    agent: { session },
    turn: 1,
    step: 1,
    provider: 'scnet',
    failure: failure(),
    signal: new AbortController().signal,
    ...overrides,
  }
}

function payloadForFinish(session, overrides = {}) {
  return {
    agent: { session },
    turn: 1,
    step: 1,
    attemptId: 'attempt-1',
    config: { provider: 'scnet', model: 'test-model' },
    reason: { kind: 'error', failure: failure() },
    startTime: 0,
    endTime: 1,
    retryPolicy: undefined,
    signal: new AbortController().signal,
    ...overrides,
  }
}

const fastConfig = {
  maxRetries: 2,
  initialDelayMs: 5,
  maxDelayMs: 10,
  jitterRatio: 0,
}

test('retries a 503 and reuses the retry chain', async () => {
  const harness = createHarness()
  apply(harness.ctx, fastConfig)
  const listener = harness.listener('agent/request-error')
  const session = createSession('session-1')
  const payload = payloadFor(session)
  let nextCalls = 0
  const next = async () => {
    nextCalls++
    return undefined
  }

  assert.deepEqual(await listener(payload, next), { kind: 'retry' })
  assert.equal(nextCalls, 1)
  assert.equal(session.events[0].type, 'llm/retry')
  assert.equal(session.events[0].data.retry, 1)
  assert.equal(session.events[0].data.maxRetries, 2)
  assert.equal(session.events[1].type, 'llm/retry-started')
  const retryId = session.events[0].data.retryId

  assert.deepEqual(await listener(payload, next), { kind: 'retry' })
  assert.equal(session.events[2].data.retry, 2)
  assert.equal(session.events[2].data.retryId, retryId)
  assert.equal(session.events[3].type, 'llm/retry-started')
  assert.equal(nextCalls, 2)

  assert.equal(await listener(payload, next), undefined)
  assert.equal(nextCalls, 3)
  await harness.dispose()
})

test('delegates non-matching statuses', async () => {
  const harness = createHarness()
  apply(harness.ctx, fastConfig)
  const listener = harness.listener('agent/request-error')
  const session = createSession('session-2')
  let nextCalls = 0
  const result = await listener(
    payloadFor(session, { failure: failure({ status: 500, code: 'SERVER' }) }),
    async () => {
      nextCalls++
      return undefined
    },
  )
  assert.equal(result, undefined)
  assert.equal(nextCalls, 1)
  assert.equal(session.events.length, 0)
  await harness.dispose()
})

test('retries a 429 by default', async () => {
  const harness = createHarness()
  apply(harness.ctx, fastConfig)
  const listener = harness.listener('agent/request-error')
  const session = createSession('session-429')
  const result = await listener(
    payloadFor(session, {
      failure: failure({
        message: '429: {"message":"Rate limit reached","type":"rate_limit_error","code":"429"}',
        code: 'RATE_LIMIT',
        status: 429,
      }),
    }),
    async () => undefined,
  )
  assert.deepEqual(result, { kind: 'retry' })
  assert.equal(session.events[0].data.failure.status, 429)
  assert.equal(session.events[0].data.failure.code, 'RATE_LIMIT')
  assert.equal(session.events[0].data.retry, 1)
  await harness.dispose()
})

test('handles the 0.4 request-finish failure payload', async () => {
  const harness = createHarness()
  apply(harness.ctx, fastConfig)
  const listener = harness.listener('agent/request-finish')
  const session = createSession('session-0.4')
  const result = await listener(payloadForFinish(session), async () => undefined)
  assert.deepEqual(result, { kind: 'retry' })
  assert.equal(session.events[0].type, 'llm/retry')
  assert.equal(session.events[0].data.provider, 'scnet')
  assert.equal(session.events[0].data.failure.status, 503)
  await harness.dispose()
})

test('ignores successful 0.4 request-finish payloads', async () => {
  const harness = createHarness()
  apply(harness.ctx, fastConfig)
  const listener = harness.listener('agent/request-finish')
  const session = createSession('session-0.4-stop')
  let nextCalls = 0
  const result = await listener(
    payloadForFinish(session, { reason: { kind: 'stop' } }),
    async () => {
      nextCalls++
      return undefined
    },
  )
  assert.equal(result, undefined)
  assert.equal(nextCalls, 1)
  assert.equal(session.events.length, 0)
  await harness.dispose()
})

test('falls back to snapshotEvents on 0.2 sessions', async () => {
  const harness = createHarness()
  apply(harness.ctx, fastConfig)
  const listener = harness.listener('agent/request-error')
  const session = createLegacySession('session-0.2')
  const payload = payloadFor(session)
  assert.deepEqual(await listener(payload, async () => undefined), { kind: 'retry' })
  assert.deepEqual(await listener(payload, async () => undefined), { kind: 'retry' })
  assert.equal(session.events[0].data.retry, 1)
  assert.equal(session.events[2].data.retry, 2)
  assert.equal(session.events[0].data.retryId, session.events[2].data.retryId)
  await harness.dispose()
})

test('honors a downstream retry decision', async () => {
  const harness = createHarness()
  apply(harness.ctx, fastConfig)
  const listener = harness.listener('agent/request-error')
  const session = createSession('session-3')
  const result = await listener(payloadFor(session), async () => ({ kind: 'retry' }))
  assert.deepEqual(result, { kind: 'retry' })
  assert.equal(session.events.length, 0)
  await harness.dispose()
})

test('accepts a leading HTTP 503 in the message when status is absent', async () => {
  const harness = createHarness()
  apply(harness.ctx, fastConfig)
  const listener = harness.listener('agent/request-error')
  const session = createSession('session-4')
  const result = await listener(
    payloadFor(session, {
      failure: failure({ status: undefined, message: '503 status code (no body)' }),
    }),
    async () => undefined,
  )
  assert.deepEqual(result, { kind: 'retry' })
  await harness.dispose()
})

test('does not treat an unrelated message containing 503 as an HTTP status', async () => {
  const harness = createHarness()
  apply(harness.ctx, fastConfig)
  const listener = harness.listener('agent/request-error')
  const session = createSession('session-5')
  const result = await listener(
    payloadFor(session, {
      failure: failure({ status: undefined, message: 'processed 503 tokens before failing' }),
    }),
    async () => undefined,
  )
  assert.equal(result, undefined)
  assert.equal(session.events.length, 0)
  await harness.dispose()
})

test('counts retries already made by another policy and continues the same chain', async () => {
  const harness = createHarness()
  apply(harness.ctx, { ...fastConfig, maxRetries: 4 })
  const listener = harness.listener('agent/request-error')
  const session = createSession('session-6')
  const existingRetryId = 'existing-chain'
  session.append('llm/retry', {
    retryId: existingRetryId,
    turn: 1,
    step: 1,
    provider: 'scnet',
    mode: 'normal',
    policyKey: '["normal",2,["SERVER"],10,20,0]',
    retry: 2,
    maxRetries: 2,
    delayMs: 10,
    failure: failure({ code: 'SERVER' }),
  })
  const result = await listener(payloadFor(session), async () => undefined)
  assert.deepEqual(result, { kind: 'retry' })
  const appended = session.events.find(event => event.type === 'llm/retry' && event.data.policyKey !== '["normal",2,["SERVER"],10,20,0]')
  assert.ok(appended, 'plugin appended its own retry event')
  assert.equal(appended.data.retry, 3)
  assert.equal(appended.data.retryId, existingRetryId)
  assert.equal(appended.data.maxRetries, 4)
  await harness.dispose()
})

test('aborts an active wait when the turn is cancelled', async () => {
  const harness = createHarness()
  apply(harness.ctx, { ...fastConfig, initialDelayMs: 1000, maxDelayMs: 1000 })
  const listener = harness.listener('agent/request-error')
  const session = createSession('session-7')
  const controller = new AbortController()
  const pending = listener(payloadFor(session, { signal: controller.signal }), async () => undefined)
  await new Promise(resolve => setTimeout(resolve, 1))
  controller.abort()
  assert.equal(await pending, undefined)
  assert.equal(session.events[0].type, 'llm/retry')
  assert.equal(session.events.some(event => event.type === 'llm/retry-started'), false)
  await harness.dispose()
})

test('aborts an active wait when the plugin is disposed', async () => {
  const harness = createHarness()
  apply(harness.ctx, { ...fastConfig, initialDelayMs: 1000, maxDelayMs: 1000 })
  const listener = harness.listener('agent/request-error')
  const session = createSession('session-8')
  const pending = listener(payloadFor(session), async () => undefined)
  await new Promise(resolve => setTimeout(resolve, 1))
  await harness.dispose()
  assert.equal(await pending, undefined)
  assert.equal(session.events.some(event => event.type === 'llm/retry-started'), false)
})

test('validates configuration', () => {
  const harness = createHarness()
  assert.throws(() => apply(harness.ctx, { maxRetries: -1 }), /maxRetries/)
  assert.throws(() => apply(harness.ctx, { statuses: [99] }), /statuses/)
  assert.throws(() => apply(harness.ctx, { unknown: true }), /unknown config key/)
})
