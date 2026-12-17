/**
 * Plugin lifecycle wrapper around {@link MemorySync}.
 *
 * @module dsh-cross-memory/sync-runtime
 */
import { hostname } from 'node:os'
import type { MemoriesSettings } from './config.js'
import type { MemoryEngine } from './core/engine.js'
import { MemorySync } from './sync.js'
import type { SyncLog, SyncOutcome } from './sync.js'

export interface StoreSyncHost {
  readonly engine: MemoryEngine
  readonly settings: () => MemoriesSettings
  readonly log: SyncLog
}

export class StoreSyncService {
  private readonly host: StoreSyncHost
  private sync: MemorySync | undefined
  private signature = ''

  constructor(host: StoreSyncHost) {
    this.host = host
  }

  startOrUpdate(): void {
    const s = this.host.settings()
    const sig = `${s.syncRemote}|${s.syncClock}|${s.syncIntervalMinutes}|${s.syncDebounceSeconds}`
    if (this.sync !== undefined && this.signature === sig) return
    this.stop()
    this.signature = sig
    const clocks = s.syncClock.split(',').map((c) => c.trim()).filter(Boolean)
    this.sync = new MemorySync({
      memoriesDir: this.host.engine.memoriesDir,
      remote: s.syncRemote,
      intervalMs: Math.round(s.syncIntervalMinutes * 60_000),
      ...clocks.length > 0 ? { clock: clocks } : {},
      debounceMs: Math.round(s.syncDebounceSeconds * 1000),
      gitTimeoutMs: 30_000,
      networkTimeoutMs: 60_000,
      log: this.host.log,
      host: hostname(),
      onPulled: async () => (await this.host.engine.replayOplogs()).opsApplied,
    })
    this.sync.start()
  }

  notifyWrite(): void {
    this.sync?.scheduleCommit()
  }

  async runNow(reason = 'manual'): Promise<SyncOutcome | undefined> {
    this.startOrUpdate()
    return await this.sync?.run(reason)
  }

  stop(): void {
    this.sync?.dispose()
    this.sync = undefined
  }
}
