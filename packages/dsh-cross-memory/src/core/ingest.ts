/**
 * Incremental Ingestion & Entity-Scoped Reconciliation (`L3 turns` + `L1/L2/L4`).
 *
 * Replaces v0.2's batch full-store consolidation (`consolidate` 64-entry rewrite)
 * and brittle verbatim quote substring dropping with:
 *   1. Real-time zero-LLM L3 turn indexing (`turns` + `turns_fts`).
 *   2. Extraction linked structurally via `sourceTurnId` FK.
 *   3. Fast entity-scoped local reconciliation (`ADD` / `SUPERSEDE` / `NOOP`)
 *      against ONLY the target entity's currently active facts (0–8 items).
 *
 * @module dsh-cross-memory/core/ingest
 */
import { readFile, stat } from 'node:fs/promises'
import { decodeSessionLogAsync, parseSessionLog } from '../backfill.js'
import type { BackfillLog } from '../backfill.js'
import { normalizeEntityName } from './db.js'

const RELATIVE_TIME = /(?:大前天|前天|昨天|昨日|今天|今日|明天|明日|次日|后天|后日|上个月|上月|本月|这个月|当月|去年|今年|上周[一二三四五六日天]|这周[一二三四五六日天]|本周[一二三四五六日天]|下周[一二三四五六日天]|下星期[一二三四五六日天])/gu
const ANNOTATED_DATE = /^（\d{4}-\d{2}-\d{2}）/u

function isoOfDay(value: Date): string {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
}
function addDays(value: Date, days: number): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate() + days)
}
function weekdayOf(char: string): number {
  const table: Record<string, number> = { '一': 0, '二': 1, '三': 2, '四': 3, '五': 4, '六': 5, '日': 6, '天': 6 }
  return table[char] ?? 0
}
function resolveRelative(word: string, base: Date): string | undefined {
  switch (word) {
    case '今天': case '今日': return isoOfDay(base)
    case '明天': case '明日': case '次日': return isoOfDay(addDays(base, 1))
    case '后天': case '后日': return isoOfDay(addDays(base, 2))
    case '昨天': case '昨日': return isoOfDay(addDays(base, -1))
    case '前天': return isoOfDay(addDays(base, -2))
    case '大前天': return isoOfDay(addDays(base, -3))
    case '去年': return isoOfDay(new Date(base.getFullYear() - 1, 0, 1))
    case '今年': return isoOfDay(base)
    case '上个月': case '上月': return isoOfDay(new Date(base.getFullYear(), base.getMonth() - 1, 1))
    case '本月': case '这个月': case '当月': return isoOfDay(base)
    default: break
  }
  const match = /^(上|这|本|下)(?:周|星期)([一二三四五六日天])$/u.exec(word)
  if (match === null) return undefined
  const target = weekdayOf(match[2] ?? '一')
  const current = (base.getDay() + 6) % 7
  const delta = target - current
  const offset = match[1] === '上' ? delta - 7 : match[1] === '下' ? delta + 7 : delta
  return isoOfDay(addDays(base, offset))
}
export function resolveRelativeTimes(text: string, base: Date): string {
  return text.replace(RELATIVE_TIME, (word, offset: number, whole: string) => {
    const resolved = resolveRelative(word, base)
    if (resolved === undefined || ANNOTATED_DATE.test(whole.slice(offset + word.length))) return word
    return `${word}（${resolved}）`
  })
}
import type { FactRow, MemoryDb, MemoryKind, RuleEnforcement } from './db.js'
import { upsertCommitment } from './commitments.js'
import { appendOp } from './oplog.js'
import { retrieveFacts } from './retrieve.js'
import { redactSecrets, stripPrivateAndMemoryTags, tokenJaccard } from './tokenize.js'
import { ulid } from './ulid.js'

export interface TurnInput {
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly ts?: number
}

export interface ExtractedRelation {
  readonly target: string
  readonly relation: string
}

export interface ExtractedCandidate {
  readonly layer: 'rule' | 'fact' | 'commitment'
  readonly scope: 'global' | 'project'
  readonly entity?: string
  readonly aliases?: readonly string[]
  readonly relations?: readonly ExtractedRelation[]
  readonly kind: MemoryKind
  readonly title: string
  readonly body: string
  readonly keys?: readonly string[]
  readonly tags?: readonly string[]
  readonly appliesTo?: string
  readonly enforcement?: RuleEnforcement
  readonly dueAt?: number
  readonly sourceSeq?: number
  readonly durability?: 'durable' | 'snapshot'
}

