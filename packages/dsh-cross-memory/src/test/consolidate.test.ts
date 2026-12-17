/**
 * Tests for stage-2 consolidation.
 *
 * The child agent is a stub here; what matters is the boundary the plugin owns:
 * a plan is validated against the ids that actually exist, application is
 * all-or-nothing, and a failure puts the store back the way it was.
 *
 * @module dsh-cross-memory/test/consolidate.test
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertObjectJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { MemoriesRuntime } from '../index.js'
import { MemoryStore } from '../storage.js'
import {
  CONSOLIDATE_DENY_TOOLS,
  CONSOLIDATE_JSON_SCHEMA,
  CONSOLIDATE_SYSTEM,
  adjudicateDisputesDirect,
  clearPendingPlan,
  classifyPlan,
  denyToolsFor,
  applyPlan,
  parsePlan,
  pendingPlanPath,
  pinExistingScopes,
  renderConsolidationInput,
  runConsolidation,
  runConsolidationDirect,
} from '../consolidate.js'
import type { ConsolidateRequest, ConsolidationPlan, ConsolidationTarget, SubagentSeam } from '../consolidate.js'
import type { MemoryDraft, MemoryEntry, MemoryScope } from '../types.js'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'

/** Build one entry. */
function entry(partial: Partial<MemoryEntry> & Pick<MemoryEntry, 'id' | 'title' | 'body'>): MemoryEntry {
  return { scope: 'global', kind: 'fact', tags: [], keys: [], createdAt: 1, updatedAt: 1, uses: 0, lastUsedAt: 0, lastSurfacedAt: 0, source: 'auto', ...partial }
}

/** A stub subagent seam recording the request and replaying one reply. */
function seam(reply: string, seen: { request?: unknown } = {}): SubagentSeam {
  return {
    start: async (_name, request) => {
      seen.request = request
      return { result: Promise.resolve({ output: [{ type: 'text', text: reply }], structured: undefined, stopReason: { kind: 'completed' } }) }
    },
  }
}

/** A stub LLM runtime replaying one text answer. */
function llm(reply: string, seen: { options?: unknown } = {}): LlmRuntime {
  return {
    stream: (options: unknown) => {
      seen.options = options
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'finish', reason: 'stop' }
      })()
    },
  } as unknown as LlmRuntime
}

/** An in-memory store target that can be made to fail on demand. */
function target(initial: MemoryEntry[], failOn?: string) {
  const entries = new Map(initial.map((item) => [`${item.scope}\u0000${item.id}`, item]))
  const writes: string[] = []
  const api: ConsolidationTarget = {
    upsert: async (draft: MemoryDraft, _root, source, keepId) => {
      const id = keepId ?? draft.title.toLowerCase().replace(/[^a-z0-9]+/gu, '-')
      if (failOn === id) throw new Error('write exploded')
      writes.push(`upsert:${id}`)
      const existing = entries.get(`${draft.scope}\u0000${id}`)
      const next: MemoryEntry = {
        id,
        scope: draft.scope,
        kind: draft.kind ?? 'fact',
        title: draft.title,
        body: draft.body,
        tags: draft.tags,
        keys: draft.keys ?? existing?.keys ?? [],
        createdAt: existing?.createdAt ?? 1,
        updatedAt: 2,
        uses: existing?.uses ?? 0,
        lastUsedAt: existing?.lastUsedAt ?? 0,
        lastSurfacedAt: existing?.lastSurfacedAt ?? 0,
        source,
      }
      entries.set(`${draft.scope}\u0000${id}`, next)
      return { entry: next, action: existing === undefined ? 'created' as const : 'updated' as const }
    },
    archive: async (scope: MemoryScope, _root, id) => {
      writes.push(`archive:${id}`)
      return entries.delete(`${scope}\u0000${id}`)
    },
    restore: async (scope: MemoryScope, _root, id) => {
      writes.push(`restore:${id}`)
      return entries.has(`${scope}\u0000${id}`)
    },
  }
  return { api, writes, get: (scope: MemoryScope, id: string) => entries.get(`${scope}\u0000${id}`), all: () => [...entries.values()] }
}

test('the consolidation schema is accepted by the harness schema subset', () => {
  // The child run fails at start if the harness rejects the schema, and the
  // failure is opaque ("unsupported JSON schema: ..."), so validate it here
  // with the same function the subagent seam uses. `type: ["string","null"]`
  // for a nullable field is exactly what this catches.
  assert.doesNotThrow(() => { assertObjectJsonSchema(CONSOLIDATE_JSON_SCHEMA) })
})

test('denyToolsFor keeps only names the registry actually has', () => {
  // The deny list is cross-platform; `tools.restrict()` rejects an unknown
  // name, so passing the raw list would sink every consolidation pass.
  const available = new Set(['write', 'edit', 'pwsh', 'read', 'memory', 'subagent_fork'])
  const denied = denyToolsFor(available)
  assert.ok(denied.includes('write'))
  assert.ok(denied.includes('pwsh'))
  assert.ok(denied.includes('subagent_fork'))
  assert.ok(!denied.includes('bash'), 'bash is not registered on this deployment')
  assert.ok(!denied.includes('str_replace_editor'), 'that name does not exist here')
  assert.ok(!denied.includes('read'), 'read stays available to the child')
  assert.equal(denyToolsFor(new Set()).length, 0)
})

