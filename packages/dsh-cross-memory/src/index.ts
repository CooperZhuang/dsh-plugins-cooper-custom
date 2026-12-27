/**
 * `dsh-cross-memory` v1.0 DSH Plugin Entry.
 *
 * Thin Cordis adapter (~420 lines) wiring:
 * - {@link MemoryEngine} (single SQLite WAL+FTS5+Float32 DB + append-only `ops/`)
 * - Session-start prompt-cache-stable `<rules>` + `<open-commitments>` push
 * - High-confidence exact-fit auto-recall + L3 episodic search on substantive turns
 * - Zero-LLM real-time L3 turn indexing + debounced entity-scoped extraction
 * - L4 commitment Bark notifications (`noticesEnabled`)
 * - `memory` tool, `/memories` command, and Typert remote API
 *
 * @module dsh-cross-memory
 */
import { createRequire } from 'node:module'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, LlmRuntime, RequestMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, SessionStartSource } from '@deepseek-ai/dsh-agent'
import { deriveEventMessage, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { findSessionLogs } from './backfill.js'
import { Config, readTunables, resolveConfig } from './config.js'
import type { MemoriesConfig, MemoriesSettings, ResolvedConfig } from './config.js'
import { resetDenseCooldown } from './core/embeddings.js'
import { MemoryEngine } from './core/engine.js'
import { formatHealthReport, runMemoryHealthCheck } from './core/health.js'
import { parseExtractionResponseDetailed } from './core/ingest.js'
import type { TurnInput } from './core/ingest.js'
import { isCatchAllDirectory } from './core/scope.js'
import { renderFactDetail, renderRetrievalHit } from './core/retrieve.js'
import { redactSecrets, stripPrivateAndMemoryTags } from './core/tokenize.js'
import { MemoryLog, createFileSink, createLogExporter, pluginLogger } from './log.js'
import { REMOTE_CONTRIBUTION, REMOTE_SERVICE, createRemoteService } from './remote.js'
import type { TypertRegistryLike } from './remote.js'
import { backgroundDelayMs, cappedBackoffMs, parsePeakHours, peakDelayMs } from './schedule.js'
import { discardDraft, listDrafts, promote } from './skills.js'
import { StoreSyncService } from './sync-runtime.js'
import { registerMemoryTool } from './tool.js'
import { MEMORY_KINDS, MEMORY_SOURCE_KIND } from './types.js'
import type { MemoryKind } from './types.js'

export const name = 'memories'
export const inject = ['tools', 'commands'] as const
export { Config, isCatchAllDirectory }

const PLUGIN_VERSION = (() => {
  try {
    const req = createRequire(import.meta.url)
    return String((req('../package.json') as { version?: unknown }).version ?? '1.1.0')
  } catch {
    return '1.1.0'
  }
})()

interface SessionRouteConfig {
  readonly provider?: unknown
  readonly model?: unknown
  readonly reasoningEffort?: unknown
}

export interface ResolvedExtractRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: NonNullable<GenerateOptions['reasoningEffort']>
}

/** Downgrade heavy thinking budgets for background JSON extraction. */
export function downgradeReasoningEffort(
  effort: string | undefined,
): NonNullable<GenerateOptions['reasoningEffort']> | undefined {
  const normalized = effort?.toLowerCase()
  return normalized === 'high' || normalized === 'xhigh' || normalized === 'max'
    ? ('low' as NonNullable<GenerateOptions['reasoningEffort']>)
    : undefined
}

/** Resolve the provider/model route for background extraction, inheriting the session's `requestHeader`. */
export function resolveExtractRoute(
  session: Session,
  settings: Pick<MemoriesSettings, 'extractProvider' | 'extractModel'>,
): ResolvedExtractRoute | undefined {
  const explicitProvider = settings.extractProvider.trim()
  const explicitModel = settings.extractModel.trim()
  if (explicitProvider.length > 0 && explicitModel.length > 0) {
    return { provider: explicitProvider, model: explicitModel }
  }
  const reqHeader = (session as unknown as { requestHeader?: () => { config?: SessionRouteConfig } | undefined }).requestHeader?.()
  const headerConfig = reqHeader?.config ?? (session.header as unknown as { config?: SessionRouteConfig }).config
  const provider = typeof headerConfig?.provider === 'string' ? headerConfig.provider.trim() : ''
  const model = typeof headerConfig?.model === 'string' ? headerConfig.model.trim() : ''
  if (provider.length === 0 || model.length === 0) return undefined
  const rawEffort = typeof headerConfig?.reasoningEffort === 'string' ? headerConfig.reasoningEffort : undefined
  const reasoningEffort = downgradeReasoningEffort(rawEffort)
  return reasoningEffort === undefined ? { provider, model } : { provider, model, reasoningEffort }
}

export function isSubagentSession(session: Session): boolean {
  const header = session.header as unknown as {
    origin?: unknown
    delegationDepth?: unknown
    agentPreset?: unknown
    parentSessionId?: unknown
  }
  if (header.origin === 'subagent' || header.origin === 'side') return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  if (header.agentPreset === 'memories-consolidator') return true
  return typeof header.parentSessionId === 'string' && header.parentSessionId.length > 0
}

interface SessionRuntimeState {
  pushedContext: boolean
  mode: 'on' | 'off'
  lastRecalledKey: string
  lastRecalledText: string
  recalledFactIds: Set<string>
  recalledEpisodeKeys: Set<string>
}

interface SettingsDomainLike {
  configure(presentation: { readonly auto: boolean }, fiber: unknown): () => void
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type: 'text'; text: string } => typeof b === 'object' && b !== null && b.type === 'text' && typeof (b as { text?: unknown }).text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/** Extract user/assistant text turns from a live DSH `Session` starting after `afterSeq`. */
function collectSessionTurns(session: Session, afterSeq = 0): TurnInput[] {
  const turns: TurnInput[] = []
  const floor = SessionSeq(Math.max(0, Math.trunc(afterSeq)))
  const nodes = session.surface?.nodes ?? []
  for (const seq of nodes) {
    if (seq <= floor) continue
    const event = session.eventAt(seq)
    if (event === undefined) continue
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    if (event.type === 'user/message' && event.data.source.kind !== 'user') continue
    try {
      const msg = deriveEventMessage(event)
      if (msg === null) continue
      const clean = stripPrivateAndMemoryTags(extractTextContent(msg.content))
      if (clean.length === 0) continue
      turns.push({
        seq: Number(seq),
        role: event.type === 'user/message' ? 'user' : 'assistant',
        text: clean,
        ts: event.time ?? Date.now(),
      })
    } catch {
      // ignore un-derivable events
    }
  }
  return turns
}

