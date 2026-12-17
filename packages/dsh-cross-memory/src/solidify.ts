/**
 * Auto-solidification and periodic review for universal (`global`) memories.
 *
 * Frequently used durable global rules (working preferences, recurring pitfalls,
 * cross-project procedures, environment invariants) earn protection from
 * age-out retention and eviction without requiring manual pinning — and are
 * periodically re-audited by an AI pass so stale or superseded solidified rules
 * are demoted or retired instead of calcifying forever.
 *
 * @module dsh-cross-memory/solidify
 */
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { downgradeReasoningEffort, resolveLlmRoute } from './extract.js'
import { retentionKey } from './retention.js'
import { MEMORY_SOURCE_KIND } from './types.js'
import type { MemoryEntry, MemoryKind, RetentionRow } from './types.js'

export const SOLIDIFY_DEFAULT_MIN_USES = 5
export const SOLIDIFY_DEFAULT_MIN_AGE_DAYS = 7
export const SOLIDIFY_DEFAULT_REVIEW_INTERVAL_DAYS = 14
export const SOLIDIFY_DEFAULT_MAX_ENTRIES = 60
export const SOLIDIFY_MAX_CANDIDATES_PER_PASS = 20
export const SOLIDIFY_MAX_REVIEW_PER_PASS = 20
export const SOLIDIFY_REJECT_COOLDOWN_DAYS = 30
export const SOLIDIFY_MAX_OUTPUT_TOKENS = 4_096
export const SOLIDIFY_CHECK_INTERVAL_MS = 24 * 3_600_000

const KIND_PRIORITY: Record<MemoryKind, number> = {
  preference: 0,
  failure: 1,
  procedure: 2,
  knowledge: 3,
  fact: 4,
}

export interface SolidifySelectOptions {
  readonly minUses: number
  readonly minAgeDays: number
  readonly maxEntries: number
  readonly maxPerPass?: number
  readonly rejectCooldownDays?: number
  readonly rejectedAt?: ReadonlyMap<string, number>
  readonly now: number
}

export interface SolidifyReviewSelectOptions {
  readonly reviewIntervalDays: number
  readonly maxPerPass?: number
  readonly now: number
}

export interface SolidifyDecision {
  readonly id: string
  readonly solidify: boolean
  readonly reason: string
}

export interface SolidifyReviewDecision {
  readonly id: string
  readonly action: 'keep' | 'demote' | 'retire'
  readonly reason: string
}

export interface SolidifyPromoteRequest {
  readonly llm: LlmRuntime | undefined
  readonly session: Session | undefined
  readonly candidates: readonly MemoryEntry[]
  readonly usageMap?: ReadonlyMap<string, RetentionRow>
  readonly maxApprove: number
  readonly provider?: string
  readonly model?: string
  readonly maxOutputTokens?: number
  readonly timeoutMs: number
  readonly signal: AbortSignal
}

export interface SolidifyPromoteOutcome {
  readonly decisions: readonly SolidifyDecision[]
  readonly reason: string
  readonly skipped?: 'empty' | 'no-llm' | 'no-route' | 'failed'
}

export interface SolidifyReviewRequest {
  readonly llm: LlmRuntime | undefined
  readonly session: Session | undefined
  readonly entries: readonly MemoryEntry[]
  readonly recentGlobal?: readonly MemoryEntry[]
  readonly staleById?: ReadonlyMap<string, readonly string[]>
  readonly usageMap?: ReadonlyMap<string, RetentionRow>
  readonly provider?: string
  readonly model?: string
  readonly maxOutputTokens?: number
  readonly timeoutMs: number
  readonly signal: AbortSignal
}

export interface SolidifyReviewOutcome {
  readonly reviews: readonly SolidifyReviewDecision[]
  readonly reason: string
  readonly skipped?: 'empty' | 'no-llm' | 'no-route' | 'failed'
}

export const SOLIDIFY_SYSTEM = [
  'You curate universal ("global") long-term memories for a coding assistant.',
  'Decide which candidate memories should be SOLIDIFIED as durable cross-project principles/conventions/pitfalls.',
  '',
  'Solidify ONLY when the entry is genuinely universal across projects or reflects a durable user standard/workflow:',
  '- durable working preferences, communication rules, engineering standards, tool/environment invariants, recurring failure guards.',
  '',
  'Reject ("solidify": false) when the entry is:',
  '- a one-off incident log, already-fixed bug ("已修"), version/build snapshot, transient status, or workspace-specific trivia.',
  '',
  'Reply with JSON only: {"decisions":[{"id":string,"solidify":boolean,"reason":string}]}',
  'reason must be one short Simplified Chinese sentence.',
].join('\n')

