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
import { ulid } from './ulid.js'

const DAY_MS = 86_400_000
const DEFAULT_NOTIFY_COOLDOWN_MS = DAY_MS

/** Parse `"HH:MM-HH:MM, ..."` quiet windows against a local Date. */
export function isQuietHours(spec: string, now = new Date()): boolean {
  const trimmed = spec.trim()
  if (trimmed.length === 0) return false
  const curMinutes = now.getHours() * 60 + now.getMinutes()
  for (const part of trimmed.split(',')) {
    const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/u.exec(part.trim())
    if (m === null) continue
    const start = Number(m[1]) * 60 + Number(m[2])
    const end = Number(m[3]) * 60 + Number(m[4])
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
  const text = input.text.replace(/\s+/gu, ' ').trim().slice(0, 240)
  const existing = input.id !== undefined
    ? db.getCommitment(input.id)
    : db.listCommitments({ scopeIds: [input.scopeId], statuses: ['open', 'waiting'] }).find(
        (c) => c.text.toLowerCase() === text.toLowerCase(),
      )
  const id = existing?.id ?? input.id ?? ulid(now)
  const row = db.upsertCommitment({
    id,
    scopeId: input.scopeId,
    text,
    status: input.status ?? existing?.status ?? 'open',
    dueAt: input.dueAt ?? existing?.dueAt,
    nextCheckAt: input.nextCheckAt ?? existing?.nextCheckAt,
    sourceSession: input.sourceSession ?? existing?.sourceSession ?? '',
    sourceTurnId: input.sourceTurnId ?? existing?.sourceTurnId,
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
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }, now, db)
  return row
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
  const updated = db.upsertCommitment({ ...match, status: nextStatus, updatedAt: now })
  await appendOp(memoriesDir, host, 'commitment.status', { id: updated.id, status: nextStatus }, now, db)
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
    readonly now?: number
    readonly fetchImpl?: typeof fetch
  },
): Promise<{ readonly dueCount: number; readonly sent: boolean; readonly result?: BarkSendResult }> {
  if (!options.enabled) return { dueCount: 0, sent: false }
  const now = options.now ?? Date.now()
  if (isQuietHours(options.quietHours, new Date(now))) return { dueCount: 0, sent: false }
  const cooldownMs = options.cooldownMs ?? DEFAULT_NOTIFY_COOLDOWN_MS

  const openItems = db.listCommitments({ statuses: ['open', 'waiting'] })
  const due = openItems.filter((item) => {
    const triggerAt = item.dueAt ?? item.nextCheckAt
    if (triggerAt === undefined || triggerAt > now) return false
    return now - item.notifiedAt >= cooldownMs
  })
  if (due.length === 0) return { dueCount: 0, sent: false }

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
      db.upsertCommitment({ ...item, notifiedAt: now, updatedAt: now })
      await appendOp(memoriesDir, host, 'commitment.status', { id: item.id, status: item.status, notifiedAt: now }, now, db)
    }
  }
  return { dueCount: due.length, sent: result.ok, result }
}