/** Extract the latest user turn `(key, text)` from `decision.messages` first, falling back to `agent.session`. */
function latestUserTurnForStep(
  session: Session,
  decisionMessages?: readonly RequestMessage[],
): { readonly key: string; readonly text: string } | undefined {
  if (decisionMessages !== undefined) {
    for (let i = decisionMessages.length - 1; i >= 0; i -= 1) {
      const msg = decisionMessages[i]
      if (msg === undefined || msg.role !== 'user') continue
      const src = (msg as unknown as { source?: { kind?: unknown } }).source
      if (src?.kind !== 'user') continue
      const clean = stripPrivateAndMemoryTags(extractTextContent(msg.content))
      if (clean.length === 0) continue
      const id = (msg as unknown as { id?: unknown }).id
      const key = typeof id === 'string' && id.length > 0 ? `msg:${id}` : `msg:${clean.slice(0, 80)}`
      return { key, text: clean }
    }
  }
  const turns = collectSessionTurns(session, 0)
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]
    if (turn?.role === 'user') return { key: `seq:${turn.seq}`, text: turn.text }
  }
  return undefined
}

export class MemoriesRuntime {
  readonly ctx: Context
  readonly deployment: ResolvedConfig
  readonly readSettings: () => MemoriesSettings
  readonly log: MemoryLog
  readonly engine: MemoryEngine
  readonly sync: StoreSyncService
  logSinkError: string | undefined

  private readonly sessionStates = new Map<string, SessionRuntimeState>()
  private readonly extractTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly idleAgents = new Map<string, Agent>()
  private readonly idleSince = new Map<string, number>()
  private readonly extractingSessions = new Set<string>()
  private readonly loggedPeakDefer = new Set<string>()
  private readonly cappedRetries = new Map<string, number>()
  private readonly cappedCooldownUntil = new Map<string, number>()
  private quotaCooldownUntil = 0
  private quotaBackoffMinutes = 0
  private lastKnownRoute: ResolvedExtractRoute | undefined
  private readyPromise: Promise<void> = Promise.resolve()
  private periodicTimer: ReturnType<typeof setTimeout> | undefined
  private warmTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  loggedWarmUnavailable = false

  constructor(ctx: Context, config: MemoriesConfig, readSettings: () => MemoriesSettings, log: MemoryLog) {
    this.ctx = ctx
    this.deployment = resolveConfig(config)
    this.readSettings = readSettings
    this.log = log
    const s = readSettings()
    this.engine = new MemoryEngine({
      memoriesDir: this.deployment.memoriesDir,
      dshHome: this.deployment.dshHome,
      projectRootMarkers: this.deployment.projectRootMarkers,
      projectRootOverrides: this.deployment.projectRootOverrides,
      dense: { enabled: s.denseEnabled, url: s.denseUrl, model: s.denseModel },
      barkConfigPath: s.barkConfigPath,
      barkGroup: s.barkGroup,
    })
    this.sync = new StoreSyncService({ engine: this.engine, settings: readSettings, log })
  }

  setReadyPromise(promise: Promise<void>): void {
    this.readyPromise = promise
  }

  get settings(): MemoriesSettings {
    return this.readSettings()
  }

  async resolveSessionScope(session: Session) {
    const cwd = (session.header as { cwd?: string }).cwd
    return await this.engine.resolveScope(cwd)
  }

  notifyWrite(): void {
    this.sync.notifyWrite()
    this.scheduleWarmVectors(3_000)
  }

  scheduleWarmVectors(delayMs = 3_000): void {
    if (this.disposed) return
    if (this.warmTimer !== undefined) clearTimeout(this.warmTimer)
    this.warmTimer = setTimeout(() => {
      this.warmTimer = undefined
      if (this.disposed) return
      const s = this.settings
      if (!s.denseEnabled) return
      this.engine.dense = { enabled: s.denseEnabled, url: s.denseUrl, model: s.denseModel }
      void this.engine.warmVectors(24).then(({ embedded, skipped }) => {
        if (embedded > 0) {
          this.loggedWarmUnavailable = false
          this.log.info('dsh-cross-memory: warmed %d fact vectors (%d already up to date)', embedded, skipped)
        } else if (!this.loggedWarmUnavailable) {
          const missing = this.engine.db.countMissingFactVectors(s.denseModel)
          if (missing > 0) {
            this.loggedWarmUnavailable = true
            this.log.warn('dsh-cross-memory: vector warm skipped (%d active facts missing vectors; check Ollama at %s)', missing, s.denseUrl)
          }
        }
      }).catch(() => undefined)
    }, Math.max(0, delayMs))
    this.warmTimer.unref?.()
  }

  private stateOf(sessionId: string): SessionRuntimeState {
    let state = this.sessionStates.get(sessionId)
    if (state === undefined) {
      state = { pushedContext: false, mode: 'on', lastRecalledKey: '', lastRecalledText: '', recalledFactIds: new Set(), recalledEpisodeKeys: new Set() }
      this.sessionStates.set(sessionId, state)
    }
    return state
  }

  resetInjection(session: Session): void {
    const st = this.sessionStates.get(session.id)
    if (st !== undefined) {
      st.pushedContext = false
      st.lastRecalledKey = ''
      st.lastRecalledText = ''
      st.recalledFactIds.clear()
      st.recalledEpisodeKeys.clear()
    }
  }

  forgetSession(sessionId: string): void {
    this.sessionStates.delete(sessionId)
    this.idleAgents.delete(sessionId)
    this.idleSince.delete(sessionId)
    this.loggedPeakDefer.delete(sessionId)
    this.cappedRetries.delete(sessionId)
    this.cappedCooldownUntil.delete(sessionId)
  }

  setSessionMode(session: Session, arg: string): string {
    const st = this.stateOf(session.id)
    if (arg === 'off') st.mode = 'off'
    else if (arg === 'on') st.mode = 'on'
    return `Memory mode for this session is ${st.mode}.`
  }

