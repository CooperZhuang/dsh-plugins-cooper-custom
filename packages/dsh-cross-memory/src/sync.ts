/**
 * Conflict-free Git transport for `dsh-cross-memory` v1.0 append-only `ops/*.jsonl`.
 *
 * Preserves the exact `MemorySync` public contract consumed by
 * `~/.agents/skills/dsh-cross-machine-sync/scripts/sync-memory-store.mjs`:
 *   new MemorySync(options), await init(), await run(reason) -> SyncOutcome.
 *
 * Because each machine writes exclusively to `ops/<host>-YYYY-MM.jsonl`, git pull
 * and rebase never conflict on shared mutable Markdown or SQLite files. After
 * pulling new remote commits, `onPulled` (or `MemoryEngine.replayOplogs()`)
 * replays any unseen ops into local `memory.db`.
 *
 * @module dsh-cross-memory/sync
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { open, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

function formatGitError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error)
  const stderr = typeof (error as { stderr?: unknown })?.stderr === 'string'
    ? (error as { stderr: string }).stderr.trim()
    : ''
  if (stderr.length > 0 && !msg.includes(stderr)) return `${msg} | stderr: ${stderr}`
  return msg
}

export interface SyncLog {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  decision(message: string, ...args: unknown[]): void
}

export interface SyncOutcome {
  readonly committed: number
  readonly pulled: number
  readonly pushed: boolean
  readonly conflicts: number
  readonly resolvedByResolver: number
  readonly resolvedByTime: number
  readonly mergedByStructure: number
  readonly stoppedBy: string | undefined
}

export interface MemorySyncOptions {
  readonly memoriesDir: string
  readonly remote: string
  readonly intervalMs: number
  readonly clock?: readonly string[]
  readonly debounceMs: number
  readonly gitTimeoutMs: number
  readonly networkTimeoutMs: number
  readonly log: SyncLog
  readonly host: string
  readonly onPulled?: () => Promise<number>
}

export const STORE_GITIGNORE = [
  '# local sqlite & derived machine state (never committed)',
  'memory.db',
  'memory.db-wal',
  'memory.db-shm',
  'state.db',
  'state.db-shm',
  'state.db-wal',
  'dense.db',
  'dense.db-shm',
  'dense.db-wal',
  'index.json',
  '**/index.json',
  '**/project.json',
  'export/',
  'backups/',
  'cache/',
  'pending/',
  '*.log',
  '.DS_Store',
  '',
].join('\n')

/** Parse a comma-separated `"HH:MM"` local clock list into sorted valid entries. */
export function parseClockTime(raw: string): { readonly hour: number; readonly minute: number }[] {
  const result: { hour: number; minute: number }[] = []
  for (const part of raw.split(',')) {
    const m = /^(\d{1,2}):(\d{2})$/u.exec(part.trim())
    if (m === null) continue
    const hour = Number(m[1])
    const minute = Number(m[2])
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) result.push({ hour, minute })
  }
  return result.sort((a, b) => a.hour - b.hour || a.minute - b.minute)
}

/** Next future epoch milliseconds for any clock entry. */
export function nextClockMs(clocks: readonly { readonly hour: number; readonly minute: number }[], now = Date.now()): number | undefined {
  if (clocks.length === 0) return undefined
  const base = new Date(now)
  let best = Number.POSITIVE_INFINITY
  for (const c of clocks) {
    const candidate = new Date(base.getFullYear(), base.getMonth(), base.getDate(), c.hour, c.minute, 0, 0).getTime()
    const target = candidate > now + 1000 ? candidate : candidate + 86_400_000
    if (target < best) best = target
  }
  return Number.isFinite(best) ? best : undefined
}

export class MemorySync {
  private readonly options: MemorySyncOptions
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private periodicTimer: ReturnType<typeof setTimeout> | undefined
  private startupTimer: ReturnType<typeof setTimeout> | undefined
  private running = false
  private pendingRerun = false
  private disposed = false
  private readonly ac = new AbortController()

  constructor(options: MemorySyncOptions) {
    this.options = options
  }