test('the consolidation child is denied every write and network tool', async () => {
  const seen: { request?: unknown } = {}
  const reply = '{"memories":[{"id":null,"scope":"global","title":"t","body":"b"}],"retire":[],"notes":"n"}'
  await runConsolidation(seam(reply, seen), {
    parent: {} as never,
    entries: [entry({ id: 'a', title: 'A', body: 'a' })],
    projectLabel: 'project:x',
    maxUpserts: 10,
    denyTools: [...CONSOLIDATE_DENY_TOOLS],
    timeoutMs: 5_000,
    signal: new AbortController().signal,
  })
  const request = seen.request as { toolFilter: { deny: string[] }; maxDepth: number; outputSchema: unknown }
  for (const tool of ['write', 'edit', 'pwsh', 'web_search', 'subagent', 'memory']) {
    assert.ok(request.toolFilter.deny.includes(tool), `${tool} must be denied to the consolidation child`)
  }
  // DSH counts depth from 1 (a top-level agent is 0, its child is 1): the cap
  // must admit THIS child while refusing a grandchild. `0` rejects the child
  // itself, which is the bug this pins.
  assert.equal(request.maxDepth, 1, 'the child runs, but cannot delegate further')
  assert.ok(request.outputSchema !== undefined, 'the child must answer through the JSON schema')
  assert.deepEqual([...CONSOLIDATE_DENY_TOOLS].length, request.toolFilter.deny.length)
})

test('the 0.2.1-rc.2 seam runs the child under a tool-free preset', async () => {
  // The kernel takes the child's tool set from the preset it names, and
  // expects a flat `SubagentActivationSpec` (`parent`, `agentPreset`, etc. at top level).
  const seen: { spec?: unknown; disposed: number } = { disposed: 0 }
  const reply = '{"memories":[{"id":null,"scope":"global","title":"t","body":"b"}],"retire":[],"notes":"n"}'
  const modern: SubagentSeam = {
    startActivation: async (spec) => {
      seen.spec = spec
      return {
        result: Promise.resolve({ output: [{ type: 'text', text: reply }], structured: undefined, stopReason: { kind: 'completed' } }),
        dispose: async () => { seen.disposed += 1 },
      }
    },
  }
  const parent = { id: 'parent-1' } as never
  const plan = await runConsolidation(modern, {
    parent,
    entries: [entry({ id: 'a', title: 'A', body: 'a' })],
    projectLabel: 'project:x',
    maxUpserts: 10,
    denyTools: [...CONSOLIDATE_DENY_TOOLS],
    agentPreset: 'memories-consolidator',
    timeoutMs: 5_000,
    signal: new AbortController().signal,
  })
  assert.ok(plan !== undefined)
  const spec = seen.spec as { provider: string; parent?: unknown; agentPreset?: string; maxDepth: number; outputSchema?: unknown; toolFilter?: unknown; request?: unknown }
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.parent, parent)
  assert.equal(spec.agentPreset, 'memories-consolidator')
  assert.equal(spec.maxDepth, 1, 'the child runs, but cannot delegate further')
  assert.ok(spec.outputSchema !== undefined, 'the child must answer through the JSON schema')
  assert.equal(spec.toolFilter, undefined, 'the new spec carries no tool filter')
  assert.equal(spec.request, undefined, 'the new spec is flat, with no nested request object')
  assert.equal(seen.disposed, 1, 'activation must be disposed once run.result settles')
})

test('the modern seam is refused without a preset, because the child would inherit the parent tools', async () => {
  // A child that names no preset inherits the parent's composition, so the
  // "restricted" child would quietly get the parent's tools back. The pass
  // must not start one.
  let called = false
  const modern: SubagentSeam = {
    startActivation: async () => {
      called = true
      return { result: Promise.resolve({ output: [], structured: undefined }) }
    },
  }
  const plan = await runConsolidation(modern, {
    parent: {} as never,
    entries: [entry({ id: 'a', title: 'A', body: 'a' })],
    projectLabel: 'project:x',
    maxUpserts: 10,
    denyTools: [...CONSOLIDATE_DENY_TOOLS],
    timeoutMs: 5_000,
    signal: new AbortController().signal,
  })
  assert.equal(plan, undefined)
  assert.equal(called, false, 'the child must not be started without a tool-free preset')
})

test('the direct path reads a plain text answer and hands the model no tools', async () => {
  const seen: { options?: unknown } = {}
  const reply = '{"memories":[{"id":null,"scope":"global","title":"t","body":"b"}],"retire":[],"notes":"n"}'
  const plan = await runConsolidationDirect(llm(reply, seen), {
    parent: { session: { id: 'session-1' } } as never,
    entries: [entry({ id: 'a', title: 'A', body: 'a' })],
    projectLabel: 'project:x',
    maxUpserts: 10,
    denyTools: [...CONSOLIDATE_DENY_TOOLS],
    timeoutMs: 5_000,
    maxOutputTokens: 4096,
    route: { provider: 'deepseek', model: 'deepseek-chat' },
    signal: new AbortController().signal,
  })
  assert.ok(plan !== undefined)
  assert.equal(plan.upserts.length, 1)
  const options = seen.options as { provider: string; model: string; tools?: unknown; maxTokens: number; system?: string }
  assert.equal(options.provider, 'deepseek')
  assert.equal(options.model, 'deepseek-chat')
  assert.equal(options.maxTokens, 4096)
  assert.equal(options.tools, undefined, 'the direct path hands the model no tools at all')
})

