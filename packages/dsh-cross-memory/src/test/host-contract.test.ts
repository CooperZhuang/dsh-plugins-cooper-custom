/**
 * Host contract & governance regression tests:
 * 1. Multi-step DSH tool loop deduplication (Step 1 decision.messages -> Step 2/3 session seq fallback -> Turn 2)
 * 2. All 4 lifecycle hooks ignoring subagent/side/consolidator sessions
 * 3. `<private>` & echoed plugin block hygiene across turns, backfill, extraction prompt, engine, and tool
 * 4. Progressive disclosure (`autoRecall` overflow index footer, `compact: true` in tool & MCP)
 * 5. Persisted `durability: 'snapshot'`, Weibull recency decay, and `archiveStaleSnapshots`
 * 6. `runMemoryHealthCheck` catching all dirty DB & log invariants cleanly
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { parseSessionLog } from '../backfill.js'
import { MEMORIES_SETTINGS_DEFAULTS } from '../config.js'
import { MemoryDb } from '../core/db.js'
import { MemoryEngine } from '../core/engine.js'
import { formatHealthReport, runMemoryHealthCheck } from '../core/health.js'
import { buildExtractionPrompt, indexTurns } from '../core/ingest.js'
import { replayOplogs } from '../core/oplog.js'
import { autoRecallForTurn, retrieveFacts } from '../core/retrieve.js'
import { GLOBAL_SCOPE } from '../core/scope.js'
import { stripPrivateAndMemoryTags } from '../core/tokenize.js'
import * as plugin from '../index.js'
import { handleMcpRequest } from '../mcp.js'

test('host contract: full Step 1 -> Step 2/3 tool loop -> Turn 2 recall lifecycle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v120-loop-'))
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
    title: 'Mubea SAP COM Bridge',
    body: 'Always prefer SAP.Functions.Unicode on 32-bit VBS.',
    keys: ['mubea', 'sap', 'unicode'],
  })
  await seed.writeFact({
    scope: 'global',
    title: 'Insavlo Invoice OCR',
    body: 'Invoice extraction uploads directly via multipart form.',
    keys: ['insavlo', 'invoice', 'ocr'],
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

  const events = new Map<number, unknown>()
  const nodes: number[] = []
  const agent = {
    session: {
      id: 'session-contract-1',
      header: { id: 'session-contract-1', origin: 'user', version: 0, createdAt: Date.now() },
      surface: { nodes },
      eventAt: (seq: number) => events.get(seq),
    },
  }

  // Turn 1 Step 1: pre-commit decision.messages carries user query
  const u1 = { id: 'msg-u1', role: 'user' as const, content: [{ type: 'text' as const, text: 'Check Mubea SAP Unicode bridge settings' }], source: { kind: 'user' as const } }
  const s1 = await root.serial('agent/pre-step' as never, { agent } as never, async () => ({ kind: 'continue', messages: [u1] })) as { messages: { content: { text: string }[] }[] }
  assert.equal(s1.messages.some((m) => (m.content[0]?.text ?? '').includes('SAP.Functions.Unicode')), true)

  // Commit u1 + assistant tool-call into session, Step 2 passes ONLY assistant/tool messages in decision.messages
  nodes.push(1, 2)
  events.set(1, { type: 'user/message', seq: 1, time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check Mubea SAP Unicode bridge settings' }] } })
  events.set(2, { type: 'assistant/message', seq: 2, time: Date.now(), data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Running command...' }] } } })

  const toolMsg1 = { id: 'msg-t1', role: 'assistant' as const, content: [{ type: 'text' as const, text: 'tool result 1' }] }
  const s2 = await root.serial('agent/pre-step' as never, { agent } as never, async () => ({ kind: 'continue', messages: [toolMsg1] })) as { messages: unknown[] }
  assert.equal(s2.messages.length, 1, 'Step 2 fallback to session seq=1 must not emit duplicate recall')

  // Step 3 another tool result in same turn
  const toolMsg2 = { id: 'msg-t2', role: 'assistant' as const, content: [{ type: 'text' as const, text: 'tool result 2' }] }
  const s3 = await root.serial('agent/pre-step' as never, { agent } as never, async () => ({ kind: 'continue', messages: [toolMsg2] })) as { messages: unknown[] }
  assert.equal(s3.messages.length, 1, 'Step 3 must still suppress duplicate recall for same turn')

  // Turn 2: genuinely new user message triggers recall of Insavlo fact
  const u2 = { id: 'msg-u2', role: 'user' as const, content: [{ type: 'text' as const, text: 'Now check Insavlo invoice upload endpoint' }], source: { kind: 'user' as const } }
  const t2 = await root.serial('agent/pre-step' as never, { agent } as never, async () => ({ kind: 'continue', messages: [u2] })) as { messages: { content: { text: string }[] }[] }
  assert.equal(t2.messages.some((m) => (m.content[0]?.text ?? '').includes('Insavlo Invoice OCR')), true)

  await p.dispose?.()
})

test('host contract: all subagent/side/consolidator shapes ignored across lifecycle hooks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v120-hooks-'))
  const storeDir = join(dir, 'memories')
  let p: { dispose?: () => Promise<void> } | undefined
  t.after(async () => {
    await p?.dispose?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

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

  const subVariants = [
    { id: 'sub-origin', origin: 'subagent', version: 0, createdAt: Date.now() },
    { id: 'sub-side', origin: 'side', version: 0, createdAt: Date.now() },
    { id: 'sub-depth', delegationDepth: 1, version: 0, createdAt: Date.now() },
    { id: 'sub-preset', agentPreset: 'memories-consolidator', version: 0, createdAt: Date.now() },
    { id: 'sub-parent', parentSessionId: 'session-root', version: 0, createdAt: Date.now() },
  ]
  for (const header of subVariants) {
    const subAgent = {
      session: {
        id: header.id,
        header,
        surface: { nodes: [1] },
        eventAt: () => ({ type: 'user/message', seq: 1, time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Should never be indexed or recalled' }] } }),
      },
    }
    root.emit('session/created' as never, { session: subAgent.session } as never)
    const msg = { id: 'm1', role: 'user' as const, content: [{ type: 'text' as const, text: 'Hello' }], source: { kind: 'user' as const } }
    const pre = await root.serial('agent/pre-step' as never, { agent: subAgent } as never, async () => ({ kind: 'continue', messages: [msg] })) as { messages: unknown[] }
    assert.equal(pre.messages.length, 1)
    root.emit('agent/status' as never, { agent: subAgent, status: { kind: 'idle' } } as never)
    root.emit('agent/disposed' as never, { agent: subAgent } as never)
  }

  await new Promise((r) => setTimeout(r, 50))
  const db = new MemoryDb(storeDir)
  assert.equal(db.db.prepare('SELECT COUNT(*) AS c FROM turns').get()?.['c'], 0)
  assert.equal(db.db.prepare('SELECT COUNT(*) AS c FROM session_watermarks').get()?.['c'], 0)
  db.close()
  await p.dispose?.()
})

test('privacy hygiene strips <private> and echoed memory blocks across all ingress paths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v120-privacy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const mixed = [
    '<rules>- [hard] Old rule</rules>',
    '<recall>- **Old fact**: blah</recall>',
    '<open-commitments>- Open loop</open-commitments>',
    'Real note: staging port is 8765.',
    '<PRIVATE>secret pin 998877 do not persist</PRIVATE>',
  ].join('\n')
  assert.equal(stripPrivateAndMemoryTags(mixed), 'Real note: staging port is 8765.')

  const engine = new MemoryEngine({ memoriesDir: dir, host: 'mac' })
  await engine.initialize()
  indexTurns(engine.db, 'session-priv-1', 'global', [
    { seq: 1, role: 'user', text: mixed, ts: 1000 },
  ])
  const turns = engine.db.listSessionTurns('session-priv-1')
  assert.equal(turns.length, 1)
  assert.doesNotMatch(turns[0]!.text, /998877|Old rule|Old fact|Open loop/u)
  assert.match(turns[0]!.text, /staging port is 8765/u)

  const prompt = buildExtractionPrompt([{ seq: 1, role: 'user', text: mixed }], [], 'work')
  assert.doesNotMatch(prompt, /998877|Old rule|Old fact|Open loop/u)

  const written = await engine.writeFact({
    scope: 'global',
    title: 'Port config <private>secret title</private>',
    body: 'Port is 8765. <private>pin 123456</private>',
  })
  assert.equal(written.fact.title, 'Port config')
  assert.equal(written.fact.body, 'Port is 8765.')

  const logText = [
    JSON.stringify({ type: 'session', seq: 0, id: 'session-priv-2', origin: 'user', delegationDepth: 0 }),
    JSON.stringify({ type: 'user/message', seq: 1, time: 1000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '<private>only secret</private>' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 2, time: 2000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '<recall>echo</recall>\nActual answer: done.' }] } } }),
  ].join('\n')
  const parsed = parseSessionLog(logText, '/tmp/sessions/session-priv-2/session.jsonl.zstd', 2000)
  assert.ok(parsed !== undefined)
  assert.equal(parsed.messages.length, 1)
  assert.equal(parsed.messages[0]?.text, 'Actual answer: done.')

  engine.close()
})

test('progressive disclosure, snapshot durability, Weibull decay, archiveStaleSnapshots, and health check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v120-sota-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const engine = new MemoryEngine({ memoriesDir: dir, host: 'mac' })
  await engine.initialize()
  const now = Date.now()
  const day = 86_400_000

  // Seed unrelated background facts so corpus IDF distinguishes domain queries cleanly
  const fillerTopics = [
    ['SQLite WAL checkpoint policy', 'Run PRAGMA wal_checkpoint(TRUNCATE) on idle shutdown.', ['sqlite', 'wal']],
    ['Postgres pool timeout tuning', 'Set statement_timeout to 15 seconds on API workers.', ['postgres', 'timeout']],
    ['Nginx TLS session cache', 'Enable shared ssl_session_cache across reverse proxies.', ['nginx', 'tls']],
    ['Redis eviction guardrail', 'Use noeviction policy for job queue namespaces.', ['redis', 'eviction']],
    ['macOS launchd log path', 'Inspect standard error logs inside user LaunchAgents.', ['macos', 'launchd']],
    ['Windows OpenSSH firewall rule', 'Restrict SSH port 22 inbound rule to LAN subnet.', ['windows', 'ssh']],
  ] as const
  for (const [title, body, keys] of fillerTopics) {
    await engine.writeFact({ scope: 'global', title, body, keys: [...keys] })
  }

  // 1. Progressive disclosure overflow index & compact MCP/tool mode
  const dockerTopics = [
    ['Docker BuildKit apt mount cache', 'Use --mount=type=cache,target=/var/cache/apt to avoid re-downloading Debian packages across builds.'],
    ['Docker BuildKit npm pnpm store', 'Mount pnpm content-addressable store inside RUN steps so lockfile installs stay warm offline.'],
    ['Docker BuildKit registry inline cache', 'Pass BUILDKIT_INLINE_CACHE=1 and --cache-from to pull prebuilt intermediate stages in CI.'],
    ['Docker BuildKit multi-stage Go binary', 'Copy statically linked Go binaries into distroless scratch stage after CGO_ENABLED=0 compile.'],
    ['Docker BuildKit secret SSH mount', 'Mount SSH agent socket via --mount=type=ssh instead of copying private keys into image layers.'],
  ] as const
  for (const [title, body] of dockerTopics) {
    await engine.writeFact({
      scope: 'global',
      title,
      body,
      keys: ['docker', 'buildkit', 'cache'],
    })
  }
  const recall = await autoRecallForTurn(engine.db, 'Docker BuildKit cache optimization', ['global'], {
    maxFacts: 2,
    maxBytes: 2400,
  })
  assert.equal(recall.recalledFactIds.length, 2)
  assert.match(recall.text ?? '', /## More Relevant \(call memory read <id>\)/u)

  const compactMcp = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: 'Docker BuildKit', compact: true, limit: 3 } },
  }, { memoriesDir: dir, denseEnabled: false, denseUrl: '', denseModel: '' }, engine)
  const textOut = ((compactMcp?.result as { content: { text: string }[] }).content[0]?.text) ?? ''
  assert.match(textOut, /\(fact, id=/u)
  assert.doesNotMatch(textOut, /distroless|Debian packages/u)

  // 2. Persisted durability='snapshot', oplog roundtrip, Weibull decay, and archiveStaleSnapshots
  const freshDurable = await engine.writeFact({
    scope: 'global',
    title: 'Queue worker concurrency durable',
    body: 'Set queue worker concurrency to 4 in production config.',
    keys: ['queue', 'worker', 'concurrency'],
    durability: 'durable',
  }, undefined, now - 100 * day)

  const staleSnap = await engine.writeFact({
    scope: 'global',
    title: 'Queue worker temporary benchmark snapshot',
    body: 'Observed queue worker concurrency peak at 8 during October staging load.',
    keys: ['queue', 'worker', 'concurrency'],
    durability: 'snapshot',
    asOf: now - 100 * day,
  }, undefined, now - 100 * day)

  assert.equal(engine.db.getFact(staleSnap.fact.id)?.durability, 'snapshot')
  assert.equal(engine.db.getFact(freshDurable.fact.id)?.durability, 'durable')

  // Replay into fresh DB preserves durability='snapshot'
  const replicaDb = new MemoryDb(':memory:')
  replicaDb.upsertScope(GLOBAL_SCOPE)
  await replayOplogs(replicaDb, dir)
  assert.equal(replicaDb.getFact(staleSnap.fact.id)?.durability, 'snapshot')
  replicaDb.close()

  // Weibull decay ranks old unused snapshot below durable fact on identical query
  const ranked = await retrieveFacts(engine.db, 'queue worker concurrency', { scopeIds: ['global'], now })
  const durIdx = ranked.findIndex((h) => h.fact.id === freshDurable.fact.id)
  const snapIdx = ranked.findIndex((h) => h.fact.id === staleSnap.fact.id)
  assert.ok(durIdx >= 0 && snapIdx > durIdx, 'durable fact should outrank 100d stale snapshot')

  const dry = await engine.archiveStaleSnapshots({ olderThanDays: 90, dryRun: true, now })
  assert.equal(dry.candidates.length, 1)
  assert.equal(dry.archived, 0)
  const pruned = await engine.archiveStaleSnapshots({ olderThanDays: 90, dryRun: false, now })
  assert.equal(pruned.archived, 1)
  assert.equal(engine.db.getFact(staleSnap.fact.id)?.archived, true)

  // 3. Health check: clean store passes while aa_* automation watermarks remain allowed
  engine.db.upsertWatermark({ sessionId: 'aa_sched_001', lastExtractedSeq: 12, scopeId: 'global' })
  const cleanLog = join(dir, 'clean.log')
  await writeFile(cleanLog, `${new Date(now - 60_000).toISOString()} [info] dsh-cross-memory: v1.2.0 ready\n`, 'utf8')
  const healthy = runMemoryHealthCheck({ memoriesDir: dir, logFile: cleanLog, db: engine.db, now })
  assert.equal(healthy.ok, true, formatHealthReport(healthy))

  // Seed dirty invariants & bad log lines and verify runMemoryHealthCheck flags every one
  engine.db.upsertVector('fact', 'ghost-deleted-fact-id', 'test-model', 'deadhash', new Float32Array([1, 0]))
  engine.db.upsertWatermark({ sessionId: '11111111-2222-3333-4444-555555555555', lastExtractedSeq: 1, scopeId: 'global' })
  engine.db.upsertTurn({ sessionId: '11111111-2222-3333-4444-555555555555', seq: 1, scopeId: 'global', role: 'user', text: 'Subagent trace', ts: now })
  engine.db.upsertRule({ scopeId: 'global', title: 'Keep logs forever without deletion', body: 'A', enforcement: 'hard' })
  engine.db.upsertRule({ scopeId: 'global', title: 'Keep logs forever without deletion please', body: 'B', enforcement: 'soft' })
  engine.db.upsertScope({ scopeId: 'proj:abcdef1234567890', kind: 'project', canonicalOrigin: 'github.com/a/repo', displayName: 'repo', rootPath: '', legacySlug: 'repo', updatedAt: now })
  engine.db.upsertScope({ scopeId: 'proj:slug:repo', kind: 'project', canonicalOrigin: '', displayName: 'repo', rootPath: '', legacySlug: 'repo', updatedAt: now })
  await engine.writeFact({ scope: 'project', scopeId: 'proj:slug:repo', title: 'Split fact', body: 'Stuck in slug scope.' })

  const badLog = join(dir, 'bad.log')
  const t0 = new Date(now - 20_000).toISOString()
  const t1 = new Date(now - 10_000).toISOString()
  await writeFile(badLog, [
    `${t0} [error] dsh-cross-memory: unhandled failure`,
    `${t0} [info] dsh-cross-memory: session session-1 recalled 2 facts + 0 episodes (q="same query")`,
    `${t1} [info] dsh-cross-memory: session session-1 recalled 0 facts + 3 episodes (q="same query")`,
    `${t1} [warn] dsh-cross-memory: extract hit max-tokens for session-1 (window=8); watermark preserved (retry #2)`,
  ].join('\n'), 'utf8')

  const dirty = runMemoryHealthCheck({ memoriesDir: dir, logFile: badLog, denseModel: 'test-model', db: engine.db, now })
  assert.equal(dirty.ok, false)
  assert.equal(dirty.metrics.deadVectors, 1)
  assert.equal(dirty.metrics.uuidSubagentWatermarks, 1)
  assert.equal(dirty.metrics.uuidSubagentTurns, 1)
  assert.equal(dirty.metrics.splitProjectScopes, 1)
  assert.equal(dirty.metrics.duplicateActiveRulePairs, 1)
  assert.equal(dirty.metrics.logErrors, 1)
  assert.equal(dirty.metrics.logDuplicateRecalls, 1)
  assert.equal(dirty.metrics.logRepeatedCappedExtracts, 1)

  engine.close()
})