  /** Build append-only injection messages for one step without mutating prefix history. */
  async injectionsForStep(agent: Agent, decisionMessages?: readonly RequestMessage[]): Promise<UserMessage[]> {
    await this.readyPromise
    const s = this.settings
    if (s.recallMode === 'off') return []
    const st = this.stateOf(agent.session.id)
    if (st.mode === 'off') return []

    const scope = await this.resolveSessionScope(agent.session)
    const scopeIds = scope.kind === 'project' ? [scope.scopeId, 'global'] : ['global']
    const messages: UserMessage[] = []

    if (!st.pushedContext) {
      st.pushedContext = true
      const rendered = this.engine.renderSessionContext(scopeIds, {
        rulesMaxBytes: s.rulesMaxBytes,
        personaMaxBytes: s.personaMaxBytes,
        commitmentsMaxBytes: s.commitmentsMaxBytes,
      })
      const parts = [rendered.rulesBlock, rendered.commitmentsBlock].filter((x): x is string => x !== undefined && x.length > 0)
      if (parts.length > 0) {
        messages.push(createUserMessage({
          content: [{ type: 'text', text: parts.join('\n\n') }],
          source: { kind: MEMORY_SOURCE_KIND, form: 'recall' },
        }))
        this.log.debug('dsh-cross-memory: pushed context into session %s (%d rules)', agent.session.id, rendered.includedRuleIds.length)
      }
    }

    if (s.recallMode !== 'on-demand') return messages
    const latest = latestUserTurnForStep(agent.session, decisionMessages)
    const normalizedText = latest === undefined ? '' : latest.text.replace(/\s+/gu, ' ').trim()
    if (
      latest === undefined
      || latest.key === st.lastRecalledKey
      || (normalizedText.length > 0 && normalizedText === st.lastRecalledText)
    ) {
      if (latest !== undefined) st.lastRecalledKey = latest.key
      return messages
    }
    st.lastRecalledKey = latest.key
    st.lastRecalledText = normalizedText

    const remainingFacts = Math.max(0, s.recallMaxPerConversation - st.recalledFactIds.size)
    this.engine.dense = { enabled: s.denseEnabled, url: s.denseUrl, model: s.denseModel }
    const recall = await this.engine.autoRecall(latest.text, scopeIds, {
      alreadyRecalledIds: st.recalledFactIds,
      alreadyRecalledEpisodeKeys: st.recalledEpisodeKeys,
      excludeSessionId: agent.session.id,
      minQueryChars: s.recallMinQueryChars,
      minTerms: s.recallMinTerms,
      minScore: s.recallMinScore,
      maxFacts: remainingFacts,
      maxBytes: s.recallMaxBytes,
      ragRecall: s.ragRecall,
      ragBytes: s.ragRecallBytes,
      ragExcerpts: s.ragRecallExcerpts,
      evidenceMaxDf: s.evidenceMaxDf,
    })

    if (recall.text !== undefined) {
      for (const fid of recall.recalledFactIds) {
        st.recalledFactIds.add(fid)
        this.engine.recordFeedback('fact', fid, 'used', agent.session.id, 'auto-recall')
      }
      for (const ep of recall.episodes) {
        st.recalledEpisodeKeys.add(`${ep.sessionId}:${Math.floor(ep.anchorSeq / 6)}`)
      }
      messages.push(createUserMessage({
        content: [{ type: 'text', text: recall.text }],
        source: { kind: MEMORY_SOURCE_KIND, form: 'recall' },
      }))
      const qPreview = redactSecrets(latest.text).replace(/\s+/gu, ' ').slice(0, 40)
      const titles = recall.recalledHits.slice(0, 3).map((h) => h.title.slice(0, 30)).join(' | ')
      this.log.info(
        'dsh-cross-memory: session %s recalled %d facts + %d episodes%s (q=%s)',
        agent.session.id,
        recall.recalledFactIds.length,
        recall.episodes.length,
        titles.length > 0 ? ` [${titles}]` : '',
        JSON.stringify(qPreview),
      )
      this.log.debug(
        'dsh-cross-memory: session %s recall detail: facts=[%s] episodes=[%s]',
        agent.session.id,
        recall.recalledHits.map((h) => `${h.title}(${h.score.toFixed(4)})`).join(', '),
        recall.episodes.map((ep) => `${ep.sessionId.slice(0, 12)}@${ep.anchorSeq}`).join(', '),
      )
    }
    return messages
  }

  /** Zero-LLM real-time L3 turn indexing when a session goes idle. */
  async indexLiveSession(session: Session): Promise<number> {
    const scope = await this.resolveSessionScope(session)
    const wm = this.engine.db.getWatermark(session.id)
    const turns = collectSessionTurns(session, wm?.lastIndexedSeq ?? 0)
    if (turns.length === 0) return 0
    const res = this.engine.indexTurns(session.id, scope.scopeId, turns)
    return res.indexed
  }

