/**
 * Tests for SQLite WAL schema, FTS5 indexing, bi-temporal supersession, and backup.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryDb } from '../core/db.js'
import { GLOBAL_SCOPE } from '../core/scope.js'

test('MemoryDb supports bi-temporal supersession and preserves history chain', () => {
  const db = new MemoryDb(':memory:')
  db.upsertScope(GLOBAL_SCOPE)
  const entity = db.ensureEntity({ scopeId: 'global', name: 'Mubea_Common', aliases: ['mubea-common'] })

  const v1 = db.upsertFact({
    scopeId: 'global',
    entityId: entity.id,
    title: 'Mubea_Common 默认 Python 版本',
    body: '基线版本为 Python 3.12。',
    validFrom: 1000,
    createdAt: 1000,
    updatedAt: 1000,
  })
  const v2 = db.upsertFact({
    scopeId: 'global',
    entityId: entity.id,
    title: 'Mubea_Common 默认 Python 版本',
    body: '基线版本升级为 Python 3.14。',
    validFrom: 2000,
    createdAt: 2000,
    updatedAt: 2000,
  })
  db.supersedeFact(v1.id, v2.id, 2000)

  const activeOnly = db.listFacts({ scopeIds: ['global'], includeHistory: false })
  assert.deepEqual(activeOnly.map((f) => f.id), [v2.id])

  const withHistory = db.listFacts({ scopeIds: ['global'], includeHistory: true })
  assert.equal(withHistory.length, 2)

  const chain = db.factHistoryChain(v2.id)
  assert.deepEqual(chain.map((f) => f.id), [v1.id, v2.id])
  assert.equal(chain[0]?.supersededBy, v2.id)
  assert.equal(chain[0]?.validTo, 2000)
  assert.equal(chain[1]?.validTo, undefined)
  db.close()
})

test('MemoryDb deleteFact cleans facts, facts_fts, and vectors atomically', () => {
  const db = new MemoryDb(':memory:')
  db.upsertScope(GLOBAL_SCOPE)
  const fact = db.upsertFact({ scopeId: 'global', title: '临时记录', body: '可以删除的条目' })
  const rowid = (db.db.prepare('SELECT rowid FROM facts WHERE id = ?').get(fact.id) as { rowid: number }).rowid
  assert.equal(db.db.prepare("SELECT COUNT(*) AS c FROM facts_fts WHERE facts_fts MATCH '临时'").get()?.['c'], 1)
  db.upsertVector('fact', fact.id, 'qwen3-embedding:0.6b', 'abc', new Float32Array([1, 0, 0]))
  assert.equal(db.deleteFact(fact.id), true)
  assert.equal(db.getFact(fact.id), undefined)
  assert.equal(db.listVectors('fact', 'qwen3-embedding:0.6b').length, 0)
  assert.equal(db.db.prepare('SELECT COUNT(*) AS c FROM facts_fts WHERE rowid = ?').get(rowid)?.['c'], 0)
  assert.equal(db.db.prepare("SELECT COUNT(*) AS c FROM facts_fts WHERE facts_fts MATCH '临时'").get()?.['c'], 0)
  db.close()
})

test('MemoryDb creates online snapshot via VACUUM INTO', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-db-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = new MemoryDb(dir)
  db.upsertScope(GLOBAL_SCOPE)
  db.upsertFact({ scopeId: 'global', title: 'Snapshot test', body: 'Online backup works' })
  const snap = join(dir, 'backups', 'snap.db')
  db.backupToFile(snap)
  assert.equal(existsSync(snap), true)
  const restored = new MemoryDb(snap)
  assert.equal(restored.listFacts().length, 1)
  restored.close()
  db.close()
})

test('MemoryDb migrates legacy FTS5 tables to contentless storage and drops duplicate turn index', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-fts-mig-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'memory.db')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE scopes (scope_id TEXT PRIMARY KEY, kind TEXT NOT NULL, canonical_origin TEXT NOT NULL DEFAULT '', display_name TEXT NOT NULL DEFAULT '', root_path TEXT NOT NULL DEFAULT '', legacy_slug TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
    CREATE TABLE entities (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, name TEXT NOT NULL, name_norm TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'concept', summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE facts (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, entity_id TEXT, kind TEXT NOT NULL DEFAULT 'fact', title TEXT NOT NULL, body TEXT NOT NULL, keys_json TEXT NOT NULL DEFAULT '[]', tags_json TEXT NOT NULL DEFAULT '[]', applies_to TEXT NOT NULL DEFAULT '', confidence REAL NOT NULL DEFAULT 0.85, source TEXT NOT NULL DEFAULT 'extract', source_session TEXT NOT NULL DEFAULT '', source_turn_id TEXT, valid_from INTEGER NOT NULL, valid_to INTEGER, superseded_by TEXT, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, permanent INTEGER NOT NULL DEFAULT 0, legacy_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL DEFAULT 0);
    CREATE VIRTUAL TABLE facts_fts USING fts5(fact_id UNINDEXED, title_tok, keys_tok, body_tok, tokenize='unicode61');
    CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, scope_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL, source_file TEXT NOT NULL DEFAULT '', UNIQUE(session_id, seq));
    CREATE INDEX idx_turns_session_seq ON turns(session_id, seq);
    CREATE VIRTUAL TABLE turns_fts USING fts5(turn_id UNINDEXED, text_tok, tokenize='unicode61');
    INSERT INTO scopes VALUES ('global', 'global', '', 'global', '', '', 1);
    INSERT INTO facts(id, scope_id, title, body, valid_from, created_at, updated_at) VALUES ('F1', 'global', 'alpha legacy', 'legacy body', 1, 1, 1);
    INSERT INTO facts_fts(fact_id, title_tok, keys_tok, body_tok) VALUES ('F1', 'alpha legacy', '', 'legacy body');
    INSERT INTO turns(id, session_id, seq, scope_id, role, text, ts) VALUES ('T1', 's1', 1, 'global', 'user', 'turn legacy check', 1);
    INSERT INTO turns_fts(turn_id, text_tok) VALUES ('T1', 'turn legacy check');
  `)
  raw.close()

  const migrated = new MemoryDb(dbPath)
  const factsSql = (migrated.db.prepare("SELECT sql FROM sqlite_master WHERE name='facts_fts'").get() as { sql: string }).sql
  const turnsSql = (migrated.db.prepare("SELECT sql FROM sqlite_master WHERE name='turns_fts'").get() as { sql: string }).sql
  assert.match(factsSql, /contentless_delete/u)
  assert.match(turnsSql, /contentless_delete/u)
  assert.equal(migrated.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_turns_session_seq'").get(), undefined)
  assert.equal(migrated.db.prepare("SELECT COUNT(*) AS c FROM facts_fts JOIN facts f ON f.rowid = facts_fts.rowid WHERE facts_fts MATCH 'alpha'").get()?.['c'], 1)
  assert.equal(migrated.db.prepare("SELECT COUNT(*) AS c FROM turns_fts JOIN turns t ON t.rowid = turns_fts.rowid WHERE turns_fts MATCH 'turn'").get()?.['c'], 1)
  migrated.checkpointWal()
  migrated.close()
})

test('MemoryDb with allowSchemaMigration=false leaves legacy FTS5 untouched for running older hosts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-nomig-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'memory.db')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE scopes (scope_id TEXT PRIMARY KEY, kind TEXT NOT NULL, canonical_origin TEXT NOT NULL DEFAULT '', display_name TEXT NOT NULL DEFAULT '', root_path TEXT NOT NULL DEFAULT '', legacy_slug TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
    CREATE TABLE facts (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, entity_id TEXT, kind TEXT NOT NULL DEFAULT 'fact', title TEXT NOT NULL, body TEXT NOT NULL, keys_json TEXT NOT NULL DEFAULT '[]', tags_json TEXT NOT NULL DEFAULT '[]', applies_to TEXT NOT NULL DEFAULT '', confidence REAL NOT NULL DEFAULT 0.85, source TEXT NOT NULL DEFAULT 'extract', source_session TEXT NOT NULL DEFAULT '', source_turn_id TEXT, valid_from INTEGER NOT NULL, valid_to INTEGER, superseded_by TEXT, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, permanent INTEGER NOT NULL DEFAULT 0, legacy_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL DEFAULT 0);
    CREATE VIRTUAL TABLE facts_fts USING fts5(fact_id UNINDEXED, title_tok, keys_tok, body_tok, tokenize='unicode61');
    CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, scope_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL, source_file TEXT NOT NULL DEFAULT '', UNIQUE(session_id, seq));
    CREATE VIRTUAL TABLE turns_fts USING fts5(turn_id UNINDEXED, text_tok, tokenize='unicode61');
  `)
  raw.close()

  const safeDb = new MemoryDb(dbPath, { allowSchemaMigration: false })
  const factsSql = (safeDb.db.prepare("SELECT sql FROM sqlite_master WHERE name='facts_fts'").get() as { sql: string }).sql
  assert.match(factsSql, /fact_id UNINDEXED/u)
  safeDb.close()
})

test('MemoryDb checkpointWal truncates WAL file and sets journal_size_limit', async (t) => {
  const { statSync } = await import('node:fs')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-wal-trunc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = new MemoryDb(dir)
  db.upsertScope(GLOBAL_SCOPE)

  const limitRow = db.db.prepare('PRAGMA journal_size_limit;').get() as { journal_size_limit?: number } | undefined
  assert.equal(Number(limitRow?.journal_size_limit ?? 0), 16_777_216)

  for (let i = 0; i < 40; i += 1) {
    db.upsertFact({ scopeId: 'global', title: `WAL item ${i}`, body: 'X'.repeat(512) })
  }
  const walPath = `${db.path}-wal`
  assert.ok(statSync(walPath).size > 0)

  db.checkpointWal()
  assert.equal(statSync(walPath).size, 0)
  db.close()
})
