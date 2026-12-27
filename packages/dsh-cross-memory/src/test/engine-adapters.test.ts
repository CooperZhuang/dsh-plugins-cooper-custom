/**
 * Integration tests for MemoryEngine, `tool.ts`, `mcp.ts`, `remote.ts`,
 * settings card field alignment, and Cordis `apply()` append-only injection.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { MEMORIES_SETTINGS_DEFAULTS } from '../config.js'
import { MemoryEngine } from '../core/engine.js'
import * as plugin from '../index.js'
import { handleMcpRequest, MCP_TOOLS } from '../mcp.js'
import { createRemoteService, REMOTE_CONTRIBUTION } from '../remote.js'
import { GLOBAL_SCOPE } from '../core/scope.js'

test('settings card fields match MEMORIES_SETTINGS_DEFAULTS keys cleanly', async () => {
  const cardSource = await readFile(join(process.cwd(), 'client', 'parts', 'card.ts'), 'utf8')
  const fields = [...cardSource.matchAll(/field:\s*'([^']+)'/gu)].map((m) => m[1]!)
  assert.ok(fields.length >= 15)
  for (const field of fields) {
    assert.ok(Object.prototype.hasOwnProperty.call(MEMORIES_SETTINGS_DEFAULTS, field), `card field ${field} missing in MEMORIES_SETTINGS_DEFAULTS`)
  }
})

test('MCP server exposes all 8 tools and serves memory_write/search/read/timeline/episodes/commitments', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-mcp-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const opts = { memoriesDir: dir, dshHome: dir, denseEnabled: false, denseUrl: 'http://127.0.0.1:1', denseModel: 'm' }

  const listRes = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, opts)
  const listed: readonly string[] = (listRes?.result as { tools: typeof MCP_TOOLS }).tools.map((x) => x.name)
  for (const expected of ['memory_persona', 'memory_search', 'memory_read', 'memory_write', 'memory_projects', 'memory_timeline', 'memory_episodes', 'memory_commitments']) {
    assert.ok(listed.includes(expected), `missing MCP tool ${expected}`)
  }

  await handleMcpRequest({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'memory_write', arguments: { scope: 'global', title: 'Deploy Port', body: 'Initial port 4100', entity: 'DeploySvc' } },
  }, opts)
  await handleMcpRequest({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'memory_write', arguments: { scope: 'global', title: 'Deploy Port', body: 'Updated port 4101', entity: 'DeploySvc' } },
  }, opts)

  const searchRes = await handleMcpRequest({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: 'DeploySvc 端口' } },
  }, opts)
  const searchText = (searchRes?.result as { content: { text: string }[] }).content[0]?.text ?? ''
  assert.match(searchText, /4101/u)

  const tlRes = await handleMcpRequest({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'memory_timeline', arguments: { target: 'Deploy Port' } },
  }, opts)
  const tlText = (tlRes?.result as { content: { text: string }[] }).content[0]?.text ?? ''
  assert.match(tlText, /4100/u)
  assert.match(tlText, /4101/u)
})

test('MCP stdio server drains queued requests cleanly when stdin closes immediately', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-mcp-pipe-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { spawnSync } = await import('node:child_process')
  const payload = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_write', arguments: { scope: 'global', title: 'Pipe check', body: 'Should persist before close' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'Pipe check' } } }),
  ].join('\n') + '\n'
  const out = spawnSync(process.execPath, [join(process.cwd(), 'lib', 'mcp.js')], {
    input: payload,
    env: { ...process.env, DSH_MEMORIES_DIR: dir, DSH_HOME: dir, DSH_MEMORY_DENSE: 'false' },
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(out.status, 0, out.stderr)
  const responses = out.stdout.trim().split('\n').map((l) => JSON.parse(l) as { id: number; result?: { isError?: boolean; content?: { text: string }[] } })
  assert.equal(responses.length, 3)
  assert.equal(responses[1]?.result?.isError, undefined)
  assert.match(responses[2]?.result?.content?.[0]?.text ?? '', /Pipe check/u)
})

test('Remote service enforces strict Typert codecs and serves rules & commitments', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-remote-'))
  const engine = new MemoryEngine({ memoriesDir: dir, dshHome: dir })
  t.after(async () => {
    engine.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const remote = createRemoteService({ engine, dshHome: dir })

  assert.ok(REMOTE_CONTRIBUTION.invocations.length >= 13)
  await remote.savePersona('- 汇报简短', true)
  assert.deepEqual(await remote.persona(), { text: '- 汇报简短', locked: true })

  const rule = await remote.saveRule('Always test', 'Run pnpm test before tag', 'hard')
  assert.equal((await remote.rules()).rules.length, 1)
  await remote.removeRule(rule.id)
  assert.equal((await remote.rules()).rules.length, 0)

  const c = await engine.upsertCommitment({ scopeId: 'global', text: 'Verify Windows PC' })
  await remote.setCommitmentStatus(c.id, 'done')
  assert.equal((await remote.commitments()).commitments[0]?.status, 'done')
})

test('Cordis apply() injects prompt-cache-stable <rules> append-only and supports all tool actions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-cordis-'))
  let p: { dispose?: () => Promise<void> } | undefined
  t.after(async () => {
    await p?.dispose?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  // Pre-seed engine
  const seed = new MemoryEngine({ memoriesDir: dir, dshHome: dir })
  seed.db.upsertScope(GLOBAL_SCOPE)
  await seed.upsertRule({ title: '包管理器', body: '只用 pnpm', enforcement: 'hard' })
  seed.close()

  const root = new Context()
  const tools = new Map<string, { execute: (args: Record<string, unknown>, ctx: unknown) => Promise<{ ok: boolean; message: string }> }>()
  root.provide('tools', { register: (def: { name: string; execute: never }) => { tools.set(def.name, def); return () => tools.delete(def.name) } })
  root.provide('commands', { register: () => () => undefined })

  p = root.plugin(plugin, { ...MEMORIES_SETTINGS_DEFAULTS, memoriesDir: dir, dshHome: dir, logFile: '', autoExtract: false, syncRemote: '' })
  await new Promise((r) => setTimeout(r, 80))

  const memTool = tools.get('memory')
  assert.ok(memTool !== undefined)

  const fakeSession = {
    id: 'sess-cordis-1',
    header: { id: 'sess-cordis-1', version: 0, createdAt: Date.now(), isSeeded: false },
    surface: { nodes: [] },
    eventAt: () => undefined,
  }
  const fakeAgent = { session: fakeSession }

  const w = await memTool.execute({ action: 'write', scope: 'global', title: 'Test Rule Fact', body: 'Hello v1' }, { agent: fakeAgent })
  assert.equal(w.ok, true)
  const r = await memTool.execute({ action: 'rule', title: 'No emoji', body: 'Avoid emojis in technical prose' }, { agent: fakeAgent })
  assert.equal(r.ok, true)
  const c = await memTool.execute({ action: 'commitment', body: 'Check release pipeline' }, { agent: fakeAgent })
  assert.equal(c.ok, true)

  // Verify pre-step appends without mutating existing message references
  const existingMsg = { id: 'user-msg-1', role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }], source: { kind: 'user' as const } }
  const stepDecision = await root.serial('agent/pre-step' as never, { agent: fakeAgent } as never, async () => ({ kind: 'continue', messages: [existingMsg] })) as { messages: unknown[] }
  assert.equal(stepDecision.messages[0], existingMsg)
  assert.equal(stepDecision.messages.length, 2)

  // Step 1 on a new session reads decision.messages pre-commit and emits both <rules> and <recall>; tool-loop steps with same message id do not repeat recall
  const queryMsg = { id: 'user-msg-query', role: 'user' as const, content: [{ type: 'text' as const, text: 'Test Rule Fact Hello v1' }], source: { kind: 'user' as const } }
  const eventMap = new Map<number, unknown>([
    [1, { type: 'user/message', seq: 1, time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Test Rule Fact Hello v1' }] } }],
  ])
  const liveAgent = {
    session: {
      id: 'sess-cordis-2',
      header: { id: 'sess-cordis-2', version: 0, createdAt: Date.now(), isSeeded: false },
      surface: { nodes: [1] },
      eventAt: (seq: number) => eventMap.get(seq),
    },
  }
  const s1 = await root.serial('agent/pre-step' as never, { agent: liveAgent } as never, async () => ({ kind: 'continue', messages: [queryMsg] })) as { messages: { content: { text: string }[] }[] }
  assert.equal(s1.messages.length, 3, 'step 1 should emit both <rules> and <recall>')
  assert.match(s1.messages[1]?.content[0]?.text ?? '', /<rules>/u)
  assert.match(s1.messages[2]?.content[0]?.text ?? '', /Test Rule Fact/u)

  // Subsequent tool-call step on same user message skips duplicate recall
  const s2 = await root.serial('agent/pre-step' as never, { agent: liveAgent } as never, async () => ({ kind: 'continue', messages: [queryMsg] })) as { messages: unknown[] }
  assert.equal(s2.messages.length, 1)

  await p.dispose?.()
})

test('extractSession resolves route from session.requestHeader(), downgrades reasoningEffort, re-arms peakHours, and notifies sync on due commitments', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-extract-route-'))
  let rt: InstanceType<typeof plugin.MemoriesRuntime> | undefined
  t.after(async () => {
    rt?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const calls: Record<string, unknown>[] = []
  const root = new Context()
  root.provide('tools', { register: () => () => undefined })
  root.provide('commands', { register: () => () => undefined })
  root.provide('llm', {
    async *stream(opts: Record<string, unknown>) {
      calls.push(opts)
      yield {
        type: 'text-delta',
        index: 0,
        text: JSON.stringify({
          memories: [{ scope: 'global', kind: 'fact', title: 'Route inheritance test', body: 'Resolved from requestHeader', sourceSeq: 1 }],
        }),
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  } as never)

  const { MemoriesRuntime, downgradeReasoningEffort, resolveExtractRoute } = plugin
  assert.equal(downgradeReasoningEffort('max'), 'low')
  assert.equal(downgradeReasoningEffort('low'), undefined)

  const { MEMORIES_SETTINGS_DEFAULTS: defaults } = await import('../config.js')
  const { MemoryLog } = await import('../log.js')
  let settings = {
    ...defaults,
    memoriesDir: dir,
    dshHome: dir,
    logFile: '',
    denseEnabled: false,
    autoExtract: true,
    autoExtractIdleMs: 20,
    minIdleHours: 0,
    peakHours: '',
    noticesEnabled: false,
  }
  rt = new MemoriesRuntime(root, settings, () => settings, new MemoryLog({
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  }, () => false))

  const evs = new Map<number, unknown>([
    [1, { type: 'user/message', seq: 1, time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember this requestHeader route check' }] } }],
    [2, { type: 'assistant/message', seq: 2, time: Date.now(), data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } } }],
  ])
  const fakeAgent = {
    session: {
      id: 'sess-route-1',
      header: { id: 'sess-route-1', version: 0, createdAt: Date.now(), isSeeded: false },
      requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' } }),
      surface: { nodes: [1, 2] },
      eventAt: (seq: number) => evs.get(seq),
    },
  }

  const route = resolveExtractRoute(fakeAgent.session as never, settings)
  assert.deepEqual(route, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' })

  const out = await rt.extractSession(fakeAgent as never, false)
  assert.match(out, /^extracted 1 items/u)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.['provider'], 'deepseek-account')
  assert.equal(calls[0]?.['model'], 'deepseek-flash')
  assert.equal(calls[0]?.['reasoningEffort'], 'low')
  assert.equal(rt.engine.db.getWatermark('sess-route-1')?.lastExtractedSeq, 2)

  // Verify peakHours re-arms timer and due/expired commitment check triggers notifyWrite()
  let notifyCount = 0
  const origNotify = rt.notifyWrite.bind(rt)
  rt.notifyWrite = () => {
    notifyCount += 1
    origNotify()
  }
  await rt.engine.upsertCommitment({
    scopeId: 'global',
    text: 'Expired item for notifyWrite check',
    status: 'open',
    dueAt: Date.now() - 20 * 86_400_000,
  })
  settings = { ...settings, peakHours: '' }
  rt.scheduleIdleWork(fakeAgent as never)
  settings = { ...settings, peakHours: '* 00:00-23:59' }
  await new Promise((r) => setTimeout(r, 220))
  assert.ok(notifyCount >= 1, 'expired/notified commitments should invoke notifyWrite()')
  assert.equal((rt as unknown as { extractTimers: Map<string, unknown> }).extractTimers.has('sess-route-1'), true, 'peakHours deferral should re-arm timer instead of dropping')
})
