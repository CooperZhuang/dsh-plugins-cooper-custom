/**
 * Tests for SQLite WAL schema, FTS5 indexing, bi-temporal supersession, and backup.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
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
  db.upsertVector('fact', fact.id, 'qwen3-embedding:0.6b', 'abc', new Float32Array([1, 0, 0]))
  assert.equal(db.deleteFact(fact.id), true)
  assert.equal(db.getFact(fact.id), undefined)
  assert.equal(db.listVectors('fact', 'qwen3-embedding:0.6b').length, 0)
  assert.equal(db.db.prepare('SELECT COUNT(*) AS c FROM facts_fts WHERE fact_id = ?').get(fact.id)?.['c'], 0)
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
