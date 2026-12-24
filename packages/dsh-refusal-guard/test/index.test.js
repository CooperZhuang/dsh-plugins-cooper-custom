import assert from 'node:assert/strict'
import test from 'node:test'

import {
  apply,
  continuationMessage,
  DEFAULT_CONTINUE_PROMPT,
  delay,
  isSubagent,
  normalizeConfig,
  SOURCE
} from '../index.js'

/** A mounted plugin plus the fake Host context and Agent it registered against. */
function harness(config) {
  const lines = []
  const listeners = new Map()
  const followups = []
  const ctx = {
    logger: {
      info: (message) => lines.push(['info', message]),
      warn: (message) => lines.push(['warn', message]),
      error: (message) => lines.push(['error', message])
    },
    on(event, listener) {
      listeners.set(event, listener)
      return () => {
        if (listeners.get(event) === listener) listeners.delete(event)
      }
    }
  }
  const dispose = apply(ctx, config)
  const agent = {
    id: 'session-1',
    followup(message) {
      followups.push(message)
    }
  }
  return {
    lines,
    followups,
    agent,
    dispose,
    get handler() {
      return listeners.get('agent/request-finish')
    },
    emitDisposed(target) {
      return listeners.get('agent/disposed')?.({ agent: target })
    }
  }
}

/** Payload shape the loop hands `agent/request-finish`. */
function payload(agent, overrides = {}) {
  return {
    agent,
    turn: 1,
    step: 1,
    attemptId: 'attempt-1',
    config: { provider: 'deepseek-account' },
    reason: {
      kind: 'error',
      failure: { message: 'DeepSeek refused to answer under its content safety review', code: 'CONTENT_REFUSED' }
    },
    signal: new AbortController().signal,
    ...overrides
  }
}

void test('disabled mounts inert without a listener', () => {
  const mounted = harness({ enabled: false })
  assert.equal(mounted.handler, undefined)
  assert.match(mounted.lines[0][1], /mounted inert/)
})

void test('an unrelated failure code delegates untouched', async () => {
  const mounted = harness({ initialDelayMs: 0 })
  let delegated = 0
  const result = await mounted.handler(
    payload(mounted.agent, {
      reason: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMIT' } }
    }),
    async () => {
      delegated += 1
      return undefined
    }
  )
  assert.equal(result, undefined)
  assert.equal(delegated, 1)
  assert.deepEqual(mounted.followups, [])
})

void test('a successful request finish delegates without a retry', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 2 })
  let delegated = 0
  const result = await mounted.handler(
    payload(mounted.agent, { reason: { kind: 'stop' } }),
    async () => {
      delegated += 1
      return undefined
    }
  )
  assert.equal(result, undefined)
  assert.equal(delegated, 1)
  assert.deepEqual(mounted.followups, [])
})

void test('retries the same step, then queues one continuation', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 2 })
  const next = async () => undefined

  assert.deepEqual(await mounted.handler(payload(mounted.agent), next), { kind: 'retry' })
  assert.deepEqual(await mounted.handler(payload(mounted.agent), next), { kind: 'retry' })
  assert.deepEqual(mounted.followups, [])

  assert.equal(await mounted.handler(payload(mounted.agent), next), undefined)
  assert.equal(mounted.followups.length, 1)
  const queued = mounted.followups[0]
  assert.equal(queued.role, 'user')
  assert.deepEqual(queued.source, SOURCE)
  assert.equal(queued.content[0].text, DEFAULT_CONTINUE_PROMPT)
  assert.equal(typeof queued.id, 'string')
  assert.ok(queued.id.length > 0)
})

void test('a fresh step gets its own retry budget', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 1 })
  const next = async () => undefined
  assert.deepEqual(await mounted.handler(payload(mounted.agent), next), { kind: 'retry' })
  assert.deepEqual(
    await mounted.handler(payload(mounted.agent, { step: 2 }), next),
    { kind: 'retry' }
  )
})

void test('downstream recovery suppresses the continuation', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 0 })
  const result = await mounted.handler(payload(mounted.agent), async () => ({ kind: 'retry' }))
  assert.deepEqual(result, { kind: 'retry' })
  assert.deepEqual(mounted.followups, [])
  assert.ok(mounted.lines.some(([, line]) => /another listener owns recovery/.test(line)))
})

void test('the continuation budget is per session and bounded', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 0, maxAutoContinuations: 2 })
  const next = async () => undefined
  await mounted.handler(payload(mounted.agent, { step: 1 }), next)
  await mounted.handler(payload(mounted.agent, { step: 2 }), next)
  assert.equal(mounted.followups.length, 2)

  assert.equal(await mounted.handler(payload(mounted.agent, { step: 3 }), next), undefined)
  assert.equal(mounted.followups.length, 2)
  assert.ok(mounted.lines.some(([, line]) => /continuation budget spent/.test(line)))
})

void test('a different session has its own continuation budget', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 0, maxAutoContinuations: 1 })
  const next = async () => undefined
  await mounted.handler(payload(mounted.agent, { step: 1 }), next)
  const other = { id: 'session-2', followup: (message) => mounted.followups.push(message) }
  await mounted.handler(payload(other, { step: 1 }), next)
  assert.equal(mounted.followups.length, 2)
})

