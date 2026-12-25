/**
 * L4 Commitments state machine (`open` -> `waiting` -> `done` / `dropped`) and
 * quiet-hours-aware Bark proactive trigger.
 *
 * @module dsh-cross-memory/core/commitments
 */
import type { CommitmentRow, CommitmentStatus, MemoryDb } from './db.js'
import { appendOp } from './oplog.js'
import { sendBarkNotification } from './bark.js'
import type { BarkSendResult } from './bark.js'
import { redactSecrets, tokenJaccard } from './tokenize.js'
import { ulid } from './ulid.js'

const DAY_MS = 86_400_000
const DEFAULT_NOTIFY_COOLDOWN_MS = DAY_MS
export const MAX_BARK_NOTIFICATIONS = 3
export const OVERDUE_EXPIRE_MS = 14 * DAY_MS
export const STALE_NO_DUE_EXPIRE_MS = 30 * DAY_MS
const notifyInFlight = new Set<string>()

/** Parse `"HH:MM-HH:MM, ..."` quiet windows against a local Date. */
export function isQuietHours(spec: string, now = new Date()): boolean {
  const trimmed = spec.trim()
  if (trimmed.length === 0) return false
  const curMinutes = now.getHours() * 60 + now.getMinutes()
  for (const part of trimmed.split(/[,;]/u)) {
    const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(part.trim())
    if (m === null) continue
    const h1 = Number(m[1])
    const m1 = Number(m[2])
    const h2 = Number(m[3])
    const m2 = Number(m[4])
    if (h1 > 23 || m1 > 59 || h2 > 23 || m2 > 59) continue
    const start = h1 * 60 + m1
    const end = h2 * 60 + m2
    if (start <= end) {
      if (curMinutes >= start && curMinutes < end) return true
    } else {
      if (curMinutes >= start || curMinutes < end) return true
    }
  }
  return false
}

export interface UpsertCommitmentInput {
  readonly id?: string
  readonly scopeId: string
  readonly text: string
  readonly status?: CommitmentStatus
  readonly dueAt?: number | undefined
  readonly nextCheckAt?: number | undefined
  readonly sourceSession?: string
  readonly sourceTurnId?: string | undefined
}

/** Create or update a commitment in SQLite and record to oplog. */
export async function upsertCommitment(
  db: MemoryDb,
  memoriesDir: string,
  host: string,
  input: UpsertCommitmentInput,
  now = Date.now(),
): Promise<CommitmentRow> {
  const text = redactSecrets(input.text).replace(/\s+/gu, ' ').trim().slice(0, 240)
  const norm = text.toLowerCase()
  const existing = input.id !== undefined
    ? db.getCommitment(input.id)
    : db.listCommitments({ scopeIds: [input.scopeId], statuses: ['open', 'waiting'] }).find(
        (c) => c.text.toLowerCase() === norm || tokenJaccard(c.text, text) >= 0.72,
      )
  const id = existing?.id ?? input.id ?? ulid(now)
  const nextStatus = input.status ?? existing?.status ?? 'open'
  const reopened = existing !== undefined
    && (existing.status === 'done' || existing.status === 'dropped')
    && (nextStatus === 'open' || nextStatus === 'waiting')
  const row = db.upsertCommitment({
    id,
    scopeId: input.scopeId,
    text,
    status: nextStatus,
    dueAt: input.dueAt ?? existing?.dueAt,
    nextCheckAt: input.nextCheckAt ?? existing?.nextCheckAt,
    sourceSession: input.sourceSession ?? existing?.sourceSession ?? '',
    sourceTurnId: input.sourceTurnId ?? existing?.sourceTurnId,
    notifiedAt: reopened ? 0 : (existing?.notifiedAt ?? 0),
    notifiedCount: reopened ? 0 : (existing?.notifiedCount ?? 0),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  })
  await appendOp(memoriesDir, host, 'commitment.upsert', {
    id: row.id,
    scopeId: row.scopeId,
    text: row.text,
    status: row.status,
    ...row.dueAt === undefined ? {} : { dueAt: row.dueAt },
    ...row.nextCheckAt === undefined ? {} : { nextCheckAt: row.nextCheckAt },
    sourceSession: row.sourceSession,
    ...row.sourceTurnId === undefined ? {} : { sourceTurnId: row.sourceTurnId },
    ...row.notifiedAt > 0 ? { notifiedAt: row.notifiedAt } : {},
    ...row.notifiedCount > 0 ? { notifiedCount: row.notifiedCount } : {},
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }, now, db)
  return row
}

