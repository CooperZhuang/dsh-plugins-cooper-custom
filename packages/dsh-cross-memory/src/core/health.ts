/**
 * Deterministic SQLite + runtime log health & invariant diagnostics.
 *
 * Checks production invariants without any LLM call so regressions such as
 * dead vectors, subagent pollution, split project scopes, WAL bloat, duplicate
 * active rules, log errors, or tool-loop duplicate recalls are caught early.
 *
 * @module dsh-cross-memory/core/health
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { memoryDbPath } from './db.js'
import type { MemoryDb } from './db.js'
import { tokenJaccard, tokenize } from './tokenize.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+\[(error|warn|info|debug)\]\s+(.*)$/u
const RECALL_LOG_RE = /dsh-cross-memory:\s+session\s+(\S+)\s+recalled\s+\d+\s+facts\s+\+\s+\d+\s+episodes(?:\s+\[[^\]]*\])?\s+\(q=(".*")\)$/u
const CAPPED_LOG_RE = /dsh-cross-memory:\s+extract\s+(?:hit max-tokens|returned invalid JSON)\s+for\s+([^\s;(]+).*retry\s+#(\d+)/u

export interface HealthCheckOptions {
  readonly memoriesDir: string
  readonly logFile?: string
  readonly denseModel?: string
  readonly db?: MemoryDb
  readonly now?: number
  readonly windowHours?: number
  readonly sinceReady?: boolean
}

export interface HealthMetrics {
  readonly quickCheck: string
  readonly userVersion: number
  readonly activeFacts: number
  readonly activeRules: number
  readonly entities: number
  readonly edges: number
  readonly turns: number
  readonly vectors: number
  readonly deadVectors: number
  readonly missingVectors: number
  readonly walBytes: number
  readonly uuidSubagentWatermarks: number
  readonly uuidSubagentTurns: number
  readonly duplicateActiveRulePairs: number
  readonly splitProjectScopes: number
  readonly staleSnapshots: number
  readonly logErrors: number
  readonly logDuplicateRecalls: number
  readonly logRepeatedCappedExtracts: number
}

export interface HealthCheckReport {
  readonly ok: boolean
  readonly issues: readonly string[]
  readonly warnings: readonly string[]
  readonly metrics: HealthMetrics
}

function normTitle(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')
}

export function runMemoryHealthCheck(options: HealthCheckOptions): HealthCheckReport {
  const now = options.now ?? Date.now()
  const windowHours = options.windowHours ?? 48
  const dbPath = memoryDbPath(options.memoriesDir)

  if (options.db === undefined && dbPath !== ':memory:' && !existsSync(dbPath)) {
    return {
      ok: false,
      issues: [`memory.db not found at ${dbPath}`],
      warnings: [],
      metrics: {
        quickCheck: 'missing',
        userVersion: 0,
        activeFacts: 0,
        activeRules: 0,
        entities: 0,
        edges: 0,
        turns: 0,
        vectors: 0,
        deadVectors: 0,
        missingVectors: 0,
        walBytes: 0,
        uuidSubagentWatermarks: 0,
        uuidSubagentTurns: 0,
        duplicateActiveRulePairs: 0,
        splitProjectScopes: 0,
        staleSnapshots: 0,
        logErrors: 0,
        logDuplicateRecalls: 0,
        logRepeatedCappedExtracts: 0,
      },
    }
  }

  const owned = options.db === undefined ? new DatabaseSync(dbPath, { readOnly: true }) : undefined
  const conn = options.db?.db ?? owned!
  const issues: string[] = []
  const warnings: string[] = []

  try {
    const qcRow = conn.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
    const quickCheck = String(qcRow?.quick_check ?? 'unknown')
    const uvRow = conn.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const userVersion = Number(uvRow?.user_version ?? 0)
    if (quickCheck !== 'ok') issues.push(`SQLite quick_check failed: ${quickCheck}`)
    if (userVersion < 3) issues.push(`Unexpected schema user_version=${userVersion} (expected >= 3)`)

    const countOf = (sql: string, ...args: (string | number)[]): number => {
      const row = conn.prepare(sql).get(...args) as { c?: number } | undefined
      return Number(row?.c ?? 0)
    }

    const activeFacts = countOf('SELECT COUNT(*) AS c FROM facts WHERE valid_to IS NULL AND archived = 0')
    const activeRules = countOf('SELECT COUNT(*) AS c FROM rules WHERE active = 1')
    const entities = countOf('SELECT COUNT(*) AS c FROM entities')
    const edges = countOf('SELECT COUNT(*) AS c FROM edges')
    const turns = countOf('SELECT COUNT(*) AS c FROM turns')
    const vectors = countOf("SELECT COUNT(*) AS c FROM vectors WHERE target_type = 'fact'")
    const deadVectors = countOf(
      "SELECT COUNT(*) AS c FROM vectors WHERE target_type = 'fact' AND target_id NOT IN (SELECT id FROM facts WHERE valid_to IS NULL AND archived = 0)",
    )
    if (deadVectors > 0) issues.push(`Found ${deadVectors} dead fact vectors`)

    const denseModel = options.denseModel ?? ''
    const missingVectors = vectors > 0
      ? countOf(
          `SELECT COUNT(*) AS c FROM facts f
           WHERE f.valid_to IS NULL AND f.archived = 0
             AND NOT EXISTS (
               SELECT 1 FROM vectors v
               WHERE v.target_type = 'fact' AND v.target_id = f.id AND (? = '' OR v.model = ?)
             )`,
          denseModel,
          denseModel,
        )
      : 0
    if (missingVectors > 0) warnings.push(`${missingVectors} active facts are missing dense vectors`)

    const wmRows = conn.prepare("SELECT session_id FROM session_watermarks WHERE session_id NOT LIKE 'session-%'").all() as { session_id: string }[]
    const uuidSubagentWatermarks = wmRows.filter((r) => UUID_RE.test(String(r.session_id))).length
    const turnSidRows = conn.prepare("SELECT DISTINCT session_id FROM turns WHERE session_id NOT LIKE 'session-%'").all() as { session_id: string }[]
    const uuidSubagentTurns = turnSidRows.filter((r) => UUID_RE.test(String(r.session_id))).length
    if (uuidSubagentWatermarks > 0) issues.push(`Found ${uuidSubagentWatermarks} UUID subagent session watermarks`)
    if (uuidSubagentTurns > 0) issues.push(`Found ${uuidSubagentTurns} UUID subagent sessions in L3 turns`)

    let walBytes = 0
    if (dbPath !== ':memory:' && existsSync(`${dbPath}-wal`)) {
      try {
        walBytes = statSync(`${dbPath}-wal`).size
      } catch {
        walBytes = 0
      }
    }
    if (walBytes > 16 * 1024 * 1024) {
      issues.push(`memory.db-wal is ${(walBytes / (1024 * 1024)).toFixed(1)} MB (> 16 MB)`)
    } else if (walBytes > 4 * 1024 * 1024) {
      warnings.push(`memory.db-wal is ${(walBytes / (1024 * 1024)).toFixed(1)} MB (> 4 MB)`)
    }

    const ruleRows = conn.prepare('SELECT id, scope_id, title FROM rules WHERE active = 1 ORDER BY created_at DESC').all() as {
      id: string
      scope_id: string
      title: string
    }[]
    let duplicateActiveRulePairs = 0
    for (let i = 0; i < ruleRows.length; i += 1) {
      const a = ruleRows[i]!
      const na = normTitle(a.title)
      if (na.length === 0) continue
      const tokA = tokenize(a.title)
      for (let j = i + 1; j < ruleRows.length; j += 1) {
        const b = ruleRows[j]!
        if (a.scope_id !== b.scope_id) continue
        const nb = normTitle(b.title)
        if (nb.length === 0) continue
        const minLen = Math.min(na.length, nb.length)
        const minTok = Math.min(tokA.length, tokenize(b.title).length)
        const dup = na === nb
          || (minLen >= 8 && (na.includes(nb) || nb.includes(na)))
          || (minTok >= 3 && tokenJaccard(a.title, b.title) >= 0.75)
        if (dup) {
          duplicateActiveRulePairs += 1
          warnings.push(`Possible duplicate active rules in ${a.scope_id}: "${a.title}" (${a.id}) vs "${b.title}" (${b.id})`)
        }
      }
    }

    const projScopes = conn.prepare("SELECT scope_id, legacy_slug FROM scopes WHERE kind = 'project'").all() as {
      scope_id: string
      legacy_slug: string
    }[]
    const canonicalBySlug = new Map<string, string[]>()
    for (const s of projScopes) {
      if (s.legacy_slug.length === 0) continue
      if (s.scope_id.startsWith('proj:slug:') || s.scope_id.startsWith('proj:path:')) continue
      const list = canonicalBySlug.get(s.legacy_slug) ?? []
      list.push(s.scope_id)
      canonicalBySlug.set(s.legacy_slug, list)
    }
    let splitProjectScopes = 0
    for (const s of projScopes) {
      if (!s.scope_id.startsWith('proj:slug:') || s.legacy_slug.length === 0) continue
      const targets = canonicalBySlug.get(s.legacy_slug)
      if (targets === undefined || targets.length === 0) continue
      const activeInSlug = countOf('SELECT COUNT(*) AS c FROM facts WHERE scope_id = ? AND valid_to IS NULL AND archived = 0', s.scope_id)
      if (activeInSlug > 0) {
        splitProjectScopes += 1
        issues.push(`Split project scope ${s.scope_id} still holds ${activeInSlug} active facts alongside ${targets.join(', ')}`)
      }
    }

    const factCols = conn.prepare('PRAGMA table_info(facts)').all() as { name?: string }[]
    const hasDurability = factCols.some((c) => c.name === 'durability')
    const staleSnapshots = hasDurability
      ? countOf(
          `SELECT COUNT(*) AS c FROM facts
           WHERE valid_to IS NULL AND archived = 0 AND durability = 'snapshot'
             AND pinned = 0 AND permanent = 0 AND uses = 0 AND updated_at < ?`,
          now - 90 * 86_400_000,
        )
      : 0

    let logErrors = 0
    let logDuplicateRecalls = 0
    let logRepeatedCappedExtracts = 0
    if (options.logFile !== undefined && options.logFile.length > 0 && existsSync(options.logFile)) {
      const cutoff = now - windowHours * 3_600_000
      const allLines = readFileSync(options.logFile, 'utf8').split('\n')
      let startIdx = 0
      if (options.sinceReady === true) {
        for (let idx = allLines.length - 1; idx >= 0; idx -= 1) {
          if (allLines[idx]!.includes('dsh-cross-memory: v')) {
            startIdx = idx
            break
          }
        }
      }
      const lastRecallBySessionQuery = new Map<string, number>()
      const maxRetryBySession = new Map<string, number>()
      for (let idx = startIdx; idx < allLines.length; idx += 1) {
        const line = allLines[idx]!
        const m = LOG_LINE_RE.exec(line)
        if (m === null) continue
        const ts = Date.parse(m[1]!)
        if (!Number.isFinite(ts) || ts < cutoff) continue
        const level = m[2]!
        const msg = m[3]!
        if (level === 'error') {
          logErrors += 1
          continue
        }
        const rm = RECALL_LOG_RE.exec(msg)
        if (rm !== null) {
          const key = `${rm[1]}::${rm[2]}`
          const prev = lastRecallBySessionQuery.get(key)
          if (prev !== undefined && ts - prev <= 30_000) {
            logDuplicateRecalls += 1
          }
          lastRecallBySessionQuery.set(key, ts)
          continue
        }
        const cm = CAPPED_LOG_RE.exec(msg)
        if (cm !== null) {
          const retry = Number(cm[2] ?? 0)
          const sid = cm[1]!
          if (retry > (maxRetryBySession.get(sid) ?? 0)) maxRetryBySession.set(sid, retry)
        }
      }
      if (logErrors > 0) issues.push(`Found ${logErrors} [error] lines in log over last ${windowHours}h`)
      if (logDuplicateRecalls > 0) issues.push(`Found ${logDuplicateRecalls} duplicate Step-2 recalls within 30s over last ${windowHours}h`)
      for (const [sid, retry] of maxRetryBySession) {
        if (retry >= 2) {
          logRepeatedCappedExtracts += 1
          warnings.push(`Session ${sid} hit max-tokens/invalid-JSON extraction retries (${retry}x) in last ${windowHours}h`)
        }
      }
    }

    return {
      ok: issues.length === 0,
      issues,
      warnings,
      metrics: {
        quickCheck,
        userVersion,
        activeFacts,
        activeRules,
        entities,
        edges,
        turns,
        vectors,
        deadVectors,
        missingVectors,
        walBytes,
        uuidSubagentWatermarks,
        uuidSubagentTurns,
        duplicateActiveRulePairs,
        splitProjectScopes,
        staleSnapshots,
        logErrors,
        logDuplicateRecalls,
        logRepeatedCappedExtracts,
      },
    }
  } finally {
    owned?.close()
  }
}

export function formatHealthReport(report: HealthCheckReport): string {
  const m = report.metrics
  const lines = [
    `Status: ${report.ok ? 'HEALTHY' : 'UNHEALTHY'} (${report.issues.length} issues, ${report.warnings.length} warnings)`,
    `SQLite: quick_check=${m.quickCheck}, schema=v${m.userVersion}, wal=${(m.walBytes / 1024).toFixed(1)} KB`,
    `Store: facts=${m.activeFacts}, rules=${m.activeRules}, entities=${m.entities}, edges=${m.edges}, turns=${m.turns}, vectors=${m.vectors} (dead=${m.deadVectors}, missing=${m.missingVectors}, staleSnapshots=${m.staleSnapshots})`,
    `Integrity: uuidWm=${m.uuidSubagentWatermarks}, uuidTurns=${m.uuidSubagentTurns}, dupRules=${m.duplicateActiveRulePairs}, splitScopes=${m.splitProjectScopes}`,
    `Logs: errors=${m.logErrors}, dupRecalls=${m.logDuplicateRecalls}, repeatedCapped=${m.logRepeatedCappedExtracts}`,
  ]
  if (report.issues.length > 0) {
    lines.push('Issues:', ...report.issues.map((x) => `- [FAIL] ${x}`))
  }
  if (report.warnings.length > 0) {
    lines.push('Warnings:', ...report.warnings.map((x) => `- [WARN] ${x}`))
  }
  return lines.join('\n')
}
