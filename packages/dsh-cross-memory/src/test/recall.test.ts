/**
 * Tests for on-demand recall and the per-session memory switch.
 *
 * The once-per-conversation summary is cheap but static; a recall delta is what
 * answers a memory that only becomes relevant ten turns in. These tests pin the
 * three bounds that keep it from becoming a second, unbounded injection path —
 * a score threshold, a per-conversation cap, and never repeating an entry — and
 * the switch that turns the whole thing off for one session.
 *
 * @module dsh-cross-memory/test/recall.test
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoriesRuntime, isSubagentSession } from '../index.js'
import { renderRecall, renderRecallResult } from '../render.js'
import { hubTerms, matchCredit } from '../search.js'
import { Logger } from '@deepseek-ai/cordis'
import { MEMORY_SOURCE_KIND } from '../types.js'
import type { MemoriesConfig } from '../config.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { MemoryEntry } from '../types.js'

/** A context stand-in exposing only what the runtime touches. */
const stubContext = {
  get: () => undefined,
  logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
} as never

/**
 * A session stand-in whose surface carries at most one user message.
 *
 * The id is unique per call: state (usage counters, memory mode) is keyed by
 * session id on disk, and node:test runs tests in the same file concurrently, so
 * a shared id would let one test's writes change another's recall ranking.
 */
let sessionCounter = 0
function stubSession(cwd: string, userText = '', id = `test-session-${++sessionCounter}`): Session {
  return {
    id,
    header: { version: 0, id, createdAt: 0, cwd, isSeeded: false },
    seq: 1,
    requestHeader: () => undefined,
    deriveMessages: () => userText.length === 0
      ? []
      : [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] }],
  } as unknown as Session
}

/** An agent stand-in. */
function stubAgent(session: Session): Agent {
  return { id: session.id, session, status: 'idle' } as unknown as Agent
}

/** A runtime over a temp store. */
async function fixture(
  t: { after: (fn: () => void | Promise<void>) => void },
  settings: Partial<MemoriesConfig> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-recall-'))
  // The raw channel is on by default now; these tests are about the MEMORY half,
// so they switch it off unless a test asks for it.
  const runtime = new MemoriesRuntime(stubContext, { memoriesDir: dir, autoExtract: false, ragRecall: false, ...settings })
  t.after(() => {
    runtime.dispose()
    return rm(dir, { recursive: true, force: true })
  })
  return { dir, runtime }
}

/** The text of one message's content blocks. */
function textOf(message: { content: unknown } | undefined): string {
  return JSON.stringify(message?.content ?? '')
}

/** The raw text of the single memory block in one message. */
function blockText(message: { content: unknown } | undefined): string {
  const blocks = (message?.content ?? []) as readonly { type: string; text?: string }[]
  return blocks.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('')
}