  private async runExtractionPass(
    sessionId: string,
    scopeId: string,
    route: ResolvedExtractRoute,
    s: MemoriesSettings,
    force: boolean,
  ): Promise<string> {
    if (!force && Date.now() < this.quotaCooldownUntil) return 'deferred (quota cooldown)'
    if (!force && Date.now() < (this.cappedCooldownUntil.get(sessionId) ?? 0)) return 'deferred (capped backoff)'

    const llm = this.ctx.get('llm') as LlmRuntime | undefined
    if (llm === undefined) return 'no llm service'

    const wm = this.engine.db.getWatermark(sessionId)
    const afterSeq = wm?.lastExtractedSeq ?? 0
    const allTurns = this.engine.db.listSessionTurns(sessionId, afterSeq + 1)
    if (allTurns.length === 0) return 'no new turns'

    const priorCappedHits = this.cappedRetries.get(sessionId) ?? 0
    const divisor = 2 ** Math.min(priorCappedHits, 4)
    const effectiveWindowMessages = Math.max(2, Math.floor(s.extractWindowMessages / divisor))
    const effectiveMaxInputChars = Math.max(2_000, Math.floor(s.extractMaxInputChars / divisor))
    const perTurnCap = priorCappedHits > 0 ? Math.max(800, Math.floor(3_000 / divisor)) : 3_000
    const slice: typeof allTurns = []
    let inputChars = 0
    for (const turn of allTurns) {
      if (slice.length >= effectiveWindowMessages) break
      const cost = Math.min(turn.text.length, perTurnCap)
      if (slice.length > 0 && inputChars + cost > effectiveMaxInputChars) break
      slice.push(turn)
      inputChars += cost
    }
    const turnInputs: TurnInput[] = slice.map((t) => ({
      seq: t.seq,
      role: t.role,
      text: priorCappedHits > 0 && t.text.length > perTurnCap ? t.text.slice(0, perTurnCap) : t.text,
      ts: t.ts,
    }))
    const turnIdBySeq = new Map(slice.map((t) => [t.seq, t.id]))
    const turnTsBySeq = new Map(slice.map((t) => [t.seq, t.ts]))
    const prompt = this.engine.buildExtractionPrompt(turnInputs, scopeId, s.recordScope)

    const genOptions: GenerateOptions = {
      provider: route.provider,
      model: route.model,
      messages: [createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: MEMORY_SOURCE_KIND, form: 'recall' } })],
      maxTokens: s.extractMaxOutputTokens,
      purpose: 'compaction',
      ...sessionId.length > 0 ? { sessionId: sessionId as NonNullable<GenerateOptions['sessionId']> } : {},
      signal: AbortSignal.timeout(s.extractTimeoutMs),
      ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
    }
    const assembler = new BlockAssembler()
    try {
      for await (const ev of llm.stream(genOptions)) assembler.push(ev)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (s.pauseOnQuotaError && /429|quota|rate.?limit|overloaded|insufficient/iu.test(msg)) {
        const nextMins = this.quotaBackoffMinutes > 0
          ? Math.min(s.quotaCooldownMaxMinutes, this.quotaBackoffMinutes * 2)
          : s.quotaCooldownMinutes
        this.quotaBackoffMinutes = Math.max(1, nextMins)
        this.quotaCooldownUntil = Date.now() + this.quotaBackoffMinutes * 60_000
      }
      throw err
    }

    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      const reason = String((finish as { failure?: { message?: unknown; code?: unknown } }).failure?.message ?? finish.kind)
      if (s.pauseOnQuotaError && /429|quota|rate.?limit|overloaded|insufficient/iu.test(reason)) {
        const nextMins = this.quotaBackoffMinutes > 0
          ? Math.min(s.quotaCooldownMaxMinutes, this.quotaBackoffMinutes * 2)
          : s.quotaCooldownMinutes
        this.quotaBackoffMinutes = Math.max(1, nextMins)
        this.quotaCooldownUntil = Date.now() + this.quotaBackoffMinutes * 60_000
      }
      this.log.warn('dsh-cross-memory: extract aborted/error (%s) for %s; watermark preserved', reason.slice(0, 120), sessionId.slice(0, 12))
      return `failed (${finish.kind})`
    }

    this.quotaBackoffMinutes = 0
    this.quotaCooldownUntil = 0

    const replyText = assembler.blocks()
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('\n')

    const parsed = parseExtractionResponseDetailed(replyText, new Date(), s.extractMaxMemories)
    if (finish.kind === 'max-tokens' || !parsed.ok) {
      const hits = (this.cappedRetries.get(sessionId) ?? 0) + 1
      this.cappedRetries.set(sessionId, hits)
      const waitMs = cappedBackoffMs(hits, Math.max(0, s.extractIntervalMinutes * 60_000))
      this.cappedCooldownUntil.set(sessionId, Date.now() + waitMs)
      this.log.warn(
        'dsh-cross-memory: extract %s for %s (window=%d); watermark preserved (retry #%d)',
        finish.kind === 'max-tokens' ? 'hit max-tokens' : 'returned invalid JSON',
        sessionId.slice(0, 12),
        slice.length,
        hits,
      )
      return finish.kind === 'max-tokens' ? 'capped (max-tokens)' : 'invalid reply'
    }

    this.cappedRetries.delete(sessionId)
    this.cappedCooldownUntil.delete(sessionId)

    const outcomes = await this.engine.ingestExtractionReply(
      replyText,
      scopeId,
      sessionId,
      turnIdBySeq,
      undefined,
      s.extractMaxMemories,
      Date.now(),
      turnTsBySeq,
    )
    const maxSeq = slice[slice.length - 1]?.seq ?? afterSeq
    this.engine.db.upsertWatermark({ sessionId, lastExtractedSeq: maxSeq, scopeId })
    if (outcomes.some((o) => o.action !== 'noop')) this.notifyWrite()
    const summary = `extracted ${outcomes.length} items from ${sessionId.slice(0, 12)}`
    this.log.info('dsh-cross-memory: %s', summary)
    return summary
  }

  /** Run entity-scoped LLM extraction on an idle session if enabled & unmined turns exist. */
  async extractSession(agent: Agent, force = false): Promise<string> {
    await this.readyPromise
    const s = this.settings
    if (!force && !s.autoExtract) return 'autoExtract disabled'
    if (!force && peakDelayMs(s.peakHours) > 0) return 'deferred (peakHours)'
    if (!force && Date.now() < this.quotaCooldownUntil) return 'deferred (quota cooldown)'
    if (this.extractingSessions.has(agent.session.id)) return 'already extracting'
    if (this.ctx.get('llm') === undefined) return 'no llm service'

    this.extractingSessions.add(agent.session.id)
    try {
      const scope = await this.resolveSessionScope(agent.session)
      await this.indexLiveSession(agent.session)

      const route = resolveExtractRoute(agent.session, s)
      if (route === undefined) return 'no model route available'
      this.lastKnownRoute = route
      return await this.runExtractionPass(agent.session.id, scope.scopeId, route, s, force)
    } finally {
      this.extractingSessions.delete(agent.session.id)
    }
  }

  private armIdleExtractTimer(agent: Agent, delayMs: number, checkCommitments: boolean): void {
    const id = agent.session.id
    const prev = this.extractTimers.get(id)
    if (prev !== undefined) clearTimeout(prev)
    const timer = setTimeout(() => {
      this.extractTimers.delete(id)
      const s = this.settings
      const idleElapsed = Date.now() - (this.idleSince.get(id) ?? Date.now())
      const minIdleMs = Math.max(0, s.minIdleHours * 3_600_000)
      if (s.autoExtract && minIdleMs > 0 && idleElapsed + 1_000 < minIdleMs && !this.disposed && this.idleAgents.has(id)) {
        const remaining = minIdleMs - idleElapsed
        this.armIdleExtractTimer(agent, Math.min(remaining, 3_600_000), false)
        return
      }
      void this.extractSession(agent, false).then((summary) => {
        if (summary === 'deferred (peakHours)') {
          if (!this.loggedPeakDefer.has(id)) {
            this.loggedPeakDefer.add(id)
            this.log.info('dsh-cross-memory: idle extract skipped (%s) for %s', summary, id.slice(0, 12))
          } else {
            this.log.debug('dsh-cross-memory: idle extract re-deferred (%s) for %s', summary, id.slice(0, 12))
          }
          if (!this.disposed && this.idleAgents.has(id)) {
            const nextDelay = Math.min(Math.max(peakDelayMs(this.settings.peakHours) + 15_000, 60_000), 3_600_000)
            this.armIdleExtractTimer(agent, nextDelay, false)
          }
        } else if (summary === 'no model route available') {
          this.log.info('dsh-cross-memory: idle extract skipped (%s) for %s', summary, id.slice(0, 12))
        } else if (summary !== 'no new turns' && summary !== 'autoExtract disabled' && summary !== 'already extracting' && !summary.startsWith('extracted ')) {
          this.log.debug('dsh-cross-memory: idle extract -> %s (%s)', summary, id.slice(0, 12))
        }
      }).catch((err) => {
        this.log.warn('dsh-cross-memory: idle extract failed: %s', err instanceof Error ? err.message : String(err))
      })
      if (checkCommitments) {
        void this.engine.checkDueCommitments({ enabled: s.noticesEnabled, quietHours: s.noticeQuietHours })
          .then((res) => {
            if (res.sent || res.expiredCount > 0) this.notifyWrite()
            else if (res.dueCount > 0) this.log.warn('dsh-cross-memory: Bark notification failed (%s)', res.result?.reason ?? 'unknown')
          })
          .catch(() => undefined)
      }
    }, Math.max(100, delayMs))
    timer.unref?.()
    this.extractTimers.set(id, timer)
  }

  private async sweepBacklogSessions(s: MemoriesSettings): Promise<void> {
    await this.readyPromise
    if (this.disposed || !s.autoExtract || peakDelayMs(s.peakHours) > 0 || Date.now() < this.quotaCooldownUntil) return
    let processed = 0
    const minIdleMs = Math.max(0, s.minIdleHours * 3_600_000)
    for (const agent of this.idleAgents.values()) {
      if (this.disposed || processed >= s.maxSessionsPerPass) break
      const id = agent.session.id
      if (this.extractTimers.has(id) || this.extractingSessions.has(id)) continue
      if (Date.now() - (this.idleSince.get(id) ?? 0) < minIdleMs) continue
      const wm = this.engine.db.getWatermark(id)
      if (wm === undefined || wm.lastIndexedSeq <= wm.lastExtractedSeq) continue
      try {
        const summary = await this.extractSession(agent, false)
        if (summary === 'no model route available') {
          this.log.info('dsh-cross-memory: idle extract skipped (%s) for %s', summary, id.slice(0, 12))
        } else if (summary.startsWith('extracted ')) {
          processed += 1
        }
      } catch (err) {
        this.log.warn('dsh-cross-memory: periodic extract failed for %s: %s', id.slice(0, 12), err instanceof Error ? err.message : String(err))
      }
    }

    if (this.disposed || processed >= s.maxSessionsPerPass) return
    const fallbackRoute = (s.extractProvider.trim().length > 0 && s.extractModel.trim().length > 0)
      ? { provider: s.extractProvider.trim(), model: s.extractModel.trim() }
      : this.lastKnownRoute
    if (fallbackRoute === undefined || this.ctx.get('llm') === undefined) return

    const maxAgeMs = Math.max(0, s.maxAgeDays) * 86_400_000
    const backlog = this.engine.db.listBacklogWatermarks({ minIdleMs, maxAgeMs, limit: s.maxSessionsPerPass * 4 })
    for (const wm of backlog) {
      if (this.disposed || processed >= s.maxSessionsPerPass) break
      if (this.idleAgents.has(wm.sessionId) || this.extractTimers.has(wm.sessionId) || this.extractingSessions.has(wm.sessionId)) continue
      if (Date.now() < (this.cappedCooldownUntil.get(wm.sessionId) ?? 0)) continue
      this.extractingSessions.add(wm.sessionId)
      try {
        const summary = await this.runExtractionPass(wm.sessionId, wm.scopeId, fallbackRoute, s, false)
        if (summary.startsWith('extracted ')) processed += 1
      } catch (err) {
        this.log.warn('dsh-cross-memory: backlog extract failed for %s: %s', wm.sessionId.slice(0, 12), err instanceof Error ? err.message : String(err))
      } finally {
        this.extractingSessions.delete(wm.sessionId)
      }
    }
  }

  scheduleIdleWork(agent: Agent): void {
    const id = agent.session.id
    this.cancelIdleWork(agent)
    this.idleAgents.set(id, agent)
    this.idleSince.set(id, Date.now())
    void this.indexLiveSession(agent.session).catch(() => undefined)
    const s = this.settings
    const delay = backgroundDelayMs(s)
    this.armIdleExtractTimer(agent, Math.min(delay, 3_600_000), true)
  }

  cancelIdleWork(agent: Agent): void {
    const id = agent.session.id
    this.idleAgents.delete(id)
    this.idleSince.delete(id)
    this.loggedPeakDefer.delete(id)
    const timer = this.extractTimers.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.extractTimers.delete(id)
    }
  }

  cancelAllExtractTimers(): void {
    for (const timer of this.extractTimers.values()) clearTimeout(timer)
    this.extractTimers.clear()
  }

  startPeriodicMaintenance(): void {
    if (this.periodicTimer !== undefined) {
      clearTimeout(this.periodicTimer)
      this.periodicTimer = undefined
    }
    if (this.disposed) return
    const mins = this.settings.extractIntervalMinutes
    if (mins <= 0) return
    const timer = setTimeout(() => {
      const s = this.settings
      void this.engine.checkDueCommitments({ enabled: s.noticesEnabled, quietHours: s.noticeQuietHours })
        .then((res) => {
          if (res.sent || res.expiredCount > 0) this.notifyWrite()
          else if (res.dueCount > 0) this.log.warn('dsh-cross-memory: Bark notification failed (%s)', res.result?.reason ?? 'unknown')
        })
        .catch(() => undefined)
      void this.sweepBacklogSessions(s).catch(() => undefined)
      void this.engine.warmVectors(24).then(({ embedded, skipped }) => {
        if (embedded > 0) {
          this.loggedWarmUnavailable = false
          this.log.info('dsh-cross-memory: periodic warmed %d fact vectors (%d already up to date)', embedded, skipped)
        }
      }).catch(() => undefined)
      this.engine.db.checkpointWal()
      this.startPeriodicMaintenance()
    }, Math.max(60_000, Math.round(mins * 60_000)))
    timer.unref?.()
    this.periodicTimer = timer
  }

  async stats(session: Session): Promise<string> {
    const scope = await this.resolveSessionScope(session)
    const c = this.engine.db.counts()
    const s = this.settings
    return [
      `memory home: ${this.engine.memoriesDir}`,
      `database: ${this.engine.db.path} (active=${c.activeFacts}, history=${c.historicalFacts}, archived=${c.archivedFacts}, rules=${c.rules}, entities=${c.entities}, edges=${c.edges}, turns=${c.turns}, vectors=${c.vectors}, commitments=${c.openCommitments})`,
      `scope: ${scope.scopeId} (${scope.displayName})`,
      `recall: ${s.recallMode} (minScore=${s.recallMinScore}, minTerms=${s.recallMinTerms}, dense=${s.denseEnabled}, rag=${s.ragRecall})`,
      `auto-extract: ${s.autoExtract ? 'on' : 'off'}`,
      `log: ${this.deployment.logFile || 'off'} (${s.logLevel})${this.logSinkError ? ` ERROR: ${this.logSinkError}` : ''}`,
    ].join('\n')
  }

  dispose(): void {
    this.disposed = true
    if (this.periodicTimer !== undefined) clearTimeout(this.periodicTimer)
    if (this.warmTimer !== undefined) clearTimeout(this.warmTimer)
    this.cancelAllExtractTimers()
    this.sessionStates.clear()
    this.idleAgents.clear()
    this.idleSince.clear()
    this.loggedPeakDefer.clear()
    this.cappedRetries.clear()
    this.cappedCooldownUntil.clear()
    this.sync.stop()
    this.engine.close()
  }
}