export const SOLIDIFY_REVIEW_SYSTEM = [
  'You periodically audit solidified universal memories in a coding assistant store.',
  'For each solidified memory below, inspect its body, usage, stale path warnings, and recent global memories (to check for supersession or contradiction), then choose ONE action:',
  '- "keep": still accurate, universal, and useful across projects.',
  '- "demote": no longer universal/needed permanently (e.g. rarely used lately, narrowed relevance, or minor path drift that needs normal lifecycle aging).',
  '- "retire": clearly obsolete, already fixed/resolved, or superseded/contradicted by newer global memories.',
  '',
  'Reply with JSON only: {"reviews":[{"id":string,"action":"keep"|"demote"|"retire","reason":string}]}',
  'reason must be one short Simplified Chinese sentence.',
].join('\n')

/** Return the higher of entry-file and state.db usage counts. */
export function effectiveUses(entry: MemoryEntry, usageMap: ReadonlyMap<string, RetentionRow>): number {
  return Math.max(entry.uses, usageMap.get(retentionKey(entry.scope, entry.id))?.uses ?? 0)
}

/** Pick global memories eligible for auto-solidification. */
export function selectSolidifyCandidates(
  entries: readonly MemoryEntry[],
  usageRows: readonly RetentionRow[],
  options: SolidifySelectOptions,
): MemoryEntry[] {
  const globalEntries = entries.filter((entry) => entry.scope === 'global')
  const solidifiedCount = globalEntries.filter((entry) => entry.solidified === true).length
  const remainingCapacity = options.maxEntries - solidifiedCount
  if (remainingCapacity <= 0) return []

  const usageMap = new Map(usageRows.map((row) => [retentionKey(row.scope, row.id), row]))
  const minAgeMs = Math.max(0, options.minAgeDays) * 86_400_000
  const cooldownMs = Math.max(0, options.rejectCooldownDays ?? SOLIDIFY_REJECT_COOLDOWN_DAYS) * 86_400_000
  const maxPerPass = Math.min(options.maxPerPass ?? SOLIDIFY_MAX_CANDIDATES_PER_PASS, remainingCapacity)

  return globalEntries
    .filter((entry) => {
      if (entry.solidified === true || entry.pinned === true || entry.permanent === true) return false
      if (entry.durability === 'snapshot') return false
      if (cooldownMs > 0) {
        if (entry.reviewedAt !== undefined && entry.reviewedAt > 0 && options.now - entry.reviewedAt < cooldownMs) return false
        const lastRejected = options.rejectedAt?.get(entry.id) ?? 0
        if (lastRejected > 0 && options.now - lastRejected < cooldownMs) return false
      }
      if (effectiveUses(entry, usageMap) < options.minUses) return false
      return options.now - entry.createdAt >= minAgeMs
    })
    .sort((left, right) => {
      const kindDiff = (KIND_PRIORITY[left.kind] ?? 9) - (KIND_PRIORITY[right.kind] ?? 9)
      if (kindDiff !== 0) return kindDiff
      const usesDiff = effectiveUses(right, usageMap) - effectiveUses(left, usageMap)
      if (usesDiff !== 0) return usesDiff
      const usedDiff = right.lastUsedAt - left.lastUsedAt
      if (usedDiff !== 0) return usedDiff
      return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
    })
    .slice(0, maxPerPass)
}

/** Pick solidified global memories due for periodic review, oldest-reviewed first. */
export function selectSolidifiedForReview(
  entries: readonly MemoryEntry[],
  options: SolidifyReviewSelectOptions,
): MemoryEntry[] {
  const intervalMs = Math.max(1, options.reviewIntervalDays) * 86_400_000
  const maxPerPass = options.maxPerPass ?? SOLIDIFY_MAX_REVIEW_PER_PASS
  const lastOf = (entry: MemoryEntry): number => entry.reviewedAt ?? entry.solidifiedAt ?? entry.updatedAt

  return entries
    .filter((entry) => entry.scope === 'global' && entry.solidified === true && options.now - lastOf(entry) >= intervalMs)
    .sort((left, right) => lastOf(left) - lastOf(right) || left.id.localeCompare(right.id))
    .slice(0, maxPerPass)
}

function scanJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/iu, '').replace(/```$/u, '').trim()
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first < 0 || last <= first) return undefined
  for (let start = first; start >= 0 && start < last; start = trimmed.indexOf('{', start + 1)) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, last + 1))
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      continue
    }
  }
  return undefined
}

/** Render candidates for promotion judgement. */
export function renderSolidifyInput(
  candidates: readonly MemoryEntry[],
  usageMap: ReadonlyMap<string, RetentionRow> = new Map(),
): string {
  const lines = [`## Solidification candidates (${candidates.length})`]
  for (const entry of candidates) {
    const uses = effectiveUses(entry, usageMap)
    lines.push(`- id: ${entry.id}`)
    lines.push(`  kind: ${entry.kind}, uses: ${uses}, source: ${entry.source}, created: ${new Date(entry.createdAt).toISOString().slice(0, 10)}`)
    lines.push(`  title: ${entry.title}`)
    lines.push(`  body: ${entry.body.replace(/\n+/gu, ' ')}`)
  }
  return lines.join('\n')
}

/** Parse promotion reply, capping approved entries at `maxApprove`. */
export function parseSolidifyReply(
  text: string,
  knownIds: ReadonlySet<string>,
  maxApprove: number,
): SolidifyDecision[] {
  const record = scanJsonObject(text)
  if (record === undefined || !Array.isArray(record['decisions'])) return []
  const out: SolidifyDecision[] = []
  const seen = new Set<string>()
  let approved = 0
  for (const item of record['decisions']) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as Record<string, unknown>
    const id = typeof row['id'] === 'string' ? row['id'] : undefined
    if (id === undefined || !knownIds.has(id) || seen.has(id)) continue
    seen.add(id)
    const want = row['solidify'] === true
    const solidify = want && approved < maxApprove
    if (solidify) approved += 1
    out.push({
      id,
      solidify,
      reason: typeof row['reason'] === 'string' ? row['reason'].replace(/\s+/gu, ' ').trim().slice(0, 200) : '',
    })
  }
  return out
}

/** Render solidified entries due for periodic audit. */
export function renderSolidifyReviewInput(
  entries: readonly MemoryEntry[],
  options: {
    readonly recentGlobal?: readonly MemoryEntry[]
    readonly staleById?: ReadonlyMap<string, readonly string[]>
    readonly usageMap?: ReadonlyMap<string, RetentionRow>
  } = {},
): string {
  const usageMap = options.usageMap ?? new Map<string, RetentionRow>()
  const blocks: string[] = [`## Solidified entries due for review (${entries.length})`]
  for (const entry of entries) {
    const row = usageMap.get(retentionKey(entry.scope, entry.id))
    const uses = effectiveUses(entry, usageMap)
    const lastUsed = Math.max(entry.lastUsedAt, row?.lastUsedAt ?? 0)
    const stale = options.staleById?.get(entry.id) ?? []
    blocks.push(`- id: ${entry.id}`)
    blocks.push(`  kind: ${entry.kind}, uses: ${uses}, lastUsed: ${lastUsed > 0 ? new Date(lastUsed).toISOString().slice(0, 10) : 'never'}`)
    if (stale.length > 0) blocks.push(`  stalePaths: ${stale.join(', ')}`)
    blocks.push(`  title: ${entry.title}`)
    blocks.push(`  body: ${entry.body.replace(/\n+/gu, ' ')}`)
  }
  const recent = options.recentGlobal ?? []
  if (recent.length > 0) {
    blocks.push('', `## Recent global memories for supersession check (${recent.length})`)
    for (const entry of recent) {
      blocks.push(`- [${entry.id}] (${new Date(entry.updatedAt).toISOString().slice(0, 10)}) ${entry.title}: ${entry.body.replace(/\n+/gu, ' ').slice(0, 180)}`)
    }
  }
  return blocks.join('\n')
}

/** Parse periodic review reply. */
export function parseSolidifyReviewReply(
  text: string,
  knownIds: ReadonlySet<string>,
): SolidifyReviewDecision[] {
  const record = scanJsonObject(text)
  if (record === undefined || !Array.isArray(record['reviews'])) return []
  const out: SolidifyReviewDecision[] = []
  const seen = new Set<string>()
  for (const item of record['reviews']) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as Record<string, unknown>
    const id = typeof row['id'] === 'string' ? row['id'] : undefined
    const action = row['action']
    if (id === undefined || !knownIds.has(id) || seen.has(id)) continue
    if (action !== 'keep' && action !== 'demote' && action !== 'retire') continue
    seen.add(id)
    out.push({
      id,
      action,
      reason: typeof row['reason'] === 'string' ? row['reason'].replace(/\s+/gu, ' ').trim().slice(0, 200) : '',
    })
  }
  return out
}