  private async git(args: readonly string[], network = false): Promise<string> {
    const { stdout } = await exec('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-C', this.options.memoriesDir, ...args], {
      timeout: network ? this.options.networkTimeoutMs : this.options.gitTimeoutMs,
      signal: this.ac.signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return stdout.trim()
  }

  async init(): Promise<void> {
    if (!existsSync(join(this.options.memoriesDir, '.git'))) {
      await this.git(['init', '-b', 'main']).catch(() => this.git(['init']))
    }
    const giPath = join(this.options.memoriesDir, '.gitignore')
    const current = existsSync(giPath) ? await readFile(giPath, 'utf8').catch(() => '') : ''
    if (!current.includes('memory.db')) {
      const merged = current.trim().length > 0 ? `${current.trimEnd()}\n\n${STORE_GITIGNORE}` : STORE_GITIGNORE
      await writeFile(giPath, merged, 'utf8')
    }
    await this.git(['config', 'user.name']).catch(() => this.git(['config', 'user.name', 'dsh-cross-memory']))
    await this.git(['config', 'user.email']).catch(() => this.git(['config', 'user.email', 'memory@local']))
    await this.git(['config', 'core.autocrlf', 'false']).catch(() => undefined)
    // On Windows (`core.autocrlf=true` default), an external `git clone` may check out LF-committed
    // `.gitignore` / `ops/*.jsonl` with CRLF before `init()` disables autocrlf; restore CRLF-only
    // diffs to HEAD's LF bytes so subsequent rebases never conflict on peer files.
    const hasHead = await this.git(['rev-parse', '--verify', 'HEAD']).then(() => true, () => false)
    if (hasHead) {
      const dirtyRaw = await this.git(['diff', '--name-only', '--', '.gitignore', 'ops']).catch(() => '')
      if (dirtyRaw.length > 0) {
        const dirtyContent = new Set(
          (await this.git(['diff', '--ignore-cr-at-eol', '--name-only', '--', '.gitignore', 'ops']).catch(() => ''))
            .split(/\r?\n/u).filter(Boolean),
        )
        const rawList = dirtyRaw.split(/\r?\n/u).filter(Boolean)
        const crlfOnly = rawList.filter((f) => !dirtyContent.has(f))
        if (crlfOnly.length > 0) {
          await this.git(['checkout', '--', ...crlfOnly]).catch(() => undefined)
        }
        for (const dirty of rawList.filter((f) => dirtyContent.has(f))) {
          const full = join(this.options.memoriesDir, dirty)
          const raw = await readFile(full, 'utf8').catch(() => undefined)
          if (raw !== undefined && raw.includes('\r\n')) {
            await writeFile(full, raw.replace(/\r\n/gu, '\n'), 'utf8').catch(() => undefined)
          }
        }
      }
    }
    if (this.options.remote.trim().length > 0) {
      const existing = await this.git(['remote', 'get-url', 'origin']).catch(() => '')
      if (existing.length === 0) await this.git(['remote', 'add', 'origin', this.options.remote.trim()])
      else if (existing !== this.options.remote.trim()) await this.git(['remote', 'set-url', 'origin', this.options.remote.trim()])
    }
  }

  private async acquireProcessLock(): Promise<(() => Promise<void>) | undefined> {
    const gitDir = join(this.options.memoriesDir, '.git')
    if (!existsSync(gitDir)) return async () => undefined
    const lockPath = join(gitDir, 'dsh-memory-sync.lock')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fh = await open(lockPath, 'wx')
        await fh.writeFile(`${process.pid}\n${Date.now()}\n`, 'utf8')
        await fh.close()
        return async () => { await unlink(lockPath).catch(() => undefined) }
      } catch (err) {
        const code = (err as { code?: unknown }).code
        if (code !== 'EEXIST') return undefined
        const ageMs = await stat(lockPath).then((s) => Date.now() - s.mtimeMs).catch(() => 0)
        if (attempt === 0 && ageMs > 5 * 60_000) {
          await unlink(lockPath).catch(() => undefined)
          continue
        }
        return undefined
      }
    }
    return undefined
  }

  private async commitPendingOps(): Promise<number> {
    if (this.disposed || !existsSync(this.options.memoriesDir)) return 0
    const status = await this.git(['status', '--porcelain', '--', 'ops', '.gitignore'])
    if (status.length === 0) return 0
    await this.git(['add', '--', '.gitignore'])
    if (existsSync(join(this.options.memoriesDir, 'ops'))) {
      await this.git(['add', '--', 'ops'])
    }
    const staged = await this.git(['diff', '--cached', '--name-only'])
    if (staged.length === 0) return 0
    const count = staged.split('\n').filter(Boolean).length
    await this.git(['commit', '-m', `ops(${this.options.host}): sync`])
    return count
  }

  /** Commit local append-only `ops/` changes, pull/rebase from remote, replay unseen ops, and push. */
  async run(reason = 'scheduled'): Promise<SyncOutcome> {
    if (this.running || this.disposed || !existsSync(this.options.memoriesDir)) {
      return {
        committed: 0,
        pulled: 0,
        pushed: false,
        conflicts: 0,
        resolvedByResolver: 0,
        resolvedByTime: 0,
        mergedByStructure: 0,
        stoppedBy: this.disposed ? 'disposed' : 'already-running',
      }
    }
    this.running = true
    let releaseLock: (() => Promise<void>) | undefined
    let committed = 0
    let pulled = 0
    let pushed = false
    let stoppedBy: string | undefined
    try {
      await this.init()
      if (this.disposed || !existsSync(this.options.memoriesDir)) {
        return { committed: 0, pulled: 0, pushed: false, conflicts: 0, resolvedByResolver: 0, resolvedByTime: 0, mergedByStructure: 0, stoppedBy: 'disposed' }
      }
      releaseLock = await this.acquireProcessLock()
      if (releaseLock === undefined) {
        return { committed: 0, pulled: 0, pushed: false, conflicts: 0, resolvedByResolver: 0, resolvedByTime: 0, mergedByStructure: 0, stoppedBy: 'locked-by-peer' }
      }
      // 1. Commit only append-only ops/, gitignore, and lightweight metadata (never binary DB)
      const status = await this.git(['status', '--porcelain', '--', 'ops', '.gitignore'])
      if (status.length > 0 && !this.disposed && existsSync(this.options.memoriesDir)) {
        await this.git(['add', '--', '.gitignore'])
        if (existsSync(join(this.options.memoriesDir, 'ops'))) {
          await this.git(['add', '--', 'ops'])
        }
        const staged = await this.git(['diff', '--cached', '--name-only'])
        if (staged.length > 0) {
          committed = staged.split('\n').filter(Boolean).length
          await this.git(['commit', '-m', `ops(${this.options.host}): ${reason}`])
        }
      }

      // 2. Sync with remote if configured
      if (!this.disposed && this.options.remote.trim().length > 0 && existsSync(this.options.memoriesDir)) {
        const beforeHead = await this.git(['rev-parse', 'HEAD']).catch(() => '')
        try {
          await this.git(['fetch', 'origin'], true)
          const branch = (await this.git(['branch', '--show-current']).catch(() => 'main')) || 'main'
          const hasUpstream = await this.git(['rev-parse', '--verify', `origin/${branch}`]).then(() => true, () => false)
          if (hasUpstream) {
            committed += await this.commitPendingOps()
            try {
              if (beforeHead.length === 0) {
                await this.git(['checkout', '-B', branch, `origin/${branch}`])
              } else {
                await this.git(['rebase', '--autostash', `origin/${branch}`])
              }
              const afterHead = await this.git(['rev-parse', 'HEAD']).catch(() => '')
              if (afterHead !== beforeHead) pulled = 1
              await this.options.onPulled?.()
            } catch (error) {
              await this.git(['rebase', '--abort']).catch(() => undefined)
              stoppedBy = formatGitError(error)
              this.options.log.warn('dsh-cross-memory: sync rebase aborted cleanly: %s', stoppedBy)
            }
          }
          if (stoppedBy === undefined && !this.disposed) {
            for (let attempt = 0; attempt < 3; attempt += 1) {
              try {
                await this.git(['push', '-u', 'origin', branch], true)
                pushed = true
                break
              } catch (pushErr) {
                const msg = pushErr instanceof Error ? pushErr.message : String(pushErr)
                const rejected = /fetch first|non-fast-forward|\[rejected\]/iu.test(msg)
                if (!rejected || attempt === 2 || this.disposed) throw pushErr
                this.options.log.info('dsh-cross-memory: sync push collided, fetching and rebasing (attempt %d)', attempt + 1)
                await this.git(['fetch', 'origin'], true)
                committed += await this.commitPendingOps()
                const headBefore = await this.git(['rev-parse', 'HEAD']).catch(() => '')
                try {
                  await this.git(['rebase', '--autostash', `origin/${branch}`])
                } catch (rebaseErr) {
                  await this.git(['rebase', '--abort']).catch(() => undefined)
                  throw rebaseErr
                }
                const headAfter = await this.git(['rev-parse', 'HEAD']).catch(() => '')
                if (headAfter !== headBefore) pulled = 1
                await this.options.onPulled?.()
              }
            }
          }
        } catch (error) {
          stoppedBy = formatGitError(error)
          this.options.log.warn('dsh-cross-memory: remote sync warning: %s', stoppedBy)
        }
      }
    } catch (error) {
      if (!this.disposed) throw error
      stoppedBy = 'disposed'
    } finally {
      await releaseLock?.().catch(() => undefined)
      this.running = false
      if (this.pendingRerun && !this.disposed) {
        this.pendingRerun = false
        this.scheduleCommit()
      }
    }
    return {
      committed,
      pulled,
      pushed,
      conflicts: 0,
      resolvedByResolver: 0,
      resolvedByTime: 0,
      mergedByStructure: 0,
      stoppedBy,
    }
  }

  scheduleCommit(): void {
    if (this.disposed) return
    if (this.running) {
      this.pendingRerun = true
      return
    }
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      if (this.running) {
        this.pendingRerun = true
        return
      }
      this.run('write-debounce').catch(() => undefined)
    }, Math.max(500, this.options.debounceMs))
    this.debounceTimer.unref?.()
  }

  start(): void {
    this.stop()
    if (this.disposed) return
    if (this.options.remote.trim().length > 0) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = undefined
        if (!this.disposed) void this.run('startup').catch(() => undefined)
      }, 15_000)
      this.startupTimer.unref?.()
    }
    const clocks = (this.options.clock ?? []).flatMap((spec) => parseClockTime(spec))
    const jitterMs = clocks.length > 0 ? hostJitterMs(this.options.host) : 0
    const scheduleNext = (): void => {
      if (this.disposed) return
      let delayMs: number | undefined
      if (clocks.length > 0) {
        const nextAt = nextClockMs(clocks)
        if (nextAt !== undefined) delayMs = Math.max(5_000, nextAt - Date.now() + jitterMs)
      } else if (this.options.intervalMs > 0) {
        delayMs = Math.max(10_000, this.options.intervalMs)
      }
      if (delayMs === undefined) return
      this.periodicTimer = setTimeout(() => {
        void this.run('timer').catch(() => undefined).finally(scheduleNext)
      }, delayMs)
      this.periodicTimer.unref?.()
    }
    scheduleNext()
  }

  stop(): void {
    if (this.startupTimer !== undefined) { clearTimeout(this.startupTimer); this.startupTimer = undefined }
    if (this.debounceTimer !== undefined) { clearTimeout(this.debounceTimer); this.debounceTimer = undefined }
    if (this.periodicTimer !== undefined) { clearTimeout(this.periodicTimer); this.periodicTimer = undefined }
  }

  dispose(): void {
    this.disposed = true
    this.stop()
    this.ac.abort()
  }
}

/** Deterministic per-host jitter (0..45s) so Mac & PC do not push at the exact same second. */
export function hostJitterMs(host: string, maxMs = 45_000): number {
  const hash = createHash('sha256').update(host || 'local').digest()
  return hash.readUInt32BE(0) % Math.max(1, maxMs)
}