test('renderConsolidationInput groups by scope and lists ids', () => {
  const text = renderConsolidationInput([
    entry({ id: 'g1', title: 'Global one', body: 'g', scope: 'global', tags: ['x'] }),
    entry({ id: 'p1', title: 'Project one', body: 'p', scope: 'project' }),
  ], 'project:demo')
  assert.match(text, /Workspace scope label: project:demo/u)
  assert.match(text, /## global/u)
  assert.match(text, /## project/u)
  assert.match(text, /id: g1/u)
  assert.match(text, /id: p1/u)

  const withSkills = renderConsolidationInput(
    [entry({ id: 'g1', title: 'Global one', body: 'g', scope: 'global' })],
    'project:demo',
    undefined,
    [{ name: 'homebrew-upgrade-repair', description: 'Homebrew 升级修复流程' }],
  )
  assert.match(withSkills, /## Existing skill drafts/u)
  assert.match(withSkills, /homebrew-upgrade-repair: Homebrew 升级修复流程/u)
})

test('parsePlan keeps only ids that exist and drops self-contradictory retirements', () => {
  const known = new Set(['keep-me', 'retire-me'])
  const plan = parsePlan(JSON.stringify({
    memories: [
      { id: 'keep-me', scope: 'global', title: 'Merged', body: 'merged body', tags: ['a'] },
      { id: 'invented', scope: 'project', title: 'New', body: 'new body' },
      { id: null, scope: 'global', title: 'Brand new', body: 'body' },
      { id: 'keep-me', scope: 'global', title: 'Duplicate id', body: 'ignored' },
      { scope: 'nonsense', title: 'Bad scope', body: 'x' },
    ],
    retire: ['retire-me', 'keep-me', 'not-known'],
    notes: 'merged two',
  }), known, 10)
  assert.ok(plan !== undefined)
  // The invented id becomes a new memory rather than a dangling reference.
  assert.deepEqual(plan.upserts.map((item) => item.id), ['keep-me', null, null])
  // `keep-me` is rewritten, so it cannot also be retired.
  assert.deepEqual(plan.retire, ['retire-me'])
  assert.equal(plan.notes, 'merged two')
})

test('parsePlan rejects a plan with nothing to do and tolerates a code fence', () => {
  assert.equal(parsePlan('{"memories":[],"retire":[]}', new Set(), 10), undefined)
  assert.equal(parsePlan('not json', new Set(['a']), 10), undefined)
  const fenced = parsePlan('```json\n{"memories":[{"id":null,"scope":"global","title":"t","body":"b"}]}\n```', new Set(), 10)
  assert.equal(fenced?.upserts.length, 1)
})

test('parsePlan caps the returned memories', () => {
  const reply = JSON.stringify({
    memories: Array.from({ length: 9 }, (_, index) => ({ id: null, scope: 'global', title: `t${index}`, body: 'b' })),
  })
  assert.equal(parsePlan(reply, new Set(), 3)?.upserts.length, 3)
})

test('runConsolidation reads the structured result when the provider returns one', async () => {
  const structured = { memories: [{ id: null, scope: 'global', title: 'From schema', body: 'body' }], retire: [], notes: 'ok' }
  const withSchema: SubagentSeam = {
    start: async () => ({ result: Promise.resolve({ output: [], structured, stopReason: { kind: 'completed' } }) }),
  }
  const plan = await runConsolidation(withSchema, {
    parent: {} as never,
    entries: [entry({ id: 'a', title: 'A', body: 'a' })],
    projectLabel: 'project:x',
    maxUpserts: 5,
    denyTools: [...CONSOLIDATE_DENY_TOOLS],
    timeoutMs: 5_000,
    signal: new AbortController().signal,
  })
  assert.equal(plan?.upserts[0]?.title, 'From schema')
})

test('clearPendingPlan deletes a legacy pending proposal if present and reports false when absent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-pending-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.equal(await clearPendingPlan(dir), false)
  await mkdir(join(dir, 'pending'), { recursive: true })
  await writeFile(pendingPlanPath(dir), '{}', 'utf8')
  assert.equal(await clearPendingPlan(dir), true)
  assert.equal(existsSync(pendingPlanPath(dir)), false)
  assert.equal(await clearPendingPlan(dir), false)
})

test('classification applies what is reversible and asks about what is not', () => {
  const quoted = 'See scripts/verify_all.py and app/api/routes.py for the two entry points.'
  const base = entry({ id: 'a', title: 'A', body: quoted, uses: 0 })
  const plan = (upserts: never[] | ConsolidationPlan['upserts'], retire: string[] = []) => ({ upserts, retire, skills: [], notes: '' })
  const rewrite = (body: string, over: Partial<ConsolidationPlan['upserts'][number]> = {}) => ({
    id: 'a', scope: 'global' as const, kind: 'fact' as const, title: 'A', body, tags: [], ...over,
  })

  // Sharpening wording while keeping the anchors is what a pass is FOR.
  const sharpened = classifyPlan(plan([rewrite(`${quoted} Both are exercised by the smoke test.`) as never]), { entries: [base] })
  assert.equal(sharpened.disputes.length, 0)
  assert.equal(sharpened.safe.upserts.length, 1)

  // Dropping a cited path is a silent loss: nothing downstream can notice it.
  const dropped = classifyPlan(plan([rewrite('See the two entry points.') as never]), { entries: [base] })
  assert.equal(dropped.disputes.length, 1)
  assert.match(dropped.disputes[0]?.reason ?? '', /文件路径引用/u)

  // Halving a body is a summary, and what it drops is what the pass judged noise.
  const halved = classifyPlan(plan([rewrite(`${quoted}\n\nMore detail that makes this body long enough to matter.`) as never]), { entries: [entry({ id: 'a', title: 'A', body: `${quoted} ${'x'.repeat(400)}` })] })
  assert.equal(halved.disputes.length, 1)
  assert.match(halved.disputes[0]?.reason ?? '', /不到原来的一半/u)

  // A person's own words and a pin are not the pass's call.
  for (const [previous, expected] of [
    [entry({ id: 'a', title: 'A', body: quoted, source: 'user' }), /人手写/u],
    [entry({ id: 'a', title: 'A', body: quoted, pinned: true }), /置顶/u],
  ] as const) {
    const result = classifyPlan(plan([rewrite(`${quoted} sharpened`) as never]), { entries: [previous] })
    assert.equal(result.disputes.length, 1)
    assert.match(result.disputes[0]?.reason ?? '', expected)
  }

  // A scope is pinned, not asked about: the rewrite still applies, in the scope
  // the memory already lives in, and the move creates no row for a person.
  const moved = classifyPlan(plan([rewrite(`${quoted} sharpened`, { scope: 'project' }) as never]), { entries: [base] })
  assert.equal(moved.disputes.length, 0)
  assert.equal(moved.safe.upserts[0]?.scope, 'global', 'an existing memory keeps its scope')

  // Retirement: nothing ever read it is safe; something a session used is not.
  assert.equal(classifyPlan(plan([], ['a']), { entries: [base] }).safe.retire.length, 1)
  const used = classifyPlan(plan([], ['a']), { entries: [entry({ id: 'a', title: 'A', body: 'x', uses: 7 })] })
  assert.equal(used.safe.retire.length, 0)
  assert.match(used.disputes[0]?.reason ?? '', /被读到过 7 次/u)

  // A brand-new memory destroys nothing.
  const created = classifyPlan(plan([{ id: null, scope: 'global', kind: 'fact', title: 'New', body: 'x', tags: [] }]), { entries: [] })
  assert.equal(created.disputes.length, 0)
  assert.equal(created.safe.upserts.length, 1)
})

test('applyPlan merges and retires through the target', async () => {
  const first = entry({ id: 'a', title: 'A', body: 'a' })
  const second = entry({ id: 'b', title: 'B', body: 'b' })
  const store = target([first, second])
  const result = await applyPlan({
    upserts: [{ id: 'a', scope: 'global', kind: 'preference', title: 'A merged', body: 'merged', tags: [], keys: ['alias'] }, { id: null, scope: 'project', kind: 'fact', title: 'New', body: 'new', tags: [] }],
    retire: ['b'],
    skills: [],
    notes: 'merged',
  }, store.api, undefined, { entries: [first, second] })
  assert.deepEqual(result, { written: 2, retired: 1, notes: 'merged' })
  assert.deepEqual([...(store.get('global', 'a')?.keys ?? [])], ['alias'], 'a merged memory keeps the keys it was given')
  assert.equal(store.get('global', 'a')?.title, 'A merged')
  assert.equal(store.get('project', 'new')?.body, 'new')
  assert.equal(store.get('global', 'b'), undefined)
})

test('applyPlan keeps the provenance of the memory it rewrites', async () => {
  const written = entry({ id: 'rule', title: 'Never break the prompt cache', body: 'only append', source: 'user' })
  const store = target([written])
  await applyPlan({
    upserts: [{ id: 'rule', scope: 'global', kind: 'preference', title: 'Never break the prompt cache', body: 'only append, never touch the prefix', tags: [] }],
    retire: [],
    skills: [],
    notes: 'sharpened',
  }, store.api, undefined, { entries: [written] })

  // `auto` means "an extractor's guess": stamping it on a rewrite of somebody's
  // own rule loses both the ranking bonus and the retention exemption, and one
  // real consolidation run demoted the user's prompt-cache rule that way.
  assert.equal(store.get('global', 'rule')?.source, 'user', 'a rewrite does not demote an explicit memory')
})

test('applyPlan restores what it changed when a write fails', async () => {
  const first = entry({ id: 'a', title: 'A', body: 'original a' })
  const store = target([first], 'b')
  await assert.rejects(() => applyPlan({
    upserts: [
      { id: 'a', scope: 'global', kind: 'fact', title: 'A changed', body: 'changed', tags: [] },
      { id: 'b', scope: 'global', kind: 'fact', title: 'B', body: 'b', tags: [] },
    ],
    retire: [],
    skills: [],
    notes: '',
  }, store.api, undefined, { entries: [first] }), /write exploded/u)
  // The first write is rolled back to the snapshot's content.
  assert.equal(store.get('global', 'a')?.body, 'original a')
})

test('an existing memory is pinned to its own scope; only new memories choose one', () => {
  const existing = entry({ id: 'keep', title: 'Keep', body: 'machine fact about C:/Code and the PC' })
  const plan: ConsolidationPlan = {
    upserts: [
      // The model read a path in the body and proposed project scope; the body
      // rewrite itself is still wanted, so it is kept and re-scoped to global.
      { id: 'keep', scope: 'project', kind: 'fact', title: 'Keep', body: 'machine fact about C:/Code and the PC, reworded', tags: [] },
      // A brand-new memory has no scope to keep, so the pass may place it.
      { id: null, scope: 'project', kind: 'fact', title: 'New', body: 'this workspace only', tags: [] },
    ],
    retire: [],
    skills: [],
    notes: '',
  }
  const { plan: pinned, pinned: moves } = pinExistingScopes(plan, [existing])
  assert.deepEqual(moves, [{ id: 'keep', proposed: 'project', kept: 'global' }])
  assert.equal(pinned.upserts[0]?.scope, 'global', 'the existing memory stays where it lives')
  assert.match(pinned.upserts[0]?.body ?? '', /reworded/u, 'the rewrite itself is untouched')
  assert.equal(pinned.upserts[1]?.scope, 'project', 'a new memory keeps the proposed scope')
  // Already-honest plans come back as the same object, so the common path costs nothing.
  const honest: ConsolidationPlan = { upserts: [{ id: 'keep', scope: 'global', kind: 'fact', title: 'Keep', body: 'x', tags: [] }], retire: [], skills: [], notes: '' }
  const kept = pinExistingScopes(honest, [existing])
  assert.equal(kept.plan, honest)
  assert.deepEqual(kept.pinned, [])

  // One id can live in both scopes; the proposal names the copy to pin, so a
  // project copy stays project even when a global copy shares the id.
  const twins = [entry({ id: 'twin', title: 'Twin', body: 'global copy' }), entry({ id: 'twin', scope: 'project', title: 'Twin', body: 'project copy' })]
  const twinPlan: ConsolidationPlan = {
    upserts: [{ id: 'twin', scope: 'project', kind: 'fact', title: 'Twin', body: 'project copy, reviewed', tags: [] }],
    retire: [], skills: [], notes: '',
  }
  const twinsResult = pinExistingScopes(twinPlan, twins)
  assert.equal(twinsResult.pinned.length, 0, 'naming the copy it lives in is not a move')
  assert.equal(twinsResult.plan.upserts[0]?.scope, 'project')
})

/** A request for the modern preset seam over two existing entries. */
function modernRequest(overrides: Partial<ConsolidateRequest> = {}): ConsolidateRequest {
  return {
    parent: {} as never,
    entries: [entry({ id: 'a', title: 'A', body: 'a' }), entry({ id: 'b', title: 'B', body: 'b' })],
    projectLabel: 'project:x',
    maxUpserts: 10,
    denyTools: [...CONSOLIDATE_DENY_TOOLS],
    agentPreset: 'memories-consolidator',
    timeoutMs: 5_000,
    signal: new AbortController().signal,
    ...overrides,
  }
}

test('a plan in the closing text survives the reasoning block in front of it', async () => {
  // The kernel hands the plugin the child's last assistant message *content*,
  // reasoning blocks included, and a reasoning model sketches the reply shape
  // before it answers. Reading every block that carries a `text` field glued
  // that sketch in front of the plan, the brace slice started inside the sketch,
  // the parse threw, and the pass reported "no plan" while the child had in
  // fact returned one (2026-11-06, /memories consolidate).
  const replyText = JSON.stringify({
    memories: [{ id: 'a', scope: 'global', kind: 'fact', title: 'A merged', body: 'a and b merged', tags: [], keys: ['a'], appliesTo: 'when', derivedFrom: ['b'] }],
    retire: ['b'], skills: [], notes: 'merged A and B', persona: '',
  })
  const reasoning = 'The reply shape is {"memories":[...],"retire":[...]}, so ids must exist. Merge A and B.'
  const seam: SubagentSeam = {
    startActivation: async () => ({
      // `stopReason` is a string in the kernel; the child never called
      // structured_output, so the kernel forces 'error'.
      result: Promise.resolve({ output: [{ type: 'reasoning', text: reasoning }, { type: 'text', text: replyText }], structured: undefined, stopReason: 'error' }),
    }),
  }
  const plan = await runConsolidation(seam, modernRequest())
  assert.ok(plan !== undefined, 'the plan in the closing text must be recovered')
  assert.equal(plan.notes, 'merged A and B')
  assert.deepEqual(plan.retire, ['b'])
  assert.equal(plan.upserts[0]?.id, 'a')
  assert.equal(plan.upserts[0]?.keys?.[0], 'a')
})

test('parsePlan still finds the plan when prose before it quotes JSON', () => {
  const reply = '{"memories":[{"id":null,"scope":"global","kind":"fact","title":"t","body":"b","tags":[],"keys":[],"appliesTo":"when"}],"retire":[],"skills":[],"notes":"n"}'
  const plan = parsePlan(`I could answer {"memories":[],"retire":[]} but the plan is:\n${reply}`, new Set(), 10)
  assert.ok(plan !== undefined)
  assert.equal(plan.upserts.length, 1)
  assert.equal(plan.notes, 'n')
})

test('the output schema accepts every field the prompt template names', () => {
  // The prompt's reply template is the child's contract. `additionalProperties:
  // false` plus a field the schema omits makes a prompt-following answer
  // unparseable by the kernel, which ends the whole child run as an error.
  // `keys` was that hole: the template asked for it and the schema forbade it.
  const template = CONSOLIDATE_SYSTEM.split('\n').find((line) => line.startsWith('{"memories"'))
  if (template === undefined) throw new Error('the prompt must carry the reply template')
  const named = new Set([...template.matchAll(/"([A-Za-z]+)":/gu)].flatMap((match) => match[1] === undefined ? [] : [match[1]]))
  const allowed = new Set<string>()
  const collect = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return
    const record = node as Record<string, unknown>
    const properties = record['properties']
    if (typeof properties === 'object' && properties !== null) {
      for (const [name, sub] of Object.entries(properties)) {
        allowed.add(name)
        collect(sub)
      }
    }
    if ('items' in record) collect(record['items'])
  }
  collect(CONSOLIDATE_JSON_SCHEMA)
  for (const name of named) assert.ok(allowed.has(name), `the template names "${name}", the schema must allow it`)
  // A reply that exercises the whole template — including `keys` — must pass.
  const reply = {
    memories: [{ id: null, scope: 'global', kind: 'fact', title: 't', body: 'b', tags: ['x'], keys: ['k'], appliesTo: 'when', durability: 'durable', derivedFrom: [] }],
    retire: [],
    skills: [{ name: 'n', description: 'd', steps: ['s'] }],
    notes: 'n',
    persona: 'p',
  }
  // `assertObjectJsonSchema` narrows the const to the asserted schema type the
  // validator takes, so the same schema the child is held to is the one checked.
  assertObjectJsonSchema(CONSOLIDATE_JSON_SCHEMA)
  assert.deepEqual(validateJsonSchemaValue(CONSOLIDATE_JSON_SCHEMA, reply), [], 'a template-shaped reply must validate')
})

test('a child that answers without a plan names why the pass stopped', async () => {
  const reasons: string[] = []
  const seam: SubagentSeam = {
    startActivation: async () => ({
      result: Promise.resolve({ output: [{ type: 'text', text: 'I could not decide.' }], structured: undefined, stopReason: 'error' }),
    }),
  }
  const plan = await runConsolidation(seam, modernRequest({ onSkip: (reason) => reasons.push(reason) }))
  assert.equal(plan, undefined)
  assert.equal(reasons.length, 1, 'the no-plan branch must report exactly once')
  assert.match(reasons[0] ?? '', /carried no plan/u)
  assert.match(reasons[0] ?? '', /stopReason: error/u, 'the child ending goes into the report')
})

test('startActivation disposes the activation even when run.result rejects', async () => {
  let disposed = 0
  const seam: SubagentSeam = {
    startActivation: async () => ({
      result: Promise.reject(new Error('child crashed')),
      dispose: async () => { disposed += 1 },
    }),
  }
  await assert.rejects(() => runConsolidation(seam, modernRequest()), /child crashed/u)
  assert.equal(disposed, 1)
})

test('runConsolidationDirect reports stream error finish via onSkip', async () => {
  const reasons: string[] = []
  const failingLlm: LlmRuntime = {
    stream: () => (async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'ERR' } } }
    })(),
  } as unknown as LlmRuntime
  const plan = await runConsolidationDirect(failingLlm, {
    ...modernRequest({
      parent: { session: { id: 's1' } } as never,
      onSkip: (reason) => reasons.push(reason),
    }),
    route: { provider: 'p', model: 'm' },
  })
  assert.equal(plan, undefined)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0] ?? '', /error: boom/u)
})

