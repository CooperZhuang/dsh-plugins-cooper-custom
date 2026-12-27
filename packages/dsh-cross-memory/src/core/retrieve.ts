/**
 * Unified Hybrid Retriever & Context Renderer for `dsh-cross-memory` v1.0.
 *
 * Serves DSH host auto-recall, the model `memory` tool, the external MCP server,
 * and offline benchmarks identically through one 3-way RRF pipeline:
 *   1. FTS5 BM25 over `facts_fts` (title / keys+tags+appliesTo / body weights)
 *   2. Exact entity alias + 1-hop knowledge graph match (`entity_aliases` + `edges`)
 *   3. Local Float32 cosine dense retrieval (`vectors` table, silent skip if off/down)
 *
 * Plus:
 * - Automatic bi-temporal detection (active `valid_to IS NULL` by default; timeline
 *   includes historical superseded facts on temporal queries).
 * - L3 lossless episodic conversation retrieval (`turns_fts`).
 * - Prompt-cache-stable `<rules>` + `<open-commitments>` push rendering (zero
 *   mutable hit counters, zero summary rotation, zero delta spam).
 * - High-confidence exact-fit auto-recall without mid-entry truncation.
 *
 * @module dsh-cross-memory/core/retrieve
 */
import type { SQLInputValue } from 'node:sqlite'
import { parseTimeRange, within } from '../time.js'
import { normalizeEntityName, rowToFact } from './db.js'
import type { CommitmentRow, FactRow, MemoryDb, MemoryKind, RuleRow, TurnRow } from './db.js'
import { embedTexts, vectorSearch } from './embeddings.js'
import type { DenseOptions } from './embeddings.js'
import { buildFtsQuery, queryTerms, tokenize } from './tokenize.js'

const RRF_K = 40
const DEFAULT_EVIDENCE_MAX_DF = 0.15

const TEMPORAL_QUERY_PATTERN = /以前|曾经|最早|什么时候改|改过|历史版本|演变|timeline|previously|used to|changed from/iu
const BARE_ACK_PATTERN = /^(?:好|好的|好吧|行|行吧|嗯|嗯嗯|收到|明白|了解|可以|没问题|继续|继续吧|附件|看附件|谢谢|感谢|辛苦了|不用了|算了|等等|先这样|没了|你好|对的|是的|不是|不行|开始吧|动手吧|提交吧|确认|同意|知道了|ok|okay|yes|yep|sure|thanks|thank you|thx|got it|sounds good|lgtm|no|cancel|stop|hi|hello|proceed|do it|go ahead|continue|done|commit|push)[!！.。?？]*$/iu

function formatLocalDate(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const target = Math.max(1, maxBytes - 3)
  let out = ''
  let used = 0
  for (const ch of text) {
    const cost = Buffer.byteLength(ch, 'utf8')
    if (used + cost > target) break
    out += ch
    used += cost
  }
  return `${out}…`
}

export interface RetrieveOptions {
  readonly scopeIds?: readonly string[]
  readonly kinds?: readonly MemoryKind[]
  readonly tags?: readonly string[]
  readonly includeHistory?: boolean
  readonly includeArchived?: boolean
  readonly limit?: number
  readonly evidenceMaxDf?: number
  readonly dense?: DenseOptions
  readonly precomputedQueryVec?: Float32Array
  readonly now?: number
}

export interface RetrievalHit {
  readonly fact: FactRow
  readonly score: number
  readonly bm25: number
  readonly cosine: number
  readonly matchedStrongTerms: number
  readonly matchedTerms: readonly string[]
  readonly entityMatch: boolean
  readonly channels: readonly ('lexical' | 'entity' | 'dense')[]
  readonly inTimeWindow: boolean
}

export interface EpisodeExcerpt {
  readonly sessionId: string
  readonly scopeId: string
  readonly anchorSeq: number
  readonly ts: number
  readonly text: string
  readonly score: number
  readonly turnIds: readonly string[]
}

/** Detect whether a query asks about past/superseded history. */
export function isTemporalQuery(query: string): boolean {
  return TEMPORAL_QUERY_PATTERN.test(query)
}

/** Filter out trivial acknowledgements and ultra-short turns before auto-recall. */
export function isSubstantiveTurn(text: string, minChars = 6): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.startsWith('/')) return false
  if (BARE_ACK_PATTERN.test(trimmed)) return false
  const hasCjk = /[\p{Script=Han}]/u.test(trimmed)
  const effectiveMin = hasCjk ? Math.min(minChars, 4) : minChars
  if (trimmed.length < effectiveMin) return false
  return queryTerms(trimmed, 4, false).length > 0
}

/** Build strong-field token set for one fact. */
function strongFieldTerms(fact: FactRow): Set<string> {
  const combined = [fact.title, ...fact.keys, ...fact.tags, fact.appliesTo].join(' ')
  return new Set(tokenize(combined))
}

/** Compute hub-discounted strong-field term matches and DF stats. */
interface DfCache {
  readonly version: string
  readonly docCount: number
  readonly df: ReadonlyMap<string, number>
  readonly allDf: ReadonlyMap<string, number>
  readonly avgDocLen: number
}

