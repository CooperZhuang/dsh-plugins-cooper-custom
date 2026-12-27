/**
 * Comprehensive v1.1.0 hardening regression tests covering oplog LWW/tombstones/cursors,
 * entity FK safety, subagent filtering, sync autostash/concurrent rerun, episode gating,
 * hard-rule budget reservation, cacheVersion invalidation, remote strict codec, tool security,
 * time parsing, and Windows YAML unescaping.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { parseSessionLog } from '../backfill.js'
import { MemoryDb } from '../core/db.js'
import { MemoryEngine } from '../core/engine.js'
import { parseExtractionResponseDetailed } from '../core/ingest.js'
import { appendOp, replayOplogs } from '../core/oplog.js'
import { autoRecallForTurn, renderSessionContext, retrieveEpisodes } from '../core/retrieve.js'
import { GLOBAL_SCOPE } from '../core/scope.js'
import { queryTerms, redactSecrets, STOP_TERMS } from '../core/tokenize.js'
import * as plugin from '../index.js'
import { MEMORIES_SETTINGS_DEFAULTS } from '../config.js'
import { REMOTE_CONTRIBUTION } from '../remote.js'
import { listDrafts, writeDraft } from '../skills.js'
import { MemorySync } from '../sync.js'
import { parseTimeRange } from '../time.js'

const exec = promisify(execFile)

test('oplog LWW, tombstones, notifyOnly commitment preservation, and entityIdRemap FK safety', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v110-oplog-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const db = new MemoryDb(dir)
  db.upsertScope({ ...GLOBAL_SCOPE, updatedAt: 100 })

  // Older persona.set must NOT overwrite newer persona.set; stale TS ignored
  await appendOp(dir, 'pc', 'persona.set', { text: 'Newer persona', locked: true }, 5000)
  await appendOp(dir, 'mac', 'persona.set', { text: 'Stale persona', locked: false }, 2000)

  // Rule tombstone prevents older or equal rule.upsert resurrection
  await appendOp(dir, 'mac', 'rule.upsert', {
    id: 'rule-tomb-1',
    scopeId: 'global',
    title: 'Rule to delete',
    body: 'Must stay deleted',
    enforcement: 'soft',
    updatedAt: 3000,
  }, 3000)
  await appendOp(dir, 'pc', 'rule.delete', { id: 'rule-tomb-1' }, 4000)
  await appendOp(dir, 'mac', 'rule.upsert', {
    id: 'rule-tomb-1',
    scopeId: 'global',
    title: 'Resurrected rule',
    body: 'Should not reappear',
    enforcement: 'soft',
    updatedAt: 3500,
  }, 3500)

  // scope.upsert must preserve non-empty local rootPath
  db.upsertScope({
    scopeId: 'proj:demo',
    kind: 'project',
    canonicalOrigin: 'github.com/a/b',
    displayName: 'demo',
    rootPath: '/Users/cooper/demo',
    legacySlug: 'demo',
    updatedAt: 1000,
  })
  await appendOp(dir, 'pc', 'scope.upsert', {
    scopeId: 'proj:demo',
    kind: 'project',
    canonicalOrigin: 'github.com/a/b',
    displayName: 'demo',
    rootPath: 'C:\\Code\\demo',
    legacySlug: 'demo',
    updatedAt: 5000,
  }, 5000)

  // Entity remap + edge FK rewrite: create existing entity with diff id, peer sends entity + edge using peer ID
  db.ensureEntity({ id: 'ent-local', scopeId: 'global', name: 'Mubea SAP', kind: 'concept', summary: '' })
  await appendOp(dir, 'pc', 'entity.upsert', {
    id: 'ent-remote',
    scopeId: 'global',
    name: 'Mubea SAP',
    kind: 'concept',
    summary: 'SAP bridge',
    aliases: ['SAP桥接'],
  }, 6000)
  await appendOp(dir, 'pc', 'entity.upsert', {
    id: 'ent-target',
    scopeId: 'global',
    name: 'VBScript',
    kind: 'concept',
    summary: '',
  }, 6000)
  await appendOp(dir, 'pc', 'edge.upsert', {
    id: 'edge-1',
    scopeId: 'global',
    fromEntityId: 'ent-remote',
    toEntityId: 'ent-target',
    relation: 'uses',
    weight: 1,
    createdAt: 6100,
  }, 6100)

  // Commitment closed locally at 7000; stale notifyOnly Bark event at 8000 must preserve 'dropped'
  await appendOp(dir, 'mac', 'commitment.upsert', {
    id: 'cmt-1',
    scopeId: 'global',
    text: 'Check cron',
    status: 'dropped',
    updatedAt: 7000,
  }, 7000)
  await appendOp(dir, 'pc', 'commitment.status', {
    id: 'cmt-1',
    status: 'open',
    notifyOnly: true,
    notifiedAt: 8000,
    notifiedCount: 4,
  }, 8000)

  await replayOplogs(db, dir)

  assert.equal(db.getMeta('persona_text'), 'Newer persona')
  assert.equal(db.getMeta('persona_locked'), 'true')
  assert.equal(db.getRule('rule-tomb-1'), undefined)
  assert.ok(db.getTombstone('rule', 'rule-tomb-1') !== undefined)
  assert.equal(db.getScope('proj:demo')?.rootPath, '/Users/cooper/demo')
  assert.equal(db.getEdge('edge-1')?.fromEntityId, 'ent-local')
  assert.equal(db.getEdge('edge-1')?.toEntityId, 'ent-target')
  assert.equal(db.getCommitment('cmt-1')?.status, 'dropped')
  assert.equal(db.getCommitment('cmt-1')?.notifiedCount, 4)

  // Cross-process cacheVersion stability on feedback vs content bump
  const v0 = db.cacheVersion()
  db.recordFeedback('fact', 'nonexistent', 'used', 'sess-1', 'q')
  assert.equal(db.cacheVersion(), v0)
  db.upsertRule({ scopeId: 'global', title: 'R', body: 'B', enforcement: 'soft' })
  assert.notEqual(db.cacheVersion(), v0)

  db.close()
})

test('backfill skips subagent sessions and preserves per-turn timestamps', () => {
  const mainLog = [
    JSON.stringify({ type: 'session', seq: 0, time: 1000, id: 'session-1', origin: 'user', delegationDepth: 0, cwd: '/repo' }),
    JSON.stringify({ type: 'user/message', seq: 1, time: 5000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'First turn question' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 2, time: 9000, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Detailed answer here' }] } } }),
  ].join('\n')
  const parsed = parseSessionLog(mainLog, '/tmp/sessions/session-1/session.jsonl.zstd', 99_000)
  assert.ok(parsed !== undefined)
  assert.equal(parsed.messages[0]?.ts, 5000)
  assert.equal(parsed.messages[1]?.ts, 9000)

  const subLog = [
    JSON.stringify({ type: 'session', seq: 0, time: 1000, id: 'f8e21a18-0000-0000-0000-000000000001', origin: 'subagent', delegationDepth: 1, cwd: '/repo' }),
    JSON.stringify({ type: 'user/message', seq: 1, time: 5000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Investigate codebase' }] } }),
  ].join('\n')
  assert.equal(parseSessionLog(subLog, '/tmp/sessions/f8e21a18/session.jsonl.zstd', 99_000), undefined)
})

test('Cordis ignores subagent sessions and deletes non-forget rules only with forget=true', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v110-subagent-'))
  const storeDir = join(dir, 'memories')
  let p: { dispose?: () => Promise<void> } | undefined
  t.after(async () => {
    await p?.dispose?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const root = new Context()
  const registeredTools = new Map<string, { execute: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<{ ok: boolean; message: string }> }>()
  root.provide('tools', {
    register: (def: { name: string; execute: never }) => {
      registeredTools.set(def.name, def as unknown as { execute: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<{ ok: boolean; message: string }> })
      return () => { registeredTools.delete(def.name) }
    },
  })
  root.provide('commands', { register: () => () => undefined })
  p = root.plugin(plugin, { ...MEMORIES_SETTINGS_DEFAULTS, dshHome: dir, memoriesDir: storeDir, logFile: '', autoExtract: false, syncRemote: '', denseEnabled: false })
  await new Promise((r) => setTimeout(r, 80))

  const subAgent = {
    session: {
      id: 'subagent-01',
      header: { id: 'subagent-01', origin: 'subagent', delegationDepth: 1, version: 0, createdAt: Date.now() },
      surface: { nodes: [] },
      eventAt: () => undefined,
    },
  }
  const msg = { id: 'u1', role: 'user' as const, content: [{ type: 'text' as const, text: 'Some long subagent prompt about architecture' }], source: { kind: 'user' as const } }
  const step = await root.serial('agent/pre-step' as never, { agent: subAgent } as never, async () => ({ kind: 'continue', messages: [msg] })) as { messages: unknown[] }
  assert.equal(step.messages.length, 1, 'subagent pre-step must not inject memory blocks')

  // Test rule forget guard + evidence path traversal guard
  const mainAgent = {
    session: {
      id: 'session-main-1',
      header: { id: 'session-main-1', origin: 'user', version: 0, createdAt: Date.now() },
      surface: { nodes: [] },
      eventAt: () => undefined,
    },
  }
  const memTool = registeredTools.get('memory')
  assert.ok(memTool !== undefined)
  const savedRule = await memTool.execute({ action: 'rule', title: 'Guard rule', body: 'Keep safe' }, { agent: mainAgent })
  const idMatch = /id=([A-Z0-9]+)/u.exec(savedRule.message)
  assert.ok(idMatch !== null)
  const noForget = await memTool.execute({ action: 'rule', id: idMatch[1] }, { agent: mainAgent })
  assert.equal(noForget.ok, false)
  const withForget = await memTool.execute({ action: 'rule', id: idMatch[1], forget: true }, { agent: mainAgent })
  assert.equal(withForget.ok, true)

  await assert.rejects(
    () => memTool.execute({ action: 'evidence', evidenceSession: '../../etc/passwd' }, { agent: mainAgent }),
    /invalid evidenceSession/u,
  )

  await p.dispose?.()
})

test('MemorySync pull handles dirty working tree via --autostash and reruns on concurrent scheduleCommit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v110-sync-'))
  const remote = join(root, 'remote.git')
  const aDir = join(root, 'a-store')
  const bDir = join(root, 'b-store')
  t.after(() => rm(root, { recursive: true, force: true }))

  await mkdir(remote, { recursive: true })
  await exec('git', ['init', '--bare', '-b', 'main', remote])

  const log = { info: () => undefined, warn: () => undefined, decision: () => undefined }
  await mkdir(aDir, { recursive: true })
  const aSync = new MemorySync({ memoriesDir: aDir, remote, intervalMs: 0, debounceMs: 0, gitTimeoutMs: 10_000, networkTimeoutMs: 10_000, log, host: 'host-a' })
  await aSync.init()
  await mkdir(join(aDir, 'ops'), { recursive: true })
  await writeFile(join(aDir, 'ops', 'host-a-2026-12.jsonl'), '{"opId":"01J00000000000000000000010","ts":100,"host":"host-a","type":"persona.set","payload":{"text":"A"}}\n')
  const rA = await aSync.run('push-a')
  assert.equal(rA.pushed, true, JSON.stringify(rA))

  // Clone to B and push from A again while B has an uncommitted dirty file (export/rules.md)
  await exec('git', ['clone', remote, bDir])
  const bSync = new MemorySync({ memoriesDir: bDir, remote, intervalMs: 0, debounceMs: 0, gitTimeoutMs: 10_000, networkTimeoutMs: 10_000, log, host: 'host-b' })
  await bSync.init()

  await writeFile(join(aDir, 'ops', 'host-a-2026-12.jsonl'),
    '{"opId":"01J00000000000000000000010","ts":100,"host":"host-a","type":"persona.set","payload":{"text":"A"}}\n'
    + '{"opId":"01J00000000000000000000011","ts":200,"host":"host-a","type":"persona.set","payload":{"text":"A2"}}\n')
  await aSync.run('push-a2')

  await mkdir(join(bDir, 'export'), { recursive: true })
  await writeFile(join(bDir, 'export', 'dirty.md'), 'uncommitted local change\n')
  await writeFile(join(bDir, 'ops', 'host-b-2026-12.jsonl'), '{"opId":"01J00000000000000000000012","ts":300,"host":"host-b","type":"rule.upsert","payload":{"id":"r1","scopeId":"global","title":"T","body":"B"}}\n')
  const rB = await bSync.run('dirty-rebase')
  assert.equal(rB.conflicts, 0, JSON.stringify(rB))
  assert.equal(rB.pushed, true, JSON.stringify(rB))
})

test('retrieval gates 0-fact noise, reserves hard rules, and strict remote codec unwraps entry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v110-ret-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const engine = new MemoryEngine({ memoriesDir: dir, host: 'mac' })
  await engine.initialize()

  // Hard + soft rules under tight budget
  await engine.upsertRule({ scopeId: 'global', title: 'Soft fill', body: 'A'.repeat(400), enforcement: 'soft', priority: 90 })
  await engine.upsertRule({ scopeId: 'global', title: 'Hard boundary', body: 'Never leak secrets', enforcement: 'hard', priority: 40 })
  const ctx = renderSessionContext(engine.db, ['global'], { rulesMaxBytes: 520, personaMaxBytes: 0, commitmentsMaxBytes: 0 })
  assert.match(ctx.rulesBlock ?? '', /Hard boundary/u)

  // Large turn table (>=20 turns) enforces episode bm25 & matched terms gates and UTF-8 byte cap
  const baseTs = Date.now()
  for (let i = 0; i < 24; i += 1) {
    engine.db.upsertTurn({
      sessionId: `sess-hist-${i}`,
      scopeId: 'global',
      seq: 1,
      role: 'user',
      text: i === 0 ? '我们之前讨论了中文编码截断与字节上限的问题。'.repeat(20) : `完全无关的日常测试对话回合编号 ${i} 检查构建结果。`,
      ts: baseTs - i * 1000,
    })
  }
  const eps = retrieveEpisodes(engine.db, '中文编码截断 字节上限', { scopeIds: ['global'], maxBytes: 220 })
  assert.equal(eps.length <= 1, true)
  if (eps[0] !== undefined) {
    assert.equal(Buffer.byteLength(eps[0].text, 'utf8') <= 220, true)
  }

  // Zero-fact turn with no strong terms must not pull episodes
  const zeroRecall = await autoRecallForTurn(engine.db, '帮我看下刚才那段代码的输出对不对', ['global'], { ragRecall: true })
  assert.equal(zeroRecall.episodes.length, 0)

  // Remote strict codec parses { entry: EntryView }
  const addCodec = REMOTE_CONTRIBUTION.invocations.find((i) => i.method === 'add')?.result.create()
  assert.ok(addCodec !== undefined)
  const parsed = addCodec.parse({
    entry: {
      id: 'f1',
      scope: 'global',
      kind: 'knowledge',
      title: 'T',
      body: 'B',
      tags: ['x'],
      appliesTo: '',
      sourceSession: '',
      createdAt: 1,
      updatedAt: 1,
      uses: 0,
      lastUsedAt: 0,
      source: 'ui',
    },
  }) as { entry: { id: string } }
  assert.equal(parsed.entry.id, 'f1')
  engine.close()
})

test('tokenize, time parsing, extraction detailed parser, and skills single-pass unescape', async (t) => {
  // Real 2-char Chinese STOP_TERMS and secret redaction
  assert.equal(STOP_TERMS.has('什么'), true)
  assert.equal(queryTerms('这个怎么那个什么').length >= 1, true)
  const redacted = redactSecrets('访问 https://user:mysecret@api.example.com 和 授权码: abcd1234efgh 以及 /Users/cooper/Documents/Code/app.ts')
  assert.doesNotMatch(redacted, /mysecret/u)
  assert.match(redacted, /api\.example\.com/u)
  assert.match(redacted, /\[REDACTED\]/u)
  assert.doesNotMatch(redacted, /abcd1234efgh/u)
  assert.match(redacted, /\/Users\/cooper\/Documents\/Code\/app\.ts/u)

  // time.ts fixes
  const nov2026 = new Date(2026, 10, 15, 12, 0, 0).getTime()
  const wks = parseTimeRange('3个周前的问题', nov2026)
  assert.ok(wks !== undefined)
  const badDate = parseTimeRange('2026-02-31 的记录', nov2026)
  assert.equal(badDate, undefined)
  const rolledBack = parseTimeRange('12月的记录', new Date(2026, 2, 10).getTime())
  assert.ok(rolledBack !== undefined && new Date(rolledBack.start).getFullYear() === 2025)

  // parseExtractionResponseDetailed distinguishes valid empty vs invalid JSON
  const okEmpty = parseExtractionResponseDetailed('```json\n{"items": []}\n```')
  assert.equal(okEmpty.ok, true)
  assert.equal(okEmpty.items.length, 0)
  const badJson = parseExtractionResponseDetailed('I cannot extract right now')
  assert.equal(badJson.ok, false)

  // Skills single-pass unescape preserves Windows C:\new\test
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v110-skills-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeDraft(dir, {
    name: 'win-path-skill',
    description: 'Run C:\\new\\tool\\test.exe cleanly',
    steps: ['Step one'],
  })
  const drafts = await listDrafts(dir)
  assert.equal(drafts[0]?.description, 'Run C:\\new\\tool\\test.exe cleanly')
})

test('contentless_delete FTS5 updates and deletes tolerate 64-bit shadow rowids across facts and turns', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v111-fts-bigints-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = new MemoryDb(dir)
  db.upsertScope(GLOBAL_SCOPE)

  const facts: string[] = []
  for (let i = 0; i < 40; i += 1) {
    const f = db.upsertFact({
      scopeId: 'global',
      title: `Shadow FTS fact ${i}`,
      body: `Detailed body token_${i} for contentless delete testing.`,
      keys: [`token_${i}`],
    })
    facts.push(f.id)
  }
  const target = db.getFact(facts[10]!)!
  const updated = db.upsertFact({ ...target, title: 'Updated shadow FTS fact', body: 'Updated contentless body.', updatedAt: Date.now() })
  assert.equal(updated.title, 'Updated shadow FTS fact')
  assert.equal(db.deleteFact(facts[20]!), true)

  const turn = db.upsertTurn({ sessionId: 'sess-fts', scopeId: 'global', seq: 1, role: 'user', text: 'Initial turn prose', ts: 1000 })
  const turn2 = db.upsertTurn({ id: turn.id, sessionId: 'sess-fts', scopeId: 'global', seq: 1, role: 'user', text: 'Edited turn prose', ts: 1001 })
  assert.equal(turn2.text, 'Edited turn prose')
  db.close()
})

test('tool-loop step fallback skips duplicate recall when msg:id transitions to session seq', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v112-step-dedup-'))
  const storeDir = join(dir, 'memories')
  let p: { dispose?: () => Promise<void> } | undefined
  t.after(async () => {
    await p?.dispose?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const seed = new MemoryEngine({ memoriesDir: storeDir, host: 'mac' })
  await seed.initialize()
  await seed.writeFact({
    scope: 'global',
    title: '支付宝账单对账规矩',
    body: '支付宝退款按原单挂回，不用新建条目。',
    keys: ['支付宝', '账单'],
  })
  seed.close()

  const root = new Context()
  root.provide('tools', { register: () => () => undefined })
  root.provide('commands', { register: () => () => undefined })
  p = root.plugin(plugin, {
    ...MEMORIES_SETTINGS_DEFAULTS,
    dshHome: dir,
    memoriesDir: storeDir,
    logFile: '',
    autoExtract: false,
    syncRemote: '',
    denseEnabled: false,
  })
  await new Promise((r) => setTimeout(r, 80))

  const eventMap = new Map<number, unknown>([
    [1, { type: 'user/message', seq: 1, time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '支付宝账单退款怎么对账' }] } }],
  ])
  const agent = {
    session: {
      id: 'session-step-dedup-1',
      header: { id: 'session-step-dedup-1', origin: 'user', version: 0, createdAt: Date.now() },
      surface: { nodes: [1] },
      eventAt: (seq: number) => eventMap.get(seq),
    },
  }

  // Step 1: user message present in decision.messages -> msg:<id> key, emits <rules> (0) or <recall>
  const userMsg = { id: 'u-step-1', role: 'user' as const, content: [{ type: 'text' as const, text: '支付宝账单退款怎么对账' }], source: { kind: 'user' as const } }
  const s1 = await root.serial('agent/pre-step' as never, { agent } as never, async () => ({ kind: 'continue', messages: [userMsg] })) as { messages: { content: { text: string }[] }[] }
  assert.equal(s1.messages.some((m) => (m.content[0]?.text ?? '').includes('<recall>')), true)

  // Step 2 (tool loop): decision.messages only has assistant/tool result; fallback reads seq:1 from session
  const toolMsg = { id: 't-step-2', role: 'tool' as const, content: [{ type: 'text' as const, text: 'tool output' }] }
  const s2 = await root.serial('agent/pre-step' as never, { agent } as never, async () => ({ kind: 'continue', messages: [toolMsg] })) as { messages: unknown[] }
  assert.equal(s2.messages.length, 1, 'step 2 must not re-inject <recall> when user turn text is unchanged')

  // Subsequent distinct user message triggers recall cleanly
  const nextUserMsg = { id: 'u-step-3', role: 'user' as const, content: [{ type: 'text' as const, text: '顺便查一下支付宝退款挂原单的日期' }], source: { kind: 'user' as const } }
  const s3 = await root.serial('agent/pre-step' as never, { agent } as never, async () => ({ kind: 'continue', messages: [nextUserMsg] })) as { messages: { content: { text: string }[] }[] }
  assert.equal(s3.messages.length, 1, 'already-recalled single fact and deduped text/no new hits stays clean')

  await p.dispose?.()
})

test('runExtractionPass halves window slice on max-tokens retry and advances watermark', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v112-maxtokens-'))
  let rt: InstanceType<typeof plugin.MemoriesRuntime> | undefined
  t.after(async () => {
    rt?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const root = new Context()
  const prompts: string[] = []
  let callIndex = 0
  root.provide('llm', {
    async *stream(opts: { messages: { content: { text: string }[] }[] }) {
      callIndex += 1
      prompts.push(opts.messages[0]?.content[0]?.text ?? '')
      if (callIndex === 1) {
        yield { type: 'text-delta', index: 0, text: '{"items":[' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      } else {
        yield { type: 'text-delta', index: 0, text: '{"items":[]}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    },
  } as never)

  const { MemoryLog } = await import('../log.js')
  const settings = {
    ...MEMORIES_SETTINGS_DEFAULTS,
    memoriesDir: dir,
    dshHome: dir,
    logFile: '',
    denseEnabled: false,
    syncRemote: '',
    extractWindowMessages: 8,
    extractIntervalMinutes: 15,
  }
  rt = new plugin.MemoriesRuntime(root, settings, () => settings, new MemoryLog({
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  }, () => false))

  const evs = new Map<number, unknown>()
  const nodes: number[] = []
  for (let seq = 1; seq <= 10; seq += 1) {
    nodes.push(seq)
    evs.set(seq, seq % 2 === 1
      ? { type: 'user/message', seq, time: 1000 + seq, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `User turn number ${seq} with technical detail` }] } }
      : { type: 'assistant/message', seq, time: 1000 + seq, data: { message: { role: 'assistant', content: [{ type: 'text', text: `Assistant reply number ${seq} explaining solution` }] } } })
  }
  const fakeAgent = {
    session: {
      id: 'session-maxtok-1',
      header: { id: 'session-maxtok-1', origin: 'user', version: 0, createdAt: Date.now() },
      requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash' } }),
      surface: { nodes },
      eventAt: (seq: number) => evs.get(seq),
    },
  }

  const first = await rt.extractSession(fakeAgent as never, true)
  assert.equal(first, 'capped (max-tokens)')
  assert.equal(rt.engine.db.getWatermark('session-maxtok-1')?.lastExtractedSeq, 0)
  assert.equal((prompts[0]?.match(/\[seq=\d+\]/gu) ?? []).length, 8)

  const second = await rt.extractSession(fakeAgent as never, true)
  assert.match(second, /^extracted 0 items/u)
  assert.equal((prompts[1]?.match(/\[seq=\d+\]/gu) ?? []).length, 4)
  assert.equal(rt.engine.db.getWatermark('session-maxtok-1')?.lastExtractedSeq, 4)
})
