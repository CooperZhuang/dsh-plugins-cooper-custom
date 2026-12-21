/**
 * Tests for L4 Commitment state machine, quiet hours, and Bark-only delivery.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { sendBarkNotification } from '../core/bark.js'
import { checkDueCommitmentsAndNotify, expireStaleCommitments, isQuietHours, transitionCommitment, upsertCommitment } from '../core/commitments.js'
import { MemoryDb } from '../core/db.js'
import { GLOBAL_SCOPE } from '../core/scope.js'

test('isQuietHours parses normal and midnight-crossing windows', () => {
  const night = new Date(2026, 11, 18, 23, 30, 0)
  const early = new Date(2026, 11, 18, 7, 15, 0)
  const noon = new Date(2026, 11, 18, 12, 0, 0)
  assert.equal(isQuietHours('22:00-08:00', night), true)
  assert.equal(isQuietHours('22:00-08:00', early), true)
  assert.equal(isQuietHours('22:00-08:00', noon), false)
  assert.equal(isQuietHours('', night), false)
})

test('sendBarkNotification sends POST JSON and checks HTTP status + code===200', async () => {
  const calls: { url: string; method: string; body: Record<string, unknown> }[] = []
  const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: String(init?.method), body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ code: 200, message: 'success' }), { status: 200 })
  }) as typeof fetch

  const res = await sendBarkNotification({
    title: '测试标题',
    body: '测试正文',
    explicitConfig: { server: 'https://api.day.app', key: 'secret-key-not-logged' },
    fetchImpl: okFetch,
  })
  assert.equal(res.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.method, 'POST')
  assert.equal(calls[0]?.url, 'https://api.day.app/secret-key-not-logged')
  assert.equal(calls[0]?.body['title'], '测试标题')

  const badCodeFetch = (async () => new Response(JSON.stringify({ code: 400, message: 'invalid key' }), { status: 200 })) as typeof fetch
  const fail = await sendBarkNotification({
    title: 't',
    body: 'b',
    explicitConfig: { key: 'k' },
    fetchImpl: badCodeFetch,
  })
  assert.equal(fail.ok, false)
  assert.match(fail.reason ?? '', /400/u)
})

test('commitments transition cleanly and overdue items trigger one Bark summary outside quiet hours', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-commitments-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cfgPath = join(dir, 'bark.json')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(cfgPath, JSON.stringify({ server: 'https://api.day.app', key: 'test-bark-key' }), 'utf8')

  const db = new MemoryDb(dir)
  db.upsertScope(GLOBAL_SCOPE)

  const now = new Date(2026, 11, 18, 14, 0, 0).getTime()
  const c1 = await upsertCommitment(db, dir, 'mac', { scopeId: 'global', text: '给 Mubea 发报价单', dueAt: now - 3600_000 }, now - 7200_000)
  const c2 = await upsertCommitment(db, dir, 'mac', { scopeId: 'global', text: '未来事项', dueAt: now + 86_400_000 }, now - 7200_000)

  let sentCount = 0
  const mockFetch = (async () => {
    sentCount += 1
    return new Response(JSON.stringify({ code: 200, message: 'success' }), { status: 200 })
  }) as typeof fetch

  // Suppressed inside quiet hours
  const quiet = await checkDueCommitmentsAndNotify(db, dir, 'mac', {
    enabled: true,
    quietHours: '13:00-15:00',
    barkConfigPath: cfgPath,
    now,
    fetchImpl: mockFetch,
  })
  assert.equal(quiet.sent, false)
  assert.equal(sentCount, 0)

  // Delivered outside quiet hours
  const sent = await checkDueCommitmentsAndNotify(db, dir, 'mac', {
    enabled: true,
    quietHours: '22:00-08:00',
    barkConfigPath: cfgPath,
    now,
    fetchImpl: mockFetch,
  })
  assert.equal(sent.dueCount, 1)
  assert.equal(sent.sent, true)
  assert.equal(sentCount, 1)

  // Cooldown prevents spamming immediately again
  const repeat = await checkDueCommitmentsAndNotify(db, dir, 'mac', {
    enabled: true,
    quietHours: '22:00-08:00',
    barkConfigPath: cfgPath,
    now: now + 60_000,
    fetchImpl: mockFetch,
  })
  assert.equal(repeat.sent, false)
  assert.equal(sentCount, 1)

  // Transition c1 -> done, c2 -> dropped
  assert.equal((await transitionCommitment(db, dir, 'mac', c1.id.slice(0, 8), 'done'))?.status, 'done')
  assert.equal((await transitionCommitment(db, dir, 'mac', c2.id, 'dropped'))?.status, 'dropped')
  assert.equal(db.listCommitments({ statuses: ['open', 'waiting'] }).length, 0)
  db.close()
})

test('commitments deduplicate fuzzy repeats, stop notifying after 3 attempts, and auto-expire stale items', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-commit-guard-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cfgPath = join(dir, 'bark.json')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(cfgPath, JSON.stringify({ server: 'https://api.day.app', key: 'k' }), 'utf8')

  const db = new MemoryDb(dir)
  db.upsertScope(GLOBAL_SCOPE)
  const day = 86_400_000
  const t0 = new Date(2026, 11, 1, 14, 0, 0).getTime()

  // Fuzzy dedup merges near-duplicate open commitments into one row
  const a = await upsertCommitment(db, dir, 'mac', { scopeId: 'global', text: '整理旭创两期开发项人天明细并约汪灏开会' }, t0)
  const b = await upsertCommitment(db, dir, 'mac', { scopeId: 'global', text: '整理旭创两期开发项人天明细并找汪灏开会' }, t0 + 1000)
  assert.equal(a.id, b.id)

  // Overdue item stops notifying after 3 notifications and auto-drops after >14d overdue
  const dueSoon = await upsertCommitment(db, dir, 'mac', { scopeId: 'global', text: '发周报邮件', dueAt: t0 }, t0 - day)
  let sentCount = 0
  const okFetch = (async () => {
    sentCount += 1
    return new Response(JSON.stringify({ code: 200 }), { status: 200 })
  }) as typeof fetch

  for (let i = 0; i < 5; i += 1) {
    await checkDueCommitmentsAndNotify(db, dir, 'mac', {
      enabled: true,
      quietHours: '',
      barkConfigPath: cfgPath,
      now: t0 + i * 2 * day,
      fetchImpl: okFetch,
    })
  }
  assert.equal(sentCount, 3)
  assert.equal(db.getCommitment(dueSoon.id)?.notifiedCount, 3)

  // Advance >14d past dueAt -> auto-dropped by expireStaleCommitments; >30d untouched no-due also auto-dropped
  const staleNoDue = await upsertCommitment(db, dir, 'mac', { scopeId: 'global', text: '远古无截止日期待办' }, t0)
  const dropped = await expireStaleCommitments(db, dir, 'mac', t0 + 31 * day)
  assert.ok(dropped.includes(dueSoon.id))
  assert.ok(dropped.includes(staleNoDue.id))
  assert.equal(db.getCommitment(dueSoon.id)?.status, 'dropped')
  assert.equal(db.getCommitment(staleNoDue.id)?.status, 'dropped')
  db.close()
})