test('MemoriesRuntime consolidation tolerates a tools service without .schemas()', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-consolidate-tools-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const warnings: string[] = []
  let activated = false
  const fakeSubagents = {
    startActivation: async () => {
      activated = true
      return {
        result: Promise.resolve({ output: [], structured: undefined, stopReason: 'end_turn' }),
      }
    },
  }
  const runtime = new MemoriesRuntime({
    get: (key: string) => {
      if (key === 'tools') return { definitions: () => [{ name: 'bash' }, { name: 'edit_file' }] }
      if (key === 'subagents') return fakeSubagents
      return undefined
    },
    logger: {
      info: () => undefined,
      warn: (fmt: string, ...args: unknown[]) => warnings.push(`${fmt} ${args.join(' ')}`),
      debug: () => undefined,
    },
  } as never, { memoriesDir: dir, autoExtract: false, consolidate: true, consolidateTimeoutMs: 5_000 })
  runtime.markConsolidatePresetReady(true)
  t.after(() => runtime.dispose())

  await runtime.store.upsert({ scope: 'global', title: 'Tool check 1', body: 'Body one', tags: [] }, undefined, 'tool')
  await runtime.store.upsert({ scope: 'global', title: 'Tool check 2', body: 'Body two', tags: [] }, undefined, 'tool')
  const parent = {
    session: { id: 's-tools', header: { version: 0, id: 's-tools', createdAt: 0, isSeeded: false } },
  } as never
  const outcome = await runtime.consolidateNow(parent, { force: true })
  assert.equal(outcome, undefined)
  assert.equal(activated, true)
  assert.equal(warnings.some((line) => line.includes('schemas is not a function')), false)
})