/** A runtime over a temp store, with every log line captured. */
async function loggedFixture(
  t: { after: (fn: () => void | Promise<void>) => void },
  settings: Partial<MemoriesConfig> = {},
) {
  const lines: string[] = []
  // Rendered through the host's OWN formatter, not a hand-rolled stand-in: the
  // point is to see the line the plugin's log file would actually contain, and a
  // stub that skipped formatting would have hidden the very bug this covers.
  const context = {
    get: () => undefined,
    logger: {
      info: (...args: unknown[]) => void lines.push(render('info', args)),
      warn: (...args: unknown[]) => void lines.push(render('warn', args)),
      debug: (...args: unknown[]) => void lines.push(render('debug', args)),
      error: (...args: unknown[]) => void lines.push(render('error', args)),
    },
  } as never
  function render(type: 'error' | 'warn' | 'info' | 'debug', args: unknown[]): string {
    return Logger.format({} as never, { ts: Date.now(), type, name: 'dsh-cross-memory', args } as never)
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-recall-'))
  const runtime = new MemoriesRuntime(context, { memoriesDir: dir, autoExtract: false, ragRecall: false, ...settings })
  t.after(() => {
    runtime.dispose()
    return rm(dir, { recursive: true, force: true })
  })
  return { runtime, lines }
}

test('a recall that fires, and a near miss that is refused, both reach the log', async (t) => {
  // A stock `logLevel` keeps `info` and drops `debug`, and this plugin has
  // already paid for a 32-hour background stall that was invisible for exactly
  // that reason. A delta fires at most `recallMaxPerConversation` times, so it
  // is never worth suppressing.
  const { runtime, lines } = await loggedFixture(t)
  const session = stubSession(process.cwd(), 'pnpm')
  await runtime.write(session, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm, not npm.', tags: [] }, 'tool')
  await runtime.recallFor(stubAgent(session))
  assert.ok(lines.some((line) => line.includes('recalled')), `a fired delta is logged at info, got: ${lines.join(' | ')}`)
  // The refusal that hides a mis-tuned gate: the memory clears the lowered
  // relevance floor through its BODY and is still turned away by the evidence
  // gate (no strong-field term). Reported once per conversation so it cannot
  // become noise on a long session.
  const { runtime: other, lines: otherLines } = await loggedFixture(t)
  const gated = stubSession(process.cwd(), '日志在哪里看')
  // The shared word lives only in the body: it clears the relevance floor
  // (minScore * ALIAS_FLOOR_SHARE) without earning a strong term, which is what
  // makes the refusal the evidence gate's doing and worth a line in the log.
  await other.write(gated, { scope: 'global', title: '插件注册顺序', body: '插件在启动时注册，日志文件在启动时生成，日志路径可以在配置里改，日志级别分三档。', tags: ['插件'] }, 'tool')
  await other.recallFor(stubAgent(gated))
  const nearMisses = (): number => otherLines.filter((line) => line.includes('near miss worth reading')).length
  assert.equal(nearMisses(), 1, 'the refused-but-close case is reported')
  await other.recallFor(stubAgent(gated))
  assert.equal(nearMisses(), 1, 'and only once per conversation')

  // The host's formatter is cordis `Logger.format`, which matches only a single
  // letter after `%` and only knows `s d i f o O c C`. So `%.1f` is not even a
  // placeholder, and `%j` has no formatter and is emitted verbatim with its
  // argument appended unformatted. These lines exist to be read after the fact;
  // the `recalled` one had been unreadable in the field the whole time.
  for (const line of [...lines, ...otherLines]) {
    assert.doesNotMatch(line, /%[.a-zA-Z]|\$\{/u, `a log line must render its values, not its placeholders: ${line}`)
  }
})

test('an on-demand delta surfaces the memory the current turn matches', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), 'pnpm')
  await runtime.write(session, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm, not npm.', tags: [] }, 'tool')

  const delta = await runtime.recallFor(stubAgent(session))
  assert.ok(delta !== undefined, 'a strong match injects')
  assert.match(textOf(delta), /<memory-recall>/u)
  assert.match(textOf(delta), /Prefer pnpm/u)
  assert.equal(delta?.source.kind, MEMORY_SOURCE_KIND)
})

test('a delta is injected once per entry and capped per conversation', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), 'pnpm')
  const agent = stubAgent(session)

  await runtime.write(session, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm.', tags: [] }, 'tool')
  assert.ok(await runtime.recallFor(agent) !== undefined, 'the first entry earns a delta')
  assert.equal(await runtime.recallFor(agent), undefined, 'the same entry is never repeated')

  // The default cap is 8 deltas per conversation. One entry per turn keeps the
  // count unambiguous: each turn recalls exactly the entry that just arrived.
  for (let index = 0; index < 7; index += 1) {
    await runtime.write(session, { scope: 'global', title: `pnpm note ${index}`, body: `Note ${index} about pnpm.`, tags: [] }, 'tool')
    assert.ok(await runtime.recallFor(agent) !== undefined, `entry ${index + 2} still fits the default cap`)
  }
  await runtime.write(session, { scope: 'global', title: 'pnpm overflow', body: 'Overflow note about pnpm.', tags: [] }, 'tool')
  assert.equal(await runtime.recallFor(agent), undefined, 'the cap stops further deltas')
})

test('one delta carries every memory the same turn matches, best first', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), 'pnpm workspace hoisting')
  // Both entries clear the evidence gate (each shares two of the turn's words
  // with its title), and they clear it by different margins: the first carries
  // the turn's words in its title AND body, the second only in its title. So the
  // order is decided by relevance, not by which entry was written last.
  await runtime.write(session, { scope: 'global', title: 'pnpm workspace', body: 'One pnpm workspace, hoisted for speed.', tags: [] }, 'tool')
  await runtime.write(session, { scope: 'global', title: 'pnpm hoisting', body: 'A short note.', tags: [] }, 'tool')

  const delta = await runtime.recallFor(stubAgent(session))
  assert.ok(delta !== undefined)
  const text = textOf(delta)
  assert.match(text, /pnpm workspace/u, 'the stronger match is listed')
  assert.match(text, /pnpm hoisting/u, 'and so is the second one the turn matched')
  assert.ok(text.indexOf('pnpm workspace') < text.indexOf('pnpm hoisting'), 'ranked by relevance, best first')
  // One block, not two: the whole point of a delta is that it costs one message.
  assert.equal((text.match(/<memory-recall>/gu) ?? []).length, 1)
})