function parseKindFlag(raw: string): { text: string; kinds?: readonly MemoryKind[] } {
  const match = /(?:^|\s)--kind[= ]([A-Za-z]+)/u.exec(raw)
  if (match === null) return { text: raw.trim() }
  const kind = MEMORY_KINDS.find((c) => c === match[1]?.toLowerCase())
  const text = `${raw.slice(0, match.index)} ${raw.slice(match.index + match[0].length)}`.trim()
  return kind === undefined ? { text } : { text, kinds: [kind] }
}

function parseCommandInput(raw: string): { verb: string; rest: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { verb: 'help', rest: '' }
  const sep = trimmed.search(/\s/u)
  return sep < 0 ? { verb: trimmed.toLowerCase(), rest: '' } : { verb: trimmed.slice(0, sep).toLowerCase(), rest: trimmed.slice(sep + 1).trim() }
}

function helpText(): string {
  return [
    'Usage: /memories [subcommand]',
    '  list [global|project]             list active facts',
    '  search <query> [--kind <kind>]    hybrid search',
    '  show <id>                         show fact details',
    '  timeline <id|query>               show bi-temporal change history',
    '  episodes <query>                  search raw L3 conversation turns',
    '  rules [add <title> | <body>]      list or add L1 rules',
    '  add <global|project> <text>       store a fact',
    '  forget <id>                       delete a fact',
    '  archive [global|project]          list archived facts',
    '  restore <id>                      unarchive a fact',
    '  loops [done <id> | drop <id>]     manage L4 commitments',
    '  notices test                      send a test Bark notification',
    '  mode [on|off]                     toggle injection for current session',
    '  mine                              run extraction on current session',
    '  backfill [--apply]                index persisted .zst logs into L3 turns',
    '  export                            write Markdown snapshot to export/',
    '  skills | promote <n> | discard    manage staged skill drafts',
    '  doctor                            run SQLite + log invariant health check',
    '  prune [--dry-run] [--days N]     archive stale unused snapshot facts',
    '  stats                             store counters & paths',
  ].join('\n')
}

