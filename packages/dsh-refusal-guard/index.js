/**
 * `dsh-refusal-guard` — host half.
 *
 * DeepSeek can end a model stream with `stop_reason: "refusal"`; the adapter
 * reports `CONTENT_REFUSED`, the provider refuses the same request again or
 * not depending on the sample, and the default retry policy ends the attempt.
 * That turns one borderline sample into a failed turn: the work stops, the
 * streamed reply is removed, and the user has to type `继续` to get going.
 *
 * This plugin owns that failure on `agent/request-finish` — the waterfall
 * event the loop dispatches after every model-request attempt — checks the
 * finish reason, and does two things, in this order:
 *
 *   1. **Retry the same step.** A refusal is not deterministic: the same
 *      conversation can pass on the next sample. Retries are cheap (the
 *      request is prefix-cached), invisible, and spend no user interaction.
 *   2. **Queue one continuation.** When every retry is refused, the plugin
 *      queues a user-role message through `Agent.followup()` and leaves the
 *      failure terminal. The turn still ends with its error, and the queued
 *      message then opens the next turn by itself: the model reads a
 *      reframed instruction and continues the work instead of waiting for
 *      the user.
 *
 * Scope is deliberately narrow:
 *
 *   * one failure code (`CONTENT_REFUSED` by default), never a transport,
 *     quota, or provider error;
 *   * the plugin never rewrites the request — the loop-built request is a
 *     pure function of the session log, so it is read, never changed;
 *   * a bounded budget per step and per session, so a genuinely blocked
 *     topic cannot spin forever;
 *   * the injected message carries its own source kind
 *     (`cordis-host-runner`) instead of inheriting human authority, so a
 *     reader can tell it was not typed by the user;
 *   * every decision is one log line; nothing pops up, nothing is rewritten
 *     in the transcript.
 *
 * @module dsh-refusal-guard
 */

import { randomUUID } from 'node:crypto'

/** Cordis plugin name; the profile row's `id` is independent of it. */
export const name = 'refusal-guard'

/** The failure code this plugin reacts to unless the row configures another. */
export const DEFAULT_CODE = 'CONTENT_REFUSED'

/** Same-step retries before the plugin falls back to a continuation. */
export const DEFAULT_MAX_RETRIES = 2

/** First backoff, doubled per retry and capped by {@link DEFAULT_MAX_DELAY_MS}. */
export const DEFAULT_INITIAL_DELAY_MS = 800

/** Upper bound for one backoff wait. */
export const DEFAULT_MAX_DELAY_MS = 6000

/** Continuations one session may receive before this plugin gives up. */
export const DEFAULT_MAX_AUTO_CONTINUATIONS = 2

/**
 * What the injected continuation says. It names the real cause, keeps the
 * original task in force, and asks for a different phrasing rather than for
 * the refused content again.
 */
export const DEFAULT_CONTINUE_PROMPT =
  '上一轮回复被服务端内容安全审查拦下（不是任务失败，也不是你的错）。请换一种表述继续完成剩下的工作，不要重复被拦下的那段内容。'

/** Source kind for the injected message: a Cordis host plugin, not the user. */
export const SOURCE = Object.freeze({ kind: 'cordis-host-runner' })

/** Resolved row config; every field has a default. */
export const CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  code: DEFAULT_CODE,
  maxRetries: DEFAULT_MAX_RETRIES,
  initialDelayMs: DEFAULT_INITIAL_DELAY_MS,
  maxDelayMs: DEFAULT_MAX_DELAY_MS,
  maxAutoContinuations: DEFAULT_MAX_AUTO_CONTINUATIONS,
  continuePrompt: DEFAULT_CONTINUE_PROMPT
})

/**
 * Read the row's `config` into a frozen, fully populated value. Absent or
 * malformed fields fall back to the defaults; out-of-range numbers clamp
 * instead of throwing, because a plugin must not take the profile down over
 * a typo in a tuning knob.
 *
 * @param raw - the row's `config` block, if any.
 * @returns the resolved config.
 */