const dfCacheMap = new WeakMap<MemoryDb, DfCache>()

function getScopeDf(db: MemoryDb): DfCache {
  const version = db.cacheVersion()
  const cached = dfCacheMap.get(db)
  if (cached !== undefined && cached.version === version) return cached
  const rows = db.db.prepare('SELECT title, keys_json, tags_json, applies_to, body FROM facts WHERE valid_to IS NULL AND archived = 0').all() as {
    title: string
    keys_json: string
    tags_json: string
    applies_to: string
    body: string
  }[]
  const df = new Map<string, number>()
  const allDf = new Map<string, number>()
  let totalLen = 0
  for (const row of rows) {
    const strongText = `${row.title} ${row.keys_json} ${row.tags_json} ${row.applies_to}`
    for (const term of new Set(tokenize(strongText))) df.set(term, (df.get(term) ?? 0) + 1)
    const fullTokens = tokenize(`${row.title} ${row.title} ${row.keys_json} ${row.keys_json} ${row.tags_json} ${row.applies_to} ${row.body}`)
    totalLen += fullTokens.length
    for (const term of new Set(fullTokens)) allDf.set(term, (allDf.get(term) ?? 0) + 1)
  }
  const docCount = Math.max(1, rows.length)
  const built: DfCache = {
    version,
    docCount,
    df,
    allDf,
    avgDocLen: Math.max(1, totalLen / docCount),
  }
  dfCacheMap.set(db, built)
  return built
}

function okapiBm25Score(fact: FactRow, terms: readonly string[], dfInfo: DfCache): number {
  if (terms.length === 0) return 0
  const docTokens = tokenize([
    fact.title,
    fact.title,
    ...fact.keys,
    ...fact.keys,
    ...fact.tags,
    fact.appliesTo,
    fact.body,
  ].join('\n'))
  if (docTokens.length === 0) return 0
  const tf = new Map<string, number>()
  for (const t of docTokens) tf.set(t, (tf.get(t) ?? 0) + 1)
  const k1 = 1.2
  const b = 0.75
  const N = dfInfo.docCount
  let score = 0
  for (const term of terms) {
    const f = tf.get(term)
    if (f === undefined) continue
    const termDf = dfInfo.allDf.get(term) ?? 1
    const idf = Math.log(1 + (N - termDf + 0.5) / (termDf + 0.5))
    score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * docTokens.length) / dfInfo.avgDocLen)))
  }
  return score
}

function countMatchedStrongTerms(
  fact: FactRow,
  terms: readonly string[],
  dfInfo: DfCache,
  evidenceMaxDf: number,
): { readonly count: number; readonly matched: string[] } {
  if (terms.length === 0) return { count: 0, matched: [] }
  const strong = strongFieldTerms(fact)
  const matched: string[] = []
  for (const term of terms) {
    if (!strong.has(term)) continue
    if (evidenceMaxDf > 0 && terms.length > 1 && dfInfo.docCount >= 10) {
      const share = (dfInfo.df.get(term) ?? 0) / dfInfo.docCount
      if (share > evidenceMaxDf) continue
    }
    matched.push(term)
  }
  // If hub discount filtered out everything on a legitimate single match, fall back to raw match only when >=2 raw strong terms exist
  if (matched.length === 0 && evidenceMaxDf > 0 && terms.length > 1) {
    const rawMatched = terms.filter((t) => strong.has(t))
    if (rawMatched.length >= 2) return { count: rawMatched.length, matched: rawMatched }
  }
  return { count: matched.length, matched }
}

function fieldRelevanceScore(fact: FactRow, terms: readonly string[]): number {
  if (terms.length === 0) return 0
  const titleSet = new Set(tokenize(fact.title))
  const keySet = new Set(tokenize([...fact.keys, ...fact.tags, fact.appliesTo].join(' ')))
  const bodySet = new Set(tokenize(fact.body))
  let score = 0
  for (const term of terms) {
    if (titleSet.has(term)) score += 4
    else if (keySet.has(term)) score += 3
    else if (bodySet.has(term)) score += 1
  }
  return score
}

/** Query `facts_fts` with BM25 column weighting (title=4, keys=3, body=1). */
function runFtsSearch(
  db: MemoryDb,
  ftsExpr: string,
  includeHistory: boolean,
  includeArchived: boolean,
  scopeIds: readonly string[] | undefined,
  kinds: readonly MemoryKind[] | undefined,
  limit: number,
): { readonly fact: FactRow; readonly bm25Score: number }[] {
  const clauses: string[] = ['facts_fts MATCH ?']
  const params: SQLInputValue[] = [ftsExpr]
  if (!includeHistory) clauses.push('f.valid_to IS NULL')
  if (!includeArchived) clauses.push('f.archived = 0')
  if (scopeIds !== undefined && scopeIds.length > 0) {
    clauses.push(`f.scope_id IN (${scopeIds.map(() => '?').join(',')})`)
    params.push(...scopeIds)
  }
  if (kinds !== undefined && kinds.length > 0) {
    clauses.push(`f.kind IN (${kinds.map(() => '?').join(',')})`)
    params.push(...kinds)
  }
  params.push(limit)
  try {
    const rows = db.db.prepare(`
      SELECT f.*, bm25(facts_fts, 4.0, 3.0, 1.0) AS raw_bm25
      FROM facts_fts
      JOIN facts f ON f.rowid = facts_fts.rowid
      WHERE ${clauses.join(' AND ')}
      ORDER BY raw_bm25 ASC
      LIMIT ?
    `).all(...params) as (Record<string, unknown> & { raw_bm25: number })[]
    return rows.map((row) => ({
      fact: rowToFact(row),
      bm25Score: Math.max(0, -Number(row.raw_bm25 ?? 0)),
    }))
  } catch {
    return []
  }
}