test('applyPlan with real MemoryStore and undefined projectRoot retires global entries cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-consolidate-noworkspace-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new MemoryStore(dir)
  const first = (await store.upsert({ scope: 'global', title: 'Keep me', body: 'Keep body', tags: [] }, undefined, 'auto')).entry
  const second = (await store.upsert({ scope: 'global', title: 'Retire me', body: 'Old body', tags: [] }, undefined, 'auto')).entry
  const result = await applyPlan(
    {
      upserts: [{ id: first.id, scope: 'global', kind: 'fact', title: first.title, body: 'Keep body updated', tags: [] }],
      retire: [second.id],
      skills: [],
      notes: 'retired stale global entry without workspace',
    },
    {
      upsert: (draft, projectRoot, source, keepId) => store.upsert(draft, projectRoot, source, Date.now(), keepId),
      archive: (scope, projectRoot, id) => store.archive(scope, projectRoot, id, Date.now(), 'consolidation'),
      restore: (scope, projectRoot, id) => store.restore(scope, projectRoot, id),
    },
    undefined,
    { entries: [first, second] },
  )
  assert.equal(result.retired, 1)
  assert.equal(await store.read('global', undefined, second.id), undefined)
  assert.equal((await store.listArchived('global', undefined)).some((item) => item.id === second.id), true)
})