export type ReconcileDecision =
  | { readonly action: 'add' }
  | { readonly action: 'noop'; readonly targetId: string }
  | { readonly action: 'supersede'; readonly targetId: string }

export type EntityReconciler = (
  candidate: ExtractedCandidate,
  existingFacts: readonly FactRow[],
) => Promise<ReconcileDecision>

export interface ReconcileOutcome {
  readonly layer: 'rule' | 'fact' | 'commitment'
  readonly action: 'added' | 'superseded' | 'noop' | 'updated'
  readonly id: string
  readonly supersededId?: string
}

/** Index a batch of conversation turns into L3 `turns` + `turns_fts` at zero LLM cost. */
export function indexTurns(
  db: MemoryDb,
  sessionId: string,
  scopeId: string,
  turns: readonly TurnInput[],
  sourceFile = '',
  now = Date.now(),
): { readonly indexed: number; readonly maxSeq: number; readonly turnIdBySeq: Map<number, string> } {
  const turnIdBySeq = new Map<number, string>()
  let indexed = 0
  let maxSeq = 0
  if (turns.length === 0) return { indexed, maxSeq, turnIdBySeq }

  db.transaction(() => {
    for (const turn of turns) {
      const clean = redactSecrets(stripPrivateAndMemoryTags(turn.text)).trim()
      if (clean.length === 0) continue
      const row = db.upsertTurn({
        sessionId,
        seq: turn.seq,
        scopeId,
        role: turn.role,
        text: clean,
        ts: turn.ts ?? now,
        sourceFile,
      })
      turnIdBySeq.set(turn.seq, row.id)
      indexed += 1
      if (turn.seq > maxSeq) maxSeq = turn.seq
    }
    if (maxSeq > 0 || indexed > 0) {
      db.upsertWatermark({
        sessionId,
        lastIndexedSeq: maxSeq,
        lastActivityAt: now,
        scopeId,
        updatedAt: now,
      })
    }
  })

  return { indexed, maxSeq, turnIdBySeq }
}

/** Parse and index one persisted `.jsonl.zstd` session log into L3 with zero LLM calls. */
export async function indexSessionLogFile(
  db: MemoryDb,
  filePath: string,
  resolveScopeId: (cwd: string | undefined) => Promise<string>,
): Promise<{ readonly sessionId?: string; readonly indexed: number }> {
  let infoMtime = Date.now()
  try {
    infoMtime = (await stat(filePath)).mtimeMs
  } catch {
    return { indexed: 0 }
  }

  const buffer = await readFile(filePath)
  const decoded = await decodeSessionLogAsync(buffer)
  const parsed: BackfillLog | undefined = parseSessionLog(decoded, filePath, infoMtime)
  if (parsed === undefined || parsed.messages.length === 0) return { indexed: 0 }

  const lastMessageSeq = parsed.messages[parsed.messages.length - 1]?.seq ?? 0
  const wm = db.getWatermark(parsed.sessionId)
  if (wm !== undefined && wm.lastIndexedSeq >= lastMessageSeq && lastMessageSeq > 0) {
    return { sessionId: parsed.sessionId, indexed: 0 }
  }

  const scopeId = await resolveScopeId(parsed.cwd)
  const turns: TurnInput[] = parsed.messages
    .filter((m) => wm === undefined || m.seq > wm.lastIndexedSeq)
    .map((m) => ({ seq: m.seq, role: m.role, text: m.text, ts: m.ts ?? parsed.modifiedAt }))
  if (turns.length === 0) return { sessionId: parsed.sessionId, indexed: 0 }

  const res = indexTurns(db, parsed.sessionId, scopeId, turns, filePath, parsed.modifiedAt)
  return { sessionId: parsed.sessionId, indexed: res.indexed }
}