/** Find matching entities via exact alias substring/token hits, plus 1-hop graph neighbors. */
function findEntityMatches(
  db: MemoryDb,
  query: string,
  scopeIds: readonly string[] | undefined,
): Set<string> {
  const qNorm = normalizeEntityName(query)
  if (qNorm.length < 2) return new Set()
  const aliases = db.listEntityAliases(scopeIds)
  const direct = new Set<string>()
  for (const row of aliases) {
    if (row.aliasNorm.length < 2) continue
    if (qNorm.includes(row.aliasNorm)) direct.add(row.entityId)
  }
  if (direct.size === 0) return direct
  const neighbors = db.neighborEntityIds([...direct])
  for (const nid of neighbors) direct.add(nid)
  return direct
}

/**
 * Unified 3-way Hybrid RRF Retriever over L2 facts (lexical FTS5 + entity graph + Float32 cosine).
 */
export async function retrieveFacts(
  db: MemoryDb,
  query: string,
  options: RetrieveOptions = {},
): Promise<RetrievalHit[]> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 8), 1), 100)
  const poolLimit = Math.max(limit * 4, 40)
  const now = options.now ?? Date.now()
  const trimmed = query.trim()
  const timeRange = trimmed.length > 0 ? parseTimeRange(trimmed, now) : undefined
  const includeHistory = options.includeHistory ?? (isTemporalQuery(query) || (timeRange !== undefined && timeRange.end <= now))
  const includeArchived = options.includeArchived ?? false
  const evidenceMaxDf = options.evidenceMaxDf ?? DEFAULT_EVIDENCE_MAX_DF

  // Empty query -> browse mode ordered cleanly by pinned/updatedAt
  if (trimmed.length === 0) {
    let rows = db.listFacts({
      ...options.scopeIds !== undefined ? { scopeIds: options.scopeIds } : {},
      includeHistory,
      includeArchived,
      limit: poolLimit,
    })
    if (options.kinds !== undefined && options.kinds.length > 0) {
      const kset = new Set(options.kinds)
      rows = rows.filter((f) => kset.has(f.kind))
    }
    if (options.tags !== undefined && options.tags.length > 0) {
      const wanted = options.tags.map((t) => t.toLowerCase())
      rows = rows.filter((f) => {
        const ft = new Set(f.tags.map((x) => x.toLowerCase()))
        return wanted.every((t) => ft.has(t))
      })
    }
    return rows.slice(0, limit).map((fact) => ({
      fact,
      score: 1,
      bm25: 0,
      cosine: 0,
      matchedStrongTerms: 0,
      matchedTerms: [],
      entityMatch: false,
      channels: ['lexical'],
      inTimeWindow: false,
    }))
  }

  const compiled = buildFtsQuery(trimmed)
  const dfInfo = getScopeDf(db)

  // Channel A: FTS5 prefilter -> exact Okapi BM25 ranking (k1=1.2, b=0.75 with title/keys 2x)
  const lexicalPoolLimit = Math.max(poolLimit * 2, 80)
  const lexicalById = new Map<string, { readonly fact: FactRow; readonly bm25: number }>()
  if (compiled.ftsOr !== undefined) {
    for (const hit of runFtsSearch(db, compiled.ftsOr, includeHistory, includeArchived, options.scopeIds, options.kinds, lexicalPoolLimit)) {
      const okapi = okapiBm25Score(hit.fact, compiled.terms, dfInfo)
      lexicalById.set(hit.fact.id, { fact: hit.fact, bm25: okapi > 0 ? okapi : hit.bm25Score })
    }
  }
  if (compiled.ftsAnd !== undefined && compiled.ftsAnd !== compiled.ftsOr) {
    for (const hit of runFtsSearch(db, compiled.ftsAnd, includeHistory, includeArchived, options.scopeIds, options.kinds, poolLimit)) {
      if (!lexicalById.has(hit.fact.id)) {
        const okapi = okapiBm25Score(hit.fact, compiled.terms, dfInfo)
        lexicalById.set(hit.fact.id, { fact: hit.fact, bm25: okapi > 0 ? okapi : hit.bm25Score })
      }
    }
  }

  // Channel B: Entity alias + 1-hop edge neighbors
  const matchedEntities = findEntityMatches(db, trimmed, options.scopeIds)
  const entityFactIds = new Set<string>()
  const factCache = new Map<string, FactRow>()
  for (const [id, item] of lexicalById) factCache.set(id, item.fact)

  if (matchedEntities.size > 0) {
    for (const eid of matchedEntities) {
      const entityFacts = db.listFacts({
        ...options.scopeIds !== undefined ? { scopeIds: options.scopeIds } : {},
        entityId: eid,
        includeHistory,
        includeArchived,
        limit: 20,
      })
      for (const f of entityFacts) {
        if (options.kinds !== undefined && options.kinds.length > 0 && !options.kinds.includes(f.kind)) continue
        factCache.set(f.id, f)
        entityFactIds.add(f.id)
      }
    }
  }

  // Channel C: Optional Dense Vector Cosine
  const cosineById = new Map<string, number>()
  const denseRankIds: string[] = []
  let queryVec = options.precomputedQueryVec
  if (queryVec === undefined && options.dense?.enabled === true) {
    const vecs = await embedTexts([trimmed], {
      url: options.dense.url,
      model: options.dense.model,
      timeoutMs: options.dense.timeoutMs ?? 2_000,
      retries: options.dense.retries ?? 0,
    })
    queryVec = vecs[0]
  }
  if (queryVec !== undefined && options.dense !== undefined) {
    const allowedIds = db.listActiveFactIds({
      ...options.scopeIds !== undefined ? { scopeIds: options.scopeIds } : {},
      includeHistory,
      includeArchived,
      ...options.kinds !== undefined && options.kinds.length === 1 ? { kind: options.kinds[0] } : {},
    })
    const vecHits = vectorSearch(db, 'fact', queryVec, options.dense.model, allowedIds, poolLimit)
    for (const vh of vecHits) {
      let fact = factCache.get(vh.targetId)
      if (fact === undefined) {
        fact = db.getFact(vh.targetId)
        if (fact === undefined) continue
        if (options.kinds !== undefined && options.kinds.length > 0 && !options.kinds.includes(fact.kind)) continue
        factCache.set(vh.targetId, fact)
      }
      cosineById.set(vh.targetId, vh.similarity)
      denseRankIds.push(vh.targetId)
    }
  }

  // Filter by required tags if specified
  const wantedTags = (options.tags ?? []).map((t) => t.toLowerCase()).filter((t) => t.length > 0)
  const allCandidateIds = new Set<string>([...lexicalById.keys(), ...entityFactIds, ...denseRankIds])
  if (wantedTags.length > 0) {
    for (const id of [...allCandidateIds]) {
      const f = factCache.get(id)
      if (f === undefined) {
        allCandidateIds.delete(id)
        continue
      }
      const ft = new Set(f.tags.map((x) => x.toLowerCase()))
      if (!wantedTags.every((t) => ft.has(t))) allCandidateIds.delete(id)
    }
  }

  if (allCandidateIds.size === 0) return []

  const lexicalList = [...lexicalById.entries()]
    .filter(([id]) => allCandidateIds.has(id))
    .sort((a, b) => b[1].bm25 - a[1].bm25)
    .map(([id]) => id)
  const lexicalRank = new Map(lexicalList.map((id, idx) => [id, idx]))

  const denseList = denseRankIds.filter((id) => allCandidateIds.has(id))
  const denseRank = new Map(denseList.map((id, idx) => [id, idx]))

  const entityList = [...entityFactIds]
    .filter((id) => allCandidateIds.has(id))
    .sort((a, b) => (lexicalById.get(b)?.bm25 ?? 0) - (lexicalById.get(a)?.bm25 ?? 0) || (factCache.get(b)?.updatedAt ?? 0) - (factCache.get(a)?.updatedAt ?? 0))
  const entityRank = new Map(entityList.map((id, idx) => [id, idx]))

  const qNorm = normalizeEntityName(trimmed)
  const topBm25 = lexicalList[0] !== undefined ? (lexicalById.get(lexicalList[0])?.bm25 ?? 0) : 0
  const secondBm25 = lexicalList[1] !== undefined ? (lexicalById.get(lexicalList[1])?.bm25 ?? 0) : 0
  const hasSharpLexicalLead = secondBm25 > 0 && topBm25 >= secondBm25 * 1.35

  const hits: RetrievalHit[] = []
  for (const id of allCandidateIds) {
    const fact = factCache.get(id)
    if (fact === undefined) continue
    let rrfScore = 0
    const channels: ('lexical' | 'entity' | 'dense')[] = []
    const lIdx = lexicalRank.get(id)
    if (lIdx !== undefined) {
      rrfScore += 1.55 / (RRF_K + lIdx + 1)
      channels.push('lexical')
    }
    const dIdx = denseRank.get(id)
    if (dIdx !== undefined) {
      rrfScore += 1.0 / (RRF_K + dIdx + 1)
      channels.push('dense')
    }
    const eIdx = entityRank.get(id)
    if (eIdx !== undefined) {
      rrfScore += 0.25 / (RRF_K + eIdx + 1)
      channels.push('entity')
    }
    if (lIdx === 0 && dIdx !== undefined && hasSharpLexicalLead) {
      rrfScore += 0.0025
    }
    if (qNorm.length >= 4 && normalizeEntityName(fact.title).includes(qNorm)) {
      rrfScore += 0.004
    }

    const strongMatch = countMatchedStrongTerms(fact, compiled.terms, dfInfo, evidenceMaxDf)
    const inWindow = timeRange !== undefined && within(fact.validFrom || fact.updatedAt, timeRange)
    if (inWindow) rrfScore += 0.008
    if (fact.validTo !== undefined && !isTemporalQuery(trimmed)) rrfScore *= 0.85
    if (fact.uses > 0) {
      rrfScore *= 1 + Math.min(0.08, Math.log1p(fact.uses) * 0.025)
    }
    if (fact.durability === 'snapshot' && !fact.pinned && !fact.permanent && !inWindow && !isTemporalQuery(trimmed)) {
      const ageDays = Math.max(0, (now - (fact.lastUsedAt || fact.updatedAt)) / 86_400_000)
      if (ageDays > 14) {
        rrfScore *= Math.max(0.55, 1 / (1 + Math.pow((ageDays - 14) / 30, 1.5)))
      }
    }
    if (fact.scopeId !== 'global') rrfScore += 0.0001

    const rawBm25 = lexicalById.get(id)?.bm25 ?? 0
    const effectiveBm25 = Math.max(rawBm25, fieldRelevanceScore(fact, compiled.terms))
    hits.push({
      fact,
      score: rrfScore,
      bm25: effectiveBm25,
      cosine: cosineById.get(id) ?? 0,
      matchedStrongTerms: strongMatch.count,
      matchedTerms: strongMatch.matched,
      entityMatch: eIdx !== undefined,
      channels,
      inTimeWindow: inWindow,
    })
  }

  hits.sort((a, b) => b.score - a.score || b.matchedStrongTerms - a.matchedStrongTerms || b.fact.updatedAt - a.fact.updatedAt)
  return hits.slice(0, limit)
}