test('MemoriesRuntime.consolidateNow without workspace auto-adjudicates all disputes and clears legacy pending', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-consolidate-auto-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'pending'), { recursive: true })
  await writeFile(pendingPlanPath(dir), '{"stale":true}', 'utf8')

  const warnings: string[] = []
  let childCalls = 0
  const fakeSubagents = {
    startActivation: async () => {
      childCalls += 1
      if (childCalls === 1) {
        return {
          result: Promise.resolve({
            output: [{
              type: 'text',
              text: JSON.stringify({
                memories: [
                  { id: 'user-rule', scope: 'global', kind: 'preference', title: 'User rule', body: 'Updated user rule with full detail.', tags: [], keys: [], appliesTo: 'always' },
                  { id: null, scope: 'project', kind: 'fact', title: 'Hallucinated project', body: 'Should be dropped without workspace.', tags: [], keys: [], appliesTo: 'never' },
                ],
                retire: ['old-unused'],
                conflicts: [{ keep: 'user-rule', drop: 'conflict-loser', reason: 'superseded by user-rule' }],
                skills: [],
                notes: 'auto-consolidated without workspace',
              }),
            }],
            stopReason: 'end_turn',
          }),
        }
      }
      // Second call is the autonomous adjudicator deciding user-rule (rewrite, hard) + conflict-loser (retire, hard).
      return {
        result: Promise.resolve({
          output: [{
            type: 'text',
            text: JSON.stringify({
              decisions: [
                { id: 'user-rule', accept: true, confidence: 0.92, reason: 'keeps all facts' },
                { id: 'conflict-loser', accept: true, confidence: 0.95, reason: 'superseded by user-rule' },
              ],
            }),
          }],
          stopReason: 'end_turn',
        }),
      }
    },
  }
  const runtime = new MemoriesRuntime({
    get: (key: string) => (key === 'subagents' ? fakeSubagents : undefined),
    logger: {
      info: () => undefined,
      warn: (fmt: string, ...args: unknown[]) => warnings.push(`${fmt} ${args.join(' ')}`),
      debug: () => undefined,
    },
  } as never, { memoriesDir: dir, autoExtract: false, consolidate: true, consolidateTimeoutMs: 5_000 })
  runtime.markConsolidatePresetReady(true)
  t.after(() => runtime.dispose())

  await runtime.store.upsert({ scope: 'global', title: 'User rule', body: 'Original user rule.', tags: [] }, undefined, 'user')
  await runtime.store.upsert({ scope: 'global', title: 'Old unused', body: 'Unused fact.', tags: [] }, undefined, 'auto')
  await runtime.store.upsert({ scope: 'global', title: 'Conflict loser', body: 'Old contradicting rule.', tags: [] }, undefined, 'auto')

  const parent = {
    session: { id: 's-noworkspace', header: { version: 0, id: 's-noworkspace', createdAt: 0, isSeeded: false } },
  } as never
  const summary = await runtime.consolidateNow(parent, { force: true })
  assert.ok(summary !== undefined)
  assert.match(summary, /Adjudicated 2 dispute\(s\): 2 accepted, 0 rejected/u)
  assert.equal(warnings.length, 0)
  assert.equal(existsSync(pendingPlanPath(dir)), false, 'legacy pending/consolidation.json is cleared and never recreated')
  assert.equal((await runtime.store.read('global', undefined, 'user-rule'))?.body, 'Updated user rule with full detail.')
  assert.equal(await runtime.store.read('global', undefined, 'old-unused'), undefined)
  assert.equal(await runtime.store.read('global', undefined, 'conflict-loser'), undefined)
})