async function callSolidifyModel(
  llm: LlmRuntime,
  session: Session,
  providerOverride: string | undefined,
  modelOverride: string | undefined,
  system: string,
  input: string,
  maxTokens: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; reason: string; skipped: 'no-route' | 'failed' }> {
  const route = resolveLlmRoute(session, providerOverride, modelOverride, {})
  if (route === undefined) return { ok: false, reason: 'no route configured', skipped: 'no-route' }
  const reasoningEffort = downgradeReasoningEffort(route.reasoningEffort) ?? ('low' as NonNullable<GenerateOptions['reasoningEffort']>)
  const options: GenerateOptions = {
    provider: route.provider,
    model: route.model,
    messages: [createUserMessage({ content: [{ type: 'text', text: input }], source: { kind: MEMORY_SOURCE_KIND } })],
    system,
    maxTokens,
    purpose: 'compaction',
    sessionId: session.id,
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    reasoningEffort,
  }
  try {
    const assembler = new BlockAssembler()
    for await (const chunk of llm.stream(options)) assembler.push(chunk)
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      return { ok: false, reason: `solidify call ${finish.kind}: ${finish.failure.message}`, skipped: 'failed' }
    }
    const text = assembler.blocks()
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    if (finish.kind === 'max-tokens' && text.trim().length === 0) {
      return { ok: false, reason: 'solidify reply hit maxTokens before emitting text', skipped: 'failed' }
    }
    return { ok: true, text }
  } catch (error) {
    return { ok: false, reason: `solidify call failed: ${error instanceof Error ? error.message : String(error)}`, skipped: 'failed' }
  }
}

/** Ask AI which eligible global memories should be auto-solidified. */
export async function runSolidifyPromote(request: SolidifyPromoteRequest): Promise<SolidifyPromoteOutcome> {
  if (request.candidates.length === 0 || request.maxApprove <= 0) {
    return { decisions: [], reason: 'no candidates', skipped: 'empty' }
  }
  if (request.llm === undefined) return { decisions: [], reason: 'no llm runtime', skipped: 'no-llm' }
  if (request.session === undefined) return { decisions: [], reason: 'no session to route through', skipped: 'no-route' }

  const input = renderSolidifyInput(request.candidates, request.usageMap)
  const call = await callSolidifyModel(
    request.llm,
    request.session,
    request.provider,
    request.model,
    SOLIDIFY_SYSTEM,
    input,
    request.maxOutputTokens ?? SOLIDIFY_MAX_OUTPUT_TOKENS,
    request.timeoutMs,
    request.signal,
  )
  if (!call.ok) return { decisions: [], reason: call.reason, skipped: call.skipped }
  const known = new Set(request.candidates.map((entry) => entry.id))
  const decisions = parseSolidifyReply(call.text, known, request.maxApprove)
  return {
    decisions,
    reason: `${decisions.filter((item) => item.solidify).length} approved of ${request.candidates.length}`,
  }
}

/** Ask AI to periodically audit solidified global memories (`keep`/`demote`/`retire`). */
export async function runSolidifyReview(request: SolidifyReviewRequest): Promise<SolidifyReviewOutcome> {
  if (request.entries.length === 0) return { reviews: [], reason: 'nothing due for review', skipped: 'empty' }
  if (request.llm === undefined) return { reviews: [], reason: 'no llm runtime', skipped: 'no-llm' }
  if (request.session === undefined) return { reviews: [], reason: 'no session to route through', skipped: 'no-route' }

  const input = renderSolidifyReviewInput(request.entries, {
    ...request.recentGlobal === undefined ? {} : { recentGlobal: request.recentGlobal },
    ...request.staleById === undefined ? {} : { staleById: request.staleById },
    ...request.usageMap === undefined ? {} : { usageMap: request.usageMap },
  })
  const call = await callSolidifyModel(
    request.llm,
    request.session,
    request.provider,
    request.model,
    SOLIDIFY_REVIEW_SYSTEM,
    input,
    request.maxOutputTokens ?? SOLIDIFY_MAX_OUTPUT_TOKENS,
    request.timeoutMs,
    request.signal,
  )
  if (!call.ok) return { reviews: [], reason: call.reason, skipped: call.skipped }
  const known = new Set(request.entries.map((entry) => entry.id))
  const reviews = parseSolidifyReviewReply(call.text, known)
  return {
    reviews,
    reason: `reviewed ${reviews.length} of ${request.entries.length}`,
  }
}
