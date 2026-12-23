/**
 * Tests for 3-way Hybrid RRF retrieval, temporal timeline mode, L3 episodic retrieval,
 * prompt-cache-stable push context, restrained short-turn auto-recall, and exact-fit packing.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { MemoryDb } from '../core/db.js'
import { embedTexts, resetDenseCooldown } from '../core/embeddings.js'
import { GLOBAL_SCOPE } from '../core/scope.js'
import { autoRecallForTurn, isSubstantiveTurn, isTemporalQuery, renderSessionContext, retrieveEpisodes, retrieveFacts } from '../core/retrieve.js'

test('isTemporalQuery & isSubstantiveTurn enforce clean boundaries', () => {
  assert.equal(isTemporalQuery('以前 Python 默认版本是多少'), true)
  assert.equal(isTemporalQuery('Mubea_Common git repository url'), false)

  assert.equal(isSubstantiveTurn('好'), false)
  assert.equal(isSubstantiveTurn('继续吧'), false)
  assert.equal(isSubstantiveTurn('附件'), false)
  assert.equal(isSubstantiveTurn('ok'), false)
  assert.equal(isSubstantiveTurn('小米11服务在哪个端口'), true)
  assert.equal(isSubstantiveTurn('Check docker compose port'), true)
})

test('retrieveFacts combines FTS5 BM25, entity alias lookup, dense cosine RRF, and temporal history mode', async () => {
  const db = new MemoryDb(':memory:')
  db.upsertScope(GLOBAL_SCOPE)

  const ent = db.ensureEntity({ scopeId: 'global', name: 'Mi11', aliases: ['小米11', '常驻节点'] })
  const oldFact = db.upsertFact({
    scopeId: 'global',
    entityId: ent.id,
    title: '小米11 ssh 端口',
    body: '早期使用 2222 端口直连。',
    keys: ['小米11', 'ssh'],
    validFrom: 1000,
    createdAt: 1000,
    updatedAt: 1000,
  })
  const curFact = db.upsertFact({
    scopeId: 'global',
    entityId: ent.id,
    title: '小米11 ssh 端口与面板',
    body: 'Tailscale 内网直连 8022，管理面板在 9090 端口。',
    keys: ['小米11', 'ssh', 'tailscale'],
    validFrom: 2000,
    createdAt: 2000,
    updatedAt: 2000,
  })
  db.supersedeFact(oldFact.id, curFact.id, 2000)

  // Semantic-only fact with zero lexical overlap to "邮件写作风格" vs "附件"
  const styleFact = db.upsertFact({
    scopeId: 'global',
    title: '阿里云企业邮箱引用回复习惯',
    body: '回复客户报价单时正文不超过三段。',
    validFrom: 3000,
  })
  db.upsertVector('fact', styleFact.id, 'test-emb', 'h1', new Float32Array([1, 0, 0]))
  db.upsertVector('fact', curFact.id, 'test-emb', 'h2', new Float32Array([0, 1, 0]))

  // Default query only sees active facts
  const activeHits = await retrieveFacts(db, '小米11 ssh 端口是多少', { scopeIds: ['global'] })
  assert.deepEqual(activeHits.map((h) => h.fact.id), [curFact.id])
  assert.equal(activeHits[0]?.entityMatch, true)

  // Temporal query automatically unlocks superseded history
  const histHits = await retrieveFacts(db, '小米11 以前 ssh 端口是多少', { scopeIds: ['global'] })
  assert.equal(histHits.some((h) => h.fact.id === oldFact.id), true)

  // Dense rescue on zero lexical overlap
  const denseHits = await retrieveFacts(db, '写商务信需要注意什么', {
    scopeIds: ['global'],
    dense: { enabled: true, url: 'http://127.0.0.1:1', model: 'test-emb' },
    precomputedQueryVec: new Float32Array([1, 0, 0]),
  })
  assert.equal(denseHits[0]?.fact.id, styleFact.id)
  assert.ok(denseHits[0]!.cosine > 0.99)
  db.close()
})

test('renderSessionContext keeps <rules> prefix-cache-stable (zero mutable counters)', () => {
  const db = new MemoryDb(':memory:')
  db.upsertScope(GLOBAL_SCOPE)
  db.setMeta('persona_text', '- 汇报结论先行，无 emoji。')
  const rule = db.upsertRule({ scopeId: 'global', title: '端口分配', body: '起服务先查 berth-ports', enforcement: 'hard', priority: 90 })
  db.upsertCommitment({ scopeId: 'global', text: '周一前交 Mubea 周报草稿', status: 'open' })

  const snap1 = renderSessionContext(db, ['global'])
  // Mutate uses counter & lastUsedAt — rendered <rules> MUST stay byte-for-byte identical
  db.recordFeedback('rule', rule.id, 'used', 's1')
  const snap2 = renderSessionContext(db, ['global'])

  assert.equal(snap1.rulesBlock, snap2.rulesBlock)
  assert.match(snap1.rulesBlock ?? '', /端口分配/u)
  assert.match(snap1.commitmentsBlock ?? '', /Mubea 周报草稿/u)
  db.close()
})

test('autoRecallForTurn packs exact-fit candidates without slicing and returns L3 episodes', async () => {
  const db = new MemoryDb(':memory:')
  db.upsertScope(GLOBAL_SCOPE)
  db.upsertFact({
    scopeId: 'global',
    title: 'DocIDP 识别接口超时参数',
    body: '同步接口 timeout 需设 60s。',
    keys: ['docidp', '超时'],
  })
  db.upsertFact({
    scopeId: 'global',
    title: 'DocIDP 超大文档说明',
    body: 'A'.repeat(1800),
    keys: ['docidp', '超时'],
  })
  db.upsertTurn({ sessionId: 'sess-old', seq: 1, scopeId: 'global', role: 'user', text: 'DocIDP 为什么一直 504 超时？', ts: 1000 })
  db.upsertTurn({ sessionId: 'sess-old', seq: 2, scopeId: 'global', role: 'assistant', text: '默认 gateway 超时 30s，需改成 60s。', ts: 1001 })

  // A bare acknowledgement is skipped
  const ack = await autoRecallForTurn(db, '收到', ['global'])
  assert.equal(ack.text, undefined)

  // Budget of 500 bytes skips the 1800B entry instead of slicing mid-sentence!
  const res = await autoRecallForTurn(db, '查一下 DocIDP 超时参数', ['global'], {
    maxBytes: 500,
    ragRecall: true,
    excludeSessionId: 'sess-live',
  })
  assert.ok(res.text !== undefined)
  assert.equal(res.recalledFactIds.length, 1)
  assert.equal(res.text.includes('AAA'), false)
  assert.ok(res.episodes.length >= 1)
  assert.match(res.text, /30s.*60s/u)

  const ep = retrieveEpisodes(db, 'DocIDP 超时', { scopeIds: ['global'] })
  assert.equal(ep.length, 1)
  db.close()
})

test('autoRecallForTurn deduplicates episodes and never emits empty <recall> when episodes exceed budget', async () => {
  const db = new MemoryDb(':memory:')
  db.upsertScope(GLOBAL_SCOPE)
  db.upsertTurn({ sessionId: 'sess-ep-1', seq: 1, scopeId: 'global', role: 'user', text: 'Cloudflare Worker 限制是多少', ts: 1000 })
  db.upsertTurn({ sessionId: 'sess-ep-1', seq: 2, scopeId: 'global', role: 'assistant', text: 'Free plan CPU limit is 10ms per request.', ts: 1001 })

  const seenEp = new Set<string>()
  const first = await autoRecallForTurn(db, 'Cloudflare Worker CPU limit', ['global'], {
    alreadyRecalledEpisodeKeys: seenEp,
    ragRecall: true,
    ragBytes: 2000,
    excludeSessionId: 'sess-live',
  })
  assert.ok(first.text !== undefined)
  assert.equal(first.episodes.length, 1)
  for (const ep of first.episodes) seenEp.add(`${ep.sessionId}:${Math.floor(ep.anchorSeq / 6)}`)

  // Calling again with same seen episode key skips it cleanly
  const second = await autoRecallForTurn(db, 'Cloudflare Worker CPU limit', ['global'], {
    alreadyRecalledEpisodeKeys: seenEp,
    ragRecall: true,
    ragBytes: 2000,
    excludeSessionId: 'sess-live',
  })
  assert.equal(second.text, undefined)
  assert.equal(second.episodes.length, 0)

  // Tiny ragBytes that cannot fit the excerpt must return undefined instead of empty `<recall>\n</recall>`
  const tooSmall = await autoRecallForTurn(db, 'Cloudflare Worker CPU limit', ['global'], {
    ragRecall: true,
    ragBytes: 10,
    excludeSessionId: 'sess-live',
  })
  assert.equal(tooSmall.text, undefined)
  assert.equal(tooSmall.episodes.length, 0)
  db.close()
})

test('embedTexts circuit-breaker cooldown skips repeated fetches after failure', async () => {
  resetDenseCooldown()
  const origFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    throw new Error('ECONNREFUSED')
  }) as unknown as typeof fetch

  try {
    const first = await embedTexts(['hello'], { url: 'http://127.0.0.1:19999', model: 'm', retries: 0 })
    assert.deepEqual(first, [])
    assert.equal(calls, 1)

    const second = await embedTexts(['world'], { url: 'http://127.0.0.1:19999', model: 'm', retries: 0 })
    assert.deepEqual(second, [])
    assert.equal(calls, 1)

    resetDenseCooldown()
    await embedTexts(['again'], { url: 'http://127.0.0.1:19999', model: 'm', retries: 0 })
    assert.equal(calls, 2)
  } finally {
    resetDenseCooldown()
    globalThis.fetch = origFetch
  }
})

test('autoRecallForTurn gates generic lexical noise when dense vectors are active', async () => {
  const db = new MemoryDb(':memory:')
  db.upsertScope(GLOBAL_SCOPE)
  db.upsertScope({ scopeId: 'proj:p1', kind: 'project', canonicalOrigin: 'https://example.com/p1', displayName: 'p1', rootPath: '/tmp/p1', legacySlug: 'p1', updatedAt: 1 })

  const noise = db.upsertFact({
    scopeId: 'global',
    title: 'modern-web-guidance 情况',
    body: '只在三种情况下换，其余的尽可能覆盖。',
    keys: ['modern-web-guidance', '情况'],
  })
  const goodGlobal = db.upsertFact({
    scopeId: 'global',
    title: '邮件草稿风格规范',
    body: '生成回复邮件草稿放在邮箱草稿箱。',
    keys: ['邮件', '草稿', '回复'],
  })
  const goodProject = db.upsertFact({
    scopeId: 'proj:p1',
    title: 'Mubea 规格型号对账规则',
    body: '规格型号与 PO 行按三候选匹配。',
    keys: ['规格型号', '对账'],
  })

  // Vectors: noise is orthogonal (cosine=0), goodGlobal & goodProject align with query vector [1,0]
  db.upsertVector('fact', noise.id, 'test-emb', 'hn', new Float32Array([0, 1]))
  db.upsertVector('fact', goodGlobal.id, 'test-emb', 'hg', new Float32Array([0.85, 0.52]))
  db.upsertVector('fact', goodProject.id, 'test-emb', 'hp', new Float32Array([0.92, 0.39]))

  // Dense active: noise with cosine=0 and moderate lexical match is suppressed, while high-cosine hits pass
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify({ embeddings: [[1, 0]] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })) as unknown as typeof fetch

  try {
    const filtered = await autoRecallForTurn(db, '其余的尽可能真，覆盖各种情况', ['proj:p1', 'global'], {
      dense: { enabled: true, url: 'http://127.0.0.1:19998', model: 'test-emb' },
    })
    assert.equal(filtered.recalledFactIds.includes(noise.id), false)
    assert.equal(filtered.recalledFactIds.includes(goodProject.id), true)
    assert.equal(filtered.recalledFactIds.includes(goodGlobal.id), true)
  } finally {
    resetDenseCooldown()
    globalThis.fetch = origFetch
  }

  // Dense disabled: lexical-only fallback still works
  const offline = await autoRecallForTurn(db, 'modern-web-guidance 情况', ['proj:p1', 'global'], {
    dense: { enabled: false, url: 'http://127.0.0.1:1', model: 'test-emb' },
  })
  assert.equal(offline.recalledFactIds.includes(noise.id), true)
  db.close()
})