/** Build structured JSON extraction prompt for an incremental slice of turns. */
export function buildExtractionPrompt(
  turns: readonly TurnInput[],
  knownEntities: readonly string[],
  recordScope: 'work' | 'both',
  openCommitments?: readonly { readonly id: string; readonly text: string }[],
  existingRuleTitles?: readonly string[],
): string {
  const scopeNote = recordScope === 'work'
    ? 'Keep ONLY durable work/project/tooling/decision/pre-sales knowledge and explicit user preferences. Skip unrelated casual personal chatter unless the user explicitly asked to remember it.'
    : 'Keep durable work/project/tooling/decision facts AND meaningful user background/preferences/commitments.'
  const entitiesLine = knownEntities.length > 0
    ? `Known entities in this workspace (reuse exact names when updating an entity): ${knownEntities.slice(0, 60).join(', ')}`
    : ''
  const rulesBlock = existingRuleTitles !== undefined && existingRuleTitles.length > 0
    ? [
        'Existing active L1 rules (do NOT duplicate; emit a rule only if genuinely new or updating an existing policy):',
        ...existingRuleTitles.slice(0, 50).map((t) => `- ${t}`),
      ].join('\n')
    : ''
  const commitmentsBlock = openCommitments !== undefined && openCommitments.length > 0
    ? [
        'Open commitments (if the turns show any item is clearly finished or cancelled, include its id in "closeCommitments"): ',
        ...openCommitments.slice(0, 12).map((c) => `- ${c.id}: ${c.text.slice(0, 120)}`),
      ].join('\n')
    : ''
  const transcript = turns
    .map((t) => `[seq=${t.seq}] ${t.role.toUpperCase()}: ${redactSecrets(stripPrivateAndMemoryTags(t.text)).slice(0, 3000)}`)
    .filter((line) => !line.endsWith(': '))
    .join('\n\n')
  return [
    'Extract durable long-term memories from the conversation slice below as strict JSON.',
    scopeNote,
    entitiesLine,
    rulesBlock,
    commitmentsBlock,
    'Layers:',
    '- "fact": project architecture, tool quirk, bug root cause, decision + reason, server/port, config, or user fact.',
    '- "rule": recurring constraint or hard/soft user working rule ("always/never ...").',
    '- "commitment": an explicit user promise or follow-up action item not yet finished.',
    'Rules:',
    '- Output ONLY valid JSON object: {"items":[...],"closeCommitments":["<optional_id>"]} with at most 12 high-value items.',
    '- Each item: {"layer":"fact|rule|commitment","scope":"global|project","entity":"short entity name","aliases":["alt name"],"relations":[{"target":"other entity","relation":"depends_on|uses|replaces|part_of|related"}],"kind":"fact|preference|knowledge|failure|procedure","durability":"durable|snapshot","title":"concise <=80 chars","body":"1-4 self-contained sentences","keys":["search terms bilingual"],"tags":["tag"],"appliesTo":"when it applies","enforcement":"hard|soft","dueAt":"ISO date optional","sourceSeq":number}.',
    '- If the turns update or replace an earlier preference, version, port, endpoint, or decision, reuse the exact entity name and topic title so it cleanly supersedes the old fact.',
    '- Every item MUST stay faithful to the turns; reference `sourceSeq`. Resolve relative dates against today when possible.',
    '- If nothing durable was discussed, return {"items":[]}.',
    '',
    transcript,
  ].filter(Boolean).join('\n')
}

/** Repair truncated JSON array inside `{"items":[...]}` when hitting max_tokens. */
function salvageJsonItems(text: string): Record<string, unknown>[] {
  const keyMatch = /"(?:items|memories)"\s*:\s*\[/u.exec(text)
  const start = keyMatch !== null ? keyMatch.index + keyMatch[0].length - 1 : text.indexOf('[')
  if (start < 0) return []
  const items: Record<string, unknown>[] = []
  let depth = 0
  let inString = false
  let escaped = false
  let objStart = -1
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') {
      if (depth === 0) objStart = i
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0 && objStart >= 0) {
        try {
          const parsed = JSON.parse(text.slice(objStart, i + 1)) as unknown
          if (typeof parsed === 'object' && parsed !== null) items.push(parsed as Record<string, unknown>)
        } catch {
          // ignore malformed fragment
        }
        objStart = -1
      }
    }
  }
  return items
}

export interface ParsedExtractionResponse {
  readonly ok: boolean
  readonly items: ExtractedCandidate[]
  readonly closeCommitments: string[]
}