test('the delta byte budget bounds one block instead of dropping it', async (t) => {
  const { runtime } = await fixture(t, { recallMaxBytes: 500 })
  const session = stubSession(process.cwd(), 'pnpm note number seven')
  for (let index = 0; index < 8; index += 1) {
    // Each entry shares two of the turn's words (pnpm, note) with its TITLE, so
    // all eight clear the evidence gate and the byte budget is the only thing
    // limiting how many can be listed.
    await runtime.write(session, {
      scope: 'global',
      title: `pnpm note number ${index}`,
      body: `A note about pnpm, padded out so that a preview takes up real room.`,
      tags: [],
    }, 'tool')
  }
  const delta = await runtime.recallFor(stubAgent(session))
  assert.ok(delta !== undefined, 'a budget too small for everything still yields a block')
  const text = blockText(delta)
  assert.ok(Buffer.byteLength(text, 'utf8') <= 500, 'the block respects its budget')
  assert.match(text, /<memory-recall>/u)
  assert.match(text, /<\/memory-recall>/u, 'the closing frame survives the budget, or dedupe breaks')
  const listed = (text.match(/^- \[/gmu) ?? []).length
  assert.ok(listed >= 1, 'at least one memory is listed')
  assert.ok(listed < 8, 'and the budget stopped it short of the whole store')
})

test('a turn that shares only one alias still recalls, and says how it matched', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), '理零票第一步')
  await runtime.write(session, {
    scope: 'global',
    title: '本仓是一个 pnpm 工作区',
    body: '统一用 pnpm，不要跑 npm install。',
    tags: [],
    keys: ['零票'],
    appliesTo: '整理票据时',
  }, 'tool')
  const message = await runtime.recallFor(stubAgent(session))
  const text = blockText(message)
  // It fires at all: the strict gate refuses this turn (one shared term scoring
  // below the relevance floor), so without the alias pass this is silence.
  assert.match(text, /pnpm 工作区/u)
  // And it announces the weaker match, because a one-word hit read as a strong
  // one is exactly the misreading the annotation exists to prevent.
  assert.match(text, /按别名/u)
})

test('a memory the turn only shares body words with is not recalled', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), '前缀缓存会不会被打断')
  await runtime.write(session, {
    scope: 'global',
    title: '读项目约定再动代码',
    body: '前缀缓存很脆弱，别动它。',
    tags: [],
    appliesTo: '动手之前',
  }, 'tool')
  // The alias pass must not widen what counts as a match: body words are the
  // weakest claim in the store and it never reads them.
  assert.equal(await runtime.recallFor(stubAgent(session)), undefined)
})

test('a bare acknowledgement does not trigger a store scan', async (t) => {
  const { runtime } = await fixture(t, { recallMinQueryChars: 2 })
  const session = stubSession(process.cwd(), '好')
  await runtime.write(session, { scope: 'global', title: '好习惯', body: '每天提交。', tags: [] }, 'tool')
  assert.equal(await runtime.recallFor(stubAgent(session)), undefined, 'a one-character turn is skipped')
})

test('a Chinese turn reaches a memory it shares a phrase with', async (t) => {
  const { runtime } = await fixture(t)
  // The question and the title genuinely share the three consecutive characters
  // 件的日, while the title's own wording differs around them.
  const session = stubSession(process.cwd(), '这个插件的日志在哪里？')
  await runtime.write(session, {
    scope: 'global',
    title: '件的日志该去哪里看',
    body: '日志写在 dsh-cross-memory.log 里。',
    tags: [],
  }, 'tool')
  const delta = await runtime.recallFor(stubAgent(session))
  assert.ok(delta !== undefined, 'a Chinese turn with no spaces still recalls')
  assert.match(textOf(delta), /件的日志该去哪里看/u)
})

