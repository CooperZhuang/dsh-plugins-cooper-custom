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
import { MemorySync } from '../sync.js'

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
  assert.equal(second.opsSkipped, 2)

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
  assert.equal(r1.pushed, true)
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
  assert.equal(rPc.pushed, true)

  const rMac2 = await macSync.run('mac-sync')
  assert.equal(rMac2.pushed, true)
  assert.equal(rMac2.conflicts, 0)
  assert.equal(rMac2.stoppedBy, undefined)

  const rPc2 = await pcSync.run('pc-sync')
  assert.equal(rPc2.pushed, true)
  assert.equal(rPc2.conflicts, 0)

  // Both machines converged to identical 3 facts!
  assert.equal(macEngine.db.listFacts().length, 3)
  assert.equal(pcEngine.db.listFacts().length, 3)

  macSync.dispose()
  pcSync.dispose()
  macEngine.close()
  pcEngine.close()
})
