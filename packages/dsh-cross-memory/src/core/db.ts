/**
 * Single SQLite source of truth for `dsh-cross-memory` v1.0 (`memory.db`).
 *
 * Uses Node.js built-in `node:sqlite` (`DatabaseSync`) with WAL mode, FTS5
 * lexical indexes for L2 facts and L3 episodic turns, bi-temporal validity
 * columns (`valid_from`, `valid_to`, `superseded_by`), L4 commitments, feedback
 * signals, Float32 vector cache, and deterministic oplog replay tracking.
 *
 * @module dsh-cross-memory/core/db
 */
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { normalizeGitUrl } from '../git-origin.js'
import type { MemoryDurability } from '../types.js'
import { tokenizeForFts } from './tokenize.js'
import { ulid } from './ulid.js'

export type MemoryKind = 'fact' | 'preference' | 'knowledge' | 'failure' | 'procedure'
export type RuleEnforcement = 'hard' | 'soft'
export type CommitmentStatus = 'open' | 'waiting' | 'done' | 'dropped'
export type FeedbackSignal = 'used' | 'corrected' | 'dismissed' | 'acted' | 'snoozed'

export interface ScopeRow {
  readonly scopeId: string
  readonly kind: 'global' | 'project'
  readonly canonicalOrigin: string
  readonly displayName: string
  readonly rootPath: string
  readonly legacySlug: string
  readonly updatedAt: number
}

export interface RuleRow {
  readonly id: string
  readonly scopeId: string
  readonly title: string
  readonly body: string
  readonly priority: number
  readonly enforcement: RuleEnforcement
  readonly active: boolean
  readonly source: string
  readonly locked: boolean
  readonly createdAt: number
  readonly updatedAt: number
  readonly uses: number
  readonly lastUsedAt: number
}

export interface EntityRow {
  readonly id: string
  readonly scopeId: string
  readonly name: string
  readonly nameNorm: string
  readonly kind: string
  readonly summary: string
  readonly createdAt: number
  readonly updatedAt: number
}

export interface FactRow {
  readonly id: string
  readonly scopeId: string
  readonly entityId: string | undefined
  readonly kind: MemoryKind
  readonly durability: MemoryDurability
  readonly title: string
  readonly body: string
  readonly keys: readonly string[]
  readonly tags: readonly string[]
  readonly appliesTo: string
  readonly confidence: number
  readonly source: string
  readonly sourceSession: string
  readonly sourceTurnId: string | undefined
  readonly validFrom: number
  readonly validTo: number | undefined
  readonly supersededBy: string | undefined
  readonly archived: boolean
  readonly pinned: boolean
  readonly permanent: boolean
  readonly legacyId: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly uses: number
  readonly lastUsedAt: number
}

export interface EdgeRow {
  readonly id: string
  readonly fromEntityId: string
  readonly relation: string
  readonly toEntityId: string
  readonly factId: string | undefined
  readonly validFrom: number
  readonly validTo: number | undefined
  readonly createdAt: number
}

export interface TurnRow {
  readonly id: string
  readonly sessionId: string
  readonly seq: number
  readonly scopeId: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly ts: number
  readonly sourceFile: string
}

export interface VectorRow {
  readonly targetType: 'fact' | 'rule' | 'turn'
  readonly targetId: string
  readonly model: string
  readonly contentHash: string
  readonly dim: number
  readonly vec: Float32Array
  readonly updatedAt: number
}