test('a Chinese turn reaches a memory it names in two non-adjacent pairs', async (t) => {
  const { runtime } = await fixture(t)
  // The turn and the title are unmistakably about the same thing and share NO
  // three-character run: the pairs 改动 and 提交 sit in different places in each.
  // Requiring a shared phrase meant this never surfaced — measured on the real
  // store, six ordinary mid-conversation turns recalled nothing for exactly this
  // reason, with the right memory sitting one shared pair away.
  const session = stubSession(process.cwd(), '帮我把这次改动提交一下')
  await runtime.write(session, {
    scope: 'global',
    title: '把混装的工作区改动拆成两笔提交',
    body: '同一文件里混装了两批无关改动时，按 hunk 重建文件，把每批改动拆成独立的提交，分阶段跑测试。',
    tags: [],
  }, 'tool')
  const delta = await runtime.recallFor(stubAgent(session))
  assert.ok(delta !== undefined, 'two shared topic pairs are enough, adjacent or not')
  assert.match(textOf(delta), /把混装的工作区改动拆成两笔提交/u)
})

test('a Chinese turn that shares one pair recalls only when the pair clears the floor', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), '该插件是否有日志')
  // Shares the isolated pair 插件 with the question and nothing longer. The
  // default gate is now one term plus the relevance floor, so this recalls: the
  // pair is in the title, and the body word 日志 is not evidence by itself.
  await runtime.write(session, {
    scope: 'global',
    title: '插件注册顺序',
    body: '插件在启动时注册，日志级别由配置决定。',
    tags: [],
  }, 'tool')
  assert.ok(await runtime.recallFor(stubAgent(session)) !== undefined,
    'one shared pair that clears the floor recalls')
  const counted = matchCredit(
    (await runtime.search(session, '该插件是否有日志', { limit: 1 }))[0]!.entry,
    '该插件是否有日志', 6, 1,
  )
  assert.equal(counted.evidence.strongTerms, 1, 'exactly one pair is credited')
})

test('appliesTo is what makes a memory reachable when the title shares no noun', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), '准备推送代码')
  await runtime.write(session, {
    scope: 'global',
    title: '提交后主动推送',
    body: '本项目的约定是提交后主动推送，不要留在本地。',
    tags: [],
    appliesTo: '准备推送代码之前',
  }, 'tool')
  assert.ok(await runtime.recallFor(stubAgent(session)) !== undefined,
    'the appliesTo phrase is exactly the signal for a turn like this')
})

test('a weak match and an unrelated turn inject nothing', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), 'what is the weather tomorrow')
  await runtime.write(session, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm.', tags: [] }, 'tool')
  assert.equal(await runtime.recallFor(stubAgent(session)), undefined)
})

test('the score threshold gates the delta', async (t) => {
  const { runtime } = await fixture(t, { recallMinScore: 1_000 })
  const session = stubSession(process.cwd(), 'pnpm')
  await runtime.write(session, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm.', tags: [] }, 'tool')
  assert.equal(await runtime.recallFor(stubAgent(session)), undefined)
})

test('recallMode once keeps the single summary, and off keeps nothing', async (t) => {
  const once = await fixture(t, { recallMode: 'once' })
  const onceSession = stubSession(process.cwd(), 'pnpm')
  await once.runtime.write(onceSession, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm.', tags: [] }, 'tool')
  assert.ok(await once.runtime.injectionFor(stubAgent(onceSession)) !== undefined, 'the summary still injects')
  assert.equal(await once.runtime.recallFor(stubAgent(onceSession)), undefined, 'no delta in once mode')

  const off = await fixture(t, { recallMode: 'off' })
  const offSession = stubSession(process.cwd(), 'pnpm')
  await off.runtime.write(offSession, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm.', tags: [] }, 'tool')
  assert.equal(await off.runtime.injectionFor(stubAgent(offSession)), undefined, 'off disables the summary')
  assert.equal(await off.runtime.recallFor(stubAgent(offSession)), undefined, 'and the delta')
})

test('a delta does not suppress the summary, and the summary suppresses a repeat', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), 'pnpm')
  await runtime.write(session, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm.', tags: [] }, 'tool')
  const agent = stubAgent(session)

  assert.ok(await runtime.recallFor(agent) !== undefined)
  // The delta carries the same `form`, but not the summary's frame, so the
  // conversation is still owed its once-per-conversation block.
  assert.ok(await runtime.injectionFor(agent) !== undefined, 'the summary still arrives')

  const other = stubSession(process.cwd(), 'pnpm', 'second-session')
  const secondAgent = stubAgent(other)
  await runtime.write(other, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm.', tags: [] }, 'tool')
  assert.ok(await runtime.injectionFor(secondAgent) !== undefined)
  assert.equal(await runtime.recallFor(secondAgent), undefined, 'the summary already listed the only entry')
})

test('the per-session switch suspends injection and deltas until it is turned back on', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), 'pnpm')
  await runtime.write(session, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm.', tags: [] }, 'tool')

  assert.match(runtime.setSessionMode(session, ''), /Memory is on/u)
  assert.match(runtime.setSessionMode(session, 'sideways'), /Usage: \/memories mode/u)
  assert.match(runtime.setSessionMode(session, 'off'), /off for this session/u)
  assert.equal(runtime.sessionMode(session), 'off')
  assert.equal(await runtime.injectionFor(stubAgent(session)), undefined)
  assert.equal(await runtime.recallFor(stubAgent(session)), undefined)

  runtime.setSessionMode(session, 'on')
  assert.equal(runtime.sessionMode(session), 'on')
  assert.ok(await runtime.injectionFor(stubAgent(session)) !== undefined, 'turning it back on re-arms the summary')
})