export function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const initialDelayMs = integer(input.initialDelayMs, DEFAULT_INITIAL_DELAY_MS, 0, 60_000)
  return Object.freeze({
    enabled: input.enabled !== false,
    code: text(input.code) ?? DEFAULT_CODE,
    maxRetries: integer(input.maxRetries, DEFAULT_MAX_RETRIES, 0, 10),
    initialDelayMs,
    maxDelayMs: Math.max(initialDelayMs, integer(input.maxDelayMs, DEFAULT_MAX_DELAY_MS, 0, 300_000)),
    maxAutoContinuations: integer(input.maxAutoContinuations, DEFAULT_MAX_AUTO_CONTINUATIONS, 0, 10),
    continuePrompt: text(input.continuePrompt) ?? DEFAULT_CONTINUE_PROMPT
  })
}

/**
 * Build the message queued through `Agent.followup()`.
 *
 * This mirrors `createUserMessage` (`deepFreeze(structuredClone({ ...input, id }))`)
 * without importing a harness package: the plugin keeps no runtime dependency
 * on the host's modules, so it loads from a linked checkout as well as from an
 * installed profile.
 *
 * @param prompt - model-facing text of the continuation.
 * @param id - message identity; defaults to a fresh UUID.
 * @returns a frozen user-role message.
 */
export function continuationMessage(prompt, id = randomUUID()) {
  return Object.freeze({
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text: prompt })]),
    source: SOURCE,
    id
  })
}

/**
 * Wait for `ms`, resolving early — and without rejecting — when the turn is
 * cancelled. A cancelled wait must not keep a listener pending after the
 * caller has gone away.
 *
 * @param ms - delay in milliseconds.
 * @param signal - the failed turn's abort signal.
 * @returns a promise that settles on timeout or cancellation.
 */