test('adjudicateDisputesDirect works as tool-free fallback and downgrades reasoningEffort', async () => {
  const seenOptions: Record<string, unknown>[] = []
  const fakeLlm: LlmRuntime = {
    stream: (options: Record<string, unknown>) => {
      seenOptions.push(options)
      return (async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            decisions: [{ id: 'a', accept: true, confidence: 0.88, reason: 'keeps all facts' }],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  } as unknown as LlmRuntime

  const verdicts = await adjudicateDisputesDirect(fakeLlm, {
    ...modernRequest({
      parent: { session: { id: 's-direct' } } as never,
      route: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    }),
  }, [{
    id: 'a',
    scope: 'global',
    action: 'rewrite',
    title: 'A',
    reason: '这条是已固化的通用记忆',
    before: 'old text',
    after: 'new text',
    hard: true,
  }])
  assert.equal(verdicts.length, 1)
  assert.equal(verdicts[0]?.accept, true)
  assert.equal(seenOptions[0]?.reasoningEffort, 'low')
})

test('applyPlan preserves kind, durability, and asOf on upserts and rollback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-consolidate-fields-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new MemoryStore(dir)
  const existing = (await store.upsert({
    scope: 'global',
    kind: 'procedure',
    title: 'Existing procedure',
    body: 'Step 1 then step 2.',
    tags: ['proc'],
    appliesTo: 'releasing packages',
    durability: 'snapshot',
    asOf: 1_700_000_000_000,
  }, undefined, 'tool')).entry

  const target = {
    upsert: (draft: Parameters<MemoryStore['upsert']>[0], projectRoot: string | undefined, source: Parameters<MemoryStore['upsert']>[2], keepId?: string) =>
      store.upsert(draft, projectRoot, source, Date.now(), keepId),
    archive: (scope: Parameters<MemoryStore['archive']>[0], projectRoot: string | undefined, id: string) =>
      store.archive(scope, projectRoot, id, Date.now(), 'consolidation'),
    restore: (scope: Parameters<MemoryStore['restore']>[0], projectRoot: string | undefined, id: string) =>
      store.restore(scope, projectRoot, id),
  }

  await applyPlan(
    {
      upserts: [
        {
          id: null,
          scope: 'global',
          kind: 'failure',
          title: 'New failure note',
          body: 'Do not run old script.',
          tags: ['trap'],
          durability: 'snapshot',
          asOf: 1_750_000_000_000,
        },
        {
          id: existing.id,
          scope: 'global',
          kind: 'knowledge',
          title: existing.title,
          body: 'Updated knowledge body.',
          tags: ['proc'],
          durability: 'snapshot',
          asOf: 1_760_000_000_000,
        },
      ],
      retire: [],
      skills: [],
      notes: 'preserved kind and snapshot fields',
    },
    target,
    undefined,
    { entries: [existing] },
  )

  const created = await store.read('global', undefined, 'new-failure-note')
  assert.equal(created?.kind, 'failure')
  assert.equal(created?.durability, 'snapshot')
  assert.equal(created?.asOf, 1_750_000_000_000)

  const updated = await store.read('global', undefined, existing.id)
  assert.equal(updated?.kind, 'knowledge')
  assert.equal(updated?.asOf, 1_760_000_000_000)

  // Now verify rollback restores all fields (kind, appliesTo, durability, asOf) when a later step fails.
  const snapshotBeforeFail = [updated!]
  await assert.rejects(() => applyPlan(
    {
      upserts: [{
        id: existing.id,
        scope: 'global',
        kind: 'fact',
        title: existing.title,
        body: 'Should roll back.',
        tags: [],
      }],
      retire: ['boom'],
      skills: [],
      notes: 'force rollback',
    },
    {
      ...target,
      archive: async () => { throw new Error('disk full') },
    },
    undefined,
    { entries: snapshotBeforeFail },
  ))
  const rolledBack = await store.read('global', undefined, existing.id)
  assert.equal(rolledBack?.kind, 'knowledge')
  assert.equal(rolledBack?.appliesTo, 'releasing packages')
  assert.equal(rolledBack?.durability, 'snapshot')
  assert.equal(rolledBack?.asOf, 1_760_000_000_000)
  assert.equal(rolledBack?.body, 'Updated knowledge body.')
})