test('resetInjection re-arms both the summary and the delta budget', async (t) => {
  const { runtime } = await fixture(t)
  const session = stubSession(process.cwd(), 'pnpm')
  await runtime.write(session, { scope: 'global', title: 'Prefer pnpm', body: 'Use pnpm.', tags: [] }, 'tool')
  const agent = stubAgent(session)
  assert.ok(await runtime.recallFor(agent) !== undefined)
  assert.equal(await runtime.recallFor(agent), undefined)

  runtime.resetInjection(session)
  assert.ok(await runtime.recallFor(agent) !== undefined, 'a cleared conversation may see the memory again')
})
test('a hub term does not count as one of the two pieces of evidence', () => {
  // Two entries share the hub word `dsh`; only one is about the logger.
  const make = (id: string, title: string, tags: string[]): MemoryEntry => ({
    id, scope: 'global', kind: 'fact', title, body: 'body text', tags, keys: [],
    createdAt: 0, updatedAt: 0, uses: 0, lastUsedAt: 0, lastSurfacedAt: 0, source: 'auto',
  })
  const store = [
    make('logger', 'dsh plugin logger threshold', ['dsh', 'plugin']),
    make('other', 'dsh install path', ['dsh']),
    make('unrelated', 'surge proxy helpers', ['surge']),
  ]
  const hub = hubTerms(store, 0.5)   // 2 of 3 entries carry `dsh`
  assert.equal(hub('dsh'), true, 'a word in two thirds of the store is a hub')
  assert.equal(hub('plugin'), false)

  const entry = store[0] as MemoryEntry
  const query = 'dsh plugin'
  // `singleTerm: false` is how the summary's topical tier calls this; the recall
  // path leaves the one-strong-term escape hatch on, which would admit the entry
  // on relevance alone and hide what the discount did to the evidence count.
  const without = matchCredit(entry, query, 9, 2, { singleTerm: false })
  const withHub = matchCredit(entry, query, 9, 2, { singleTerm: false, hub })
  assert.equal(without.about, true, 'two terms with no discount')
  assert.equal(withHub.about, false, 'the hub word leaves one real term')
  assert.equal(without.evidence.strongTerms, 2)
  assert.equal(withHub.evidence.strongTerms, 1, 'the hub word is not counted')
  assert.equal(withHub.relevance, without.relevance, 'the discount changes evidence, not relevance')
  assert.equal(withHub.score, without.score, 'and not the ranking score either')
})

test('a query with two real terms still clears the gate when a hub word is present', () => {
  const make = (id: string, title: string, tags: string[]): MemoryEntry => ({
    id, scope: 'global', kind: 'fact', title, body: 'body text', tags, keys: [],
    createdAt: 0, updatedAt: 0, uses: 0, lastUsedAt: 0, lastSurfacedAt: 0, source: 'auto',
  })
  const store = [
    make('logger', 'dsh plugin logger threshold', ['dsh']),
    make('other', 'dsh install path', ['dsh']),
    make('third', 'dsh random note', ['dsh']),
  ]
  const hub = hubTerms(store, 0.5)
  const entry = store[0] as MemoryEntry
  assert.equal(matchCredit(entry, 'dsh plugin logger', 9, 2, { hub }).about, true)
})
test('an archived memory renders with an explicit marker, after any live ones', () => {
  const make = (id: string, title: string, body: string): MemoryEntry => ({
    id, scope: 'global', kind: 'fact', title, body, tags: [], keys: [],
    createdAt: 0, updatedAt: 0, uses: 0, lastUsedAt: 0, lastSurfacedAt: 0, source: 'auto',
  })
  const live = make('live', 'Current rule', 'this is what we do now')
  const retired = make('retired', 'Old rule', 'this is what we used to do')
  const mixed = renderRecall([live], 4_000, [retired])
  assert.ok(mixed !== undefined)
  assert.match(mixed ?? '', /\[archived\] Old rule/u, 'a retired memory says so')
  assert.ok((mixed ?? '').indexOf('Current rule') < (mixed ?? '').indexOf('[archived]'), 'live entries come first')

  const onlyRetired = renderRecall([], 4_000, [retired])
  assert.ok(onlyRetired !== undefined, 'an archived-only block is still worth emitting')
  assert.match(onlyRetired ?? '', /以前是这么说的/u)

  assert.equal(renderRecall([], 4_000, []), undefined, 'nothing to say renders nothing')
})