void test('cancellation during backoff delegates instead of retrying', async () => {
  const mounted = harness({ initialDelayMs: 40, maxRetries: 3 })
  const controller = new AbortController()
  const pending = mounted.handler(
    payload(mounted.agent, { signal: controller.signal }),
    async () => undefined
  )
  controller.abort()
  assert.equal(await pending, undefined)
  assert.deepEqual(mounted.followups, [])
  assert.ok(mounted.lines.some(([, line]) => /cancelled during backoff/.test(line)))
})

void test('a failing followup does not escape the listener', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 0 })
  const agent = {
    id: 'session-1',
    followup() {
      throw new Error('inbox closed')
    }
  }
  assert.equal(await mounted.handler(payload(agent), async () => undefined), undefined)
  assert.ok(mounted.lines.some(([, line]) => /could not queue the continuation: inbox closed/.test(line)))
})

void test('continuation messages are frozen and independently identified', () => {
  const first = continuationMessage('a')
  const second = continuationMessage('a')
  assert.notEqual(first.id, second.id)
  assert.ok(Object.isFrozen(first))
  assert.ok(Object.isFrozen(first.content))
  assert.ok(Object.isFrozen(first.content[0]))
  assert.equal(first.content[0].text, 'a')
})

void test('delay resolves early on an already-aborted signal', async () => {
  const controller = new AbortController()
  controller.abort()
  const started = Date.now()
  await delay(5_000, controller.signal)
  assert.ok(Date.now() - started < 1_000)
})

void test('config normalization clamps and defaults', () => {
  const defaults = normalizeConfig(undefined)
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.code, 'CONTENT_REFUSED')
  assert.equal(defaults.maxRetries, 2)
  assert.equal(defaults.initialDelayMs, 800)
  assert.equal(defaults.maxDelayMs, 6000)
  assert.equal(defaults.maxAutoContinuations, 2)
  assert.equal(defaults.continuePrompt, DEFAULT_CONTINUE_PROMPT)

  const clamped = normalizeConfig({
    enabled: false,
    code: '  ',
    maxRetries: 99,
    initialDelayMs: '-5',
    maxDelayMs: 10,
    maxAutoContinuations: 42,
    continuePrompt: ' custom '
  })
  assert.equal(clamped.enabled, false)
  assert.equal(clamped.code, 'CONTENT_REFUSED')
  assert.equal(clamped.maxRetries, 10)
  assert.equal(clamped.initialDelayMs, 0)
  assert.equal(clamped.maxDelayMs, 10)
  assert.equal(clamped.maxAutoContinuations, 10)
  assert.equal(clamped.continuePrompt, 'custom')

  const zero = normalizeConfig({ maxRetries: 0, initialDelayMs: 500, maxDelayMs: 100 })
  assert.equal(zero.maxRetries, 0)
  assert.equal(zero.maxDelayMs, 500)
})

void test('subagent can retry same step but skips auto-continuation', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 1 })
  const followups = []
  const sub = {
    id: 'sub-1',
    session: { header: { origin: 'subagent', delegationDepth: 1 } },
    followup(message) {
      followups.push(message)
    }
  }
  assert.equal(isSubagent(sub), true)
  assert.equal(isSubagent(mounted.agent), false)
  const next = async () => undefined
  assert.deepEqual(await mounted.handler(payload(sub), next), { kind: 'retry' })
  assert.equal(await mounted.handler(payload(sub), next), undefined)
  assert.deepEqual(followups, [])
  assert.ok(mounted.lines.some(([, line]) => /skipping auto-continuation/.test(line)))
})

void test('continuation budget resets after a non-consecutive turn and agent/disposed cleans state', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 0, maxAutoContinuations: 1 })
  const next = async () => undefined
  await mounted.handler(payload(mounted.agent, { turn: 1, step: 1 }), next)
  await mounted.handler(payload(mounted.agent, { turn: 2, step: 1 }), next)
  assert.equal(mounted.followups.length, 1)

  // Turn 4 means turn 3 succeeded without refusal, so episode budget resets.
  await mounted.handler(payload(mounted.agent, { turn: 4, step: 1 }), next)
  assert.equal(mounted.followups.length, 2)

  // Disposing the agent also clears continuation state.
  mounted.emitDisposed(mounted.agent)
  await mounted.handler(payload(mounted.agent, { turn: 5, step: 1 }), next)
  assert.equal(mounted.followups.length, 3)
})

void test('provider retryPolicy listing the refusal code suppresses duplicate retries', async () => {
  const mounted = harness({ initialDelayMs: 0, maxRetries: 2 })
  const result = await mounted.handler(
    payload(mounted.agent, { retryPolicy: { retryableCodes: ['CONTENT_REFUSED'] } }),
    async () => undefined
  )
  assert.equal(result, undefined)
  assert.equal(mounted.followups.length, 1)
})

void test('mounted log uses failureCode instead of code to avoid log scrubbing', () => {
  const mounted = harness()
  assert.ok(mounted.lines.some(([, line]) => /failureCode=CONTENT_REFUSED/.test(line)))
})
