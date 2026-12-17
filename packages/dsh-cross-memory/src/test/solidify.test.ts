/**
 * Tests for auto-solidification and periodic review of universal (`global`) memories.
 *
 * @module dsh-cross-memory/test/solidify.test
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { MemoriesRuntime } from '../index.js'
import { planRetention } from '../retention.js'
import {
  parseSolidifyReply,
  parseSolidifyReviewReply,
  selectSolidifiedForReview,
  selectSolidifyCandidates,
} from '../solidify.js'
import { MemoryStore } from '../storage.js'
import type { MemoryEntry, RetentionRow } from '../types.js'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-16T12:00:00Z')

function entry(partial: Partial<MemoryEntry> & Pick<MemoryEntry, 'id' | 'title'>): MemoryEntry {
  return {
    scope: 'global',
    kind: 'fact',
    body: `Body for ${partial.id}`,
    tags: [],
    keys: [],
    createdAt: NOW - 10 * DAY,
    updatedAt: NOW - 10 * DAY,
    uses: 0,
    lastUsedAt: 0,
    lastSurfacedAt: 0,
    source: 'auto',
    ...partial,
  }
}

test('selectSolidifyCandidates filters by scope, uses, age, durability, and capacity', () => {
  const entries: MemoryEntry[] = [
    entry({ id: 'already', title: 'Already', solidified: true, uses: 50 }),
    entry({ id: 'pinned', title: 'Pinned', pinned: true, uses: 50 }),
    entry({ id: 'permanent', title: 'Permanent', permanent: true, uses: 50 }),
    entry({ id: 'proj', scope: 'project', title: 'Project', uses: 50 }),
    entry({ id: 'snap', title: 'Snapshot', durability: 'snapshot', uses: 50 }),
    entry({ id: 'too-young', title: 'Young', createdAt: NOW - 2 * DAY, uses: 50 }),
    entry({ id: 'too-few', title: 'Low use', uses: 3 }),
    entry({ id: 'fact-high', title: 'Fact high', kind: 'fact', uses: 20 }),
    entry({ id: 'pref-mid', title: 'Pref mid', kind: 'preference', uses: 4 }), // boosted by state.db to 8
  ]
  const rows: RetentionRow[] = [
    { scope: 'global', id: 'pref-mid', uses: 8, lastUsedAt: NOW - DAY, surfacedAt: 0, consolidatedAt: 0 },
  ]
  const picked = selectSolidifyCandidates(entries, rows, {
    minUses: 5,
    minAgeDays: 7,
    maxEntries: 2,
    now: NOW,
  })
  // Cap is 2, 1 is already solidified -> at most 1 slot remaining; preference beats fact.
  assert.deepEqual(picked.map((item) => item.id), ['pref-mid'])
})

test('selectSolidifiedForReview selects due global solidified entries oldest-reviewed first', () => {
  const entries: MemoryEntry[] = [
    entry({ id: 'fresh', title: 'Fresh', solidified: true, solidifiedAt: NOW - 20 * DAY, reviewedAt: NOW - 5 * DAY }),
    entry({ id: 'never-reviewed', title: 'Never reviewed', solidified: true, solidifiedAt: NOW - 15 * DAY }),
    entry({ id: 'oldest-reviewed', title: 'Oldest reviewed', solidified: true, solidifiedAt: NOW - 30 * DAY, reviewedAt: NOW - 20 * DAY }),
    entry({ id: 'not-solid', title: 'Not solid', solidified: false, updatedAt: NOW - 40 * DAY }),
  ]
  const due = selectSolidifiedForReview(entries, { reviewIntervalDays: 14, now: NOW })
  assert.deepEqual(due.map((item) => item.id), ['oldest-reviewed', 'never-reviewed'])
})

test('parseSolidifyReply and parseSolidifyReviewReply validate ids and enforce maxApprove', () => {
  const known = new Set(['a', 'b', 'c'])
  const promote = parseSolidifyReply(JSON.stringify({
    decisions: [
      { id: 'a', solidify: true, reason: '通用偏好' },
      { id: 'unknown', solidify: true, reason: '未知' },
      { id: 'b', solidify: true, reason: '通用流程' },
      { id: 'c', solidify: false, reason: '一次性状态' },
    ],
  }), known, 1)
  assert.deepEqual(promote.map((d) => [d.id, d.solidify]), [['a', true], ['b', false], ['c', false]])

  const review = parseSolidifyReviewReply(JSON.stringify({
    reviews: [
      { id: 'a', action: 'keep', reason: '仍然适用' },
      { id: 'b', action: 'demote', reason: '不再通用' },
      { id: 'c', action: 'retire', reason: '已被取代' },
      { id: 'bad', action: 'keep', reason: '未知' },
      { id: 'a', action: 'retire', reason: '重复忽略' },
    ],
  }), known)
  assert.deepEqual(review.map((r) => [r.id, r.action]), [['a', 'keep'], ['b', 'demote'], ['c', 'retire']])
})

test('solidified frontmatter round-trips, preserves on omitted fields, and is exempt from retention & cap eviction', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-solidify-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new MemoryStore(dir)
  store.entryLimit = () => 1

  const first = (await store.upsert({
    scope: 'global',
    title: 'Core preference',
    body: 'Always run tests before pushing.',
    tags: ['git'],
    kind: 'preference',
    solidified: true,
    solidifiedAt: NOW - 20 * DAY,
    reviewedAt: NOW - 10 * DAY,
  }, undefined, 'auto', NOW - 20 * DAY)).entry
  assert.equal(first.solidified, true)
  assert.equal(first.solidifiedAt, NOW - 20 * DAY)
  assert.equal(first.reviewedAt, NOW - 10 * DAY)

  // Rewriting body without mentioning solidified preserves the flag.
  const rewritten = (await store.upsert({
    scope: 'global',
    title: 'Core preference',
    body: 'Always run tests and typecheck before pushing.',
    tags: ['git'],
    kind: 'preference',
  }, undefined, 'auto', NOW - 5 * DAY, first.id)).entry
  assert.equal(rewritten.solidified, true)
  assert.equal(rewritten.solidifiedAt, NOW - 20 * DAY)

  // Write two more normal memories with maxEntriesPerScope: 1; core-preference must survive eviction.
  await store.upsert({ scope: 'global', title: 'Ephemeral 1', body: 'tmp 1', tags: [] }, undefined, 'auto', NOW - 4 * DAY)
  await store.upsert({ scope: 'global', title: 'Ephemeral 2', body: 'tmp 2', tags: [] }, undefined, 'auto', NOW - 3 * DAY)
  const live = await store.list('global', undefined, { fresh: true })
  assert.equal(live.some((item) => item.id === first.id), true, 'solidified entry survives cap eviction')

  // Retention also skips solidified entries even when unused for > 90 days.
  const oldSolid = entry({ id: 'old-solid', title: 'Old solid', solidified: true, createdAt: NOW - 400 * DAY, updatedAt: NOW - 400 * DAY })
  assert.deepEqual(planRetention([oldSolid], [], { maxUnusedDays: 90, snapshotMaxAgeDays: 60, now: NOW }), [])

  // Explicit demotion clears solidified and solidifiedAt.
  const demoted = (await store.upsert({
    scope: 'global',
    title: 'Core preference',
    body: rewritten.body,
    tags: ['git'],
    solidified: false,
    reviewedAt: NOW,
  }, undefined, 'auto', NOW, first.id)).entry
  assert.equal(demoted.solidified, undefined)
  assert.equal(demoted.solidifiedAt, undefined)
  assert.equal(demoted.reviewedAt, NOW)
})

test('MemoriesRuntime.runSolidifyIfDue promotes candidates and periodically reviews keep/demote/retire', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-solidify-runtime-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  let mode: 'promote' | 'review' = 'promote'
  const seenEfforts: (string | undefined)[] = []
  const fakeLlm = {
    stream: (options: { reasoningEffort?: string }) => {
      seenEfforts.push(options.reasoningEffort)
      return (async function* () {
        const text = mode === 'promote'
          ? JSON.stringify({
            decisions: [{ id: 'cand-rule', solidify: true, reason: '跨项目通用的工程规则' }],
          })
          : JSON.stringify({
            reviews: [
              { id: 'keep-rule', action: 'keep', reason: '持续高频有效' },
              { id: 'demote-rule', action: 'demote', reason: '不再通用，降回普通生命周期' },
              { id: 'retire-rule', action: 'retire', reason: '已被新规取代' },
            ],
          })
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  } as unknown as LlmRuntime

  const runtime = new MemoriesRuntime({
    get: (key: string) => (key === 'llm' ? fakeLlm : undefined),
    logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
  } as never, {
    memoriesDir: dir,
    autoExtract: false,
    consolidate: false,
    solidifyEnabled: true,
    solidifyMinUses: 5,
    solidifyMinAgeDays: 7,
    solidifyReviewIntervalDays: 14,
    solidifyMaxEntries: 10,
  })
  t.after(() => runtime.dispose())

  const now = Date.now()
  const session = {
    id: 's-solidify',
    header: { version: 0, id: 's-solidify', createdAt: 0, isSeeded: false },
    requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' } }),
  } as unknown as Session

  // Seed one promotion candidate (old enough, >= 5 uses via state.db) and three due solidified entries.
  await runtime.store.upsert({
    scope: 'global',
    kind: 'preference',
    title: 'Cand rule',
    body: 'Always keep main branch clean.',
    tags: ['git'],
  }, undefined, 'auto', now - 10 * DAY)
  for (let i = 0; i < 6; i += 1) runtime.state.bumpUsage('global', 'cand-rule')

  for (const id of ['Keep rule', 'Demote rule', 'Retire rule']) {
    await runtime.store.upsert({
      scope: 'global',
      kind: 'knowledge',
      title: id,
      body: `Body for ${id}.`,
      tags: ['rule'],
      solidified: true,
      solidifiedAt: now - 30 * DAY,
      reviewedAt: now - 20 * DAY,
    }, undefined, 'auto', now - 20 * DAY)
  }

  // First pass: promotion only (when review isn't running yet in mock, wait: both candidates and dueReview exist!).
  // Run with mode='promote' first only on candidate by having the due ones reviewed cleanly in second pass, or run together:
  mode = 'promote'
  // Temporarily bump keep/demote/retire reviewedAt to recent so first pass only exercises promote, then rewind for review pass.
  for (const id of ['keep-rule', 'demote-rule', 'retire-rule']) {
    const existing = await runtime.store.read('global', undefined, id)
    assert.ok(existing !== undefined)
    await runtime.store.upsert({ ...existing, reviewedAt: now - 1 * DAY }, undefined, 'auto', now - 1 * DAY, id)
  }
  const promoteOut = await runtime.runSolidifyIfDue(session, { force: true })
  assert.match(promoteOut ?? '', /1 solidified/u)
  assert.equal((await runtime.store.read('global', undefined, 'cand-rule'))?.solidified, true)

  // Now set keep/demote/retire reviewedAt back 20 days to trigger periodic review.
  for (const id of ['keep-rule', 'demote-rule', 'retire-rule']) {
    const existing = await runtime.store.read('global', undefined, id)
    assert.ok(existing !== undefined)
    await runtime.store.upsert({ ...existing, reviewedAt: now - 20 * DAY }, undefined, 'auto', now - 20 * DAY, id)
  }
  mode = 'review'
  const reviewOut = await runtime.runSolidifyIfDue(session, { force: true })
  assert.match(reviewOut ?? '', /1 kept, 1 demoted, 1 retired/u)

  const kept = await runtime.store.read('global', undefined, 'keep-rule')
  const demoted = await runtime.store.read('global', undefined, 'demote-rule')
  const retired = await runtime.store.read('global', undefined, 'retire-rule')
  assert.equal(kept?.solidified, true)
  assert.ok((kept?.reviewedAt ?? 0) > now - 60_000)
  assert.equal(demoted?.solidified, undefined)
  assert.equal(retired, undefined)
  const archived = await runtime.store.listArchived('global', undefined)
  assert.equal(archived.some((item) => item.id === 'retire-rule'), true)
  assert.equal(seenEfforts.every((effort) => effort === 'low'), true)

  const report = await runtime.coreReport()
  assert.match(report, /2\/10 solidified universal memories/u)
})

test('rejected solidify candidates enter 30-day cooldown and demoted entries do not ping-pong', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-solidify-cooldown-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const now = Date.now()
  const rejectedCandidate = entry({ id: 'reject-me', title: 'Reject me', kind: 'preference', uses: 30, createdAt: now - 20 * DAY })
  const demotedCandidate = entry({ id: 'demote-me', title: 'Demote me', kind: 'preference', uses: 25, createdAt: now - 20 * DAY, reviewedAt: now - 2 * DAY })
  const expiredDemoted = entry({ id: 'expired-demote', title: 'Expired demote', kind: 'preference', uses: 25, createdAt: now - 40 * DAY, reviewedAt: now - 35 * DAY })
  const freshCandidate = entry({ id: 'approve-me', title: 'Approve me', kind: 'fact', uses: 6, createdAt: now - 10 * DAY })

  // Unit check: cooldown filters out both rejectedAt and recent reviewedAt, while expired cooldown re-enters.
  const picked = selectSolidifyCandidates([rejectedCandidate, demotedCandidate, expiredDemoted, freshCandidate], [], {
    minUses: 5,
    minAgeDays: 7,
    maxEntries: 60,
    rejectedAt: new Map([['reject-me', now - 3 * DAY]]),
    now,
  })
  assert.deepEqual(picked.map((e) => e.id), ['expired-demote', 'approve-me'])

  // Runtime check: rejecting first candidate defers it in state.db so second pass inspects next candidate.
  let pass = 0
  const seenCandidates: string[][] = []
  const fakeLlm = {
    stream: (opts: { messages: { content: { text: string }[] }[] }) => {
      pass += 1
      const prompt = opts.messages[0]?.content[0]?.text ?? ''
      const ids = [...prompt.matchAll(/^- id: (\S+)/gmu)].map((m) => m[1]!)
      seenCandidates.push(ids)
      return (async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            decisions: pass === 1
              ? [{ id: 'cand-1', solidify: false, reason: '一次性项目快照' }]
              : [{ id: 'cand-2', solidify: true, reason: '通用跨项目规范' }],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const runtime = new MemoriesRuntime({
    get: (key: string) => (key === 'llm' ? fakeLlm : undefined),
    logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
  } as never, {
    memoriesDir: dir,
    autoExtract: false,
    solidifyEnabled: true,
    solidifyMinUses: 5,
    solidifyMinAgeDays: 7,
    solidifyMaxEntries: 10,
  })
  t.after(() => runtime.dispose())
  const session = {
    id: 's-cool',
    header: { version: 0, id: 's-cool', createdAt: 0, isSeeded: false },
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    deriveMessages: () => [],
  } as unknown as Session

  const c1 = (await runtime.store.upsert({ scope: 'global', kind: 'preference', title: 'Cand 1', body: 'Candidate one.', tags: [] }, undefined, 'auto', now - 15 * DAY, 'cand-1')).entry
  await runtime.store.writeCounters(c1, undefined, { uses: 20, lastUsedAt: now - DAY })
  const c2 = (await runtime.store.upsert({ scope: 'global', kind: 'fact', title: 'Cand 2', body: 'Candidate two.', tags: [] }, undefined, 'auto', now - 15 * DAY, 'cand-2')).entry
  await runtime.store.writeCounters(c2, undefined, { uses: 6, lastUsedAt: now - DAY })

  const out1 = await runtime.runSolidifyIfDue(session, { force: true })
  assert.match(out1 ?? '', /0 solidified, 1 deferred/u)

  // Manually run selectSolidifyCandidates simulation via second forced pass with maxPerPass=1 or verify cand-1 is excluded on pass 2.
  const out2 = await runtime.runSolidifyIfDue(session, { force: true })
  assert.match(out2 ?? '', /1 solidified/u)
  assert.deepEqual(seenCandidates[0], ['cand-1', 'cand-2'])
  assert.deepEqual(seenCandidates[1], ['cand-2'])
})