test('the stronger lexical match is listed first, even when a weaker one is fresher and better read', async (t) => {
  // Ordering a recall block by relevance × importance × decay is not a tie-break:
  // importance spans 1–5 and decay 0.25–1, so a stale, never-read memory that the
  // turn actually names loses its slot to a fresher, well-read memory that merely
  // shares the topic. Measured on 150 hand-written turns against a real 732-entry
  // store (bench/ablate.mjs), the attention-first sort put the turn's own memory
  // first 42% of the time and in the four injected slots 75%; relevance first
  // gives 80% / 91%. This pins the ordering so a later "let recency win" patch has
  // to face the measurement again.
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-order-'))
  const runtime = new MemoriesRuntime(stubContext, { memoriesDir: dir, autoExtract: false })
  t.after(() => {
    runtime.dispose()
    return rm(dir, { recursive: true, force: true })
  })
  const days = (count: number): string => new Date(Date.now() - count * 86_400_000).toISOString()
  const entries = join(dir, 'entries')
  await mkdir(entries, { recursive: true })
  const write = (id: string, title: string, body: string, ageDays: number, uses: number) =>
    writeFile(join(entries, `${id}.md`), [
      '---',
      `id: ${id}`,
      'scope: global',
      'kind: fact',
      `title: ${title}`,
      'tags: 同步',
      `created: ${days(ageDays)}`,
      `updated: ${days(ageDays)}`,
      'source: auto',
      `uses: ${uses}`,
      '---',
      '',
      body,
    ].join('\n'))
  // The entry the turn is about: old and never read.
  await write('sync-conflict-at', '记忆库同步冲突按 at 取新', '两边都改过同一个条目时，按 updated 时间戳取新的那份，旧的作为归档留下。', 200, 0)
  // Shares the topic, nothing more: fresh and read five times, so it wins on both
  // attention factors and loses on the one that means "this is the memory".
  await write('sync-general', '记忆库同步', '同步是后台任务，按间隔运行，不阻塞对话。', 0, 5)

  const session = stubSession(process.cwd(), '记忆库同步冲突怎么合并，两边都改过了')
  const text = blockText(await runtime.recallFor(stubAgent(session)))
  // Body-unique markers, not titles: one title is a prefix of the other, and an
  // indexOf on the shorter one would find the longer entry and pass either way.
  const exact = text.indexOf('两边都改过')
  const weaker = text.indexOf('不阻塞对话')
  assert.ok(exact >= 0, `the turn's own memory must be recalled, got: ${text}`)
  assert.ok(weaker >= 0, `the weaker match is still worth a slot, got: ${text}`)
  assert.ok(exact < weaker, `the memory the turn is about comes first, got: ${text}`)
})