export function delay(ms, signal) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(finish, ms)
    function finish() {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

/**
 * Decide whether an agent belongs to a subagent rather than an interactive main
 * session. Subagents can safely retry the same step, but must never receive an
 * interactive user-role continuation prompt via `agent.followup()`.
 *
 * @param agent - the agent from `agent/request-finish`.
 * @returns true when the agent is a subagent.
 */
export function isSubagent(agent) {
  const header = agent?.session?.header
  if (!header) return false
  if (header.origin === 'subagent') return true
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
}

/**
 * Mount the plugin.
 *
 * Registration is unconditional for the listener; `enabled: false` mounts the
 * row inert, which keeps the "is it mounted?" question answerable from the log
 * instead of from silence.
 *
 * @param ctx - the Host context for this profile row.
 * @param config - the row's `config` block.
 * @returns a disposer removing the listeners.
 */
export function apply(ctx, config) {
  const resolved = normalizeConfig(config)
  const log = createLogger(ctx)
  if (!resolved.enabled) {
    log('info', `mounted inert pid=${process.pid} (enabled: false)`)
    return () => {}
  }
  const attempts = new Map()
  const continuations = new Map()
  const fallbackIds = new WeakMap()
  let nextFallbackId = 0

  function sessionKeyOf(agent) {
    if (typeof agent?.id === 'string' && agent.id.length > 0) return agent.id
    if (agent && typeof agent === 'object') {
      let synth = fallbackIds.get(agent)
      if (!synth) {
        nextFallbackId += 1
        synth = `anon-${nextFallbackId}`
        fallbackIds.set(agent, synth)
      }
      return synth
    }
    return '?'
  }

  function clearSessionAttempts(session, keepKey) {
    const prefix = `${session}:`
    for (const candidate of attempts.keys()) {
      if (candidate.startsWith(prefix) && candidate !== keepKey) attempts.delete(candidate)
    }
  }

  const disposeFinish = ctx.on('agent/request-finish', async (payload, next) => {
    const reason = payload?.reason
    if (!reason || (reason.kind !== 'error' && reason.kind !== 'aborted')) return next()
    const failure = reason.failure
    if (!failure || failure.code !== resolved.code) return next()
    const { agent, turn, step, signal, retryPolicy } = payload
    const session = sessionKeyOf(agent)
    const key = `${session}:${turn}:${step}`
    clearSessionAttempts(session, key)

    const providerOwnsRetry =
      Array.isArray(retryPolicy?.retryableCodes) && retryPolicy.retryableCodes.includes(resolved.code)
    const used = attempts.get(key) ?? 0
    if (!providerOwnsRetry && used < resolved.maxRetries) {
      attempts.set(key, used + 1)
      const wait = Math.min(resolved.initialDelayMs * 2 ** used, resolved.maxDelayMs)
      log('warn', `${key} ${failure.code} refused; retry ${used + 1}/${resolved.maxRetries} in ${wait}ms`)
      await delay(wait, signal)
      if (signal?.aborted) {
        attempts.delete(key)
        log('warn', `${key} cancelled during backoff`)
        return next()
      }
      return { kind: 'retry' }
    }
    attempts.delete(key)
    const downstream = await next()
    if (downstream && downstream.kind === 'retry') {
      log('info', `${key} another listener owns recovery; no continuation queued`)
      return downstream
    }
    if (isSubagent(agent)) {
      log('warn', `${key} ${failure.code} refused in subagent; skipping auto-continuation`)
      return downstream
    }
    const prev = continuations.get(session)
    const turnNum = typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined
    // Reset episode budget once the conversation has moved past consecutive refusal turns.
    const queued = prev && (turnNum === undefined || prev.lastTurn === undefined || turnNum <= prev.lastTurn + 1)
      ? prev.count
      : 0
    if (queued >= resolved.maxAutoContinuations || typeof agent?.followup !== 'function') {
      log('error', `${key} ${failure.code} refused after ${resolved.maxRetries} retries; continuation budget spent, the turn stays failed`)
      return downstream
    }
    continuations.set(session, { count: queued + 1, lastTurn: turnNum })
    try {
      agent.followup(continuationMessage(resolved.continuePrompt))
      log('warn', `${key} ${failure.code} refused after ${resolved.maxRetries} retries; queued auto-continuation ${queued + 1}/${resolved.maxAutoContinuations} — it opens the next turn`)
    } catch (error) {
      continuations.set(session, prev ?? { count: queued, lastTurn: turnNum })
      log('error', `${key} could not queue the continuation: ${error instanceof Error ? error.message : String(error)}`)
    }
    return downstream
  })

  const disposeDisposed = typeof ctx.on === 'function'
    ? ctx.on('agent/disposed', (payload) => {
        const agent = payload?.agent ?? payload
        const session = sessionKeyOf(agent)
        clearSessionAttempts(session)
        continuations.delete(session)
      })
    : () => {}

  log('info', `mounted pid=${process.pid} failureCode=${resolved.code} retries=${resolved.maxRetries} continuations=${resolved.maxAutoContinuations}`)
  return () => {
    disposeFinish?.()
    disposeDisposed?.()
  }
}

/**
 * Build the plugin's log line writer. Logging must never be the reason a turn
 * fails, so every call is defensive and silent.
 *
 * @param ctx - the Host context for this profile row.
 * @returns the writer.
 */
function createLogger(ctx) {
  return (level, message) => {
    const line = `[refusal-guard] ${message}`
    try {
      const logger = ctx?.logger
      const write = logger?.[level]
      if (typeof write === 'function') write.call(logger, line)
    } catch {}
  }
}

/**
 * Read a non-empty string option.
 *
 * @param value - the raw config value.
 * @returns the trimmed string, or undefined when it is not a usable string.
 */
function text(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/**
 * Read an integer option inside a closed range, accepting a numeric string
 * (YAML and the settings form both produce either).
 *
 * @param value - the raw config value.
 * @param fallback - value used when the input is not a finite number.
 * @param min - inclusive lower bound.
 * @param max - inclusive upper bound.
 * @returns the clamped integer.
 */
function integer(value, fallback, min, max) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}