/** Retrieve L3 raw episodic turn windows matching a query across persisted conversations. */
export function retrieveEpisodes(
  db: MemoryDb,
  query: string,
  options: {
    readonly scopeIds?: readonly string[]
    readonly excludeSessionId?: string
    readonly limit?: number
    readonly maxChars?: number
    readonly maxBytes?: number
    readonly minMatchedTerms?: number
    readonly minBm25?: number
  } = {},
): EpisodeExcerpt[] {
  const compiled = buildFtsQuery(query, 12, false)
  const expr = compiled.ftsOr
  if (expr === undefined || compiled.terms.length === 0) return []
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 4), 1), 12)
  const maxBytes = options.maxBytes !== undefined ? Math.max(200, Math.trunc(options.maxBytes)) : undefined
  const maxChars = Math.max(200, Math.trunc(options.maxChars ?? 1600))
  const requiredTerms = options.minMatchedTerms ?? (compiled.terms.length >= 2 ? 2 : 1)

  const clauses: string[] = ['turns_fts MATCH ?']
  const params: SQLInputValue[] = [expr]
  if (options.scopeIds !== undefined && options.scopeIds.length > 0) {
    clauses.push(`t.scope_id IN (${options.scopeIds.map(() => '?').join(',')})`)
    params.push(...options.scopeIds)
  }
  if (options.excludeSessionId !== undefined && options.excludeSessionId.length > 0) {
    clauses.push('t.session_id != ?')
    params.push(options.excludeSessionId)
  }
  params.push(limit * 6)

  let anchors: (Record<string, unknown> & { raw_bm25: number })[]
  try {
    anchors = db.db.prepare(`
      SELECT t.*, bm25(turns_fts) AS raw_bm25
      FROM turns_fts
      JOIN turns t ON t.rowid = turns_fts.rowid
      WHERE ${clauses.join(' AND ')}
      ORDER BY raw_bm25 ASC
      LIMIT ?
    `).all(...params) as (Record<string, unknown> & { raw_bm25: number })[]
  } catch {
    return []
  }

  const totalTurns = Number((db.db.prepare('SELECT COUNT(*) AS c FROM turns').get() as { c?: number } | undefined)?.c ?? 0)
  const minBm25 = options.minBm25 ?? (totalTurns >= 20 ? 3.0 : 0)

  const seenSessions = new Set<string>()
  const excerpts: EpisodeExcerpt[] = []
  for (const row of anchors) {
    const score = Math.max(0, -Number(row.raw_bm25 ?? 0))
    if (score < minBm25) continue
    const sessionId = String(row['session_id'])
    const seq = Number(row['seq'])
    if (seenSessions.has(`${sessionId}:${Math.floor(seq / 6)}`)) continue

    const neighbors: TurnRow[] = db.listSessionTurns(sessionId, Math.max(0, seq - 1), seq + 1)
    let text = neighbors.map((t) => `${t.role === 'user' ? 'USER' : 'ASSISTANT'}: ${t.text}`).join('\n')
    const tokenSet = new Set(tokenize(text))
    let matchedCount = 0
    for (const term of compiled.terms) {
      if (tokenSet.has(term)) matchedCount += 1
    }
    if (matchedCount < requiredTerms) continue

    seenSessions.add(`${sessionId}:${Math.floor(seq / 6)}`)
    if (maxBytes !== undefined) {
      text = sliceUtf8Bytes(text, maxBytes)
    } else if (text.length > maxChars) {
      text = `${text.slice(0, maxChars - 1)}…`
    }
    excerpts.push({
      sessionId,
      scopeId: String(row['scope_id']),
      anchorSeq: seq,
      ts: Number(row['ts'] ?? 0),
      text,
      score,
      turnIds: neighbors.map((t) => t.id),
    })
    if (excerpts.length >= limit) break
  }
  return excerpts
}