async function handleCommand(runtime: MemoriesRuntime, invocation: CommandInvocation): Promise<{ kind: 'success' | 'error'; text: string }> {
  const { verb, rest } = parseCommandInput(invocation.rawInput)
  const session = invocation.agent.session
  const scope = await runtime.resolveSessionScope(session)
  const scopeIds = scope.kind === 'project' ? [scope.scopeId, 'global'] : ['global']

  switch (verb) {
    case 'help': return { kind: 'success', text: helpText() }
    case 'stats': return { kind: 'success', text: await runtime.stats(session) }
    case 'mode': return { kind: 'success', text: runtime.setSessionMode(session, rest.trim().toLowerCase()) }
    case 'on': return { kind: 'success', text: runtime.setSessionMode(session, 'on') }
    case 'off': return { kind: 'success', text: runtime.setSessionMode(session, 'off') }

    case 'list': {
      const target = rest.trim().toLowerCase()
      const ids = target === 'global' ? ['global'] : target === 'project' ? [scope.scopeId] : scopeIds
      const facts = runtime.engine.db.listFacts({ scopeIds: ids, limit: 30 })
      if (facts.length === 0) return { kind: 'success', text: 'No facts recorded.' }
      return { kind: 'success', text: facts.map((f) => `- [${f.scopeId}] ${f.title} (${f.id})`).join('\n') }
    }

    case 'search': {
      const { text: query, kinds } = parseKindFlag(rest)
      if (!query) return { kind: 'error', text: 'Usage: /memories search <query> [--kind <kind>]' }
      const hits = await runtime.engine.searchFacts(query, { scopeIds, limit: 10, ...kinds ? { kinds } : {} })
      if (hits.length === 0) return { kind: 'success', text: `No memories match ${JSON.stringify(query)}.` }
      return { kind: 'success', text: hits.map((h, i) => renderRetrievalHit(h, i)).join('\n') }
    }

    case 'show': {
      if (!rest) return { kind: 'error', text: 'Usage: /memories show <id>' }
      const fact = runtime.engine.readFact(rest.trim())
      return fact === undefined
        ? { kind: 'error', text: `No memory with id ${JSON.stringify(rest)}.` }
        : { kind: 'success', text: renderFactDetail(fact) }
    }

    case 'timeline': {
      if (!rest) return { kind: 'error', text: 'Usage: /memories timeline <id|query>' }
      const chain = runtime.engine.timeline(rest.trim(), scopeIds)
      if (chain.length === 0) return { kind: 'success', text: `No timeline found for ${JSON.stringify(rest)}.` }
      return {
        kind: 'success',
        text: chain.map((f) => `[${new Date(f.validFrom).toISOString().slice(0, 10)} -> ${f.validTo ? new Date(f.validTo).toISOString().slice(0, 10) : 'now'}] ${f.title}: ${f.body}`).join('\n'),
      }
    }

    case 'episodes': {
      if (!rest) return { kind: 'error', text: 'Usage: /memories episodes <query>' }
      const eps = runtime.engine.searchEpisodes(rest.trim(), { scopeIds, limit: 5 })
      if (eps.length === 0) return { kind: 'success', text: `No episodes matched ${JSON.stringify(rest)}.` }
      return { kind: 'success', text: eps.map((e, i) => `(${i + 1}) ${e.sessionId} @seq ${e.anchorSeq}\n${e.text}`).join('\n\n') }
    }

    case 'rules': {
      if (rest.startsWith('add ')) {
        const parts = rest.slice(4).split('|').map((s) => s.trim())
        if (parts.length < 2 || !parts[0] || !parts[1]) return { kind: 'error', text: 'Usage: /memories rules add <title> | <body>' }
        const r = await runtime.engine.upsertRule({ title: parts[0], body: parts[1], source: 'user' })
        runtime.notifyWrite()
        return { kind: 'success', text: `Saved rule ${r.id}: ${r.title}` }
      }
      const rules = runtime.engine.listRules(scopeIds, true)
      return { kind: 'success', text: rules.length === 0 ? 'No active rules.' : rules.map((r) => `- [${r.enforcement}] ${r.title} (${r.id}): ${r.body}`).join('\n') }
    }

    case 'add': {
      const { text: body, kinds } = parseKindFlag(rest)
      const sep = body.search(/\s/u)
      const sc = (sep < 0 ? body : body.slice(0, sep)).trim().toLowerCase()
      const text = sep < 0 ? '' : body.slice(sep + 1).trim()
      if ((sc !== 'global' && sc !== 'project') || text.length === 0) {
        return { kind: 'error', text: 'Usage: /memories add <global|project> <text> [--kind <kind>]' }
      }
      const title = text.length <= 80 ? text : `${text.slice(0, 77)}...`
      const res = await runtime.engine.writeFact({
        scope: sc,
        title,
        body: text,
        ...kinds ? { kind: kinds[0] } : {},
        source: 'user',
        sourceSession: session.id,
      }, scope)
      runtime.notifyWrite()
      return { kind: 'success', text: `${res.action === 'created' ? 'Stored' : 'Updated'} ${sc} ${res.fact.kind} memory ${res.fact.id}.` }
    }

    case 'forget': {
      if (!rest) return { kind: 'error', text: 'Usage: /memories forget <id>' }
      const ok = await runtime.engine.forgetFact(rest.trim())
      if (!ok) return { kind: 'error', text: `No memory with id ${JSON.stringify(rest)}.` }
      runtime.notifyWrite()
      return { kind: 'success', text: `Forgot ${rest.trim()}.` }
    }

    case 'archive': {
      const archived = runtime.engine.db.listFacts({ scopeIds, includeArchived: true, includeHistory: true, limit: 100 }).filter((f) => f.archived)
      return { kind: 'success', text: archived.length === 0 ? 'No archived facts.' : archived.map((f) => `- ${f.title} (${f.id})`).join('\n') }
    }

    case 'restore': {
      if (!rest) return { kind: 'error', text: 'Usage: /memories restore <id>' }
      const ok = await runtime.engine.archiveFact(rest.trim(), false)
      if (ok) runtime.notifyWrite()
      return ok ? { kind: 'success', text: `Restored ${rest.trim()}.` } : { kind: 'error', text: `Fact not found: ${rest.trim()}` }
    }

    case 'loops': {
      if (rest.startsWith('done ')) {
        const u = await runtime.engine.transitionCommitment(rest.slice(5).trim(), 'done')
        if (u) runtime.notifyWrite()
        return u ? { kind: 'success', text: `Done: ${u.text}` } : { kind: 'error', text: 'Commitment not found.' }
      }
      if (rest.startsWith('drop ')) {
        const u = await runtime.engine.transitionCommitment(rest.slice(5).trim(), 'dropped')
        if (u) runtime.notifyWrite()
        return u ? { kind: 'success', text: `Dropped: ${u.text}` } : { kind: 'error', text: 'Commitment not found.' }
      }
      const list = runtime.engine.listCommitments({ statuses: ['open', 'waiting'] })
      return { kind: 'success', text: list.length === 0 ? 'No open commitments.' : list.map((c) => `- [${c.status}] ${c.text} (${c.id})`).join('\n') }
    }

    case 'notices': {
      if (rest.trim().toLowerCase() === 'test') {
        const { sendBarkNotification } = await import('./core/bark.js')
        const res = await sendBarkNotification({
          title: 'dsh-cross-memory 测试推送',
          body: 'Bark 通知通道连通正常',
          group: runtime.settings.barkGroup,
          configPath: runtime.settings.barkConfigPath,
        })
        return res.ok
          ? { kind: 'success', text: 'Bark notification sent (code=200).' }
          : { kind: 'error', text: `Bark failed: ${res.reason ?? 'unknown'}` }
      }
      return { kind: 'success', text: 'Usage: /memories notices test' }
    }

    case 'mine':
      return { kind: 'success', text: await runtime.extractSession(invocation.agent, true) }

    case 'backfill': {
      const logs = await findSessionLogs(`${runtime.engine.dshHome}/sessions`)
      if (!rest.includes('--apply')) {
        return { kind: 'success', text: `Found ${logs.length} session logs. Run /memories backfill --apply to index into L3 turns (zero LLM cost).` }
      }
      let indexedTurns = 0
      let skippedErrors = 0
      for (const l of logs) {
        try {
          const res = await runtime.engine.indexSessionLogFile(l.file)
          indexedTurns += res.indexed
        } catch {
          skippedErrors += 1
        }
      }
      const errNote = skippedErrors > 0 ? ` (${skippedErrors} unreadable skipped)` : ''
      return { kind: 'success', text: `Indexed ${indexedTurns} turns across ${logs.length} logs into L3 turns${errNote}.` }
    }

    case 'export': {
      const files = await runtime.engine.exportMarkdown()
      return { kind: 'success', text: `Exported ${files.length} Markdown files under ${runtime.engine.memoriesDir}/export.` }
    }

    case 'doctor': {
      const s = runtime.settings
      const report = runMemoryHealthCheck({
        memoriesDir: runtime.engine.memoriesDir,
        logFile: runtime.deployment.logFile,
        denseModel: s.denseModel,
        db: runtime.engine.db,
      })
      return { kind: 'success', text: formatHealthReport(report) }
    }

    case 'prune': {
      const dryRun = /\b--dry-run\b/iu.test(rest)
      const daysMatch = /--days(?:=|\s+)(\d+)/iu.exec(rest)
      const olderThanDays = daysMatch !== null ? Math.max(1, Number(daysMatch[1])) : 90
      const res = await runtime.engine.archiveStaleSnapshots({ olderThanDays, dryRun })
      if (res.archived > 0) runtime.notifyWrite()
      if (dryRun) {
        return {
          kind: 'success',
          text: `Dry-run: ${res.candidates.length} unused snapshot fact(s) older than ${olderThanDays}d would be archived.`,
        }
      }
      return {
        kind: 'success',
        text: `Archived ${res.archived} of ${res.candidates.length} unused snapshot fact(s) older than ${olderThanDays}d.`,
      }
    }

    case 'skills': {
      const drafts = await listDrafts(runtime.engine.memoriesDir, runtime.engine.dshHome)
      return { kind: 'success', text: drafts.length === 0 ? 'No skill drafts staged.' : drafts.map((d) => `- ${d.name}: ${d.description}`).join('\n') }
    }
    case 'promote': {
      if (!rest) return { kind: 'error', text: 'Usage: /memories promote <name>' }
      const target = await promote(runtime.engine.memoriesDir, runtime.engine.dshHome, rest.trim())
      return target ? { kind: 'success', text: `Promoted to ${target}.` } : { kind: 'error', text: `Draft not found: ${rest}` }
    }
    case 'discard': {
      if (!rest) return { kind: 'error', text: 'Usage: /memories discard <name>' }
      const ok = await discardDraft(runtime.engine.memoriesDir, rest.trim())
      return { kind: 'success', text: ok ? `Discarded ${rest.trim()}.` : `Draft not found: ${rest}` }
    }

    default:
      return { kind: 'error', text: `Unknown subcommand ${JSON.stringify(verb)}.\n\n${helpText()}` }
  }
}

