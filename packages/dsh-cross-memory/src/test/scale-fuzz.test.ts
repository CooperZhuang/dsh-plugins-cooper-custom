/**
 * Multi-hundred-row SQLite/FTS5/oplog scale soak and adversarial input fuzz suite.
 * Catches bugs that only surface under realistic store sizes, shadow rowid churn,
 * malformed inputs, Windows paths, and non-trivial IDF distributions.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { MemoryDb } from '../core/db.js'
import { parseExtractionResponseDetailed } from '../core/ingest.js'
import { appendOp, replayOplogs } from '../core/oplog.js'
import { autoRecallForTurn } from '../core/retrieve.js'
import { GLOBAL_SCOPE } from '../core/scope.js'
import { buildFtsQuery, redactSecrets, stripPrivateAndMemoryTags, tokenize } from '../core/tokenize.js'
import { isQuietHours } from '../core/commitments.js'
import { normalizeGitUrl } from '../git-origin.js'
import { listDrafts, writeDraft } from '../skills.js'
import { parseTimeRange } from '../time.js'

test('scale soak: 600 facts, 1200 turns, 200 oplog ops, repeated FTS5 churn, fast cursor replay, noise gate', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v120-scale-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const db = new MemoryDb(dir)
  db.upsertScope(GLOBAL_SCOPE)

  const baseNow = Date.now()
  const factIds: string[] = []
  const turnIds: string[] = []

  db.transaction(() => {
    for (let i = 0; i < 600; i += 1) {
      const entity = i < 120 ? db.ensureEntity({ scopeId: 'global', name: `Service-${i}`, kind: 'service', now: baseNow }) : undefined
      const row = db.upsertFact({
        scopeId: 'global',
        entityId: entity?.id,
        kind: i % 2 === 0 ? 'knowledge' : 'fact',
        title: i === 42
          ? 'Mubea SAP ZFI_AIHD_ACT Unicode 接口规范'
          : `Component spec #${i} configuration and timeout policy`,
        body: i === 42
          ? '32位 VBScript 调用 SAP.Functions.Unicode 避免汉字乱码，完成后必须 COMMIT WORK。'
          : `Service ${i} uses port ${8000 + (i % 900)} with retry policy and standard logging output 代码 输出 问题.`,
        keys: i === 42 ? ['mubea', 'sap', 'zfi_aihd_act'] : [`comp_${i}`, 'policy'],
        tags: [`batch-${i % 10}`],
        createdAt: baseNow - (600 - i) * 60_000,
        updatedAt: baseNow - (600 - i) * 60_000,
      })
      factIds.push(row.id)
    }

    for (let j = 0; j < 1200; j += 1) {
      const row = db.upsertTurn({
        sessionId: `session-soak-${Math.floor(j / 6)}`,
        seq: (j % 6) + 1,
        scopeId: 'global',
        role: j % 2 === 0 ? 'user' : 'assistant',
        text: `排查历史构建与代码输出日志片段 #${j}，刚才那段代码的输出已经重新验证。`,
        ts: baseNow - (1200 - j) * 10_000,
      })
      turnIds.push(row.id)
    }
  })

  // Repeated FTS5 updates and deletes on existing rows (exercises contentless_delete=1 shadow rowids)
  for (let k = 0; k < 50; k += 1) {
    const f = db.getFact(factIds[k * 5]!)!
    db.upsertFact({ ...f, body: `${f.body} updated_iteration_${k}`, updatedAt: baseNow + k })
    db.deleteFact(factIds[k * 5 + 1]!)
    db.upsertTurn({
      id: turnIds[k * 10]!,
      sessionId: `session-soak-${Math.floor((k * 10) / 6)}`,
      seq: ((k * 10) % 6) + 1,
      scopeId: 'global',
      role: 'user',
      text: `Updated turn prose iteration ${k}`,
      ts: baseNow + k,
    })
  }
  assert.equal((db.db.prepare('PRAGMA quick_check').get() as { quick_check?: string }).quick_check, 'ok')

  // Write 200 oplog ops into a separate replica DB and benchmark incremental sync_cursors replay
  for (let m = 0; m < 200; m += 1) {
    await appendOp(dir, 'peer-host', 'fact.upsert', {
      id: `01JSOAK0000000000000000${String(m).padStart(3, '0')}`,
      scopeId: 'global',
      title: `Replicated fact ${m}`,
      body: `Peer body payload ${m}`,
    }, baseNow + m)
  }
  const pass1 = await replayOplogs(db, dir)
  assert.equal(pass1.opsApplied, 200)
  const t2Start = performance.now()
  const pass2 = await replayOplogs(db, dir)
  const t2Ms = performance.now() - t2Start
  assert.equal(pass2.opsApplied, 0)
  assert.equal(pass2.opsSkipped, 0)
  assert.equal(t2Ms < 100, true, `Expected cursor-cached replay <100ms, got ${t2Ms.toFixed(2)}ms`)

  // Noise queries vs real domain query on large corpus
  for (const noise of ['继续', '帮我看下刚才那段代码的输出对不对', '看看现在怎么样了', '好的按这个来']) {
    const r = await autoRecallForTurn(db, noise, ['global'], { ragRecall: true })
    assert.equal(r.recalledHits.length, 0, `Noise query "${noise}" leaked facts`)
    assert.equal(r.episodes.length, 0, `Noise query "${noise}" leaked episodes`)
  }
  const good = await autoRecallForTurn(db, 'Mubea SAP ZFI_AIHD_ACT 编码问题', ['global'], { ragRecall: true })
  assert.equal(good.recalledHits.some((h) => h.id === factIds[42]), true)

  db.close()
})

test('adversarial fuzzing: tokenizers, FTS compiler, parsers, redaction, and paths never throw on hostile input', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v120-fuzz-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const hostileInputs = [
    '',
    '   \t\r\n  ',
    '"\'*():^-~{}[]\\/\0`$|;&<>!@#$%^&+=',
    'NEAR(foo bar, 2) OR title_tok:secret NOT (a*)',
    'C:\\Users\\Cooper\\new\\test\\tab\\quote"dir',
    '<private>token=ghp_1234567890abcdef1234567890</private> normal',
    '<rules><recall><private>nested</private></recall></rules>',
    'A'.repeat(50_000),
    '2026-02-31 99月99日 0个月前 去年春天 今天',
  ]

  for (const sample of hostileInputs) {
    assert.equal(Array.isArray(tokenize(sample)), true)
    const fts = buildFtsQuery(sample)
    assert.equal(Array.isArray(fts.terms), true)
    assert.equal(typeof redactSecrets(sample), 'string')
    assert.equal(typeof stripPrivateAndMemoryTags(sample), 'string')
    const parsedTime = parseTimeRange(sample)
    assert.ok(parsedTime === undefined || Number.isFinite(parsedTime.start))
    const extracted = parseExtractionResponseDetailed(sample)
    assert.equal(typeof extracted.ok, 'boolean')
  }

  // Adversarial URLs & quiet-hour specs & Windows skill YAML roundtrips
  assert.equal(normalizeGitUrl('not a repo url'), undefined)
  assert.equal(normalizeGitUrl('https://user:secret@github.com/Cooper/Demo.git'), 'github.com/Cooper/Demo')
  assert.equal(isQuietHours('invalid-spec', new Date()), false)

  await writeDraft(dir, {
    name: 'fuzz-skill',
    description: 'Uses C:\\new\\path and "quotes" \nsecond line',
    steps: ['Check output'],
  })
  const drafts = await listDrafts(dir)
  assert.equal(drafts[0]?.description, 'Uses C:\\new\\path and "quotes" \nsecond line')
})
