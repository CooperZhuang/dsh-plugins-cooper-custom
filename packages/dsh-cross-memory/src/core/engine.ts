/**
 * Unified `MemoryEngine` facade coordinating SQLite (`memory.db`), append-only
 * `ops/` sync replay, canonical project scope resolution, 4 cognitive layers
 * (L1 Rules, L2 Bi-Temporal Entity Facts, L3 Episodic Turns, L4 Commitments),
 * Bark notifications, and lossless v0.2 auto-migration.
 *
 * Used identically by DSH host plugin, MCP server, Remote UI, CLI, and benchmarks.
 *
 * @module dsh-cross-memory/core/engine
 */
import { hostname, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { MemoryDb, normalizeEntityName } from './db.js'
import type { CommitmentRow, CommitmentStatus, FactRow, FeedbackSignal, MemoryKind, RuleEnforcement, RuleRow } from './db.js'
import { checkDueCommitmentsAndNotify, transitionCommitment, upsertCommitment } from './commitments.js'
import { DEFAULT_DENSE_MODEL, DEFAULT_DENSE_URL, warmFactVectors } from './embeddings.js'
import type { DenseOptions } from './embeddings.js'
import { buildExtractionPrompt, indexSessionLogFile, indexTurns, linkExistingEntitiesAndEdges, parseClosedCommitmentIds, parseExtractionResponseDetailed, reconcileCandidate } from './ingest.js'
import type { EntityReconciler, ExtractedCandidate, ReconcileOutcome, TurnInput } from './ingest.js'
import { hasLegacyData, migrateLegacyStore } from './migrate.js'
import type { MigrationReport } from './migrate.js'
import { appendOp, exportBootstrapSnapshot, exportMarkdownView, replayOplogs } from './oplog.js'
import type { ReplayStats } from './oplog.js'
import { autoRecallForTurn, renderFactDetail, renderSessionContext, retrieveEpisodes, retrieveFacts, suggestVocabulary } from './retrieve.js'
import type { EpisodeExcerpt, RetrievalHit, RetrieveOptions } from './retrieve.js'
import { GLOBAL_SCOPE, resolveScopeIdentity } from './scope.js'
import type { ScopeIdentity } from './scope.js'
import { redactSecrets, stripPrivateAndMemoryTags, tokenJaccard } from './tokenize.js'
import { ulid } from './ulid.js'

export interface MemoryEngineOptions {
  readonly memoriesDir: string
  readonly dshHome?: string
  readonly host?: string
  readonly projectRootMarkers?: readonly string[]
  readonly projectRootOverrides?: readonly (readonly [string, string])[]
  readonly dense?: DenseOptions
  readonly barkConfigPath?: string
  readonly barkGroup?: string
  readonly autoMigrate?: boolean
  readonly allowSchemaMigration?: boolean
}

export interface WriteFactInput {
  readonly scope: 'global' | 'project'
  readonly scopeId?: string
  readonly title: string
  readonly body: string
  readonly kind?: MemoryKind
  readonly entity?: string
  readonly aliases?: readonly string[]
  readonly keys?: readonly string[]
  readonly tags?: readonly string[]
  readonly appliesTo?: string
  readonly durability?: 'durable' | 'snapshot'
  readonly asOf?: number
  readonly pinned?: boolean
  readonly permanent?: boolean
  readonly source?: string
  readonly sourceSession?: string
  readonly sourceTurnId?: string
}

/** Single-engine coordinator for v1.0 Personal Agent Memory. */
export class MemoryEngine {
  readonly memoriesDir: string
  readonly dshHome: string
  readonly host: string
  readonly projectRootMarkers: readonly string[]
  readonly projectRootOverrides: readonly (readonly [string, string])[]
  readonly db: MemoryDb
  dense: DenseOptions
  barkConfigPath: string
  barkGroup: string
  private warming = false
  private readonly syncedScopeIds = new Set<string>()

  constructor(options: MemoryEngineOptions) {
    this.memoriesDir = resolve(options.memoriesDir)
    this.dshHome = resolve(options.dshHome ?? join(homedir(), '.dsh'))
    this.host = options.host ?? hostname()
    this.projectRootMarkers = options.projectRootMarkers ?? ['.git']
    this.projectRootOverrides = options.projectRootOverrides ?? []
    this.dense = options.dense ?? { enabled: false, url: DEFAULT_DENSE_URL, model: DEFAULT_DENSE_MODEL }
    this.barkConfigPath = options.barkConfigPath ?? ''
    this.barkGroup = options.barkGroup ?? 'dsh-memory'
    this.db = new MemoryDb(
      this.memoriesDir,
      options.allowSchemaMigration !== undefined ? { allowSchemaMigration: options.allowSchemaMigration } : undefined,
    )
    this.db.upsertScope(GLOBAL_SCOPE)
  }

  close(): void {
    this.db.close()
  }

  /** Replay unseen `ops/*.jsonl` and optionally auto-migrate legacy store once on first boot. */
  async initialize(options?: { readonly indexSessions?: boolean; readonly createBackup?: boolean }): Promise<{ readonly replay: ReplayStats; readonly migrated?: MigrationReport }> {
    const replay = await replayOplogs(this.db, this.memoriesDir)
    let migrated: MigrationReport | undefined
    const counts = this.db.counts()
    if (counts.activeFacts === 0 && this.db.getMeta('migrated_v0_at') === undefined && hasLegacyData(this.memoriesDir)) {
      migrated = await migrateLegacyStore(this.db, this.memoriesDir, {
        host: this.host,
        dshHome: this.dshHome,
        sessionsDir: join(this.dshHome, 'sessions'),
        createBackup: options?.createBackup ?? true,
        indexSessions: options?.indexSessions ?? false,
      })
    }
    return {
      replay,
      ...migrated !== undefined ? { migrated } : {},
    }
  }

  async resolveScope(cwd?: string): Promise<ScopeIdentity> {
    const identity = await resolveScopeIdentity(cwd, this.dshHome, this.projectRootMarkers, this.projectRootOverrides)
    const direct = this.db.getScope(identity.scopeId)
    if (direct !== undefined) {
      if (direct.rootPath !== identity.rootPath || (direct.canonicalOrigin === '' && identity.canonicalOrigin !== '')) {
        this.db.upsertScope({
          ...direct,
          canonicalOrigin: direct.canonicalOrigin || identity.canonicalOrigin,
          rootPath: identity.rootPath,
        })
      }
      return {
        ...identity,
        scopeId: direct.scopeId,
        displayName: direct.displayName || identity.displayName,
        canonicalOrigin: direct.canonicalOrigin || identity.canonicalOrigin,
        legacySlug: direct.legacySlug || identity.legacySlug,
      }
    }
    const matched = identity.kind === 'project'
      ? this.db.findScopeByOriginOrSlug(identity.canonicalOrigin, identity.legacySlug)
      : undefined
    if (matched !== undefined) {
      const mergedOrigin = matched.canonicalOrigin || identity.canonicalOrigin
      this.db.upsertScope({
        scopeId: matched.scopeId,
        kind: matched.kind,
        canonicalOrigin: mergedOrigin,
        displayName: matched.displayName || identity.displayName,
        rootPath: identity.rootPath,
        legacySlug: matched.legacySlug || identity.legacySlug,
      })
      return {
        scopeId: matched.scopeId,
        kind: matched.kind,
        canonicalOrigin: mergedOrigin,
        displayName: matched.displayName || identity.displayName,
        rootPath: identity.rootPath,
        legacySlug: matched.legacySlug || identity.legacySlug,
      }
    }
    this.db.upsertScope(identity)
    return identity
  }

  private async ensureScopeSynced(scopeId: string, identity?: ScopeIdentity, now = Date.now()): Promise<void> {
    if (scopeId === 'global' || this.syncedScopeIds.has(scopeId)) return
    const row = this.db.getScope(scopeId) ?? identity
    if (row === undefined || row.kind !== 'project') return
    this.syncedScopeIds.add(scopeId)
    await appendOp(this.memoriesDir, this.host, 'scope.upsert', {
      scopeId: row.scopeId,
      kind: row.kind,
      canonicalOrigin: row.canonicalOrigin,
      displayName: row.displayName,
      rootPath: '',
      legacySlug: row.legacySlug,
      updatedAt: 'updatedAt' in row && typeof row.updatedAt === 'number' && row.updatedAt > 0 ? row.updatedAt : now,
    }, now, this.db)
  }
  async replayOplogs(): Promise<ReplayStats> {
    return await replayOplogs(this.db, this.memoriesDir)
  }

  async exportMarkdown(): Promise<string[]> {
    return await exportMarkdownView(this.db, this.memoriesDir)
  }

  async exportBootstrap(): Promise<{ readonly file: string; readonly count: number }> {
    return await exportBootstrapSnapshot(this.db, this.memoriesDir, this.host)
  }

  /* --------------------------------------------------------------- Persona --- */

  getPersona(): { readonly text: string; readonly locked: boolean } {
    return {
      text: this.db.getMeta('persona_text') ?? '',
      locked: this.db.getMeta('persona_locked') === 'true',
    }
  }

  async setPersona(text: string, locked: boolean, now = Date.now()): Promise<{ readonly text: string; readonly locked: boolean }> {
    const cleaned = redactSecrets(text).trim()
    this.db.setMeta('persona_text', cleaned, now)
    this.db.setMeta('persona_locked', locked ? 'true' : 'false', now)
    await appendOp(this.memoriesDir, this.host, 'persona.set', { text: cleaned, locked }, now, this.db)
    return { text: cleaned, locked }
  }

  /* -------------------------------------------------------------- L1 Rules --- */

  listRules(scopeIds?: readonly string[], activeOnly = true): RuleRow[] {
    return this.db.listRules(scopeIds, activeOnly)
  }

  async upsertRule(input: {
    readonly id?: string
    readonly scopeId?: string
    readonly title: string
    readonly body: string
    readonly priority?: number
    readonly enforcement?: RuleEnforcement
    readonly active?: boolean
    readonly source?: string
    readonly locked?: boolean
  }, now = Date.now()): Promise<RuleRow> {
    const row = this.db.upsertRule({
      ...input,
      scopeId: input.scopeId ?? 'global',
      title: redactSecrets(input.title).trim().slice(0, 120),
      body: redactSecrets(input.body).trim(),
      updatedAt: now,
    })
    await appendOp(this.memoriesDir, this.host, 'rule.upsert', { ...row }, now, this.db)
    return row
  }

  async deleteRule(id: string, now = Date.now()): Promise<boolean> {
    const ok = this.db.deleteRule(id)
    if (ok) {
      this.db.recordTombstone('rule', id, now)
      await appendOp(this.memoriesDir, this.host, 'rule.delete', { id }, now, this.db)
    }
    return ok
  }

  /* -------------------------------------------------------------- L2 Facts --- */

  async writeFact(input: WriteFactInput, scopeIdentity: ScopeIdentity = GLOBAL_SCOPE, now = Date.now()): Promise<{ readonly action: 'created' | 'updated' | 'superseded'; readonly fact: FactRow; readonly supersededId?: string }> {
    const effectiveScopeId = input.scope === 'global'
      ? 'global'
      : (input.scopeId ?? (scopeIdentity.kind === 'project' ? scopeIdentity.scopeId : 'global'))
    const title = redactSecrets(stripPrivateAndMemoryTags(input.title)).trim().slice(0, 120)
    const body = redactSecrets(stripPrivateAndMemoryTags(input.body)).trim()
    const appliesTo = input.appliesTo !== undefined ? redactSecrets(stripPrivateAndMemoryTags(input.appliesTo)).trim() : ''
    const keys = (input.keys ?? []).map((k) => redactSecrets(k).trim()).filter(Boolean)
    const tags = (input.tags ?? []).map((t) => redactSecrets(t).trim().toLowerCase()).filter(Boolean)
    const aliases = (input.aliases ?? []).map((a) => redactSecrets(a).trim()).filter(Boolean)

    if (effectiveScopeId !== 'global' && this.db.getScope(effectiveScopeId) === undefined && scopeIdentity.scopeId === effectiveScopeId) {
      this.db.upsertScope(scopeIdentity)
    }
    await this.ensureScopeSynced(effectiveScopeId, scopeIdentity, now)

    let entityId: string | undefined
    if (input.entity !== undefined && input.entity.trim().length > 0) {
      const entityName = redactSecrets(input.entity.trim())
      const entity = this.db.ensureEntity({
        scopeId: effectiveScopeId,
        name: entityName,
        aliases: [...aliases, ...keys.slice(0, 6)],
        now,
      })
      entityId = entity.id
      await appendOp(this.memoriesDir, this.host, 'entity.upsert', {
        id: entity.id,
        scopeId: entity.scopeId,
        name: entity.name,
        kind: entity.kind,
        aliases: [...aliases, ...keys.slice(0, 6)],
      }, now, this.db)
    }

    // Check active facts with same normalized title or near-duplicate body in same scope
    const titleNorm = normalizeEntityName(title)
    const existing = this.db.listFacts({ scopeIds: [effectiveScopeId], includeHistory: false, includeArchived: false, limit: 500 })
    const exactTitleMatch = existing.find((f) => normalizeEntityName(f.title) === titleNorm)
    const nearDup = exactTitleMatch ?? existing.find((f) => tokenJaccard(`${f.title}\n${f.body}`, `${title}\n${body}`) >= 0.78)

    if (nearDup !== undefined && normalizeEntityName(nearDup.body) === normalizeEntityName(body) && normalizeEntityName(nearDup.title) === titleNorm) {
      const updated = this.db.upsertFact({
        ...nearDup,
        entityId: entityId ?? nearDup.entityId,
        kind: input.kind ?? nearDup.kind,
        durability: input.durability ?? nearDup.durability,
        keys: keys.length > 0 ? [...new Set([...nearDup.keys, ...keys])] : nearDup.keys,
        tags: tags.length > 0 ? [...new Set([...nearDup.tags, ...tags])] : nearDup.tags,
        appliesTo: appliesTo.length > 0 ? appliesTo : nearDup.appliesTo,
        pinned: input.pinned ?? nearDup.pinned,
        permanent: input.permanent ?? nearDup.permanent,
        updatedAt: now,
      })
      await appendOp(this.memoriesDir, this.host, 'fact.upsert', { ...updated }, now, this.db)
      return { action: 'updated', fact: updated }
    }

    const id = ulid(now)
    const fact = this.db.transaction(() => {
      if (nearDup !== undefined) this.db.supersedeFact(nearDup.id, id, now)
      return this.db.upsertFact({
        id,
        scopeId: effectiveScopeId,
        entityId: entityId ?? nearDup?.entityId,
        kind: input.kind ?? nearDup?.kind ?? 'fact',
        durability: input.durability ?? nearDup?.durability ?? 'durable',
        title,
        body,
        keys,
        tags,
        appliesTo,
        confidence: 0.95,
        source: input.source ?? 'tool',
        sourceSession: input.sourceSession ?? '',
        sourceTurnId: input.sourceTurnId,
        validFrom: input.durability === 'snapshot' ? (input.asOf ?? now) : now,
        pinned: input.pinned ?? nearDup?.pinned ?? false,
        permanent: input.permanent ?? nearDup?.permanent ?? false,
        createdAt: now,
        updatedAt: now,
      })
    })

    if (nearDup !== undefined) {
      await appendOp(this.memoriesDir, this.host, 'fact.supersede', { oldFactId: nearDup.id, newFactId: fact.id }, now, this.db)
    }
    await appendOp(this.memoriesDir, this.host, 'fact.upsert', { ...fact }, now, this.db)

    return {
      action: nearDup !== undefined ? 'superseded' : 'created',
      fact,
      ...nearDup !== undefined ? { supersededId: nearDup.id } : {},
    }
  }

  readFact(idOrLegacyId: string, scopeId?: string): FactRow | undefined {
    return this.db.getFact(idOrLegacyId, scopeId)
  }

  async forgetFact(idOrLegacyId: string, now = Date.now()): Promise<boolean> {
    const found = this.db.getFact(idOrLegacyId)
    if (found === undefined) return false
    const deleted = this.db.deleteFact(found.id)
    if (deleted) {
      this.db.recordTombstone('fact', found.id, now)
      await appendOp(this.memoriesDir, this.host, 'fact.delete', { factId: found.id }, now, this.db)
    }
    return deleted
  }

  async archiveFact(idOrLegacyId: string, archived = true, now = Date.now()): Promise<boolean> {
    const found = this.db.getFact(idOrLegacyId)
    if (found === undefined) return false
    const ok = this.db.archiveFact(found.id, archived, now)
    if (ok) await appendOp(this.memoriesDir, this.host, 'fact.archive', { factId: found.id, archived }, now, this.db)
    return ok
  }

  timeline(factOrEntityIdOrQuery: string, scopeIds?: readonly string[]): FactRow[] {
    const chain = this.db.factHistoryChain(factOrEntityIdOrQuery)
    if (chain.length > 0) return chain
    const hits = this.db.listFacts({ ...scopeIds !== undefined ? { scopeIds } : {}, includeHistory: true, limit: 200 })
    const q = normalizeEntityName(factOrEntityIdOrQuery)
    return hits.filter((f) => normalizeEntityName(f.title).includes(q) || normalizeEntityName(f.body).includes(q))
  }

  /* --------------------------------------------------------------- Retrieval --- */

  async searchFacts(query: string, options: RetrieveOptions = {}): Promise<RetrievalHit[]> {
    return await retrieveFacts(this.db, query, {
      ...options,
      dense: options.dense ?? this.dense,
    })
  }

  searchEpisodes(query: string, options: { readonly scopeIds?: readonly string[]; readonly excludeSessionId?: string; readonly limit?: number; readonly maxChars?: number } = {}): EpisodeExcerpt[] {
    return retrieveEpisodes(this.db, query, options)
  }

  suggestVocabulary(scopeIds?: readonly string[], limit = 12): string[] {
    return suggestVocabulary(this.db, scopeIds, limit)
  }

  renderSessionContext(scopeIds: readonly string[], options?: { readonly rulesMaxBytes?: number; readonly personaMaxBytes?: number; readonly commitmentsMaxBytes?: number }) {
    return renderSessionContext(this.db, scopeIds, options)
  }

  async autoRecall(turnText: string, scopeIds: readonly string[], options?: Parameters<typeof autoRecallForTurn>[3]) {
    return await autoRecallForTurn(this.db, turnText, scopeIds, {
      ...options,
      dense: options?.dense ?? this.dense,
    })
  }

  recordFeedback(targetType: 'fact' | 'rule' | 'turn', targetId: string, signal: FeedbackSignal, sessionId = '', detail = '', now = Date.now()): void {
    this.db.recordFeedback(targetType, targetId, signal, sessionId, detail, now)
  }

  /* -------------------------------------------------------------- L3 & Ingest --- */

  indexTurns(sessionId: string, scopeId: string, turns: readonly TurnInput[], sourceFile = '', now = Date.now()) {
    return indexTurns(this.db, sessionId, scopeId, turns, sourceFile, now)
  }

  async indexSessionLogFile(filePath: string) {
    return await indexSessionLogFile(this.db, filePath, async (cwd) => (await this.resolveScope(cwd)).scopeId)
  }

  buildExtractionPrompt(turns: readonly TurnInput[], scopeId: string, recordScope: 'work' | 'both' = 'both'): string {
    const known = this.db.listEntityAliases([scopeId, 'global']).map((a) => a.alias)
    const open = this.db.listCommitments({ scopeIds: [scopeId, 'global'], statuses: ['open', 'waiting'] })
      .slice(0, 12)
      .map((c) => ({ id: c.id, text: c.text }))
    const existingRules = this.db.listRules([scopeId, 'global'], true)
      .slice(0, 50)
      .map((r) => `[${r.enforcement}] ${r.title}`)
    return buildExtractionPrompt(turns, known, recordScope, open, existingRules)
  }

  async ingestExtractionReply(
    rawReply: string,
    defaultProjectScopeId: string,
    sessionId: string,
    turnIdBySeq: ReadonlyMap<number, string>,
    llmReconciler?: EntityReconciler,
    maxItems = 12,
    now = Date.now(),
    turnTsBySeq?: ReadonlyMap<number, number>,
  ): Promise<ReconcileOutcome[]> {
    const parsed = parseExtractionResponseDetailed(rawReply, new Date(now), maxItems)
    const candidates: ExtractedCandidate[] = parsed.items
    if (candidates.some((c) => c.scope !== 'global')) {
      await this.ensureScopeSynced(defaultProjectScopeId, undefined, now)
    }
    const outcomes: ReconcileOutcome[] = []
    for (const candidate of candidates) {
      const targetScopeId = candidate.scope === 'global' ? 'global' : defaultProjectScopeId
      const sourceTurnId = candidate.sourceSeq !== undefined ? turnIdBySeq.get(candidate.sourceSeq) : undefined
      const sourceTurnTs = candidate.sourceSeq !== undefined ? turnTsBySeq?.get(candidate.sourceSeq) : undefined
      outcomes.push(
        await reconcileCandidate(
          this.db,
          this.memoriesDir,
          this.host,
          targetScopeId,
          candidate,
          sessionId,
          sourceTurnId,
          llmReconciler,
          now,
          sourceTurnTs,
        ),
      )
    }
    const openIds = new Set(this.db.listCommitments({ statuses: ['open', 'waiting'] }).map((c) => c.id))
    const closedIds = parsed.closeCommitments.length > 0 ? parsed.closeCommitments : parseClosedCommitmentIds(rawReply)
    for (const cid of closedIds) {
      if (!openIds.has(cid)) continue
      const closed = await this.transitionCommitment(cid, 'done', now)
      if (closed !== undefined) outcomes.push({ layer: 'commitment', action: 'updated', id: closed.id })
    }
    return outcomes
  }

  /* ----------------------------------------------------------- L4 Commitments --- */

  listCommitments(options?: { readonly scopeIds?: readonly string[]; readonly statuses?: readonly CommitmentStatus[] }): CommitmentRow[] {
    return this.db.listCommitments(options)
  }

  async upsertCommitment(input: Parameters<typeof upsertCommitment>[3], now = Date.now()): Promise<CommitmentRow> {
    return await upsertCommitment(this.db, this.memoriesDir, this.host, input, now)
  }

  async transitionCommitment(idOrPrefix: string, nextStatus: CommitmentStatus, now = Date.now()): Promise<CommitmentRow | undefined> {
    return await transitionCommitment(this.db, this.memoriesDir, this.host, idOrPrefix, nextStatus, now)
  }

  async checkDueCommitments(options: { readonly enabled: boolean; readonly quietHours: string; readonly cooldownMs?: number; readonly fetchImpl?: typeof fetch; readonly now?: number }) {
    return await checkDueCommitmentsAndNotify(this.db, this.memoriesDir, this.host, {
      ...options,
      barkConfigPath: this.barkConfigPath,
      barkGroup: this.barkGroup,
    })
  }

  /* ---------------------------------------------------------------- Maintenance --- */

  async warmVectors(batchSize = 24, signal?: AbortSignal) {
    if (this.warming) return { embedded: 0, skipped: 0 }
    this.warming = true
    try {
      return await warmFactVectors(this.db, this.dense, batchSize, signal)
    } finally {
      this.warming = false
    }
  }

  async archiveStaleSnapshots(options: { readonly olderThanDays?: number; readonly dryRun?: boolean; readonly now?: number } = {}): Promise<{ readonly candidates: readonly FactRow[]; readonly archived: number }> {
    const now = options.now ?? Date.now()
    const olderThanDays = options.olderThanDays ?? 90
    const cutoffMs = now - olderThanDays * 86_400_000
    const candidates = this.db.listStaleSnapshotCandidates(cutoffMs)
    if (options.dryRun === true || candidates.length === 0) {
      return { candidates, archived: 0 }
    }
    let archived = 0
    for (const f of candidates) {
      if (this.db.archiveFact(f.id, true, now)) {
        await appendOp(this.memoriesDir, this.host, 'fact.archive', { factId: f.id, archived: true }, now, this.db)
        archived += 1
      }
    }
    this.db.purgeDeadFactVectors(this.dense.model)
    return { candidates, archived }
  }

  linkEntitiesAndEdges(now = Date.now()) {
    return linkExistingEntitiesAndEdges(this.db, now)
  }

  async migrateLegacy(options?: { readonly createBackup?: boolean; readonly indexSessions?: boolean; readonly force?: boolean; readonly denseDbPath?: string }): Promise<MigrationReport> {
    return await migrateLegacyStore(this.db, this.memoriesDir, {
      host: this.host,
      dshHome: this.dshHome,
      sessionsDir: join(this.dshHome, 'sessions'),
      ...options,
    })
  }

  formatFact(fact: FactRow): string {
    return renderFactDetail(fact)
  }
}