/** Parse LLM extraction JSON and report whether the reply was structurally valid. */
export function parseExtractionResponseDetailed(raw: string, baseDate = new Date(), maxItems = 12): ParsedExtractionResponse {
  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/giu, '')
    .replace(/```json\s*/giu, '')
    .replace(/```/gu, '')
    .trim()

  let rawItems: Record<string, unknown>[] = []
  let closeCommitments: string[] = []
  let ok = false
  try {
    const firstBrace = stripped.indexOf('{')
    const lastBrace = stripped.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const parsed = JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as { items?: unknown; memories?: unknown; closeCommitments?: unknown }
      const list = Array.isArray(parsed.items) ? parsed.items : Array.isArray(parsed.memories) ? parsed.memories : undefined
      if (list !== undefined) {
        ok = true
        rawItems = list.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null)
      }
      if (Array.isArray(parsed.closeCommitments)) {
        closeCommitments = [...new Set(parsed.closeCommitments.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))]
      }
    }
  } catch {
    rawItems = salvageJsonItems(stripped)
  }

  const validKinds = new Set<MemoryKind>(['fact', 'preference', 'knowledge', 'failure', 'procedure'])
  const out: ExtractedCandidate[] = []
  for (const item of rawItems) {
    if (out.length >= maxItems) break
    const title = redactSecrets(stripPrivateAndMemoryTags(String(item['title'] ?? ''))).replace(/\s+/gu, ' ').trim().slice(0, 120)
    const rawBody = redactSecrets(stripPrivateAndMemoryTags(String(item['body'] ?? item['text'] ?? ''))).trim()
    if (title.length === 0 && rawBody.length === 0) continue
    const body = resolveRelativeTimes(rawBody.length > 0 ? rawBody : title, baseDate)
    const effectiveTitle = title.length > 0 ? title : body.slice(0, 80)

    const layerRaw = String(item['layer'] ?? 'fact').toLowerCase()
    const layer: 'rule' | 'fact' | 'commitment' =
      layerRaw === 'rule' ? 'rule' : layerRaw === 'commitment' ? 'commitment' : 'fact'
    const scope = item['scope'] === 'global' ? 'global' : 'project'
    const kindRaw = String(item['kind'] ?? 'fact').toLowerCase() as MemoryKind
    const kind: MemoryKind = validKinds.has(kindRaw) ? kindRaw : 'fact'

    const dueParsed = typeof item['dueAt'] === 'string' ? Date.parse(item['dueAt']) : Number.NaN
    const dueAt = Number.isFinite(dueParsed) && dueParsed >= baseDate.getTime() - 30 * 86_400_000 && dueParsed <= baseDate.getTime() + 366 * 86_400_000
      ? dueParsed
      : undefined
    const sourceSeq = typeof item['sourceSeq'] === 'number' && Number.isFinite(item['sourceSeq']) ? Math.trunc(item['sourceSeq']) : undefined
    const entity = typeof item['entity'] === 'string' && item['entity'].trim().length > 0 ? redactSecrets(item['entity'].trim()) : undefined
    const aliases = Array.isArray(item['aliases'])
      ? item['aliases'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => redactSecrets(x.trim())).filter(Boolean)
      : undefined
    const rawRels = Array.isArray(item['relations']) ? item['relations'] : []
    const relations: ExtractedRelation[] = []
    for (const rel of rawRels) {
      if (relations.length >= 5) break
      if (typeof rel !== 'object' || rel === null) continue
      const r = rel as Record<string, unknown>
      const target = typeof r['target'] === 'string' ? redactSecrets(r['target'].trim()) : ''
      const relation = typeof r['relation'] === 'string' ? r['relation'].trim().toLowerCase().slice(0, 32) : 'related'
      if (target.length > 0) relations.push({ target, relation: relation.length > 0 ? relation : 'related' })
    }
    const keys = Array.isArray(item['keys'])
      ? item['keys'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => redactSecrets(x.trim())).filter(Boolean)
      : undefined
    const tags = Array.isArray(item['tags'])
      ? item['tags'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => redactSecrets(x.trim())).filter(Boolean)
      : undefined
    const appliesTo = typeof item['appliesTo'] === 'string' && item['appliesTo'].trim().length > 0 ? redactSecrets(item['appliesTo'].trim()) : undefined

    out.push({
      layer,
      scope,
      kind,
      title: effectiveTitle,
      body,
      ...entity !== undefined ? { entity } : {},
      ...aliases !== undefined && aliases.length > 0 ? { aliases } : {},
      ...relations.length > 0 ? { relations } : {},
      ...keys !== undefined && keys.length > 0 ? { keys } : {},
      ...tags !== undefined && tags.length > 0 ? { tags } : {},
      ...appliesTo !== undefined ? { appliesTo } : {},
      ...item['enforcement'] === 'hard' || item['enforcement'] === 'soft' ? { enforcement: item['enforcement'] } : {},
      ...dueAt !== undefined ? { dueAt } : {},
      ...sourceSeq !== undefined ? { sourceSeq } : {},
      ...item['durability'] === 'snapshot' ? { durability: 'snapshot' as const } : {},
    })
  }
  return { ok, items: out, closeCommitments }
}

