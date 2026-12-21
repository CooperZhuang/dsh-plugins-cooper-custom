/**
 * Tests for zero-LLM L3 turn indexing, extraction parsing (including truncation salvage),
 * secret redaction, and entity-scoped bi-temporal ADD/SUPERSEDE/NOOP reconciliation.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryDb } from '../core/db.js'
import { MemoryEngine } from '../core/engine.js'
import { indexTurns, parseClosedCommitmentIds, parseExtractionResponse, reconcileCandidate } from '../core/ingest.js'
import { GLOBAL_SCOPE } from '../core/scope.js'
import { redactSecrets } from '../core/tokenize.js'

test('redactSecrets scrubs API keys, tokens, and Chinese passwords', () => {
  const input = 'key=sk-1234567890abcdefghijklmnop 路由器密码: SuperSecret99!'
  const scrubbed = redactSecrets(input)
  assert.equal(scrubbed.includes('sk-1234567890'), false)
  assert.equal(scrubbed.includes('SuperSecret99'), false)
})

test('indexTurns stores L3 turns cleanly and advances watermarks', () => {
  const db = new MemoryDb(':memory:')
  db.upsertScope(GLOBAL_SCOPE)
  const res = indexTurns(db, 'sess-1', 'global', [
    { seq: 1, role: 'user', text: '把 token=ghp_12345678901234567890 去掉' },
    { seq: 2, role: 'assistant', text: '已脱敏处理并记录脚本路径' },
  ])
  assert.equal(res.indexed, 2)
  assert.equal(res.maxSeq, 2)
  assert.equal(db.getWatermark('sess-1')?.lastIndexedSeq, 2)
  const turns = db.listSessionTurns('sess-1')
  assert.equal(turns[0]?.text.includes('ghp_123456'), false)
  db.close()
})

test('parseExtractionResponse handles truncated JSON arrays and resolves relative dates', () => {
  const baseDate = new Date(2026, 11, 18, 12, 0, 0)
  const truncated = `{"items":[
    {"layer":"fact","scope":"global","entity":"Server","kind":"fact","title":"GPU端口","body":"昨天改为 8899","sourceSeq":3},
    {"layer":"fact","scope":"project","entity":"Incomplete`
  const items = parseExtractionResponse(truncated, baseDate, 10)
  assert.equal(items.length, 1)
  assert.equal(items[0]?.title, 'GPU端口')
  assert.match(items[0]?.body ?? '', /昨天（2026-12-17）/u)
  assert.equal(items[0]?.sourceSeq, 3)
})

test('reconcileCandidate performs ADD, NOOP, and bi-temporal SUPERSEDE with sourceTurnId link', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-reconcile-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = new MemoryDb(dir)
  db.upsertScope(GLOBAL_SCOPE)
  const idx = indexTurns(db, 's1', 'global', [
    { seq: 10, role: 'user', text: '端口换成 9090 吧' },
    { seq: 11, role: 'user', text: '不对，改回 9091' },
  ])
  const turn10 = idx.turnIdBySeq.get(10)!
  const turn11 = idx.turnIdBySeq.get(11)!

  const first = await reconcileCandidate(db, dir, 'mac', 'global', {
    layer: 'fact',
    scope: 'global',
    entity: 'AdminPanel',
    kind: 'fact',
    title: 'AdminPanel 监听端口',
    body: '本地面板运行在 9090 端口。',
  }, 's1', turn10, undefined, 1000)
  assert.equal(first.action, 'added')
  assert.equal(db.getFact(first.id)?.sourceTurnId, turn10)

  const duplicate = await reconcileCandidate(db, dir, 'mac', 'global', {
    layer: 'fact',
    scope: 'global',
    entity: 'AdminPanel',
    kind: 'fact',
    title: 'AdminPanel 监听端口',
    body: '本地面板运行在 9090 端口。',
  }, 's1', turn10, undefined, 1500)
  assert.equal(duplicate.action, 'noop')

  const updated = await reconcileCandidate(db, dir, 'mac', 'global', {
    layer: 'fact',
    scope: 'global',
    entity: 'AdminPanel',
    kind: 'fact',
    title: 'AdminPanel 监听端口',
    body: '本地面板改回 9091 端口。',
  }, 's1', turn11, undefined, 2000)
  assert.equal(updated.action, 'superseded')
  assert.equal(updated.supersededId, first.id)
  assert.equal(db.getFact(first.id)?.validTo, 2000)
  assert.equal(db.getFact(first.id)?.supersededBy, updated.id)
  assert.equal(db.getFact(updated.id)?.sourceTurnId, turn11)
  assert.equal(db.listFacts({ includeHistory: false }).length, 1)
  db.close()
})

test('parseExtractionResponse & reconcileCandidate persist relations as graph edges and oplog entries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-edges-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = new MemoryDb(dir)
  db.upsertScope(GLOBAL_SCOPE)

  const parsed = parseExtractionResponse(JSON.stringify({
    items: [
      {
        layer: 'fact',
        scope: 'global',
        entity: 'MubeaInvoiceInsight',
        relations: [{ target: 'Mubea_Common', relation: 'depends_on' }],
        kind: 'fact',
        title: 'Invoice Insight depends on Mubea_Common',
        body: 'Runtime utilities come from Mubea_Common.',
      },
    ],
  }))
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]?.relations?.[0]?.target, 'Mubea_Common')

  const outcome = await reconcileCandidate(db, dir, 'mac', 'global', parsed[0]!, 's2', undefined, undefined, 3000)
  assert.equal(outcome.action, 'added')
  const edges = db.listAllEdges()
  assert.equal(edges.length, 1)
  assert.equal(edges[0]?.relation, 'depends_on')

  const db2 = new MemoryDb(':memory:')
  db2.upsertScope(GLOBAL_SCOPE)
  const { replayOplogs } = await import('../core/oplog.js')
  await replayOplogs(db2, dir)
  assert.equal(db2.listAllEdges().length, 1)
  db.close()
  db2.close()
})

test('parseClosedCommitmentIds & ingestExtractionReply automatically close completed open commitments', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-close-commit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const engine = new MemoryEngine({ memoriesDir: dir, host: 'mac' })
  const c = await engine.upsertCommitment({ scopeId: 'global', text: '把周报邮件发出去' })

  const reply = JSON.stringify({
    items: [],
    closeCommitments: [c.id],
  })
  assert.deepEqual(parseClosedCommitmentIds(reply), [c.id])
  const outcomes = await engine.ingestExtractionReply(reply, 'global', 'sess-close', new Map())
  assert.equal(outcomes.length, 1)
  assert.equal(engine.db.getCommitment(c.id)?.status, 'done')
  engine.close()
})