export interface CommitmentRow {
  readonly id: string
  readonly scopeId: string
  readonly text: string
  readonly status: CommitmentStatus
  readonly dueAt: number | undefined
  readonly nextCheckAt: number | undefined
  readonly sourceSession: string
  readonly sourceTurnId: string | undefined
  readonly notifiedAt: number
  readonly notifiedCount: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface WatermarkRow {
  readonly sessionId: string
  readonly lastIndexedSeq: number
  readonly lastExtractedSeq: number
  readonly lastActivityAt: number
  readonly scopeId: string
  readonly updatedAt: number
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scopes (
  scope_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('global', 'project')),
  canonical_origin TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL,
  root_path TEXT NOT NULL DEFAULT '',
  legacy_slug TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 50,
  enforcement TEXT NOT NULL CHECK(enforcement IN ('hard', 'soft')) DEFAULT 'soft',
  active INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'user',
  locked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_rules_scope_active ON rules(scope_id, active, enforcement, priority DESC);

CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'concept',
  summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(scope_id, name_norm)
);

CREATE TABLE IF NOT EXISTS entity_aliases (
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  alias_norm TEXT NOT NULL,
  PRIMARY KEY(entity_id, alias_norm)
);
CREATE INDEX IF NOT EXISTS idx_entity_aliases_norm ON entity_aliases(alias_norm);

CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  entity_id TEXT REFERENCES entities(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('fact', 'preference', 'knowledge', 'failure', 'procedure')) DEFAULT 'fact',
  durability TEXT NOT NULL DEFAULT 'durable',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  keys_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  applies_to TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 0.85,
  source TEXT NOT NULL DEFAULT 'extract',
  source_session TEXT NOT NULL DEFAULT '',
  source_turn_id TEXT,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  superseded_by TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  permanent INTEGER NOT NULL DEFAULT 0,
  legacy_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_facts_active ON facts(scope_id, valid_to, archived, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_facts_entity ON facts(entity_id, valid_to);
CREATE INDEX IF NOT EXISTS idx_facts_legacy ON facts(scope_id, legacy_id);

CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
  title_tok,
  keys_tok,
  body_tok,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS edges (
  id TEXT PRIMARY KEY,
  from_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  to_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  fact_id TEXT REFERENCES facts(id) ON DELETE SET NULL,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_entity_id, valid_to);
CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_entity_id, valid_to);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  scope_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
  text TEXT NOT NULL,
  ts INTEGER NOT NULL,
  source_file TEXT NOT NULL DEFAULT '',
  UNIQUE(session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_turns_scope_ts ON turns(scope_id, ts DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  text_tok,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS vectors (
  target_type TEXT NOT NULL CHECK(target_type IN ('fact', 'rule', 'turn')),
  target_id TEXT NOT NULL,
  model TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(target_type, target_id, model)
);
CREATE INDEX IF NOT EXISTS idx_vectors_lookup ON vectors(target_type, model);

CREATE TABLE IF NOT EXISTS commitments (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'waiting', 'done', 'dropped')) DEFAULT 'open',
  due_at INTEGER,
  next_check_at INTEGER,
  source_session TEXT NOT NULL DEFAULT '',
  source_turn_id TEXT,
  notified_at INTEGER NOT NULL DEFAULT 0,
  notified_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_commitments_status ON commitments(status, due_at, next_check_at);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  signal TEXT NOT NULL CHECK(signal IN ('used', 'corrected', 'dismissed', 'acted', 'snoozed')),
  session_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_target ON feedback(target_type, target_id, ts DESC);

CREATE TABLE IF NOT EXISTS session_watermarks (
  session_id TEXT PRIMARY KEY,
  last_indexed_seq INTEGER NOT NULL DEFAULT 0,
  last_extracted_seq INTEGER NOT NULL DEFAULT 0,
  last_activity_at INTEGER NOT NULL DEFAULT 0,
  scope_id TEXT NOT NULL DEFAULT 'global',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS applied_ops (
  op_id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  host TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_cursors (
  host_file TEXT PRIMARY KEY,
  last_offset INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tombstones (
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  PRIMARY KEY (target_type, target_id)
);
`

/** Parse JSON array of strings safely. */
function parseJsonList(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** Normalize entity/alias string for exact matching. */
export function normalizeEntityName(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ').slice(0, 80)
}

/** Convert a raw database row into typed {@link FactRow}. */
export function rowToFact(row: Record<string, unknown>): FactRow {
  return {
    id: String(row['id'] ?? ''),
    scopeId: String(row['scope_id'] ?? 'global'),
    entityId: typeof row['entity_id'] === 'string' && row['entity_id'].length > 0 ? row['entity_id'] : undefined,
    kind: (String(row['kind'] ?? 'fact') as MemoryKind),
    durability: row['durability'] === 'snapshot' ? 'snapshot' : 'durable',
    title: String(row['title'] ?? ''),
    body: String(row['body'] ?? ''),
    keys: parseJsonList(row['keys_json']),
    tags: parseJsonList(row['tags_json']),
    appliesTo: String(row['applies_to'] ?? ''),
    confidence: Number(row['confidence'] ?? 0.85),
    source: String(row['source'] ?? 'extract'),
    sourceSession: String(row['source_session'] ?? ''),
    sourceTurnId: typeof row['source_turn_id'] === 'string' && row['source_turn_id'].length > 0 ? row['source_turn_id'] : undefined,
    validFrom: Number(row['valid_from'] ?? 0),
    validTo: typeof row['valid_to'] === 'number' ? row['valid_to'] : undefined,
    supersededBy: typeof row['superseded_by'] === 'string' && row['superseded_by'].length > 0 ? row['superseded_by'] : undefined,
    archived: Number(row['archived'] ?? 0) === 1,
    pinned: Number(row['pinned'] ?? 0) === 1,
    permanent: Number(row['permanent'] ?? 0) === 1,
    legacyId: String(row['legacy_id'] ?? ''),
    createdAt: Number(row['created_at'] ?? 0),
    updatedAt: Number(row['updated_at'] ?? 0),
    uses: Number(row['uses'] ?? 0),
    lastUsedAt: Number(row['last_used_at'] ?? 0),
  }
}

/** Default database file path inside `memoriesDir`. */
export function memoryDbPath(memoriesDir: string): string {
  return memoriesDir === ':memory:' ? ':memory:' : join(memoriesDir, 'memory.db')
}

/** Encode Float32Array into Buffer without aliasing traps. */
export function encodeFloat32(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
}

/** Decode alignment-safe Float32Array from SQLite BLOB. */
export function decodeFloat32(raw: Uint8Array): Float32Array {
  const aligned = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)
  return new Float32Array(aligned)
}

/** Hash searchable text of a fact/rule for vector cache validation (matches `src/dense.ts` sha1 prefix). */
export function factTextHash(title: string, keys: readonly string[], tags: readonly string[], appliesTo: string, body: string): string {
  const text = [title, ...keys, ...tags, appliesTo, body.slice(0, 2000)]
    .filter((part) => part.length > 0)
    .join('\n')
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}

/** Single-writer SQLite persistence engine for `dsh-cross-memory` v1.0. */
export class MemoryDb {
  readonly db: DatabaseSync
  readonly path: string
  private inTx = false
  private revisionCounter = 0

  constructor(pathOrMemoriesDir: string, options?: { readonly allowSchemaMigration?: boolean }) {
    this.path = pathOrMemoriesDir.endsWith('.db') || pathOrMemoriesDir === ':memory:'
      ? pathOrMemoriesDir
      : memoryDbPath(pathOrMemoriesDir)
    if (this.path !== ':memory:') {
      mkdirSync(dirname(this.path), { recursive: true })
    }
    this.db = new DatabaseSync(this.path)
    // Contentless FTS5 DELETE sets connection-wide last_insert_rowid to 64-bit internal shadow IDs
    // (> Number.MAX_SAFE_INTEGER), causing node:sqlite stmt.run() to throw ERR_OUT_OF_RANGE unless readBigInts is enabled.
    const origPrepare = this.db.prepare.bind(this.db)
    this.db.prepare = ((sql: string) => {
      const stmt = origPrepare(sql)
      const origRun = stmt.run.bind(stmt)
      stmt.run = ((...args: Parameters<typeof origRun>) => {
        stmt.setReadBigInts(true)
        try {
          const res = origRun(...args)
          return { ...res, changes: Number(res.changes) }
        } finally {
          stmt.setReadBigInts(false)
        }
      }) as typeof stmt.run
      return stmt
    }) as typeof this.db.prepare
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec('PRAGMA temp_store = MEMORY;')
    this.db.exec('PRAGMA journal_size_limit = 16777216;')
    this.db.exec(SCHEMA_SQL)
    if (options?.allowSchemaMigration !== false) {
      this.migrateFtsIfNeeded()
      this.migrateCommitmentsIfNeeded()
      this.migrateFactsDurabilityIfNeeded()
      this.db.exec('PRAGMA user_version = 4;')
    }
  }

  private migrateFactsDurabilityIfNeeded(): void {
    const cols = this.db.prepare('PRAGMA table_info(facts)').all() as { name?: string }[]
    if (!cols.some((c) => c.name === 'durability')) {
      this.db.exec("ALTER TABLE facts ADD COLUMN durability TEXT NOT NULL DEFAULT 'durable';")
    }
  }

  /** Run a passive WAL checkpoint and truncate the WAL file when no readers block it. */
  checkpointWal(): void {
    try {
      const passive = this.db.prepare('PRAGMA wal_checkpoint(PASSIVE);').get() as { busy?: number; log?: number } | undefined
      if (passive !== undefined && Number(passive.busy ?? 1) === 0 && Number(passive.log ?? 0) > 0) {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      }
    } catch {
      // ignore if another process temporarily holds a snapshot lock
    }
  }

  private migrateCommitmentsIfNeeded(): void {
    const cols = this.db.prepare('PRAGMA table_info(commitments)').all() as { name?: string }[]
    const hasNotifiedCount = cols.some((c) => c.name === 'notified_count')
    if (!hasNotifiedCount) {
      this.db.exec('ALTER TABLE commitments ADD COLUMN notified_count INTEGER NOT NULL DEFAULT 0;')
    }
  }

  /** Upgrade pre-1.0.2 FTS5 tables to contentless storage and drop duplicate indexes. */
  private migrateFtsIfNeeded(): void {
    const factsFtsSql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='facts_fts'").get() as { sql?: string } | undefined)?.sql ?? ''
    const turnsFtsSql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='turns_fts'").get() as { sql?: string } | undefined)?.sql ?? ''
    const dupIdx = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_turns_session_seq'").get() !== undefined

    const needsFactsRebuild = !factsFtsSql.includes('contentless_delete')
    const needsTurnsRebuild = !turnsFtsSql.includes('contentless_delete')
    if (!needsFactsRebuild && !needsTurnsRebuild && !dupIdx) return

    this.transaction(() => {
      if (dupIdx) this.db.exec('DROP INDEX IF EXISTS idx_turns_session_seq;')
      if (needsFactsRebuild) {
        this.db.exec('DROP TABLE IF EXISTS facts_fts;')
        this.db.exec(`
          CREATE VIRTUAL TABLE facts_fts USING fts5(
            title_tok,
            keys_tok,
            body_tok,
            content='',
            contentless_delete=1,
            tokenize='unicode61'
          );
        `)
        const insertFactFts = this.db.prepare('INSERT INTO facts_fts(rowid, title_tok, keys_tok, body_tok) VALUES (?, ?, ?, ?)')
        const factRows = this.db.prepare('SELECT rowid, title, keys_json, tags_json, applies_to, body FROM facts').all() as {
          rowid: number
          title: string
          keys_json: string
          tags_json: string
          applies_to: string
          body: string
        }[]
        for (const r of factRows) {
          const keys = parseJsonList(r.keys_json)
          const tags = parseJsonList(r.tags_json)
          insertFactFts.run(
            r.rowid,
            tokenizeForFts(r.title),
            tokenizeForFts([...keys, ...tags, r.applies_to].join(' ')),
            tokenizeForFts(r.body),
          )
        }
      }
      if (needsTurnsRebuild) {
        this.db.exec('DROP TABLE IF EXISTS turns_fts;')
        this.db.exec(`
          CREATE VIRTUAL TABLE turns_fts USING fts5(
            text_tok,
            content='',
            contentless_delete=1,
            tokenize='unicode61'
          );
        `)
        const insertTurnFts = this.db.prepare('INSERT INTO turns_fts(rowid, text_tok) VALUES (?, ?)')
        const turnRows = this.db.prepare('SELECT rowid, text FROM turns').all() as { rowid: number; text: string }[]
        for (const r of turnRows) {
          insertTurnFts.run(r.rowid, tokenizeForFts(r.text))
        }
      }
    })

    if (this.path !== ':memory:' && (needsFactsRebuild || needsTurnsRebuild)) {
      try {
        this.db.exec('VACUUM;')
      } catch {
        // ignore if another connection temporarily holds a snapshot lock
      }
    }
  }

  /** Monotonically increments on content mutations so readers can invalidate lightweight caches cleanly. */
  get revision(): number {
    return this.revisionCounter
  }

  /** Cross-process cache version combining in-process content revision and SQLite `PRAGMA data_version`. */
  cacheVersion(): string {
    let dataVersion = 0
    try {
      const row = this.db.prepare('PRAGMA data_version;').get() as { data_version?: number } | undefined
      dataVersion = Number(row?.data_version ?? 0)
    } catch {
      dataVersion = 0
    }
    return `${this.revisionCounter}:${dataVersion}`
  }

  close(): void {
    this.db.close()
  }

  /** Run `fn` atomically inside a SQLite transaction (supports nested re-entrant calls cleanly). */
  transaction<T>(fn: () => T): T {
    if (this.inTx) return fn()
    this.inTx = true
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure when transaction already aborted
      }
      throw error
    } finally {
      this.inTx = false
    }
  }

  /** Online snapshot backup via SQLite VACUUM INTO (safe during live reads/writes). */
  backupToFile(destPath: string): void {
    mkdirSync(dirname(destPath), { recursive: true })
    const escaped = destPath.replace(/'/gu, "''")
    this.db.exec(`VACUUM INTO '${escaped}'`)
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value
  }

  getMetaWithTs(key: string): { readonly value: string; readonly updatedAt: number } | undefined {
    const row = this.db.prepare('SELECT value, updated_at FROM meta WHERE key = ?').get(key) as { value?: string; updated_at?: number } | undefined
    if (row?.value === undefined) return undefined
    return { value: row.value, updatedAt: Number(row.updated_at ?? 0) }
  }

  setMeta(key: string, value: string, now = Date.now()): void {
    this.db.prepare(`
      INSERT INTO meta(key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value, now)
    this.revisionCounter += 1
  }

  upsertScope(scope: Omit<ScopeRow, 'updatedAt'> & { readonly updatedAt?: number }): ScopeRow {
    const updatedAt = scope.updatedAt ?? Date.now()
    this.db.prepare(`
      INSERT INTO scopes(scope_id, kind, canonical_origin, display_name, root_path, legacy_slug, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_id) DO UPDATE SET
        kind = excluded.kind,
        canonical_origin = CASE WHEN excluded.canonical_origin != '' THEN excluded.canonical_origin ELSE scopes.canonical_origin END,
        display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE scopes.display_name END,
        root_path = CASE WHEN excluded.root_path != '' THEN excluded.root_path ELSE scopes.root_path END,
        legacy_slug = CASE WHEN excluded.legacy_slug != '' THEN excluded.legacy_slug ELSE scopes.legacy_slug END,
        updated_at = excluded.updated_at
    `).run(scope.scopeId, scope.kind, scope.canonicalOrigin, scope.displayName, scope.rootPath, scope.legacySlug, updatedAt)
    this.revisionCounter += 1
    return { ...scope, updatedAt }
  }

  getScope(scopeId: string): ScopeRow | undefined {
    const row = this.db.prepare('SELECT * FROM scopes WHERE scope_id = ?').get(scopeId) as Record<string, unknown> | undefined
    return row === undefined ? undefined : {
      scopeId: String(row['scope_id']),
      kind: String(row['kind']) === 'project' ? 'project' : 'global',
      canonicalOrigin: String(row['canonical_origin'] ?? ''),
      displayName: String(row['display_name'] ?? ''),
      rootPath: String(row['root_path'] ?? ''),
      legacySlug: String(row['legacy_slug'] ?? ''),
      updatedAt: Number(row['updated_at'] ?? 0),
    }
  }

  findScopeBySlugOrOrigin(slugOrOrigin: string): ScopeRow | undefined {
    const trimmed = slugOrOrigin.trim()
    if (trimmed.length === 0) return undefined
    const row = this.db.prepare(`
      SELECT * FROM scopes
      WHERE scope_id = ? OR legacy_slug = ? OR canonical_origin = ? OR root_path = ?
      ORDER BY updated_at DESC LIMIT 1
    `).get(trimmed, trimmed, trimmed, trimmed) as Record<string, unknown> | undefined
    return row === undefined ? undefined : {
      scopeId: String(row['scope_id']),
      kind: String(row['kind']) === 'project' ? 'project' : 'global',
      canonicalOrigin: String(row['canonical_origin'] ?? ''),
      displayName: String(row['display_name'] ?? ''),
      rootPath: String(row['root_path'] ?? ''),
      legacySlug: String(row['legacy_slug'] ?? ''),
      updatedAt: Number(row['updated_at'] ?? 0),
    }
  }

  listProjectScopes(): ScopeRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM scopes WHERE kind = 'project' ORDER BY updated_at DESC
    `).all() as Record<string, unknown>[]
    return rows.map((row) => ({
      scopeId: String(row['scope_id']),
      kind: 'project' as const,
      canonicalOrigin: String(row['canonical_origin'] ?? ''),
      displayName: String(row['display_name'] ?? ''),
      rootPath: String(row['root_path'] ?? ''),
      legacySlug: String(row['legacy_slug'] ?? ''),
      updatedAt: Number(row['updated_at'] ?? 0),
    }))
  }

  listScopes(): ScopeRow[] {
    const rows = this.db.prepare('SELECT * FROM scopes ORDER BY scope_id ASC').all() as Record<string, unknown>[]
    return rows.map((row) => ({
      scopeId: String(row['scope_id']),
      kind: String(row['kind']) === 'project' ? 'project' : 'global',
      canonicalOrigin: String(row['canonical_origin'] ?? ''),
      displayName: String(row['display_name'] ?? ''),
      rootPath: String(row['root_path'] ?? ''),
      legacySlug: String(row['legacy_slug'] ?? ''),
      updatedAt: Number(row['updated_at'] ?? 0),
    }))
  }

  /**
   * Match an existing project scope by normalized git origin, or fall back to
   * a unique `legacySlug` match when either side lacks a remote origin.
   */
  findScopeByOriginOrSlug(canonicalOrigin: string, legacySlug: string): ScopeRow | undefined {
    const projects = this.listProjectScopes()
    const normOrigin = canonicalOrigin.length > 0 ? (normalizeGitUrl(canonicalOrigin) ?? canonicalOrigin.trim()) : ''
    if (normOrigin.length > 0) {
      const originHit = projects.find((s) => {
        const existingNorm = s.canonicalOrigin.length > 0 ? (normalizeGitUrl(s.canonicalOrigin) ?? s.canonicalOrigin.trim()) : ''
        return existingNorm === normOrigin
      }) ?? projects.find((s) => {
        const existingNorm = s.canonicalOrigin.length > 0 ? (normalizeGitUrl(s.canonicalOrigin) ?? s.canonicalOrigin.trim()) : ''
        return existingNorm.length > 0 && existingNorm.toLowerCase() === normOrigin.toLowerCase()
      })
      if (originHit !== undefined) return originHit
    }
    const slugLower = legacySlug.trim().toLowerCase()
    if (slugLower.length === 0) return undefined
    const slugHits = projects.filter((s) => s.legacySlug.toLowerCase() === slugLower || s.displayName.toLowerCase() === slugLower)
    if (slugHits.length !== 1) return undefined
    const hit = slugHits[0]!
    if (normOrigin.length > 0 && hit.canonicalOrigin.length > 0) return undefined
    return hit
  }

  /* -------------------------------------------------------------- L1 Rules --- */

  upsertRule(input: {
    readonly id?: string
    readonly scopeId: string
    readonly title: string
    readonly body: string
    readonly priority?: number
    readonly enforcement?: RuleEnforcement
    readonly active?: boolean
    readonly source?: string
    readonly locked?: boolean
    readonly createdAt?: number
    readonly updatedAt?: number
  }): RuleRow {
    const now = input.updatedAt ?? Date.now()
    const id = input.id ?? ulid(now)
    const createdAt = input.createdAt ?? now
    const priority = Math.trunc(input.priority ?? 50)
    const enforcement = input.enforcement ?? 'soft'
    const active = input.active ?? true
    const source = input.source ?? 'user'
    const locked = input.locked ?? false
    this.db.prepare(`
      INSERT INTO rules(id, scope_id, title, body, priority, enforcement, active, source, locked, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope_id = excluded.scope_id,
        title = excluded.title,
        body = excluded.body,
        priority = excluded.priority,
        enforcement = excluded.enforcement,
        active = excluded.active,
        source = excluded.source,
        locked = excluded.locked,
        updated_at = excluded.updated_at
    `).run(id, input.scopeId, input.title, input.body, priority, enforcement, active ? 1 : 0, source, locked ? 1 : 0, createdAt, now)
    this.revisionCounter += 1
    return this.getRule(id)!
  }

  getRule(id: string): RuleRow | undefined {
    const row = this.db.prepare('SELECT * FROM rules WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return {
      id: String(row['id']),
      scopeId: String(row['scope_id']),
      title: String(row['title']),
      body: String(row['body']),
      priority: Number(row['priority'] ?? 50),
      enforcement: row['enforcement'] === 'hard' ? 'hard' : 'soft',
      active: Number(row['active'] ?? 1) === 1,
      source: String(row['source'] ?? 'user'),
      locked: Number(row['locked'] ?? 0) === 1,
      createdAt: Number(row['created_at'] ?? 0),
      updatedAt: Number(row['updated_at'] ?? 0),
      uses: Number(row['uses'] ?? 0),
      lastUsedAt: Number(row['last_used_at'] ?? 0),
    }
  }

  listRules(scopeIds?: readonly string[], activeOnly = true): RuleRow[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (activeOnly) clauses.push('active = 1')
    if (scopeIds !== undefined && scopeIds.length > 0) {
      clauses.push(`scope_id IN (${scopeIds.map(() => '?').join(',')})`)
      params.push(...scopeIds)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`
      SELECT * FROM rules ${where}
      ORDER BY CASE WHEN enforcement = 'hard' THEN 0 ELSE 1 END ASC, priority DESC, id ASC
    `).all(...params) as Record<string, unknown>[]
    return rows.map((row) => ({
      id: String(row['id']),
      scopeId: String(row['scope_id']),
      title: String(row['title']),
      body: String(row['body']),
      priority: Number(row['priority'] ?? 50),
      enforcement: row['enforcement'] === 'hard' ? 'hard' : 'soft',
      active: Number(row['active'] ?? 1) === 1,
      source: String(row['source'] ?? 'user'),
      locked: Number(row['locked'] ?? 0) === 1,
      createdAt: Number(row['created_at'] ?? 0),
      updatedAt: Number(row['updated_at'] ?? 0),
      uses: Number(row['uses'] ?? 0),
      lastUsedAt: Number(row['last_used_at'] ?? 0),
    }))
  }

  deleteRule(id: string): boolean {
    return this.transaction(() => {
      const result = this.db.prepare('DELETE FROM rules WHERE id = ?').run(id)
      if (Number(result.changes) > 0) {
        this.db.prepare("DELETE FROM vectors WHERE target_type = 'rule' AND target_id = ?").run(id)
        this.db.prepare("DELETE FROM feedback WHERE target_type = 'rule' AND target_id = ?").run(id)
        this.revisionCounter += 1
        return true
      }
      return false
    })
  }

  /* ----------------------------------------------------------- L2 Entities --- */

  getEntityById(id: string): EntityRow | undefined {
    const row = this.db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return {
      id: String(row['id']),
      scopeId: String(row['scope_id']),
      name: String(row['name']),
      nameNorm: String(row['name_norm']),
      kind: String(row['kind'] ?? 'concept'),
      summary: String(row['summary'] ?? ''),
      createdAt: Number(row['created_at'] ?? 0),
      updatedAt: Number(row['updated_at'] ?? 0),
    }
  }

  hasEntity(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM entities WHERE id = ?').get(id) !== undefined
  }

  hasFact(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM facts WHERE id = ?').get(id) !== undefined
  }

  ensureEntity(input: {
    readonly id?: string
    readonly scopeId: string
    readonly name: string
    readonly kind?: string
    readonly summary?: string
    readonly aliases?: readonly string[]
    readonly now?: number
  }): EntityRow {
    const now = input.now ?? Date.now()
    const name = input.name.trim()
    const nameNorm = normalizeEntityName(name)
    const byId = input.id !== undefined ? this.db.prepare('SELECT * FROM entities WHERE id = ?').get(input.id) as Record<string, unknown> | undefined : undefined
    const byName = byId === undefined
      ? this.db.prepare('SELECT * FROM entities WHERE scope_id = ? AND name_norm = ?').get(input.scopeId, nameNorm) as Record<string, unknown> | undefined
      : undefined
    const existing = byId ?? byName
    const entityId = existing !== undefined ? String(existing['id']) : (input.id ?? ulid(now))
    if (existing === undefined) {
      this.db.prepare(`
        INSERT INTO entities(id, scope_id, name, name_norm, kind, summary, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(entityId, input.scopeId, name, nameNorm, input.kind ?? 'concept', input.summary ?? '', now, now)
    } else if ((input.summary ?? '').length > 0 && now >= Number(existing['updated_at'] ?? 0)) {
      this.db.prepare('UPDATE entities SET summary = ?, updated_at = ? WHERE id = ?').run(input.summary!, now, entityId)
    }
    const aliasStmt = this.db.prepare(`
      INSERT INTO entity_aliases(entity_id, alias, alias_norm) VALUES (?, ?, ?)
      ON CONFLICT(entity_id, alias_norm) DO NOTHING
    `)
    aliasStmt.run(entityId, name, nameNorm)
    for (const rawAlias of input.aliases ?? []) {
      const alias = rawAlias.trim()
      const aliasNorm = normalizeEntityName(alias)
      if (aliasNorm.length >= 2) aliasStmt.run(entityId, alias, aliasNorm)
    }
    this.revisionCounter += 1
    const row = this.db.prepare('SELECT * FROM entities WHERE id = ?').get(entityId) as Record<string, unknown>
    return {
      id: String(row['id']),
      scopeId: String(row['scope_id']),
      name: String(row['name']),
      nameNorm: String(row['name_norm']),
      kind: String(row['kind'] ?? 'concept'),
      summary: String(row['summary'] ?? ''),
      createdAt: Number(row['created_at'] ?? 0),
      updatedAt: Number(row['updated_at'] ?? 0),
    }
  }

  listEntityAliases(scopeIds?: readonly string[]): { readonly entityId: string; readonly scopeId: string; readonly alias: string; readonly aliasNorm: string }[] {
    const filter = scopeIds !== undefined && scopeIds.length > 0
      ? `WHERE e.scope_id IN (${scopeIds.map(() => '?').join(',')})`
      : ''
    const params: SQLInputValue[] = scopeIds !== undefined && scopeIds.length > 0 ? [...scopeIds] : []
    const rows = this.db.prepare(`
      SELECT a.entity_id, e.scope_id, a.alias, a.alias_norm
      FROM entity_aliases a
      JOIN entities e ON e.id = a.entity_id
      ${filter}
    `).all(...params) as Record<string, unknown>[]
    return rows.map((row) => ({
      entityId: String(row['entity_id']),
      scopeId: String(row['scope_id']),
      alias: String(row['alias']),
      aliasNorm: String(row['alias_norm']),
    }))
  }

  listAllEntities(): { readonly entity: EntityRow; readonly aliases: readonly string[] }[] {
    const rows = this.db.prepare('SELECT * FROM entities ORDER BY created_at ASC, id ASC').all() as Record<string, unknown>[]
    const aliasRows = this.db.prepare('SELECT entity_id, alias FROM entity_aliases').all() as { entity_id: string; alias: string }[]
    const aliasMap = new Map<string, string[]>()
    for (const a of aliasRows) {
      let arr = aliasMap.get(a.entity_id)
      if (arr === undefined) {
        arr = []
        aliasMap.set(a.entity_id, arr)
      }
      arr.push(a.alias)
    }
    return rows.map((row) => {
      const id = String(row['id'])
      return {
        entity: {
          id,
          scopeId: String(row['scope_id']),
          name: String(row['name']),
          nameNorm: String(row['name_norm']),
          kind: String(row['kind'] ?? 'concept'),
          summary: String(row['summary'] ?? ''),
          createdAt: Number(row['created_at'] ?? 0),
          updatedAt: Number(row['updated_at'] ?? 0),
        },
        aliases: aliasMap.get(id) ?? [],
      }
    })
  }

  /* -------------------------------------------------------------- L2 Facts --- */

  upsertFact(input: {
    readonly id?: string
    readonly scopeId: string
    readonly entityId?: string | undefined
    readonly kind?: MemoryKind
    readonly durability?: MemoryDurability
    readonly title: string
    readonly body: string
    readonly keys?: readonly string[]
    readonly tags?: readonly string[]
    readonly appliesTo?: string
    readonly confidence?: number
    readonly source?: string
    readonly sourceSession?: string
    readonly sourceTurnId?: string | undefined
    readonly validFrom?: number
    readonly validTo?: number | undefined
    readonly supersededBy?: string | undefined
    readonly archived?: boolean
    readonly pinned?: boolean
    readonly permanent?: boolean
    readonly legacyId?: string
    readonly createdAt?: number
    readonly updatedAt?: number
    readonly uses?: number
    readonly lastUsedAt?: number
  }): FactRow {
    return this.transaction(() => {
      const now = input.updatedAt ?? Date.now()
      const id = input.id ?? ulid(now)
      const createdAt = input.createdAt ?? now
      const validFrom = input.validFrom ?? createdAt
      const keys = [...(input.keys ?? [])]
      const tags = [...(input.tags ?? [])]
      const appliesTo = input.appliesTo ?? ''
      this.db.prepare(`
        INSERT INTO facts(
          id, scope_id, entity_id, kind, durability, title, body, keys_json, tags_json, applies_to,
          confidence, source, source_session, source_turn_id, valid_from, valid_to, superseded_by,
          archived, pinned, permanent, legacy_id, created_at, updated_at, uses, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          scope_id = excluded.scope_id,
          entity_id = excluded.entity_id,
          kind = excluded.kind,
          durability = excluded.durability,
          title = excluded.title,
          body = excluded.body,
          keys_json = excluded.keys_json,
          tags_json = excluded.tags_json,
          applies_to = excluded.applies_to,
          confidence = excluded.confidence,
          source = excluded.source,
          source_session = excluded.source_session,
          source_turn_id = excluded.source_turn_id,
          valid_from = excluded.valid_from,
          valid_to = excluded.valid_to,
          superseded_by = excluded.superseded_by,
          archived = excluded.archived,
          pinned = excluded.pinned,
          permanent = excluded.permanent,
          legacy_id = CASE WHEN excluded.legacy_id != '' THEN excluded.legacy_id ELSE facts.legacy_id END,
          updated_at = excluded.updated_at,
          uses = CASE WHEN excluded.uses > facts.uses THEN excluded.uses ELSE facts.uses END,
          last_used_at = CASE WHEN excluded.last_used_at > facts.last_used_at THEN excluded.last_used_at ELSE facts.last_used_at END
      `).run(
        id,
        input.scopeId,
        input.entityId ?? null,
        input.kind ?? 'fact',
        input.durability ?? 'durable',
        input.title,
        input.body,
        JSON.stringify(keys),
        JSON.stringify(tags),
        appliesTo,
        input.confidence ?? 0.85,
        input.source ?? 'extract',
        input.sourceSession ?? '',
        input.sourceTurnId ?? null,
        validFrom,
        input.validTo ?? null,
        input.supersededBy ?? null,
        input.archived === true ? 1 : 0,
        input.pinned === true ? 1 : 0,
        input.permanent === true ? 1 : 0,
        input.legacyId ?? '',
        createdAt,
        now,
        input.uses ?? 0,
        input.lastUsedAt ?? 0,
      )
      this.syncFactFts(id, input.title, keys, tags, appliesTo, input.body)
      this.revisionCounter += 1
      return this.getFact(id)!
    })
  }

  private syncFactFts(id: string, title: string, keys: readonly string[], tags: readonly string[], appliesTo: string, body: string): void {
    const row = this.db.prepare('SELECT rowid FROM facts WHERE id = ?').get(id) as { rowid?: number } | undefined
    if (row?.rowid === undefined) return
    this.db.prepare('DELETE FROM facts_fts WHERE rowid = ?').run(row.rowid)
    const titleTok = tokenizeForFts(title)
    const keysTok = tokenizeForFts([...keys, ...tags, appliesTo].join(' '))
    const bodyTok = tokenizeForFts(body)
    this.db.prepare('INSERT INTO facts_fts(rowid, title_tok, keys_tok, body_tok) VALUES (?, ?, ?, ?)').run(row.rowid, titleTok, keysTok, bodyTok)
  }

  updateFactEntity(factId: string, entityId: string, at = Date.now()): boolean {
    const res = this.db.prepare('UPDATE facts SET entity_id = ?, updated_at = ? WHERE id = ?').run(entityId, at, factId)
    if (res.changes > 0) this.revisionCounter += 1
    return Number(res.changes) > 0
  }

  getFact(idOrLegacyId: string, scopeId?: string): FactRow | undefined {
    const byId = this.db.prepare('SELECT * FROM facts WHERE id = ?').get(idOrLegacyId) as Record<string, unknown> | undefined
    if (byId !== undefined) return rowToFact(byId)
    const row = scopeId !== undefined
      ? this.db.prepare('SELECT * FROM facts WHERE legacy_id = ? AND scope_id = ? ORDER BY updated_at DESC LIMIT 1').get(idOrLegacyId, scopeId) as Record<string, unknown> | undefined
      : this.db.prepare('SELECT * FROM facts WHERE legacy_id = ? ORDER BY updated_at DESC LIMIT 1').get(idOrLegacyId) as Record<string, unknown> | undefined
    return row === undefined ? undefined : rowToFact(row)
  }

  supersedeFact(oldFactId: string, newFactId: string, at = Date.now()): void {
    this.db.prepare(`
      UPDATE facts SET valid_to = COALESCE(valid_to, ?), superseded_by = ?, updated_at = ?
      WHERE id = ?
    `).run(at, newFactId, at, oldFactId)
    this.db.prepare("DELETE FROM vectors WHERE target_type = 'fact' AND target_id = ?").run(oldFactId)
    this.revisionCounter += 1
  }

  archiveFact(factId: string, archived = true, at = Date.now()): boolean {
    const res = this.db.prepare('UPDATE facts SET archived = ?, updated_at = ? WHERE id = ?').run(archived ? 1 : 0, at, factId)
    if (Number(res.changes) > 0) {
      if (archived) this.db.prepare("DELETE FROM vectors WHERE target_type = 'fact' AND target_id = ?").run(factId)
      this.revisionCounter += 1
    }
    return Number(res.changes) > 0
  }

  deleteFact(factId: string): boolean {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT id, rowid FROM facts WHERE id = ?').get(factId) as { id?: string; rowid?: number } | undefined
      const target = row?.id !== undefined ? { id: row.id, rowid: row.rowid! } : undefined
      let resolvedId = target?.id
      let resolvedRowid = target?.rowid
      if (resolvedId === undefined) {
        const legacy = this.getFact(factId)
        if (legacy === undefined) return false
        const r2 = this.db.prepare('SELECT rowid FROM facts WHERE id = ?').get(legacy.id) as { rowid?: number } | undefined
        if (r2?.rowid === undefined) return false
        resolvedId = legacy.id
        resolvedRowid = r2.rowid
      }
      this.db.prepare('DELETE FROM facts_fts WHERE rowid = ?').run(resolvedRowid!)
      this.db.prepare("DELETE FROM vectors WHERE target_type = 'fact' AND target_id = ?").run(resolvedId)
      this.db.prepare("DELETE FROM feedback WHERE target_type = 'fact' AND target_id = ?").run(resolvedId)
      const res = this.db.prepare('DELETE FROM facts WHERE id = ?').run(resolvedId)
      if (Number(res.changes) > 0) {
        this.revisionCounter += 1
        return true
      }
      return false
    })
  }

  countFactsByScope(): Map<string, number> {
    const rows = this.db.prepare('SELECT scope_id, COUNT(*) AS c FROM facts WHERE valid_to IS NULL AND archived = 0 GROUP BY scope_id').all() as { scope_id: string; c: number }[]
    return new Map(rows.map((r) => [r.scope_id, Number(r.c ?? 0)]))
  }

  listStaleSnapshotCandidates(cutoffMs: number, limit = 200): FactRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM facts
      WHERE valid_to IS NULL AND archived = 0
        AND durability = 'snapshot'
        AND pinned = 0 AND permanent = 0 AND uses = 0
        AND updated_at < ?
      ORDER BY updated_at ASC
      LIMIT ?
    `).all(cutoffMs, Math.max(1, Math.trunc(limit))) as Record<string, unknown>[]
    return rows.map(rowToFact)
  }

  listActiveFactIds(options?: {
    readonly scopeIds?: readonly string[]
    readonly includeHistory?: boolean
    readonly includeArchived?: boolean
    readonly kind?: MemoryKind
  }): Set<string> {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (options?.includeHistory !== true) clauses.push('valid_to IS NULL')
    if (options?.includeArchived !== true) clauses.push('archived = 0')
    if (options?.scopeIds !== undefined && options.scopeIds.length > 0) {
      clauses.push(`scope_id IN (${options.scopeIds.map(() => '?').join(',')})`)
      params.push(...options.scopeIds)
    }
    if (options?.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(options.kind)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT id FROM facts ${where}`).all(...params) as { id: string }[]
    return new Set(rows.map((r) => r.id))
  }

  listFacts(options?: {
    readonly scopeIds?: readonly string[]
    readonly entityId?: string
    readonly includeHistory?: boolean
    readonly includeArchived?: boolean
    readonly kind?: MemoryKind
    readonly limit?: number
  }): FactRow[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (options?.includeHistory !== true) clauses.push('valid_to IS NULL')
    if (options?.includeArchived !== true) clauses.push('archived = 0')
    if (options?.scopeIds !== undefined && options.scopeIds.length > 0) {
      clauses.push(`scope_id IN (${options.scopeIds.map(() => '?').join(',')})`)
      params.push(...options.scopeIds)
    }
    if (options?.entityId !== undefined) {
      clauses.push('entity_id = ?')
      params.push(options.entityId)
    }
    if (options?.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(options.kind)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limitSql = options?.limit !== undefined ? `LIMIT ${Math.max(1, Math.trunc(options.limit))}` : ''
    const rows = this.db.prepare(`SELECT * FROM facts ${where} ORDER BY pinned DESC, updated_at DESC ${limitSql}`).all(...params) as Record<string, unknown>[]
    return rows.map(rowToFact)
  }

  factHistoryChain(factOrEntityId: string): FactRow[] {
    const direct = this.getFact(factOrEntityId)
    if (direct !== undefined && direct.entityId !== undefined) {
      const rows = this.db.prepare('SELECT * FROM facts WHERE entity_id = ? ORDER BY valid_from ASC, created_at ASC').all(direct.entityId) as Record<string, unknown>[]
      return rows.map(rowToFact)
    }
    if (direct !== undefined) {
      const rows = this.db.prepare('SELECT * FROM facts WHERE scope_id = ? AND title = ? ORDER BY valid_from ASC, created_at ASC').all(direct.scopeId, direct.title) as Record<string, unknown>[]
      return rows.map(rowToFact)
    }
    const byEntity = this.db.prepare('SELECT * FROM facts WHERE entity_id = ? ORDER BY valid_from ASC, created_at ASC').all(factOrEntityId) as Record<string, unknown>[]
    return byEntity.map(rowToFact)
  }

  upsertEdge(input: {
    readonly id?: string
    readonly fromEntityId: string
    readonly relation: string
    readonly toEntityId: string
    readonly factId?: string | undefined
    readonly validFrom?: number
    readonly validTo?: number | undefined
    readonly createdAt?: number
  }): EdgeRow {
    const now = input.createdAt ?? Date.now()
    const id = input.id ?? ulid(now)
    const validFrom = input.validFrom ?? now
    this.db.prepare(`
      INSERT INTO edges(id, from_entity_id, relation, to_entity_id, fact_id, valid_from, valid_to, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET valid_to = excluded.valid_to
    `).run(id, input.fromEntityId, input.relation, input.toEntityId, input.factId ?? null, validFrom, input.validTo ?? null, now)
    this.revisionCounter += 1
    return {
      id,
      fromEntityId: input.fromEntityId,
      relation: input.relation,
      toEntityId: input.toEntityId,
      factId: input.factId,
      validFrom,
      validTo: input.validTo,
      createdAt: now,
    }
  }

  neighborEntityIds(entityIds: readonly string[]): string[] {
    if (entityIds.length === 0) return []
    const placeholders = entityIds.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT DISTINCT to_entity_id AS eid FROM edges WHERE valid_to IS NULL AND from_entity_id IN (${placeholders})
      UNION
      SELECT DISTINCT from_entity_id AS eid FROM edges WHERE valid_to IS NULL AND to_entity_id IN (${placeholders})
    `).all(...entityIds, ...entityIds) as { eid: string }[]
    return rows.map((r) => r.eid)
  }

  getEdge(id: string): EdgeRow | undefined {
    const row = this.db.prepare('SELECT * FROM edges WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return {
      id: String(row['id']),
      fromEntityId: String(row['from_entity_id']),
      relation: String(row['relation']),
      toEntityId: String(row['to_entity_id']),
      factId: typeof row['fact_id'] === 'string' && row['fact_id'].length > 0 ? row['fact_id'] : undefined,
      validFrom: Number(row['valid_from'] ?? 0),
      validTo: typeof row['valid_to'] === 'number' ? row['valid_to'] : undefined,
      createdAt: Number(row['created_at'] ?? 0),
    }
  }

  listAllEdges(): EdgeRow[] {
    const rows = this.db.prepare('SELECT * FROM edges ORDER BY created_at ASC, id ASC').all() as Record<string, unknown>[]
    return rows.map((row) => ({
      id: String(row['id']),
      fromEntityId: String(row['from_entity_id']),
      relation: String(row['relation']),
      toEntityId: String(row['to_entity_id']),
      factId: typeof row['fact_id'] === 'string' && row['fact_id'].length > 0 ? row['fact_id'] : undefined,
      validFrom: Number(row['valid_from'] ?? 0),
      validTo: typeof row['valid_to'] === 'number' ? row['valid_to'] : undefined,
      createdAt: Number(row['created_at'] ?? 0),
    }))
  }

  /* --------------------------------------------------------------- L3 Turns --- */

  upsertTurn(input: {
    readonly id?: string
    readonly sessionId: string
    readonly seq: number
    readonly scopeId: string
    readonly role: 'user' | 'assistant'
    readonly text: string
    readonly ts: number
    readonly sourceFile?: string
  }): TurnRow {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT id FROM turns WHERE session_id = ? AND seq = ?').get(input.sessionId, input.seq) as { id?: string } | undefined
      const id = existing?.id ?? input.id ?? ulid(input.ts)
      this.db.prepare(`
        INSERT INTO turns(id, session_id, seq, scope_id, role, text, ts, source_file)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, seq) DO UPDATE SET
          scope_id = excluded.scope_id,
          role = excluded.role,
          text = excluded.text,
          ts = excluded.ts,
          source_file = CASE WHEN excluded.source_file != '' THEN excluded.source_file ELSE turns.source_file END
      `).run(id, input.sessionId, input.seq, input.scopeId, input.role, input.text, input.ts, input.sourceFile ?? '')
      const row = this.db.prepare('SELECT rowid FROM turns WHERE id = ?').get(id) as { rowid?: number } | undefined
      if (row?.rowid !== undefined) {
        this.db.prepare('DELETE FROM turns_fts WHERE rowid = ?').run(row.rowid)
        this.db.prepare('INSERT INTO turns_fts(rowid, text_tok) VALUES (?, ?)').run(row.rowid, tokenizeForFts(input.text))
      }
      return {
        id,
        sessionId: input.sessionId,
        seq: input.seq,
        scopeId: input.scopeId,
        role: input.role,
        text: input.text,
        ts: input.ts,
        sourceFile: input.sourceFile ?? '',
      }
    })
  }

  getTurn(id: string): TurnRow | undefined {
    const row = this.db.prepare('SELECT * FROM turns WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return {
      id: String(row['id']),
      sessionId: String(row['session_id']),
      seq: Number(row['seq']),
      scopeId: String(row['scope_id']),
      role: row['role'] === 'assistant' ? 'assistant' : 'user',
      text: String(row['text']),
      ts: Number(row['ts']),
      sourceFile: String(row['source_file'] ?? ''),
    }
  }

  listSessionTurns(sessionId: string, minSeq = 0, maxSeq = Number.MAX_SAFE_INTEGER): TurnRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM turns WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC
    `).all(sessionId, minSeq, maxSeq) as Record<string, unknown>[]
    return rows.map((row) => ({
      id: String(row['id']),
      sessionId: String(row['session_id']),
      seq: Number(row['seq']),
      scopeId: String(row['scope_id']),
      role: row['role'] === 'assistant' ? 'assistant' : 'user',
      text: String(row['text']),
      ts: Number(row['ts']),
      sourceFile: String(row['source_file'] ?? ''),
    }))
  }

  /* ---------------------------------------------------------------- Vectors --- */

  upsertVector(targetType: 'fact' | 'rule' | 'turn', targetId: string, model: string, contentHash: string, vec: Float32Array, now = Date.now()): void {
    this.db.prepare(`
      INSERT INTO vectors(target_type, target_id, model, content_hash, dim, vec, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(target_type, target_id, model) DO UPDATE SET
        content_hash = excluded.content_hash,
        dim = excluded.dim,
        vec = excluded.vec,
        updated_at = excluded.updated_at
    `).run(targetType, targetId, model, contentHash, vec.length, encodeFloat32(vec), now)
    this.revisionCounter += 1
  }

  listVectors(targetType: 'fact' | 'rule' | 'turn', model: string): { readonly targetId: string; readonly contentHash: string; readonly vec: Float32Array }[] {
    const rows = this.db.prepare('SELECT target_id, content_hash, vec FROM vectors WHERE target_type = ? AND model = ?').all(targetType, model) as {
      target_id: string
      content_hash: string
      vec: Uint8Array
    }[]
    return rows.map((row) => ({
      targetId: row.target_id,
      contentHash: row.content_hash,
      vec: decodeFloat32(row.vec),
    }))
  }

  countMissingFactVectors(model: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS c
      FROM facts f
      LEFT JOIN vectors v ON v.target_type = 'fact' AND v.target_id = f.id AND v.model = ?
      WHERE f.valid_to IS NULL AND f.archived = 0 AND v.target_id IS NULL
    `).get(model) as { c?: number } | undefined
    return Number(row?.c ?? 0)
  }

  purgeDeadFactVectors(activeModel?: string): number {
    return this.transaction(() => {
      const deadRes = this.db.prepare(`
        DELETE FROM vectors
        WHERE target_type = 'fact'
          AND target_id NOT IN (SELECT id FROM facts WHERE valid_to IS NULL AND archived = 0)
      `).run()
      let total = Number(deadRes.changes ?? 0)
      if (activeModel !== undefined && activeModel.length > 0) {
        const staleModelRes = this.db.prepare("DELETE FROM vectors WHERE target_type = 'fact' AND model != ?").run(activeModel)
        total += Number(staleModelRes.changes ?? 0)
      }
      if (total > 0) this.revisionCounter += 1
      return total
    })
  }

  /* ---------------------------------------------------------- L4 Commitments --- */

  upsertCommitment(input: {
    readonly id?: string
    readonly scopeId: string
    readonly text: string
    readonly status?: CommitmentStatus
    readonly dueAt?: number | undefined
    readonly nextCheckAt?: number | undefined
    readonly sourceSession?: string
    readonly sourceTurnId?: string | undefined
    readonly notifiedAt?: number
    readonly notifiedCount?: number
    readonly createdAt?: number
    readonly updatedAt?: number
  }): CommitmentRow {
    const now = input.updatedAt ?? Date.now()
    const id = input.id ?? ulid(now)
    const createdAt = input.createdAt ?? now
    this.db.prepare(`
      INSERT INTO commitments(id, scope_id, text, status, due_at, next_check_at, source_session, source_turn_id, notified_at, notified_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope_id = excluded.scope_id,
        text = excluded.text,
        status = excluded.status,
        due_at = excluded.due_at,
        next_check_at = excluded.next_check_at,
        notified_at = MAX(commitments.notified_at, excluded.notified_at),
        notified_count = MAX(commitments.notified_count, excluded.notified_count),
        updated_at = excluded.updated_at
    `).run(
      id,
      input.scopeId,
      input.text,
      input.status ?? 'open',
      input.dueAt ?? null,
      input.nextCheckAt ?? null,
      input.sourceSession ?? '',
      input.sourceTurnId ?? null,
      input.notifiedAt ?? 0,
      input.notifiedCount ?? 0,
      createdAt,
      now,
    )
    this.revisionCounter += 1
    return this.getCommitment(id)!
  }

  getCommitment(id: string): CommitmentRow | undefined {
    const row = this.db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return {
      id: String(row['id']),
      scopeId: String(row['scope_id']),
      text: String(row['text']),
      status: (String(row['status'] ?? 'open') as CommitmentStatus),
      dueAt: typeof row['due_at'] === 'number' ? row['due_at'] : undefined,
      nextCheckAt: typeof row['next_check_at'] === 'number' ? row['next_check_at'] : undefined,
      sourceSession: String(row['source_session'] ?? ''),
      sourceTurnId: typeof row['source_turn_id'] === 'string' && row['source_turn_id'].length > 0 ? row['source_turn_id'] : undefined,
      notifiedAt: Number(row['notified_at'] ?? 0),
      notifiedCount: Number(row['notified_count'] ?? 0),
      createdAt: Number(row['created_at'] ?? 0),
      updatedAt: Number(row['updated_at'] ?? 0),
    }
  }

  listCommitments(options?: { readonly scopeIds?: readonly string[]; readonly statuses?: readonly CommitmentStatus[] }): CommitmentRow[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (options?.scopeIds !== undefined && options.scopeIds.length > 0) {
      clauses.push(`scope_id IN (${options.scopeIds.map(() => '?').join(',')})`)
      params.push(...options.scopeIds)
    }
    if (options?.statuses !== undefined && options.statuses.length > 0) {
      clauses.push(`status IN (${options.statuses.map(() => '?').join(',')})`)
      params.push(...options.statuses)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`
      SELECT * FROM commitments ${where}
      ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC, due_at ASC, updated_at DESC
    `).all(...params) as Record<string, unknown>[]
    return rows.map((row) => ({
      id: String(row['id']),
      scopeId: String(row['scope_id']),
      text: String(row['text']),
      status: (String(row['status'] ?? 'open') as CommitmentStatus),
      dueAt: typeof row['due_at'] === 'number' ? row['due_at'] : undefined,
      nextCheckAt: typeof row['next_check_at'] === 'number' ? row['next_check_at'] : undefined,
      sourceSession: String(row['source_session'] ?? ''),
      sourceTurnId: typeof row['source_turn_id'] === 'string' && row['source_turn_id'].length > 0 ? row['source_turn_id'] : undefined,
      notifiedAt: Number(row['notified_at'] ?? 0),
      notifiedCount: Number(row['notified_count'] ?? 0),
      createdAt: Number(row['created_at'] ?? 0),
      updatedAt: Number(row['updated_at'] ?? 0),
    }))
  }

  /* --------------------------------------------------- Feedback & Watermarks --- */

  recordFeedback(targetType: string, targetId: string, signal: FeedbackSignal, sessionId = '', detail = '', now = Date.now()): void {
    this.db.prepare(`
      INSERT INTO feedback(id, target_type, target_id, signal, session_id, detail, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(ulid(now), targetType, targetId, signal, sessionId, detail, now)
    if (signal === 'used') {
      if (targetType === 'fact') {
        this.db.prepare('UPDATE facts SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(now, targetId)
      } else if (targetType === 'rule') {
        this.db.prepare('UPDATE rules SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(now, targetId)
      }
    }
  }

  getWatermark(sessionId: string): WatermarkRow | undefined {
    const row = this.db.prepare('SELECT * FROM session_watermarks WHERE session_id = ?').get(sessionId) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return {
      sessionId: String(row['session_id']),
      lastIndexedSeq: Number(row['last_indexed_seq'] ?? 0),
      lastExtractedSeq: Number(row['last_extracted_seq'] ?? 0),
      lastActivityAt: Number(row['last_activity_at'] ?? 0),
      scopeId: String(row['scope_id'] ?? 'global'),
      updatedAt: Number(row['updated_at'] ?? 0),
    }
  }

  upsertWatermark(patch: {
    readonly sessionId: string
    readonly lastIndexedSeq?: number
    readonly lastExtractedSeq?: number
    readonly lastActivityAt?: number
    readonly scopeId?: string
    readonly updatedAt?: number
  }): void {
    const now = patch.updatedAt ?? Date.now()
    const existing = this.getWatermark(patch.sessionId)
    this.db.prepare(`
      INSERT INTO session_watermarks(session_id, last_indexed_seq, last_extracted_seq, last_activity_at, scope_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        last_indexed_seq = MAX(session_watermarks.last_indexed_seq, excluded.last_indexed_seq),
        last_extracted_seq = MAX(session_watermarks.last_extracted_seq, excluded.last_extracted_seq),
        last_activity_at = MAX(session_watermarks.last_activity_at, excluded.last_activity_at),
        scope_id = CASE WHEN excluded.scope_id != 'global' THEN excluded.scope_id ELSE session_watermarks.scope_id END,
        updated_at = excluded.updated_at
    `).run(
      patch.sessionId,
      patch.lastIndexedSeq ?? existing?.lastIndexedSeq ?? 0,
      patch.lastExtractedSeq ?? existing?.lastExtractedSeq ?? 0,
      patch.lastActivityAt ?? existing?.lastActivityAt ?? 0,
      patch.scopeId ?? existing?.scopeId ?? 'global',
      now,
    )
  }

  listBacklogWatermarks(options: { readonly minIdleMs: number; readonly maxAgeMs: number; readonly now?: number; readonly limit?: number }): WatermarkRow[] {
    const now = options.now ?? Date.now()
    const maxActivityAt = now - Math.max(0, options.minIdleMs)
    const minActivityAt = options.maxAgeMs > 0 ? now - options.maxAgeMs : 0
    const limit = Math.max(1, Math.trunc(options.limit ?? 32))
    const rows = this.db.prepare(`
      SELECT * FROM session_watermarks
      WHERE session_id LIKE 'session-%'
        AND last_indexed_seq > last_extracted_seq
        AND CAST(last_activity_at AS REAL) > 0
        AND CAST(last_activity_at AS REAL) <= ?
        AND (? <= 0 OR CAST(last_activity_at AS REAL) >= ?)
      ORDER BY CAST(last_activity_at AS REAL) DESC
      LIMIT ?
    `).all(maxActivityAt, minActivityAt, minActivityAt, limit) as Record<string, unknown>[]
    return rows.map((row) => ({
      sessionId: String(row['session_id']),
      lastIndexedSeq: Number(row['last_indexed_seq'] ?? 0),
      lastExtractedSeq: Number(row['last_extracted_seq'] ?? 0),
      lastActivityAt: Number(row['last_activity_at'] ?? 0),
      scopeId: String(row['scope_id'] ?? 'global'),
      updatedAt: Number(row['updated_at'] ?? 0),
    }))
  }

  getSyncCursor(hostFile: string): number {
    const row = this.db.prepare('SELECT last_offset FROM sync_cursors WHERE host_file = ?').get(hostFile) as { last_offset?: number } | undefined
    return Number(row?.last_offset ?? 0)
  }

  setSyncCursor(hostFile: string, lastOffset: number, now = Date.now()): void {
    this.db.prepare(`
      INSERT INTO sync_cursors(host_file, last_offset, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(host_file) DO UPDATE SET last_offset = excluded.last_offset, updated_at = excluded.updated_at
    `).run(hostFile, Math.max(0, Math.trunc(lastOffset)), now)
  }

  recordTombstone(targetType: 'fact' | 'rule', targetId: string, deletedAt = Date.now()): void {
    this.db.prepare(`
      INSERT INTO tombstones(target_type, target_id, deleted_at) VALUES (?, ?, ?)
      ON CONFLICT(target_type, target_id) DO UPDATE SET deleted_at = MAX(tombstones.deleted_at, excluded.deleted_at)
    `).run(targetType, targetId, deletedAt)
    this.revisionCounter += 1
  }

  getTombstone(targetType: 'fact' | 'rule', targetId: string): number | undefined {
    const row = this.db.prepare('SELECT deleted_at FROM tombstones WHERE target_type = ? AND target_id = ?').get(targetType, targetId) as { deleted_at?: number } | undefined
    return row?.deleted_at === undefined ? undefined : Number(row.deleted_at)
  }

  listWatermarks(): WatermarkRow[] {
    const rows = this.db.prepare('SELECT * FROM session_watermarks ORDER BY last_activity_at DESC').all() as Record<string, unknown>[]
    return rows.map((row) => ({
      sessionId: String(row['session_id']),
      lastIndexedSeq: Number(row['last_indexed_seq'] ?? 0),
      lastExtractedSeq: Number(row['last_extracted_seq'] ?? 0),
      lastActivityAt: Number(row['last_activity_at'] ?? 0),
      scopeId: String(row['scope_id'] ?? 'global'),
      updatedAt: Number(row['updated_at'] ?? 0),
    }))
  }

  hasAppliedOp(opId: string): boolean {
    return this.db.prepare('SELECT 1 FROM applied_ops WHERE op_id = ?').get(opId) !== undefined
  }

  markOpApplied(opId: string, ts: number, host: string): void {
    this.db.prepare('INSERT OR IGNORE INTO applied_ops(op_id, ts, host) VALUES (?, ?, ?)').run(opId, ts, host)
  }

  counts(): {
    readonly scopes: number
    readonly rules: number
    readonly activeFacts: number
    readonly historicalFacts: number
    readonly archivedFacts: number
    readonly entities: number
    readonly edges: number
    readonly turns: number
    readonly vectors: number
    readonly openCommitments: number
    readonly appliedOps: number
  } {
    const q = (sql: string): number => Number((this.db.prepare(sql).get() as { c?: number } | undefined)?.c ?? 0)
    return {
      scopes: q('SELECT COUNT(*) AS c FROM scopes'),
      rules: q('SELECT COUNT(*) AS c FROM rules WHERE active = 1'),
      activeFacts: q('SELECT COUNT(*) AS c FROM facts WHERE valid_to IS NULL AND archived = 0'),
      historicalFacts: q('SELECT COUNT(*) AS c FROM facts WHERE valid_to IS NOT NULL'),
      archivedFacts: q('SELECT COUNT(*) AS c FROM facts WHERE archived = 1'),
      entities: q('SELECT COUNT(*) AS c FROM entities'),
      edges: q('SELECT COUNT(*) AS c FROM edges WHERE valid_to IS NULL'),
      turns: q('SELECT COUNT(*) AS c FROM turns'),
      vectors: q('SELECT COUNT(*) AS c FROM vectors'),
      openCommitments: q("SELECT COUNT(*) AS c FROM commitments WHERE status IN ('open', 'waiting')"),
      appliedOps: q('SELECT COUNT(*) AS c FROM applied_ops'),
    }
  }
}
