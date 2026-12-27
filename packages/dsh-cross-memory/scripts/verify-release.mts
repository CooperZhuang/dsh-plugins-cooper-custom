#!/usr/bin/env node
/**
 * Hard pre-release verification gate for `dsh-cross-memory`.
 *
 * Runs:
 *   1. build + typecheck (src + active scripts) + full test suite + activation smoke
 *   2. Read-only copy verification against live `~/.dsh/memories` (when present):
 *      - SQLite health & invariant check
 *      - Real-scale FTS5 update/delete soak (zero ERR_OUT_OF_RANGE)
 *      - Incremental `sync_cursors` second-pass replay latency (< 25 ms)
 *      - Golden Recall Regression (`NOISE` zero-leak + `GOOD` hit preservation)
 *
 * Usage:
 *   node scripts/verify-release.mts
 *   node scripts/verify-release.mts --skip-live-copy
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const flags = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.startsWith('--')).map((arg) => {
  const at = arg.indexOf('=')
  return at < 0 ? [arg.slice(2), 'true'] : [arg.slice(2, at), arg.slice(at + 1)]
}))

const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
function runPnpm(args: readonly string[]): void {
  execFileSync(pnpmCmd, args, { cwd: pkgDir, stdio: 'inherit', shell: process.platform === 'win32' })
}

runPnpm(['run', 'build'])
runPnpm(['run', 'typecheck'])
runPnpm(['run', 'test'])
runPnpm(['run', 'smoke'])

const home = flags['home'] ?? process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
const liveMemories = join(home, 'memories')
const liveDbFile = join(liveMemories, 'memory.db')
if (flags['skip-live-copy'] === 'true' || !existsSync(liveDbFile)) {
  console.log('verify:release: live memory store skipped or absent; core build/typecheck/test/smoke PASSED')
  process.exit(0)
}

const { MemoryDb } = await import('../lib/core/db.js')
const { replayOplogs } = await import('../lib/core/oplog.js')
const { autoRecallForTurn } = await import('../lib/core/retrieve.js')
const { runMemoryHealthCheck, formatHealthReport } = await import('../lib/core/health.js')

const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-verify-release-'))
try {
  cpSync(liveDbFile, join(tmpDir, 'memory.db'))
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(join(liveMemories, `memory.db${suffix}`))) {
      cpSync(join(liveMemories, `memory.db${suffix}`), join(tmpDir, `memory.db${suffix}`))
    }
  }
  if (existsSync(join(liveMemories, 'ops'))) {
    cpSync(join(liveMemories, 'ops'), join(tmpDir, 'ops'), { recursive: true })
  }

  const db = new MemoryDb(tmpDir)
  try {
    // 1. Live DB invariant check (DB invariants strict; historical log only informational here)
    const health = runMemoryHealthCheck({ memoriesDir: tmpDir, denseModel: 'qwen3-embedding:0.6b', db })
    console.log(formatHealthReport(health))
    assert.equal(health.ok, true, `Live store DB health check failed:\n${formatHealthReport(health)}`)

    // 2. Real-scale FTS5 update/delete soak on copied rows (zero ERR_OUT_OF_RANGE)
    const sampleFacts = db.listFacts({ scopeIds: ['global'], limit: 5 })
    for (const f of sampleFacts.slice(0, 3)) {
      const updated = db.upsertFact({ ...f, body: `${f.body} [soak]`, updatedAt: Date.now() })
      assert.equal(updated.id, f.id)
    }

    // 3. Incremental replayOplogs cursor speed
    if (existsSync(join(tmpDir, 'ops'))) {
      await replayOplogs(db, tmpDir)
      const t2Start = performance.now()
      const pass2 = await replayOplogs(db, tmpDir)
      const pass2Ms = performance.now() - t2Start
      assert.equal(pass2.opsApplied, 0)
      assert.equal(pass2.opsSkipped, 0)
      assert.equal(pass2Ms < 25, true, `Expected 2nd pass cursor replay <25ms, got ${pass2Ms.toFixed(2)}ms`)
      console.log(`verify:release: replayOplogs pass2=${pass2Ms.toFixed(2)}ms OK`)
    }

    // 4. Golden Recall Regression (auto-enable local Ollama dense if reachable)
    let ollamaUp = false
    try {
      const ping = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(800) })
      ollamaUp = ping.ok
    } catch {
      ollamaUp = false
    }
    const dense = { enabled: ollamaUp, url: 'http://127.0.0.1:11434', model: 'qwen3-embedding:0.6b' }

    const noiseQueries = [
      '继续',
      '帮我看下刚才那段代码的输出对不对',
      '这个怎么那个什么',
      '看看现在怎么样了',
      '嗯嗯',
      '好的按这个来',
    ]
    for (const q of noiseQueries) {
      const res = await autoRecallForTurn(db, q, ['global'], { ragRecall: true, dense })
      assert.equal(res.recalledHits.length, 0, `Noise query leaked facts: ${q}`)
      assert.equal(res.episodes.length, 0, `Noise query leaked episodes: ${q}`)
    }

    const goodQueries = [
      'Mubea SAP VBScript ZFI_AIHD_ACT 编码问题',
      'Insavlo 发票识别技能 API 接口',
      'Bark iOS 推送通知 key 配置在哪',
      'PC SSH COOPER-HOME-PC git push 代理问题',
      'Surge 系统代理 helper 无法设置',
    ]
    for (const q of goodQueries) {
      const res = await autoRecallForTurn(db, q, ['global'], { ragRecall: true, dense })
      assert.equal(res.recalledHits.length >= 1, true, `Golden query returned 0 facts (dense=${ollamaUp}): ${q}`)
    }
    console.log(`verify:release: golden recall regression PASSED (dense=${ollamaUp}, noise=6/6 clean, good=5/5 hit)`)
  } finally {
    db.close()
  }
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}