/** Suggest store terms/aliases when a lexical search misses completely. */
export function suggestVocabulary(db: MemoryDb, scopeIds?: readonly string[], limit = 12): string[] {
  const counts = new Map<string, number>()
  const aliases = db.listEntityAliases(scopeIds)
  for (const a of aliases) counts.set(a.alias, (counts.get(a.alias) ?? 0) + 2)
  const facts = db.listFacts({ ...scopeIds !== undefined ? { scopeIds } : {}, limit: 200 })
  for (const f of facts) {
    for (const k of f.keys) counts.set(k, (counts.get(k) ?? 0) + 1)
    for (const t of f.tags) counts.set(t, (counts.get(t) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([term]) => term)
}

/* ----------------------------------------------------- Minimal Push Rendering --- */

/** Pack lines cleanly within UTF-8 byte budget without slicing a line mid-sentence. */
function packWithinBytes(lines: readonly string[], maxBytes: number, stopOnOverflow = false): string[] {
  if (maxBytes <= 0) return []
  const packed: string[] = []
  let used = 0
  for (const line of lines) {
    const cost = Buffer.byteLength(line) + (packed.length === 0 ? 0 : 1)
    if (used + cost > maxBytes) {
      if (stopOnOverflow) break
      continue
    }
    packed.push(line)
    used += cost
  }
  return packed
}

/**
 * Render prompt-cache-stable `<rules>` + `<open-commitments>` block for session start.
 *
 * Reserves budget for `hard` L1 rules before fitting persona prose so a long
 * persona never starves hard constraints, and preserves persona order (`stopOnOverflow`).
 */
export function renderSessionContext(
  db: MemoryDb,
  scopeIds: readonly string[],
  options: {
    readonly rulesMaxBytes?: number
    readonly personaMaxBytes?: number
    readonly commitmentsMaxBytes?: number
  } = {},
): { readonly rulesBlock?: string; readonly commitmentsBlock?: string; readonly includedRuleIds: readonly string[] } {
  const rulesBudget = options.rulesMaxBytes ?? 8192
  const personaBudget = options.personaMaxBytes ?? 12000
  const commitmentsBudget = options.commitmentsMaxBytes ?? 1600

  let rulesBlock: string | undefined
  const includedRuleIds: string[] = []

  if (rulesBudget > 0) {
    const activeRules: RuleRow[] = db.listRules(scopeIds, true)
    const hardRules = activeRules.filter((r) => r.enforcement === 'hard')
    const softRules = activeRules.filter((r) => r.enforcement !== 'hard')
    const formatRule = (r: RuleRow) => `- [${r.enforcement}] ${r.title}: ${r.body}`

    const sections: string[] = ['<rules>']
    const footer = 'Use `memory` tool (`action="search"` / `"episodes"` / `"timeline"`) for facts and past sessions.'
    let remaining = rulesBudget - Buffer.byteLength(`<rules>\n${footer}\n</rules>`) - 16

    // Reserve up to half the rulesBudget for hard rules first so persona cannot starve them.
    const hardCap = Math.max(0, Math.floor(remaining * 0.5))
    const hardLines: string[] = []
    let hardUsed = 0
    for (const r of hardRules) {
      const line = formatRule(r)
      const cost = Buffer.byteLength(line) + 1
      if (hardUsed + cost > hardCap) continue
      hardLines.push(line)
      includedRuleIds.push(r.id)
      hardUsed += cost
    }
    remaining = Math.max(0, remaining - (hardLines.length > 0 ? hardUsed + 10 : 0))

    const personaRaw = personaBudget > 0 ? (db.getMeta('persona_text') ?? '').trim() : ''
    const personaAllowance = Math.min(personaBudget, Math.max(0, remaining - 24))
    const personaLines = personaRaw.length > 0 && personaAllowance > 128
      ? packWithinBytes(personaRaw.split('\n'), personaAllowance, true)
      : []
    if (personaLines.length > 0) {
      const pBlock = ['## Persona', ...personaLines].join('\n')
      sections.push(pBlock)
      remaining = Math.max(0, remaining - Buffer.byteLength(pBlock) - 1)
    }

    const softLines: string[] = []
    let softUsed = 0
    if (remaining > 40) {
      for (const r of softRules) {
        const line = formatRule(r)
        const cost = Buffer.byteLength(line) + 1
        if (softUsed + cost > remaining - 12) continue
        softLines.push(line)
        includedRuleIds.push(r.id)
        softUsed += cost
      }
    }
    const allRuleLines = [...hardLines, ...softLines]
    if (allRuleLines.length > 0) {
      sections.push('## Rules', ...allRuleLines)
    }
    sections.push(footer, '</rules>')
    if (personaLines.length > 0 || includedRuleIds.length > 0) {
      rulesBlock = sections.join('\n')
    }
  }

  let commitmentsBlock: string | undefined
  if (commitmentsBudget > 0) {
    const openList: CommitmentRow[] = db.listCommitments({ scopeIds, statuses: ['open', 'waiting'] })
    if (openList.length > 0) {
      const lines = openList.slice(0, 10).map((c) => {
        const due = c.dueAt !== undefined ? ` (due ${formatLocalDate(c.dueAt)})` : ''
        return `- [${c.status}] ${c.text}${due} (id=${c.id})`
      })
      const packed = packWithinBytes(lines, Math.max(0, commitmentsBudget - 48))
      if (packed.length > 0) {
        commitmentsBlock = ['<open-commitments>', ...packed, '</open-commitments>'].join('\n')
      }
    }
  }

  return {
    ...rulesBlock !== undefined ? { rulesBlock } : {},
    ...commitmentsBlock !== undefined ? { commitmentsBlock } : {},
    includedRuleIds,
  }
}

/**
 * Restrained high-confidence auto-recall for a single user turn.
 *
 * Uses exact-fit byte packing (skips oversize candidates instead of cutting
 * lines in half) and skips short/non-substantive acknowledgements.
 */
export async function autoRecallForTurn(
  db: MemoryDb,
  turnText: string,
  scopeIds: readonly string[],
  options: {
    readonly alreadyRecalledIds?: ReadonlySet<string>
    readonly alreadyRecalledEpisodeKeys?: ReadonlySet<string>
    readonly excludeSessionId?: string
    readonly minQueryChars?: number
    readonly minTerms?: number
    readonly minScore?: number
    readonly maxFacts?: number
    readonly maxBytes?: number
    readonly ragRecall?: boolean
    readonly ragBytes?: number
    readonly ragExcerpts?: number
    readonly evidenceMaxDf?: number
    readonly dense?: DenseOptions
  } = {},
): Promise<{
  readonly text?: string
  readonly recalledFactIds: readonly string[]
  readonly recalledHits: readonly { readonly id: string; readonly title: string; readonly score: number }[]
  readonly episodes: readonly EpisodeExcerpt[]
}> {
  if (!isSubstantiveTurn(turnText, options.minQueryChars ?? 6)) {
    return { recalledFactIds: [], recalledHits: [], episodes: [] }
  }

  const hits = await retrieveFacts(db, turnText, {
    scopeIds,
    limit: 24,
    ...options.evidenceMaxDf !== undefined ? { evidenceMaxDf: options.evidenceMaxDf } : {},
    ...options.dense !== undefined ? { dense: options.dense } : {},
  })

  const minTerms = options.minTerms ?? 1
  const minScore = options.minScore ?? 4
  const maxFacts = options.maxFacts ?? 6
  const maxBytes = options.maxBytes ?? 2400
  const seen = options.alreadyRecalledIds ?? new Set<string>()
  const seenEpKeys = options.alreadyRecalledEpisodeKeys ?? new Set<string>()

  const denseActive = hits.some((h) => h.channels.includes('dense'))
  const hasProjectScope = scopeIds.some((s) => s !== 'global')
  const admitted: RetrievalHit[] = []
  for (const hit of hits) {
    if (seen.has(hit.fact.id)) continue
    const isGlobalScope = hit.fact.scopeId === 'global'
    const isGlobalFallback = isGlobalScope && hasProjectScope
    const passesEntity = hit.entityMatch && hit.matchedStrongTerms >= 1
    const passesDense = hit.cosine >= (isGlobalFallback ? 0.72 : 0.66)
    const passesLexical = !denseActive
      ? hit.matchedStrongTerms >= minTerms && hit.bm25 >= minScore
      : (
          (hit.matchedStrongTerms >= minTerms && hit.bm25 >= minScore && hit.cosine >= (isGlobalFallback ? 0.56 : 0.50))
          || (isGlobalScope
            ? (hit.matchedStrongTerms >= 3 && hit.bm25 >= 24)
            : (hit.matchedStrongTerms >= Math.max(minTerms, 2) && hit.bm25 >= Math.max(minScore * 4, 18)))
        )
    if (passesLexical || passesEntity || passesDense) {
      admitted.push(hit)
      if (admitted.length >= maxFacts * 2) break
    }
  }

  const factLines: string[] = []
  const overflowFacts: FactRow[] = []
  const recalledFactIds: string[] = []
  const recalledHits: { readonly id: string; readonly title: string; readonly score: number }[] = []
  let usedBytes = 0
  const frameOverhead = 40
  const factBudget = Math.max(0, maxBytes - frameOverhead)

  for (const hit of admitted) {
    const dateTag = hit.fact.validTo !== undefined
      ? ` [historical ${formatLocalDate(hit.fact.validFrom)}..${formatLocalDate(hit.fact.validTo)}]`
      : ''
    const line = `- **${hit.fact.title}**${dateTag} (${hit.fact.kind}, id=${hit.fact.id}): ${hit.fact.body}`
    const cost = Buffer.byteLength(line) + 1
    if (recalledFactIds.length >= maxFacts || usedBytes + cost > factBudget) {
      if (overflowFacts.length < 4) overflowFacts.push(hit.fact)
      continue
    }
    factLines.push(line)
    recalledFactIds.push(hit.fact.id)
    recalledHits.push({ id: hit.fact.id, title: hit.fact.title, score: hit.score })
    usedBytes += cost
  }

  const overflowLines: string[] = []
  if (factLines.length > 0 && overflowFacts.length > 0) {
    let overflowBytes = 0
    for (const extra of overflowFacts) {
      const line = `- [${extra.id}] ${extra.title} (${extra.kind})`
      const cost = Buffer.byteLength(line) + 1
      if (overflowBytes + cost > 320) break
      overflowLines.push(line)
      overflowBytes += cost
    }
  }

  const wantedExcerpts = options.ragExcerpts ?? 3
  const epCap = options.ragBytes ?? 3600
  const perExcerptBytes = Math.max(240, Math.floor(epCap / Math.max(1, wantedExcerpts)) - 60)
  const qTerms = queryTerms(turnText, 12, false)
  const hasIdentifierTerm = qTerms.some((t) => /^[a-z0-9_./:-]{4,}$/u.test(t))
  const allowZeroFactEpisodes = factLines.length > 0
    || isTemporalQuery(turnText)
    || hasIdentifierTerm
  const rawEpisodes = options.ragRecall === true && allowZeroFactEpisodes
    ? retrieveEpisodes(db, turnText, {
        scopeIds,
        ...options.excludeSessionId !== undefined ? { excludeSessionId: options.excludeSessionId } : {},
        limit: Math.min(12, Math.max(wantedExcerpts * 2, wantedExcerpts + seenEpKeys.size)),
        maxBytes: perExcerptBytes,
        minMatchedTerms: factLines.length === 0 ? Math.min(qTerms.length, hasIdentifierTerm ? 2 : 3) : 1,
      })
    : []

  let epUsed = 0
  const epLines: string[] = []
  const includedEpisodes: EpisodeExcerpt[] = []
  for (const ep of rawEpisodes) {
    if (includedEpisodes.length >= wantedExcerpts) break
    const key = `${ep.sessionId}:${Math.floor(ep.anchorSeq / 6)}`
    if (seenEpKeys.has(key)) continue
    const block = `[session ${ep.sessionId.slice(0, 12)} @seq ${ep.anchorSeq}]\n${ep.text}`
    const cost = Buffer.byteLength(block) + 1
    if (epUsed + cost > epCap) continue
    epLines.push(block)
    includedEpisodes.push(ep)
    epUsed += cost
  }

  if (factLines.length === 0 && epLines.length === 0) {
    return { recalledFactIds: [], recalledHits: [], episodes: [] }
  }

  const parts: string[] = ['<recall>']
  if (factLines.length > 0) {
    parts.push(...factLines)
  }
  if (overflowLines.length > 0) {
    parts.push('## More Relevant (call memory read <id>)', ...overflowLines)
  }
  if (epLines.length > 0) {
    parts.push('## Related Past Turns', ...epLines)
  }
  parts.push('</recall>')

  return {
    text: parts.join('\n'),
    recalledFactIds,
    recalledHits,
    episodes: includedEpisodes,
  }
}

/** Human-readable formatting helpers for tool/MCP/CLI results. */
export function renderFactDetail(fact: FactRow): string {
  const validity = fact.validTo !== undefined
    ? `valid: ${formatLocalDate(fact.validFrom)} -> ${formatLocalDate(fact.validTo)}${fact.supersededBy ? ` (superseded by ${fact.supersededBy})` : ''}`
    : `valid since: ${formatLocalDate(fact.validFrom)}`
  const meta = [
    `id: ${fact.id}`,
    `scope: ${fact.scopeId}`,
    `kind: ${fact.kind}`,
    validity,
    ...fact.keys.length > 0 ? [`keys: ${fact.keys.join(', ')}`] : [],
    ...fact.tags.length > 0 ? [`tags: ${fact.tags.join(', ')}`] : [],
    ...fact.appliesTo.length > 0 ? [`appliesTo: ${fact.appliesTo}`] : [],
    ...fact.sourceSession.length > 0 ? [`sourceSession: ${fact.sourceSession}`] : [],
    ...fact.sourceTurnId !== undefined ? [`sourceTurnId: ${fact.sourceTurnId}`] : [],
  ]
  return `# ${fact.title}\n${meta.join(' · ')}\n\n${fact.body}`
}

export function renderRetrievalHit(hit: RetrievalHit, index: number): string {
  const f = hit.fact
  const hist = f.validTo !== undefined ? ' [superseded]' : ''
  return `${index + 1}. [${f.scopeId}] ${f.title}${hist} (id=${f.id}, updated=${formatLocalDate(f.updatedAt)}, via=${hit.channels.join('+')})\n   ${f.body}`
}

export function renderCompactHit(hit: RetrievalHit, index: number): string {
  const f = hit.fact
  const hist = f.validTo !== undefined ? ' [superseded]' : ''
  return `${index + 1}. [${f.scopeId}] ${f.title}${hist} (${f.kind}, id=${f.id}, updated=${formatLocalDate(f.updatedAt)}, via=${hit.channels.join('+')})`
}