/** Parse LLM extraction JSON into validated {@link ExtractedCandidate} records. */
export function parseExtractionResponse(raw: string, baseDate = new Date(), maxItems = 12): ExtractedCandidate[] {
  return parseExtractionResponseDetailed(raw, baseDate, maxItems).items
}

/** Extract `closeCommitments` IDs from an extraction JSON response safely. */
export function parseClosedCommitmentIds(raw: string): string[] {
  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/giu, '')
    .replace(/```json\s*/giu, '')
    .replace(/```/gu, '')
    .trim()
  try {
    const firstBrace = stripped.indexOf('{')
    const lastBrace = stripped.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const parsed = JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as { closeCommitments?: unknown }
      if (Array.isArray(parsed.closeCommitments)) {
        return [...new Set(parsed.closeCommitments.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))]
      }
    }
  } catch {
    // ignore malformed JSON
  }
  return []
}

/**
 * Reconcile one extracted candidate against ONLY its target entity's active facts.
 * Preserves history via bi-temporal `SUPERSEDE` (`valid_to = now`, `superseded_by = newId`).
 */
export async function reconcileCandidate(
  db: MemoryDb,
  memoriesDir: string,
  host: string,
  targetScopeId: string,
  candidate: ExtractedCandidate,
  sourceSession = '',
  sourceTurnId?: string,
  llmReconciler?: EntityReconciler,
  now = Date.now(),
  sourceTurnTs?: number,
): Promise<ReconcileOutcome> {
  if (candidate.layer === 'commitment') {
    const row = await upsertCommitment(db, memoriesDir, host, {
      scopeId: targetScopeId,
      text: candidate.body || candidate.title,
      dueAt: candidate.dueAt,
      sourceSession,
      sourceTurnId,
    }, now)
    return { layer: 'commitment', action: 'added', id: row.id }
  }

  if (candidate.layer === 'rule') {
    const titleNorm = normalizeEntityName(candidate.title)
    const activeRules = db.listRules([targetScopeId, 'global'], true)
    let existing: ReturnType<typeof db.listRules>[number] | undefined
    let bestScore = 0
    for (const r of activeRules) {
      const rNorm = normalizeEntityName(r.title)
      if (rNorm === titleNorm) {
        existing = r
        break
      }
      const contained = titleNorm.length >= 8 && rNorm.length >= 8 && (rNorm.includes(titleNorm) || titleNorm.includes(rNorm))
      const sim = tokenJaccard(`${r.title} ${r.body}`, `${candidate.title} ${candidate.body}`)
      const score = contained ? Math.max(sim, 0.75) : sim
      if (score >= 0.48 && score > bestScore) {
        bestScore = score
        existing = r
      }
    }
    if (existing !== undefined && existing.locked) {
      return { layer: 'rule', action: 'noop', id: existing.id }
    }
    if (existing !== undefined && normalizeEntityName(existing.body) === normalizeEntityName(candidate.body) && normalizeEntityName(existing.title) === titleNorm) {
      return { layer: 'rule', action: 'noop', id: existing.id }
    }
    const id = existing?.id ?? ulid(now)
    const rule = db.upsertRule({
      id,
      scopeId: existing?.scopeId ?? targetScopeId,
      title: candidate.title,
      body: candidate.body,
      priority: existing?.priority ?? (candidate.enforcement === 'hard' ? 80 : 50),
      enforcement: candidate.enforcement ?? existing?.enforcement ?? 'soft',
      active: true,
      source: existing?.source === 'user' ? 'user' : 'extract',
      locked: existing?.locked ?? false,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
    await appendOp(memoriesDir, host, 'rule.upsert', { ...rule }, now, db)
    return { layer: 'rule', action: existing === undefined ? 'added' : 'updated', id: rule.id }
  }

  // L2 Fact with Entity resolution & Bi-temporal Reconciliation
  let entityId: string | undefined
  if (candidate.entity !== undefined && candidate.entity.length > 0) {
    const entity = db.ensureEntity({
      scopeId: targetScopeId,
      name: candidate.entity,
      aliases: [...(candidate.aliases ?? []), ...(candidate.keys ?? []).slice(0, 6)],
      now,
    })
    entityId = entity.id
    await appendOp(memoriesDir, host, 'entity.upsert', {
      id: entity.id,
      scopeId: entity.scopeId,
      name: entity.name,
      kind: entity.kind,
      aliases: [...(candidate.aliases ?? []), ...(candidate.keys ?? []).slice(0, 6)],
    }, now, db)
  }

  const candidateText = `${candidate.title}\n${candidate.body}`
  const poolMap = new Map<string, FactRow>()
  if (entityId !== undefined) {
    for (const f of db.listFacts({ scopeIds: [targetScopeId], entityId, includeHistory: false, includeArchived: false, limit: 20 })) {
      poolMap.set(f.id, f)
    }
  }
  const ftsHits = await retrieveFacts(db, candidateText, { scopeIds: [targetScopeId], includeHistory: false, includeArchived: false, limit: 20 })
  for (const h of ftsHits) poolMap.set(h.fact.id, h.fact)
  if (poolMap.size < 10) {
    for (const f of db.listFacts({ scopeIds: [targetScopeId], includeHistory: false, includeArchived: false, limit: 20 })) {
      poolMap.set(f.id, f)
    }
  }
  const scopedFacts = [...poolMap.values()]

  const titleNorm = normalizeEntityName(candidate.title)
  const bodyNorm = normalizeEntityName(candidate.body)
  let bestNoop: { readonly fact: FactRow; readonly sim: number } | undefined
  let bestSupersede: { readonly fact: FactRow; readonly sim: number } | undefined
  const ambiguous: FactRow[] = []

  for (const existing of scopedFacts) {
    const exTitleNorm = normalizeEntityName(existing.title)
    const sim = tokenJaccard(`${existing.title}\n${existing.body}`, candidateText)
    if (sim >= 0.85 || (exTitleNorm === titleNorm && normalizeEntityName(existing.body) === bodyNorm)) {
      if (bestNoop === undefined || sim > bestNoop.sim) bestNoop = { fact: existing, sim }
      continue
    }
    if (exTitleNorm === titleNorm || sim >= 0.55) {
      const rank = exTitleNorm === titleNorm ? Math.max(sim, 0.75) : sim
      if (bestSupersede === undefined || rank > bestSupersede.sim) bestSupersede = { fact: existing, sim: rank }
      continue
    }
    if (sim >= 0.25 || (entityId !== undefined && existing.entityId === entityId)) {
      ambiguous.push(existing)
    }
  }

  let decision: ReconcileDecision = bestNoop !== undefined
    ? { action: 'noop', targetId: bestNoop.fact.id }
    : bestSupersede !== undefined
      ? { action: 'supersede', targetId: bestSupersede.fact.id }
      : { action: 'add' }

  if (decision.action === 'add' && ambiguous.length > 0 && llmReconciler !== undefined) {
    try {
      decision = await llmReconciler(candidate, ambiguous.slice(0, 8))
    } catch {
      decision = { action: 'add' }
    }
  }

  if (decision.action === 'noop') {
    return { layer: 'fact', action: 'noop', id: decision.targetId }
  }

  const supersededPrev = decision.action === 'supersede' ? poolMap.get(decision.targetId) : undefined
  const mergedKeys = supersededPrev !== undefined
    ? [...new Set([...supersededPrev.keys, ...(candidate.keys ?? [])])]
    : (candidate.keys ?? [])
  const mergedTags = supersededPrev !== undefined
    ? [...new Set([...supersededPrev.tags, ...(candidate.tags ?? [])])]
    : (candidate.tags ?? [])
  const mergedAppliesTo = (candidate.appliesTo ?? '').length > 0 ? candidate.appliesTo! : (supersededPrev?.appliesTo ?? '')
  const validFrom = candidate.durability === 'snapshot' ? (sourceTurnTs ?? now) : (sourceTurnTs ?? now)

  const newId = ulid(now)
  const fact = db.transaction(() => {
    if (decision.action === 'supersede') {
      db.supersedeFact(decision.targetId, newId, now)
    }
    return db.upsertFact({
      id: newId,
      scopeId: targetScopeId,
      entityId: entityId ?? supersededPrev?.entityId,
      kind: candidate.kind,
      durability: candidate.durability ?? 'durable',
      title: candidate.title,
      body: candidate.body,
      keys: mergedKeys,
      tags: mergedTags,
      appliesTo: mergedAppliesTo,
      confidence: 0.85,
      source: 'extract',
      sourceSession,
      sourceTurnId,
      validFrom,
      pinned: supersededPrev?.pinned ?? false,
      permanent: supersededPrev?.permanent ?? false,
      createdAt: now,
      updatedAt: now,
    })
  })

  if (decision.action === 'supersede') {
    await appendOp(memoriesDir, host, 'fact.supersede', { oldFactId: decision.targetId, newFactId: fact.id }, now, db)
  }
  await appendOp(memoriesDir, host, 'fact.upsert', {
    id: fact.id,
    scopeId: fact.scopeId,
    entityId: fact.entityId,
    kind: fact.kind,
    durability: fact.durability,
    title: fact.title,
    body: fact.body,
    keys: fact.keys,
    tags: fact.tags,
    appliesTo: fact.appliesTo,
    confidence: fact.confidence,
    source: fact.source,
    sourceSession: fact.sourceSession,
    sourceTurnId: fact.sourceTurnId,
    validFrom: fact.validFrom,
    createdAt: fact.createdAt,
    updatedAt: fact.updatedAt,
  }, now, db)

  if (entityId !== undefined && candidate.relations !== undefined && candidate.relations.length > 0) {
    const primaryNorm = normalizeEntityName(candidate.entity ?? '')
    for (const rel of candidate.relations) {
      const targetNorm = normalizeEntityName(rel.target)
      if (targetNorm.length < 2 || targetNorm === primaryNorm) continue
      const targetEntity = db.ensureEntity({
        scopeId: targetScopeId,
        name: rel.target,
        now,
      })
      await appendOp(memoriesDir, host, 'entity.upsert', {
        id: targetEntity.id,
        scopeId: targetEntity.scopeId,
        name: targetEntity.name,
        kind: targetEntity.kind,
        aliases: [],
      }, now, db)
      const edge = db.upsertEdge({
        fromEntityId: entityId,
        relation: rel.relation || 'related',
        toEntityId: targetEntity.id,
        factId: fact.id,
        validFrom: now,
        createdAt: now,
      })
      await appendOp(memoriesDir, host, 'edge.upsert', { ...edge }, now, db)
    }
  }

  return {
    layer: 'fact',
    action: decision.action === 'supersede' ? 'superseded' : 'added',
    id: fact.id,
    ...decision.action === 'supersede' ? { supersededId: decision.targetId } : {},
  }
}

const HAS_CJK_RE = /[\u4e00-\u9fff]/u

function aliasMatchesNormalized(textNorm: string, aliasNorm: string): boolean {
  if (HAS_CJK_RE.test(aliasNorm)) return textNorm.includes(aliasNorm)
  let pos = textNorm.indexOf(aliasNorm)
  while (pos !== -1) {
    const prev = pos === 0 ? '' : textNorm[pos - 1]!
    const next = pos + aliasNorm.length >= textNorm.length ? '' : textNorm[pos + aliasNorm.length]!
    const leftOk = prev === '' || !/[a-z0-9_]/u.test(prev)
    const rightOk = next === '' || !/[a-z0-9_]/u.test(next)
    if (leftOk && rightOk) return true
    pos = textNorm.indexOf(aliasNorm, pos + 1)
  }
  return false
}

/**
 * Deterministically link unlinked active facts to existing canonical entities
 * and populate `edges` when a fact title mentions two distinct entities.
 * Does NOT invent new entities from noisy `keys[0]` values.
 */
export function linkExistingEntitiesAndEdges(
  db: MemoryDb,
  now = Date.now(),
): { readonly factsLinked: number; readonly edgesCreated: number } {
  const aliases = db.listEntityAliases()
  if (aliases.length === 0) return { factsLinked: 0, edgesCreated: 0 }

  // Keep only high-signal aliases (len >= 3 ASCII or >= 2 CJK, not pure numbers, not duplicated across entities)
  const aliasToEntries = new Map<string, { readonly entityId: string; readonly scopeId: string; readonly aliasNorm: string }[]>()
  for (const a of aliases) {
    const isCjk = HAS_CJK_RE.test(a.aliasNorm)
    if (isCjk ? a.aliasNorm.length < 2 : a.aliasNorm.length < 3) continue
    if (/^\d+$/u.test(a.aliasNorm)) continue
    let bucket = aliasToEntries.get(a.aliasNorm)
    if (bucket === undefined) {
      bucket = []
      aliasToEntries.set(a.aliasNorm, bucket)
    }
    bucket.push({ entityId: a.entityId, scopeId: a.scopeId, aliasNorm: a.aliasNorm })
  }

  const uniqueAliases: { readonly entityId: string; readonly scopeId: string; readonly aliasNorm: string }[] = []
  for (const bucket of aliasToEntries.values()) {
    const entityIds = new Set(bucket.map((b) => b.entityId))
    if (entityIds.size === 1) uniqueAliases.push(bucket[0]!)
  }
  uniqueAliases.sort((a, b) => b.aliasNorm.length - a.aliasNorm.length)

  const facts = db.listFacts({ includeHistory: false, includeArchived: false })
  const aliasHitCount = new Map<string, number>()
  const factMatches = new Map<string, { readonly entityId: string; readonly scopeMatch: boolean }[]>()

  for (const f of facts) {
    const titleNorm = normalizeEntityName(f.title)
    if (titleNorm.length < 2) continue
    const seenEnt = new Set<string>()
    const matched: { readonly entityId: string; readonly scopeMatch: boolean }[] = []
    for (const a of uniqueAliases) {
      if (a.scopeId !== 'global' && a.scopeId !== f.scopeId) continue
      if (seenEnt.has(a.entityId)) continue
      if (!aliasMatchesNormalized(titleNorm, a.aliasNorm)) continue
      seenEnt.add(a.entityId)
      matched.push({ entityId: a.entityId, scopeMatch: a.scopeId === f.scopeId })
      aliasHitCount.set(a.aliasNorm, (aliasHitCount.get(a.aliasNorm) ?? 0) + 1)
    }
    if (matched.length > 0) factMatches.set(f.id, matched)
  }

  // Filter out overly generic aliases matching > 80 facts
  const noisyAliases = new Set<string>()
  for (const [aliasNorm, cnt] of aliasHitCount) {
    if (cnt > 80) noisyAliases.add(aliasNorm)
  }
  const cleanAliases = uniqueAliases.filter((a) => !noisyAliases.has(a.aliasNorm))

  const existingEdgeKeys = new Set<string>()
  for (const e of db.listAllEdges()) {
    const pair = e.fromEntityId < e.toEntityId ? `${e.fromEntityId}|${e.toEntityId}` : `${e.toEntityId}|${e.fromEntityId}`
    existingEdgeKeys.add(pair)
  }

  let factsLinked = 0
  let edgesCreated = 0
  db.transaction(() => {
    for (const f of facts) {
      const titleNorm = normalizeEntityName(f.title)
      if (titleNorm.length < 2) continue
      const seenEnt = new Set<string>()
      const matches: { readonly entityId: string; readonly scopeMatch: boolean }[] = []
      for (const a of cleanAliases) {
        if (a.scopeId !== 'global' && a.scopeId !== f.scopeId) continue
        if (seenEnt.has(a.entityId)) continue
        if (!aliasMatchesNormalized(titleNorm, a.aliasNorm)) continue
        seenEnt.add(a.entityId)
        matches.push({ entityId: a.entityId, scopeMatch: a.scopeId === f.scopeId })
      }
      if (matches.length === 0) continue

      let primaryEntityId = f.entityId
      if (primaryEntityId === undefined) {
        const best = matches.find((m) => m.scopeMatch) ?? matches[0]
        if (best !== undefined && db.updateFactEntity(f.id, best.entityId, now)) {
          primaryEntityId = best.entityId
          factsLinked += 1
        }
      }

      if (primaryEntityId === undefined) continue
      let addedForFact = 0
      for (const m of matches) {
        if (addedForFact >= 2) break
        if (m.entityId === primaryEntityId) continue
        const pair = primaryEntityId < m.entityId ? `${primaryEntityId}|${m.entityId}` : `${m.entityId}|${primaryEntityId}`
        if (existingEdgeKeys.has(pair)) continue
        existingEdgeKeys.add(pair)
        db.upsertEdge({
          fromEntityId: primaryEntityId,
          relation: 'related',
          toEntityId: m.entityId,
          factId: f.id,
          validFrom: f.validFrom || now,
          createdAt: now,
        })
        edgesCreated += 1
        addedForFact += 1
      }
    }
  })

  return { factsLinked, edgesCreated }
}