test('recallFor deduplicates repeated steps within the same human user turn and continuation turns', async (t) => {
  const { dir, runtime } = await fixture(t, { ragRecall: true })
  const entries = join(dir, 'entries')
  await mkdir(entries, { recursive: true })
  await writeFile(join(entries, 'alpha.md'), [
    '---',
    'id: alpha',
    'scope: global',
    'kind: fact',
    'title: 阿尔法构建规矩',
    'tags: build',
    'keys: alpha, build',
    'created: 2026-01-01T00:00:00.000Z',
    'updated: 2026-01-01T00:00:00.000Z',
    'source: auto',
    '---',
    '',
    '阿尔法仓库必须先跑 build 再跑 test。',
  ].join('\n'))
  let messages: unknown[] = [
    { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '阿尔法仓库 build 规矩是什么' }] },
  ]
  const session = {
    id: 'dedup-turn-session',
    header: { version: 0, id: 'dedup-turn-session', createdAt: 0, cwd: dir, isSeeded: false },
    seq: 1,
    requestHeader: () => undefined,
    deriveMessages: () => messages,
  } as unknown as Session
  const agent = stubAgent(session)
  // Simulate RAG excerpts on the first step; second step and continuation turn must not duplicate them.
  let ragCalls = 0
  ;(runtime as unknown as { ragExcerpts: () => Promise<unknown[]> }).ragExcerpts = async () => {
    ragCalls += 1
    return [{ sessionId: 'other-session', seq: 1, role: 'assistant', text: '阿尔法仓库 build 规矩：先 build 再 test，这是一段历史对话原文片段。' }]
  }
  const first = await runtime.recallFor(agent)
  assert.ok(first !== undefined, 'first step recalls')
  assert.equal(ragCalls, 1)

  // Simulate tool-call step 2 AND a refusal-guard continuation message on the same user turn.
  messages = [
    ...messages,
    { id: 'c1', role: 'user', source: { kind: 'cordis-host-runner' }, content: [{ type: 'text', text: '继续' }] },
  ]
  const second = await runtime.recallFor(agent)
  assert.equal(second, undefined, 'same user turn must not trigger duplicate RAG or recall')
  assert.equal(ragCalls, 1, 'ragExcerpts must not re-run for the same user turn')
})

test('isSubagentSession detects subagent origin and delegationDepth', () => {
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } } as unknown as Session), true)
  assert.equal(isSubagentSession({ header: { delegationDepth: 1 } } as unknown as Session), true)
  assert.equal(isSubagentSession({ header: { origin: 'interactive', delegationDepth: 0 } } as unknown as Session), false)
})

test('recallFor deduplicates entries sharing the same id across project and global scopes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-recall-dedupe-'))
  const repo = join(dir, 'repo')
  await mkdir(join(repo, '.git'), { recursive: true })
  const runtime = new MemoriesRuntime(stubContext, { memoriesDir: join(dir, 'memories'), autoExtract: false, ragRecall: false })
  t.after(async () => {
    runtime.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  await runtime.store.upsert({
    scope: 'global',
    title: 'Shared deployment rule',
    body: 'Global copy of deployment rule with build and deploy steps.',
    tags: ['deploy'],
  }, undefined, 'tool', 1_000)
  await runtime.store.upsert({
    scope: 'project',
    title: 'Shared deployment rule',
    body: 'Project copy of deployment rule with build and deploy steps.',
    tags: ['deploy'],
  }, repo, 'tool', 2_000)

  const session = stubSession(repo, 'What is the Shared deployment rule for build and deploy?')
  const recalled = await runtime.recallFor({ id: 'a1', session } as Agent)
  assert.ok(recalled !== undefined)
  const text = (recalled.content[0] as { text: string }).text
  assert.match(text, /Project copy/u)
  assert.doesNotMatch(text, /Global copy/u)
  assert.equal((text.match(/Shared deployment rule/gu) ?? []).length, 1)
})

