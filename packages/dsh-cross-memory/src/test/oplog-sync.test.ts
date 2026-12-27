/**
 * Tests for append-only host-partitioned ops/*.jsonl replay & conflict-free git sync.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { MemoryDb } from '../core/db.js'
import { MemoryEngine } from '../core/engine.js'
import { appendOp, exportMarkdownView, replayOplogs } from '../core/oplog.js'
import { GLOBAL_SCOPE } from '../core/scope.js'
import { MemorySync, hostJitterMs } from '../sync.js'

const exec = promisify(execFile)

test('replayOplogs converges deterministically across two hosts and is idempotent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-oplog-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  await appendOp(dir, 'mac-book', 'rule.upsert', {
    id: '01J00000000000000000000001',
    scopeId: 'global',
    title: 'Always use pnpm',
    body: 'Never use npm install in workspace repos.',
    enforcement: 'hard',
  }, 1000)

  await appendOp(dir, 'windows-pc', 'fact.upsert', {
    id: '01J00000000000000000000002',
    scopeId: 'global',
    title: 'PC GPU Server',
    body: 'Qwen4-35B runs on http://192.168.31.21:8899/v1.',
  }, 2000)

  const db = new MemoryDb(dir)
  db.upsertScope(GLOBAL_SCOPE)
  const first = await replayOplogs(db, dir)
  assert.equal(first.filesScanned, 2)
  assert.equal(first.opsApplied, 2)
  assert.equal(db.listRules().length, 1)
  assert.equal(db.listFacts().length, 1)

  const second = await replayOplogs(db, dir)
  assert.equal(second.opsApplied, 0)
  assert.equal(second.opsSkipped, 0)

  await appendOp(dir, 'mac-book', 'fact.upsert', {
    id: '01J00000000000000000000003',
    scopeId: 'global',
    title: 'Incremental Tail Op',
    body: 'Appended after sync cursor.',
  }, 3000)
  const third = await replayOplogs(db, dir)
  assert.equal(third.opsApplied, 1)
  assert.equal(third.opsSkipped, 0)

  const exported = await exportMarkdownView(db, dir)
  assert.equal(exported.length >= 3, true)
  assert.equal(existsSync(join(dir, 'export', 'rules.md')), true)
  const rulesMd = await readFile(join(dir, 'export', 'rules.md'), 'utf8')
  assert.match(rulesMd, /Always use pnpm/u)
  db.close()
})

test('two machines writing concurrently sync cleanly over a bare git remote with zero conflicts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v1-git-sync-'))
  const remote = join(root, 'remote.git')
  const macDir = join(root, 'mac-store')
  const pcDir = join(root, 'pc-store')
  t.after(() => rm(root, { recursive: true, force: true }))

  await mkdir(remote, { recursive: true })
  await exec('git', ['init', '--bare', '-b', 'main', remote])

  await mkdir(macDir, { recursive: true })
  const macEngine = new MemoryEngine({ memoriesDir: macDir, host: 'mac-mini' })
  const noopLog = { info: () => undefined, warn: () => undefined, decision: () => undefined }
  const macSync = new MemorySync({
    memoriesDir: macDir,
    remote,
    intervalMs: 0,
    debounceMs: 0,
    gitTimeoutMs: 10_000,
    networkTimeoutMs: 10_000,
    log: noopLog,
    host: 'mac-mini',
    onPulled: async () => (await macEngine.replayOplogs()).opsApplied,
  })
  await macSync.init()
  await macEngine.writeFact({ scope: 'global', title: 'Mac side fact', body: 'Written on macOS.' })
  const r1 = await macSync.run('mac-push')
  assert.equal(r1.pushed, true, JSON.stringify(r1))
  assert.equal(r1.conflicts, 0)

  // PC clones remote, adds its own host-partitioned ops, pushes
  await exec('git', ['clone', remote, pcDir])
  const pcEngine = new MemoryEngine({ memoriesDir: pcDir, host: 'cooper-pc' })
  await pcEngine.initialize()
  assert.equal(pcEngine.db.listFacts().length, 1)

  const pcSync = new MemorySync({
    memoriesDir: pcDir,
    remote,
    intervalMs: 0,
    debounceMs: 0,
    gitTimeoutMs: 10_000,
    networkTimeoutMs: 10_000,
    log: noopLog,
    host: 'cooper-pc',
    onPulled: async () => (await pcEngine.replayOplogs()).opsApplied,
  })
  await pcEngine.writeFact({ scope: 'global', title: 'PC side fact', body: 'Written on Windows.' })
  // Simultaneously Mac writes a different fact BEFORE pulling PC's write
  await macEngine.writeFact({ scope: 'global', title: 'Mac second fact', body: 'Written concurrently.' })

  const rPc = await pcSync.run('pc-push')
  assert.equal(rPc.pushed, true, JSON.stringify(rPc))

  const rMac2 = await macSync.run('mac-sync')
  assert.equal(rMac2.pushed, true, JSON.stringify(rMac2))
  assert.equal(rMac2.conflicts, 0)
  assert.equal(rMac2.stoppedBy, undefined)

  const rPc2 = await pcSync.run('pc-sync')
  assert.equal(rPc2.pushed, true, JSON.stringify(rPc2))
  assert.equal(rPc2.conflicts, 0)

  // Both machines converged to identical 3 facts!
  assert.equal(macEngine.db.listFacts().length, 3)
  assert.equal(pcEngine.db.listFacts().length, 3)

  macSync.dispose()
  pcSync.dispose()
  macEngine.close()
  pcEngine.close()
})

test('exportBootstrapSnapshot + replayOplogs reconstructs full store identically with empty rootPath', async (t) => {
  const srcDir = await mkdtemp(join(tmpdir(), 'dsh-v1-boot-src-'))
  const dstDir = await mkdtemp(join(tmpdir(), 'dsh-v1-boot-dst-'))
  t.after(async () => {
    await rm(srcDir, { recursive: true, force: true })
    await rm(dstDir, { recursive: true, force: true })
  })

  const src = new MemoryEngine({ memoriesDir: srcDir, host: 'mac-mini' })
  await src.setPersona('- concise Chinese replies', true, 100)
  src.db.upsertScope({
    scopeId: 'proj:slug:alpha',
    kind: 'project',
    canonicalOrigin: '',
    displayName: 'alpha',
    rootPath: '/Users/cooper/Code/alpha',
    legacySlug: 'alpha',
    updatedAt: 100,
  })
  await src.upsertRule({ title: 'Hard rule', body: 'Use pnpm', enforcement: 'hard' }, 101)
  const f1 = await src.writeFact({ scope: 'project', scopeId: 'proj:slug:alpha', entity: 'AlphaCore', title: 'Alpha port', body: 'Runs on 8100' }, { scopeId: 'proj:slug:alpha', kind: 'project', canonicalOrigin: '', displayName: 'alpha', rootPath: '/Users/cooper/Code/alpha', legacySlug: 'alpha' }, 102)
  const e2 = src.db.ensureEntity({ scopeId: 'global', name: 'BetaService', aliases: ['beta'] })
  src.db.upsertEdge({ fromEntityId: f1.fact.entityId!, relation: 'depends_on', toEntityId: e2.id, factId: f1.fact.id, validFrom: 103, createdAt: 103 })
  await src.upsertCommitment({ scopeId: 'global', text: 'Ship 1.0.2', dueAt: 999999 }, 104)

  const snap = await src.exportBootstrap()
  assert.ok(snap.count >= 7)

  await mkdir(join(dstDir, 'ops'), { recursive: true })
  const rawBoot = await readFile(snap.file, 'utf8')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(dstDir, 'ops', '0000-bootstrap.jsonl'), rawBoot, 'utf8')

  const dst = new MemoryEngine({ memoriesDir: dstDir, host: 'cooper-pc' })
  await dst.initialize()

  assert.equal(dst.getPersona().text, '- concise Chinese replies')
  assert.equal(dst.getPersona().locked, true)
  assert.equal(dst.db.getScope('proj:slug:alpha')?.rootPath, '')
  assert.equal(dst.db.listRules(undefined, false).length, 1)
  assert.equal(dst.db.listAllEntities().length, 2)
  assert.equal(dst.db.listFacts().length, 1)
  assert.equal(dst.db.listAllEdges().length, 1)
  assert.equal(dst.db.listCommitments().length, 1)

  src.close()
  dst.close()
})

test('MemorySync retries on push collision (fetch-first) cleanly and computes deterministic host jitter', async (t) => {
  const j1 = hostJitterMs('coopers-macbook-pro.local')
  const j2 = hostJitterMs('cooper-home-pc')
  assert.ok(j1 >= 0 && j1 < 45_000)
  assert.ok(j2 >= 0 && j2 < 45_000)
  assert.equal(j1, hostJitterMs('coopers-macbook-pro.local'))
  assert.notEqual(j1, j2)

  const root = await mkdtemp(join(tmpdir(), 'dsh-v1-push-retry-'))
  const remote = join(root, 'remote.git')
  const dirA = join(root, 'a')
  const dirB = join(root, 'b')
  t.after(() => rm(root, { recursive: true, force: true }))

  await mkdir(remote, { recursive: true })
  await exec('git', ['init', '--bare', '-b', 'main', remote])
  const noopLog = { info: () => undefined, warn: () => undefined, decision: () => undefined }

  // Seed initial commit from A
  await mkdir(dirA, { recursive: true })
  const syncA = new MemorySync({ memoriesDir: dirA, remote, intervalMs: 0, debounceMs: 0, gitTimeoutMs: 10_000, networkTimeoutMs: 10_000, log: noopLog, host: 'host-a' })
  await appendOp(dirA, 'host-a', 'scope.upsert', { scopeId: 'global', kind: 'global' }, 100)
  const initOut = await syncA.run('init')
  assert.equal(initOut.pushed, true, JSON.stringify(initOut))

  // Clone B so both share base commit, then B pushes ahead while A also writes locally
  await exec('git', ['clone', remote, dirB])
  const syncB = new MemorySync({ memoriesDir: dirB, remote, intervalMs: 0, debounceMs: 0, gitTimeoutMs: 10_000, networkTimeoutMs: 10_000, log: noopLog, host: 'host-b' })
  await appendOp(dirB, 'host-b', 'rule.upsert', { id: 'R1', scopeId: 'global', title: 'B rule', body: 'body' }, 200)
  const bAheadOut = await syncB.run('b-ahead')
  assert.equal(bAheadOut.pushed, true, JSON.stringify(bAheadOut))

  // Push B mid-flight during A's first onPulled so A's initial git push hits non-fast-forward and exercises auto-retry!
  let replayed = 0
  const syncA2 = new MemorySync({
    memoriesDir: dirA,
    remote,
    intervalMs: 0,
    debounceMs: 0,
    gitTimeoutMs: 10_000,
    networkTimeoutMs: 10_000,
    log: noopLog,
    host: 'host-a',
    onPulled: async () => {
      replayed += 1
      if (replayed === 1) {
        await appendOp(dirB, 'host-b', 'rule.upsert', { id: 'R3', scopeId: 'global', title: 'Race rule', body: 'body' }, 250)
        await syncB.run('b-race')
      }
      return 1
    },
  })
  await appendOp(dirA, 'host-a', 'rule.upsert', { id: 'R2', scopeId: 'global', title: 'A rule', body: 'body' }, 300)
  const out = await syncA2.run('a-sync')
  assert.equal(out.pushed, true, JSON.stringify(out))
  assert.equal(out.pulled, 1)
  assert.equal(replayed, 2)

  syncA.dispose()
  syncA2.dispose()
  syncB.dispose()
})

test('MemorySync init recovers cleanly when remote clone checked out CRLF under core.autocrlf=true', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v1-crlf-sync-'))
  const remote = join(root, 'remote.git')
  const macDir = join(root, 'mac')
  const winDir = join(root, 'win')
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

  await mkdir(remote, { recursive: true })
  await exec('git', ['init', '--bare', '-b', 'main', remote])
  await mkdir(macDir, { recursive: true })
  const noopLog = { info: () => undefined, warn: () => undefined, decision: () => undefined }
  const macSync = new MemorySync({ memoriesDir: macDir, remote, intervalMs: 0, debounceMs: 0, gitTimeoutMs: 10_000, networkTimeoutMs: 10_000, log: noopLog, host: 'mac-mini' })
  await appendOp(macDir, 'mac-mini', 'rule.upsert', { id: 'R1', scopeId: 'global', title: 'Mac Rule', body: 'LF' }, 100)
  const rMac1 = await macSync.run('mac-init')
  assert.equal(rMac1.pushed, true, JSON.stringify(rMac1))

  // Simulate Windows global `core.autocrlf=true` clone checking out `.gitignore` + `ops/mac-mini-*.jsonl` as CRLF
  await exec('git', ['-c', 'core.autocrlf=true', 'clone', remote, winDir])
  const winSync = new MemorySync({ memoriesDir: winDir, remote, intervalMs: 0, debounceMs: 0, gitTimeoutMs: 10_000, networkTimeoutMs: 10_000, log: noopLog, host: 'cooper-pc' })
  await appendOp(winDir, 'cooper-pc', 'rule.upsert', { id: 'R2', scopeId: 'global', title: 'Win Rule', body: 'LF' }, 200)
  await appendOp(macDir, 'mac-mini', 'rule.upsert', { id: 'R3', scopeId: 'global', title: 'Mac Rule 2', body: 'LF' }, 250)

  const rWin = await winSync.run('win-push')
  assert.equal(rWin.pushed, true, JSON.stringify(rWin))
  assert.equal(rWin.committed, 1, 'must only commit own host op file, never re-commit CRLF peer files')

  const rMac2 = await macSync.run('mac-sync')
  assert.equal(rMac2.pushed, true, JSON.stringify(rMac2))
  assert.equal(rMac2.stoppedBy, undefined)

  macSync.dispose()
  winSync.dispose()
})