export function apply(ctx: Context, config: MemoriesConfig = {}): void {
  const deployment = resolveConfig(config)
  let current: MemoriesSettings = readTunables(config)
  const read = (): MemoriesSettings => current
  const log = new MemoryLog(pluginLogger(ctx.logger), () => current.traceMaintenance)

  let runtime: MemoriesRuntime | undefined
  let pendingSinkErr: string | undefined
  const sink = createFileSink(deployment.logFile, undefined, (reason) => {
    const msg = `write failed: ${reason}`
    if (runtime !== undefined) runtime.logSinkError = msg
    else pendingSinkErr = msg
  })
  if (sink !== undefined) {
    ctx.logger.exporter(createLogExporter(sink, () => current.logLevel))
  } else if (deployment.logFile.trim().length > 0) {
    pendingSinkErr = `unwritable: ${deployment.logFile}`
  }

  ctx.inject(['settings'], (child) => {
    const domain = child.get('settings') as unknown as SettingsDomainLike | undefined
    if (domain !== undefined) child.effect(() => domain.configure({ auto: false }, ctx.fiber), 'dsh-cross-memory.settingsPage')
  })

  runtime = new MemoriesRuntime(ctx, config, read, log)
  if (pendingSinkErr !== undefined) runtime.logSinkError = pendingSinkErr
  const activeRuntime = runtime

  ctx.effect(() => () => activeRuntime.dispose(), 'dsh-cross-memory.lifecycle')

  const initPromise = activeRuntime.engine.initialize({ createBackup: true, indexSessions: false }).then(({ replay, migrated }) => {
    if (replay.opsApplied > 0) log.info('dsh-cross-memory: replayed %d remote ops into memory.db', replay.opsApplied)
    if (migrated !== undefined && !migrated.skipped) {
      log.info('dsh-cross-memory: migrated legacy store (facts=%d, rules=%d, vectors=%d)', migrated.facts, migrated.rules, migrated.vectorsImported)
      activeRuntime.notifyWrite()
    }
    const peakSpec = activeRuntime.settings.peakHours
    if (peakSpec.length > 0) {
      const parsedPeak = parsePeakHours(peakSpec)
      if (parsedPeak.invalid.length > 0) {
        log.warn('dsh-cross-memory: ignored invalid peakHours fragments: %s', parsedPeak.invalid.join(', '))
      }
    }
    const c = activeRuntime.engine.db.counts()
    const s = activeRuntime.settings
    log.info(
      'dsh-cross-memory: v%s ready (active=%d, rules=%d, entities=%d, edges=%d, vectors=%d, turns=%d, scopes=%d, dense=%s, recall=%s)',
      PLUGIN_VERSION,
      c.activeFacts,
      c.rules,
      c.entities,
      c.edges,
      c.vectors,
      c.turns,
      c.scopes,
      s.denseEnabled ? 'on' : 'off',
      s.recallMode,
    )
    activeRuntime.scheduleWarmVectors(5_000)
  }).catch((error: unknown) => {
    log.warn('dsh-cross-memory: init failed: %s', error instanceof Error ? error.message : String(error))
  })
  activeRuntime.setReadyPromise(initPromise)

  activeRuntime.sync.startOrUpdate()
  activeRuntime.startPeriodicMaintenance()

  ctx.inject(['typert'], (child) => {
    const typert = child.get('typert') as TypertRegistryLike | undefined
    if (typert === undefined) return
    try {
      const withdraw = typert.register(REMOTE_CONTRIBUTION)
      child.effect(() => withdraw, 'dsh-cross-memory.remoteContribution')
      const service = createRemoteService({
        engine: activeRuntime.engine,
        dshHome: deployment.dshHome,
        onWrite: () => activeRuntime.notifyWrite(),
      })
      ctx.effect(() => ctx.provide(REMOTE_SERVICE, service), 'dsh-cross-memory.remoteService')
    } catch (error) {
      log.warn('dsh-cross-memory: remote registration failed: %s', error instanceof Error ? error.message : String(error))
    }
  })

  let toolDisposer: (() => void) | undefined
  let commandDisposer: (() => void) | undefined
  const syncRegistrations = (): void => {
    const s = activeRuntime.settings
    if (s.enableTool && toolDisposer === undefined) toolDisposer = registerMemoryTool(ctx, activeRuntime)
    else if (!s.enableTool && toolDisposer !== undefined) { toolDisposer(); toolDisposer = undefined }
    if (s.enableCommand && commandDisposer === undefined) {
      commandDisposer = ctx.commands.register({
        name: 'memories',
        description: 'Inspect and manage cross-session memories',
        input: { hint: 'list | search <q> | show <id> | timeline <q> | episodes <q> | rules | add | forget | loops | stats' },
        handler: async (invocation: CommandInvocation) => {
          try {
            return await handleCommand(activeRuntime, invocation)
          } catch (error) {
            return { kind: 'error' as const, text: `dsh-cross-memory: ${error instanceof Error ? error.message : String(error)}` }
          }
        },
      })
    } else if (!s.enableCommand && commandDisposer !== undefined) {
      commandDisposer()
      commandDisposer = undefined
    }
  }
  syncRegistrations()
  ctx.effect(() => () => { toolDisposer?.(); commandDisposer?.() }, 'dsh-cross-memory.registrations')

  ctx.on('loader/volatile-update', () => {
    current = readTunables(config)
    activeRuntime.engine.dense = { enabled: current.denseEnabled, url: current.denseUrl, model: current.denseModel }
    activeRuntime.loggedWarmUnavailable = false
    resetDenseCooldown()
    if (!current.autoExtract) activeRuntime.cancelAllExtractTimers()
    activeRuntime.engine.barkConfigPath = current.barkConfigPath
    activeRuntime.engine.barkGroup = current.barkGroup
    syncRegistrations()
    activeRuntime.sync.startOrUpdate()
    activeRuntime.startPeriodicMaintenance()
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (isSubagentSession(agent.session)) return
    if (status === 'idle') activeRuntime.scheduleIdleWork(agent)
    else activeRuntime.cancelIdleWork(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (isSubagentSession(agent.session)) return
    activeRuntime.cancelIdleWork(agent)
    activeRuntime.forgetSession(agent.session.id)
    Promise.resolve(activeRuntime.indexLiveSession(agent.session)).catch(() => undefined)
  })

  ctx.on('agent/created', ({ agent, source }: { agent: Agent; source: SessionStartSource }): undefined => {
    if (isSubagentSession(agent.session)) return undefined
    if (source === 'clear' || source === 'compact') activeRuntime.resetInjection(agent.session)
    return undefined
  })

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || isSubagentSession(agent.session)) return decision
    try {
      const additions = await activeRuntime.injectionsForStep(agent, decision.messages)
      const fresh = additions.filter((m) => !decision.messages.some((e) => e.id === m.id))
      return fresh.length === 0 ? decision : { ...decision, messages: [...decision.messages, ...fresh] }
    } catch (error) {
      log.warn('dsh-cross-memory: pre-step failed: %s', error instanceof Error ? error.message : String(error))
      return decision
    }
  })
}
