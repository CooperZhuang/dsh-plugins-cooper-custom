#!/usr/bin/env node
/**
 * Check SQLite memory store and plugin log invariants.
 *
 * Usage:
 *   node scripts/check-health.mts
 *   node scripts/check-health.mts --home=/Users/cooper/.dsh --hours=48 --strict --json
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { formatHealthReport, runMemoryHealthCheck } from '../lib/core/health.js'

const flags = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.startsWith('--')).map((arg) => {
  const at = arg.indexOf('=')
  return at < 0 ? [arg.slice(2), 'true'] : [arg.slice(2, at), arg.slice(at + 1)]
}))

const home = flags['home'] ?? process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
const memoriesDir = flags['memories-dir'] ?? join(home, 'memories')
const logFile = flags['log-file'] ?? join(home, 'logs', 'dsh-cross-memory.log')
const denseModel = flags['dense-model'] ?? 'qwen3-embedding:0.6b'
const windowHours = Number.isFinite(Number(flags['hours'])) ? Number(flags['hours']) : 48
const strict = flags['strict'] === 'true'
const asJson = flags['json'] === 'true'
const sinceReady = flags['since-ready'] === 'true'

const report = runMemoryHealthCheck({
  memoriesDir,
  logFile,
  denseModel,
  windowHours,
  sinceReady,
})

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(formatHealthReport(report))
}

const failed = !report.ok || (strict && report.warnings.length > 0)
process.exit(failed ? 1 : 0)