/** Auto-drop commitments that are far past due (>14d) or untouched without a due date (>30d). */
export async function expireStaleCommitments(
  db: MemoryDb,
  memoriesDir: string,
  host: string,
  now = Date.now(),
  options: { readonly overdueMs?: number; readonly staleNoDueMs?: number } = {},
): Promise<string[]> {
  const overdueMs = options.overdueMs ?? OVERDUE_EXPIRE_MS
  const staleNoDueMs = options.staleNoDueMs ?? STALE_NO_DUE_EXPIRE_MS
  const openItems = db.listCommitments({ statuses: ['open', 'waiting'] })
  const dropped: string[] = []
  for (const item of openItems) {
    const expiredOverdue = item.dueAt !== undefined && now - item.dueAt > overdueMs
    const hasFutureCheck = item.nextCheckAt !== undefined && item.nextCheckAt > now
    const expiredStale = item.dueAt === undefined && !hasFutureCheck && now - Math.max(item.updatedAt, item.createdAt) > staleNoDueMs
    if (!expiredOverdue && !expiredStale) continue
    db.upsertCommitment({ ...item, status: 'dropped', updatedAt: now })
    await appendOp(memoriesDir, host, 'commitment.status', { id: item.id, status: 'dropped' }, now, db)
    dropped.push(item.id)
  }
  return dropped
}

/** Transition a commitment's status (`open` | `waiting` | `done` | `dropped`). */
export async function transitionCommitment(
  db: MemoryDb,
  memoriesDir: string,
  host: string,
  idOrPrefix: string,
  nextStatus: CommitmentStatus,
  now = Date.now(),
): Promise<CommitmentRow | undefined> {
  const key = idOrPrefix.trim()
  if (key.length === 0) return undefined
  const all = db.listCommitments()
  const match = all.find((c) => c.id === key)
    ?? all.find((c) => c.id.toLowerCase().startsWith(key.toLowerCase()))
  if (match === undefined) return undefined
  const reopened = (match.status === 'done' || match.status === 'dropped') && (nextStatus === 'open' || nextStatus === 'waiting')
  const updated = db.upsertCommitment({
    ...match,
    status: nextStatus,
    notifiedCount: reopened ? 0 : match.notifiedCount,
    notifiedAt: reopened ? 0 : match.notifiedAt,
    updatedAt: now,
  })
  await appendOp(memoriesDir, host, 'commitment.status', {
    id: updated.id,
    status: nextStatus,
    ...reopened ? { notifiedAt: 0, notifiedCount: 0 } : {},
  }, now, db)
  return updated
}

/** Check due open/waiting commitments and push one concise Bark summary if allowed. */
export async function checkDueCommitmentsAndNotify(
  db: MemoryDb,
  memoriesDir: string,
  host: string,
  options: {
    readonly enabled: boolean
    readonly quietHours: string
    readonly barkConfigPath?: string
    readonly barkGroup?: string
    readonly cooldownMs?: number
    readonly maxNotifications?: number
    readonly now?: number
    readonly fetchImpl?: typeof fetch
  },
): Promise<{ readonly dueCount: number; readonly sent: boolean; readonly expiredCount: number; readonly result?: BarkSendResult }> {
  if (notifyInFlight.has(memoriesDir)) return { dueCount: 0, sent: false, expiredCount: 0 }
  notifyInFlight.add(memoriesDir)
  try {
    const now = options.now ?? Date.now()
    const expired = await expireStaleCommitments(db, memoriesDir, host, now)
    if (!options.enabled) return { dueCount: 0, sent: false, expiredCount: expired.length }
    if (isQuietHours(options.quietHours, new Date(now))) return { dueCount: 0, sent: false, expiredCount: expired.length }
    const cooldownMs = options.cooldownMs ?? DEFAULT_NOTIFY_COOLDOWN_MS
    const maxNotifications = options.maxNotifications ?? MAX_BARK_NOTIFICATIONS

    const openItems = db.listCommitments({ statuses: ['open', 'waiting'] })
    const due = openItems.filter((item) => {
      const triggerAt = item.dueAt ?? item.nextCheckAt
      if (triggerAt === undefined || triggerAt > now) return false
      if (item.notifiedCount >= maxNotifications) return false
      return now - item.notifiedAt >= cooldownMs
    })
    if (due.length === 0) return { dueCount: 0, sent: false, expiredCount: expired.length }

    const lines = due.slice(0, 3).map((item) => `• ${item.text.slice(0, 60)}`)
    if (due.length > 3) lines.push(`其余 ${due.length - 3} 项见 /memories loops`)
    const result = await sendBarkNotification({
      title: `待办提醒：${due.length} 项到期`,
      body: lines.join('\n'),
      group: options.barkGroup ?? 'dsh-memory',
      ...options.barkConfigPath !== undefined && options.barkConfigPath.length > 0 ? { configPath: options.barkConfigPath } : {},
      ...options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {},
    })

    if (result.ok) {
      for (const item of due) {
        const nextCount = item.notifiedCount + 1
        db.upsertCommitment({ ...item, notifiedAt: now, notifiedCount: nextCount, updatedAt: item.updatedAt })
        await appendOp(memoriesDir, host, 'commitment.status', {
          id: item.id,
          status: item.status,
          notifyOnly: true,
          notifiedAt: now,
          notifiedCount: nextCount,
        }, now, db)
      }
    }
    return { dueCount: due.length, sent: result.ok, expiredCount: expired.length, result }
  } finally {
    notifyInFlight.delete(memoriesDir)
  }
}