test('renderRecallResult reports exact listed subset and recallFor/deltaFor only count rendered entries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-recall-budget-'))
  const runtime = new MemoriesRuntime(stubContext, {
    memoriesDir: dir,
    autoExtract: false,
    ragRecall: false,
    recallMaxBytes: 420,
    recallMaxPerConversation: 4,
    injectDelta: true,
    deltaMaxBytes: 500,
  })
  t.after(async () => {
    runtime.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  const specs = [
    { title: 'Alpha release gate checklist before shipping', body: 'Check build hashes, package lockfile integrity, and release workflow triggers carefully.', idx: 1 },
    { title: 'Beta artifact manifest verification protocol', body: 'Confirm SHA-256 digests across zipped assets, manifest entries, and installer folders.', idx: 2 },
    { title: 'Gamma rollback drill procedure for production', body: 'Keep previous build snapshot ready, stop running worker processes, and restore backup files.', idx: 3 },
    { title: 'Delta canary smoke validation requirements', body: 'Run live endpoint probe, verify database schema migration version, and inspect error counters.', idx: 4 },
  ]
  for (const spec of specs) {
    await runtime.store.upsert({
      scope: 'global',
      title: spec.title,
      body: spec.body,
      tags: ['deploy', 'checklist'],
      keys: ['deploy', 'checklist'],
    }, undefined, 'tool', spec.idx * 1000)
  }

  const all = await runtime.store.list('global', undefined, { fresh: true })
  const fit = renderRecallResult(all, 420)
  assert.ok(fit !== undefined)
  assert.ok(fit.listed.length >= 1 && fit.listed.length < all.length, `expected partial fit, got ${fit.listed.length}/${all.length}`)

  const session = stubSession(dir, 'Run deploy checklist')
  const agent = { id: 'a-budget', session } as Agent
  const recalled = await runtime.recallFor(agent)
  assert.ok(recalled !== undefined)
  const text = (recalled.content[0] as { text: string }).text
  const renderedBullets = (text.match(/^- \[/gm) ?? []).length
  assert.equal(renderedBullets, fit.listed.length)

  // Only rendered entries were marked surfaced / counted, so a follow-up turn
  // with remaining budget can still recall the unrendered entries!
  const remainingCount = all.length - renderedBullets
  const nextTurn = stubSession(dir, 'Run deploy checklist again')
  ;(nextTurn as { id: string }).id = session.id
  // Reuse same session object with updated deriveMessages so seenIds & recallCounts carry over
  ;(session as unknown as { deriveMessages: () => unknown[] }).deriveMessages = () => [
    { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run deploy checklist again' }] },
  ]
  const second = await runtime.recallFor(agent)
  assert.ok(second !== undefined, `unrendered entries (${remainingCount}) remain recallable on next turn`)

  // deltaFor under tight budget only marks entries that fit in deltaMaxBytes.
  const deltaDir = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-delta-budget-'))
  const deltaRuntime = new MemoriesRuntime(stubContext, {
    memoriesDir: deltaDir,
    autoExtract: false,
    ragRecall: false,
    injectDelta: true,
    deltaMaxBytes: 500,
  })
  t.after(async () => {
    deltaRuntime.dispose()
    await rm(deltaDir, { recursive: true, force: true })
  })
  const dSession = stubSession(deltaDir, 'Start session')
  const dAgent = { id: 'a-delta', session: dSession } as Agent
  await deltaRuntime.write(dSession, { scope: 'global', title: 'Initial rule', body: 'Initial.', tags: ['init'] }, 'tool')
  await deltaRuntime.injectionFor(dAgent)
  await new Promise((r) => setTimeout(r, 20))
  for (const idx of [1, 2, 3]) {
    await deltaRuntime.store.upsert({
      scope: 'global',
      title: `Fresh delta note ${idx}`,
      body: `Detailed fresh delta note ${idx} with long explanation that exceeds a single tight 500 byte delta block budget.`,
      tags: ['delta'],
    }, undefined, 'tool', Date.now() + 2000 + idx)
  }
  const deltaMsg = await deltaRuntime.deltaFor(dAgent)
  assert.ok(deltaMsg !== undefined)
  const deltaText = (deltaMsg.content[0] as { text: string }).text
  const deltaBullets = (deltaText.match(/^- \[/gm) ?? []).length
  assert.match(deltaText, new RegExp(`这 ${deltaBullets} 条记忆是在本次会话开始之后`, 'u'))
})

test('recallFor runs alias fallback before rag-only shortcut when eligible is empty', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-alias-rag-'))
  const runtime = new MemoriesRuntime(stubContext, {
    memoriesDir: dir,
    autoExtract: false,
    ragRecall: true,
    recallMinScore: 10,
    recallMinTerms: 2,
  })
  t.after(async () => {
    runtime.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  await runtime.store.upsert({
    scope: 'global',
    title: '工作区拆包规范',
    body: '多包工作区统一使用 pnpm workspace 管理依赖。',
    tags: ['tooling'],
    keys: ['monorepo'],
    appliesTo: '配置 monorepo 工作区时',
  }, undefined, 'tool', 1_000)

  ;(runtime as unknown as { ragExcerpts: () => Promise<unknown[]> }).ragExcerpts = async () => [
    { sessionId: 'other-sess', seq: 1, role: 'assistant', text: '历史会话讨论过 monorepo 的依赖配置细节。' },
  ]
  const session = stubSession(dir, 'monorepo 该怎么配？')
  const msg = await runtime.recallFor({ id: 'a-alias', session } as Agent)
  assert.ok(msg !== undefined)
  const text = (msg.content[0] as { text: string }).text
  assert.match(text, /按别名（keys\/appliesTo）匹配/u)
  assert.match(text, /工作区拆包规范/u)
  assert.match(text, /Original conversation excerpts/u)
})
