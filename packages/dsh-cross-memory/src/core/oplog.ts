/**
 * Append-only per-host JSONL event log (`ops/<host>-YYYY-MM.jsonl`), deterministic
 * cross-machine replay, and unidirectional Markdown view export (`export/`).
 *
 * Because each machine writes strictly to its own host-partitioned JSONL file,
 * git pull/rebase between Mac and PC produces zero merge conflicts by design.
 * Replaying unseen ops ordered by `(ts ASC, opId ASC)` yields deterministic state
 * convergence in SQLite.
 *
 * @module dsh-cross-memory/core/oplog
 */
import { appendFile, mkdir, open, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CommitmentStatus, MemoryDb, MemoryKind, RuleEnforcement } from './db.js'
import { ulid } from './ulid.js'

export type MemoryOpType =
  | 'scope.upsert'
  | 'rule.upsert'
  | 'rule.delete'
  | 'entity.upsert'
  | 'fact.upsert'
  | 'fact.supersede'
  | 'fact.archive'
  | 'fact.delete'
  | 'edge.upsert'
  | 'commitment.upsert'
  | 'commitment.status'
  | 'persona.set'

export interface MemoryOp {
  readonly opId: string
  readonly ts: number
  readonly host: string
  readonly type: MemoryOpType
  readonly payload: Record<string, unknown>
}

export interface ReplayStats {
  readonly filesScanned: number
  readonly opsApplied: number
  readonly opsSkipped: number
}

/** Sanitize host name into a safe filename stem. */
function safeHostName(host: string | undefined): string {
  const cleaned = (host ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '')
  return cleaned.length > 0 ? cleaned.slice(0, 48) : 'local'
}

/** Partitioned monthly oplog path for one host. */
export function oplogFilePath(memoriesDir: string, host: string, now = Date.now()): string {
  const d = new Date(now)
  const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  return join(memoriesDir, 'ops', `${safeHostName(host)}-${month}.jsonl`)
}

/** Append one durable operation to this machine's monthly JSONL stream and mark it applied in `db`. */
export async function appendOp(
  memoriesDir: string,
  host: string,
  type: MemoryOpType,
  payload: Record<string, unknown>,
  now = Date.now(),
  db?: MemoryDb,
): Promise<MemoryOp> {
  const op: MemoryOp = {
    opId: ulid(now),
    ts: now,
    host: safeHostName(host),
    type,
    payload,
  }
  const file = oplogFilePath(memoriesDir, op.host, now)
  await mkdir(join(memoriesDir, 'ops'), { recursive: true })
  await appendFile(file, Buffer.from(`${JSON.stringify(op)}\n`, 'utf8'))
  db?.markOpApplied(op.opId, op.ts, op.host)
  return op
}

/** Apply a single parsed operation idempotently inside `db` with LWW & tombstone protection. */
function applyOneOp(db: MemoryDb, op: MemoryOp, entityIdRemap: Map<string, string>): void {
  const p = op.payload
  switch (op.type) {
    case 'scope.upsert': {
      const scopeId = String(p['scopeId'] ?? '')
      if (scopeId.length === 0) break
      const existing = db.getScope(scopeId)
      if (existing !== undefined && existing.updatedAt > op.ts) break
      db.upsertScope({
        scopeId,
        kind: p['kind'] === 'project' ? 'project' : 'global',
        canonicalOrigin: String(p['canonicalOrigin'] ?? ''),
        displayName: String(p['displayName'] ?? ''),
        // Keep this machine's local filesystem rootPath instead of overwriting with a peer OS path.
        rootPath: existing !== undefined && existing.rootPath.length > 0 ? existing.rootPath : String(p['rootPath'] ?? ''),
        legacySlug: String(p['legacySlug'] ?? ''),
        updatedAt: typeof p['updatedAt'] === 'number' ? p['updatedAt'] : op.ts,
      })
      break
    }
    case 'persona.set': {
      const existing = db.getMetaWithTs('persona_text')
      if (existing !== undefined && existing.updatedAt > op.ts) break
      if (typeof p['text'] === 'string') db.setMeta('persona_text', p['text'], op.ts)
      if (typeof p['locked'] === 'boolean') db.setMeta('persona_locked', p['locked'] ? 'true' : 'false', op.ts)
      break
    }
    case 'rule.upsert': {
      const id = typeof p['id'] === 'string' && p['id'].length > 0 ? p['id'] : undefined
      if (id === undefined) break
      const tombstoneAt = db.getTombstone('rule', id)
      if (tombstoneAt !== undefined && tombstoneAt >= op.ts) break
      const existing = db.getRule(id)
      const opUpdatedAt = typeof p['updatedAt'] === 'number' ? p['updatedAt'] : op.ts
      if (existing !== undefined && existing.updatedAt > opUpdatedAt) break
      db.upsertRule({
        id,
        scopeId: String(p['scopeId'] ?? 'global'),
        title: String(p['title'] ?? ''),
        body: String(p['body'] ?? ''),
        priority: typeof p['priority'] === 'number' ? p['priority'] : 50,
        enforcement: (p['enforcement'] === 'hard' ? 'hard' : 'soft') as RuleEnforcement,
        active: p['active'] !== false,
        source: String(p['source'] ?? 'user'),
        locked: p['locked'] === true,
        createdAt: typeof p['createdAt'] === 'number' ? p['createdAt'] : op.ts,
        updatedAt: opUpdatedAt,
      })
      break
    }
    case 'rule.delete': {
      const id = typeof p['id'] === 'string' ? p['id'] : ''
      if (id.length === 0) break
      const existing = db.getRule(id)
      if (existing !== undefined && existing.updatedAt > op.ts) break
      db.deleteRule(id)
      db.recordTombstone('rule', id, op.ts)
      break
    }
    case 'entity.upsert': {
      const incomingId = typeof p['id'] === 'string' && p['id'].length > 0 ? p['id'] : undefined
      const aliases = Array.isArray(p['aliases']) ? p['aliases'].filter((a): a is string => typeof a === 'string') : []
      const resolved = db.ensureEntity({
        ...incomingId !== undefined ? { id: incomingId } : {},
        scopeId: String(p['scopeId'] ?? 'global'),
        name: String(p['name'] ?? ''),
        kind: typeof p['kind'] === 'string' ? p['kind'] : 'concept',
        summary: typeof p['summary'] === 'string' ? p['summary'] : '',
        aliases,
        now: op.ts,
      })
      if (incomingId !== undefined && resolved.id !== incomingId) {
        entityIdRemap.set(incomingId, resolved.id)
      }
      break
    }
    case 'fact.upsert': {
      const id = typeof p['id'] === 'string' && p['id'].length > 0 ? p['id'] : undefined
      if (id === undefined) break
      const tombstoneAt = db.getTombstone('fact', id)
      if (tombstoneAt !== undefined && tombstoneAt >= op.ts) break
      const existing = db.getFact(id)
      const opUpdatedAt = typeof p['updatedAt'] === 'number' ? p['updatedAt'] : op.ts
      if (existing !== undefined && existing.updatedAt > opUpdatedAt) break
      const rawEntityId = typeof p['entityId'] === 'string' && p['entityId'].length > 0 ? p['entityId'] : undefined
      const mappedEntityId = rawEntityId !== undefined ? (entityIdRemap.get(rawEntityId) ?? rawEntityId) : undefined
      const validEntityId = mappedEntityId !== undefined && db.hasEntity(mappedEntityId) ? mappedEntityId : existing?.entityId
      const keys = Array.isArray(p['keys']) ? p['keys'].filter((k): k is string => typeof k === 'string') : []
      const tags = Array.isArray(p['tags']) ? p['tags'].filter((t): t is string => typeof t === 'string') : []
      db.upsertFact({
        id,
        scopeId: String(p['scopeId'] ?? 'global'),
        entityId: validEntityId,
        kind: String(p['kind'] ?? 'fact') as MemoryKind,
        durability: p['durability'] === 'snapshot' ? 'snapshot' : 'durable',
        title: String(p['title'] ?? ''),
        body: String(p['body'] ?? ''),
        keys,
        tags,
        appliesTo: String(p['appliesTo'] ?? ''),
        confidence: typeof p['confidence'] === 'number' ? p['confidence'] : 0.85,
        source: String(p['source'] ?? 'extract'),
        sourceSession: String(p['sourceSession'] ?? ''),
        sourceTurnId: typeof p['sourceTurnId'] === 'string' ? p['sourceTurnId'] : undefined,
        validFrom: typeof p['validFrom'] === 'number' ? p['validFrom'] : op.ts,
        validTo: typeof p['validTo'] === 'number' ? p['validTo'] : undefined,
        supersededBy: typeof p['supersededBy'] === 'string' ? p['supersededBy'] : undefined,
        archived: p['archived'] === true,
        pinned: p['pinned'] === true,
        permanent: p['permanent'] === true,
        legacyId: String(p['legacyId'] ?? ''),
        createdAt: typeof p['createdAt'] === 'number' ? p['createdAt'] : op.ts,
        updatedAt: opUpdatedAt,
        uses: typeof p['uses'] === 'number' ? p['uses'] : 0,
        lastUsedAt: typeof p['lastUsedAt'] === 'number' ? p['lastUsedAt'] : 0,
      })
      break
    }
    case 'fact.supersede': {
      const oldId = String(p['oldFactId'] ?? '')
      const newId = String(p['newFactId'] ?? '')
      if (oldId.length > 0 && newId.length > 0) {
        const existing = db.getFact(oldId)
        if (existing !== undefined && existing.updatedAt <= op.ts) {
          db.supersedeFact(oldId, newId, op.ts)
        }
      }
      break
    }
    case 'fact.archive': {
      const id = String(p['factId'] ?? '')
      if (id.length > 0) {
        const existing = db.getFact(id)
        if (existing !== undefined && existing.updatedAt <= op.ts) {
          db.archiveFact(id, p['archived'] !== false, op.ts)
        }
      }
      break
    }
    case 'fact.delete': {
      const id = String(p['factId'] ?? '')
      if (id.length === 0) break
      const existing = db.getFact(id)
      if (existing !== undefined && existing.updatedAt > op.ts) break
      db.deleteFact(id)
      db.recordTombstone('fact', id, op.ts)
      break
    }
    case 'edge.upsert': {
      const id = typeof p['id'] === 'string' && p['id'].length > 0 ? p['id'] : undefined
      if (id === undefined) break
      const existing = db.getEdge(id)
      if (existing !== undefined && existing.createdAt > op.ts) break
      const rawFrom = String(p['fromEntityId'] ?? '')
      const rawTo = String(p['toEntityId'] ?? '')
      const fromEntityId = entityIdRemap.get(rawFrom) ?? rawFrom
      const toEntityId = entityIdRemap.get(rawTo) ?? rawTo
      if (fromEntityId.length === 0 || toEntityId.length === 0) break
      if (!db.hasEntity(fromEntityId) || !db.hasEntity(toEntityId)) break
      const rawFactId = typeof p['factId'] === 'string' && p['factId'].length > 0 ? p['factId'] : undefined
      const factId = rawFactId !== undefined && db.hasFact(rawFactId) ? rawFactId : undefined
      db.upsertEdge({
        id,
        fromEntityId,
        relation: String(p['relation'] ?? 'related'),
        toEntityId,
        factId,
        validFrom: typeof p['validFrom'] === 'number' ? p['validFrom'] : op.ts,
        validTo: typeof p['validTo'] === 'number' ? p['validTo'] : undefined,
        createdAt: op.ts,
      })
      break
    }
    case 'commitment.upsert': {
      const id = typeof p['id'] === 'string' && p['id'].length > 0 ? p['id'] : undefined
      if (id === undefined) break
      const existing = db.getCommitment(id)
      const opUpdatedAt = typeof p['updatedAt'] === 'number' ? p['updatedAt'] : op.ts
      if (existing !== undefined && existing.updatedAt > opUpdatedAt) {
        const nextNotifiedAt = Math.max(existing.notifiedAt, typeof p['notifiedAt'] === 'number' ? p['notifiedAt'] : 0)
        const nextNotifiedCount = Math.max(existing.notifiedCount, typeof p['notifiedCount'] === 'number' ? p['notifiedCount'] : 0)
        if (nextNotifiedAt !== existing.notifiedAt || nextNotifiedCount !== existing.notifiedCount) {
          db.upsertCommitment({ ...existing, notifiedAt: nextNotifiedAt, notifiedCount: nextNotifiedCount })
        }
        break
      }
      db.upsertCommitment({
        id,
        scopeId: String(p['scopeId'] ?? 'global'),
        text: String(p['text'] ?? ''),
        status: (String(p['status'] ?? 'open') as CommitmentStatus),
        dueAt: typeof p['dueAt'] === 'number' ? p['dueAt'] : undefined,
        nextCheckAt: typeof p['nextCheckAt'] === 'number' ? p['nextCheckAt'] : undefined,
        sourceSession: String(p['sourceSession'] ?? ''),
        sourceTurnId: typeof p['sourceTurnId'] === 'string' ? p['sourceTurnId'] : undefined,
        notifiedAt: typeof p['notifiedAt'] === 'number' ? p['notifiedAt'] : 0,
        notifiedCount: typeof p['notifiedCount'] === 'number' ? p['notifiedCount'] : 0,
        createdAt: typeof p['createdAt'] === 'number' ? p['createdAt'] : op.ts,
        updatedAt: opUpdatedAt,
      })
      break
    }
    case 'commitment.status': {
      const id = String(p['id'] ?? '')
      const existing = id.length > 0 ? db.getCommitment(id) : undefined
      if (existing === undefined) break
      const nextNotifiedAt = typeof p['notifiedAt'] === 'number' ? Math.max(existing.notifiedAt, p['notifiedAt']) : existing.notifiedAt
      const nextNotifiedCount = typeof p['notifiedCount'] === 'number' ? Math.max(existing.notifiedCount, p['notifiedCount']) : existing.notifiedCount
      const notifyOnly = p['notifyOnly'] === true || op.ts < existing.updatedAt
      db.upsertCommitment({
        ...existing,
        status: notifyOnly ? existing.status : (String(p['status'] ?? existing.status) as CommitmentStatus),
        notifiedAt: nextNotifiedAt,
        notifiedCount: nextNotifiedCount,
        updatedAt: notifyOnly ? existing.updatedAt : op.ts,
      })
      break
    }
  }
}

/** Replay all unseen operations from `<memoriesDir>/ops/*.jsonl` incrementally via `sync_cursors`. */
export async function replayOplogs(db: MemoryDb, memoriesDir: string): Promise<ReplayStats> {
  const opsDir = join(memoriesDir, 'ops')
  let fileNames: string[]
  try {
    fileNames = (await readdir(opsDir)).filter((name) => name.endsWith('.jsonl')).sort()
  } catch {
    return { filesScanned: 0, opsApplied: 0, opsSkipped: 0 }
  }
  const pending: MemoryOp[] = []
  const cursorUpdates: { readonly name: string; readonly offset: number }[] = []
  let opsSkipped = 0
  for (const name of fileNames) {
    const filePath = join(opsDir, name)
    let fileSize = 0
    try {
      fileSize = (await stat(filePath)).size
    } catch {
      continue
    }
    const prevOffset = db.getSyncCursor(name)
    const startOffset = fileSize < prevOffset ? 0 : prevOffset
    if (fileSize === startOffset && startOffset > 0) continue

    const length = fileSize - startOffset
    let chunk = ''
    let nextOffset = startOffset
    if (length > 0) {
      const fh = await open(filePath, 'r')
      try {
        const buf = Buffer.allocUnsafe(length)
        const { bytesRead } = await fh.read(buf, 0, length, startOffset)
        const slice = buf.subarray(0, bytesRead)
        const lastNewline = slice.lastIndexOf(0x0a)
        if (lastNewline < 0) continue
        nextOffset = startOffset + lastNewline + 1
        chunk = slice.subarray(0, lastNewline + 1).toString('utf8')
      } finally {
        await fh.close()
      }
    }
    if (nextOffset !== prevOffset || startOffset === 0) {
      cursorUpdates.push({ name, offset: nextOffset })
    }
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      let parsed: MemoryOp
      try {
        parsed = JSON.parse(trimmed) as MemoryOp
      } catch {
        continue
      }
      if (typeof parsed.opId !== 'string' || typeof parsed.type !== 'string') continue
      if (db.hasAppliedOp(parsed.opId)) {
        opsSkipped += 1
        continue
      }
      pending.push(parsed)
    }
  }
  if (pending.length === 0 && cursorUpdates.length === 0) {
    return { filesScanned: fileNames.length, opsApplied: 0, opsSkipped }
  }
  pending.sort((a, b) => a.ts - b.ts || (a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0))
  const entityIdRemap = new Map<string, string>()
  let opsApplied = 0
  db.transaction(() => {
    for (const op of pending) {
      if (db.hasAppliedOp(op.opId)) {
        opsSkipped += 1
        continue
      }
      applyOneOp(db, op, entityIdRemap)
      db.markOpApplied(op.opId, op.ts, op.host ?? 'unknown')
      opsApplied += 1
    }
    const now = Date.now()
    for (const cu of cursorUpdates) {
      db.setSyncCursor(cu.name, cu.offset, now)
    }
  })
  return { filesScanned: fileNames.length, opsApplied, opsSkipped }
}

/** Atomic write helper for unidirectional Markdown exports. */
async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, content, 'utf8')
  await rename(temp, file)
}

/** Unidirectional Markdown view exporter under `<memoriesDir>/export/`. Never parsed back. */
export async function exportMarkdownView(db: MemoryDb, memoriesDir: string): Promise<string[]> {
  const outDir = join(memoriesDir, 'export')
  const written: string[] = []

  const rules = db.listRules(undefined, true)
  const personaText = db.getMeta('persona_text') ?? ''
  const rulesMd = [
    '# Rules & Persona',
    '',
    ...personaText.trim().length > 0 ? ['## Persona', '', personaText.trim(), ''] : [],
    '## Active Rules',
    '',
    ...rules.map((r) => `- [${r.enforcement}] **${r.title}** (${r.scopeId}): ${r.body}`),
    '',
  ].join('\n')
  const rulesPath = join(outDir, 'rules.md')
  await writeAtomic(rulesPath, rulesMd)
  written.push(rulesPath)

  const commitments = db.listCommitments()
  const commitmentsMd = [
    '# Commitments',
    '',
    ...commitments.map((c) => {
      const due = c.dueAt !== undefined ? ` (due ${new Date(c.dueAt).toISOString().slice(0, 10)})` : ''
      return `- [${c.status}] ${c.text}${due} — \`${c.id}\``
    }),
    '',
  ].join('\n')
  const commitmentsPath = join(outDir, 'commitments.md')
  await writeAtomic(commitmentsPath, commitmentsMd)
  written.push(commitmentsPath)

  const globalFacts = db.listFacts({ scopeIds: ['global'], limit: 5000 })
  const globalMd = [
    '# Global Facts',
    '',
    ...globalFacts.map((f) => `## ${f.title}\n\n- id: \`${f.id}\` · kind: ${f.kind} · updated: ${new Date(f.updatedAt).toISOString()}\n\n${f.body}\n`),
  ].join('\n')
  const globalPath = join(outDir, 'global.md')
  await writeAtomic(globalPath, globalMd)
  written.push(globalPath)

  for (const proj of db.listProjectScopes()) {
    const facts = db.listFacts({ scopeIds: [proj.scopeId], limit: 2000 })
    if (facts.length === 0) continue
    const stem = proj.legacySlug || proj.scopeId.replace(/[^a-z0-9_-]/gu, '-')
    const projPath = join(outDir, 'projects', `${stem}.md`)
    const md = [
      `# ${proj.displayName} (${proj.scopeId})`,
      '',
      ...proj.canonicalOrigin.length > 0 ? [`Origin: \`${proj.canonicalOrigin}\``, ''] : [],
      ...facts.map((f) => `## ${f.title}\n\n- id: \`${f.id}\` · kind: ${f.kind} · updated: ${new Date(f.updatedAt).toISOString()}\n\n${f.body}\n`),
    ].join('\n')
    await writeAtomic(projPath, md)
    written.push(projPath)
  }

  return written
}

/**
 * Export a canonical `ops/0000-bootstrap.jsonl` snapshot containing every
 * scope, persona, rule, entity, fact (including superseded/archived), edge,
 * and commitment in `db` so a fresh machine reconstructs the full store
 * deterministically from `ops/` alone without needing legacy Markdown files.
 */
export async function exportBootstrapSnapshot(
  db: MemoryDb,
  memoriesDir: string,
  host: string,
): Promise<{ readonly file: string; readonly count: number }> {
  const safeHost = safeHostName(host)
  const opsDir = join(memoriesDir, 'ops')
  const file = join(opsDir, '0000-bootstrap.jsonl')
  const lines: string[] = []
  const applied: { readonly opId: string; readonly ts: number; readonly host: string }[] = []
  const bootstrapTs = 1

  const emit = (type: MemoryOpType, payload: Record<string, unknown>): void => {
    const op: MemoryOp = {
      opId: ulid(bootstrapTs),
      ts: bootstrapTs,
      host: safeHost,
      type,
      payload,
    }
    lines.push(JSON.stringify(op))
    applied.push({ opId: op.opId, ts: op.ts, host: op.host })
  }

  for (const s of db.listScopes()) {
    emit('scope.upsert', {
      scopeId: s.scopeId,
      kind: s.kind,
      canonicalOrigin: s.canonicalOrigin,
      displayName: s.displayName,
      rootPath: '',
      legacySlug: s.legacySlug,
      updatedAt: s.updatedAt,
    })
  }

  const personaText = db.getMeta('persona_text') ?? ''
  if (personaText.length > 0) {
    emit('persona.set', {
      text: personaText,
      locked: db.getMeta('persona_locked') === 'true',
    })
  }

  for (const r of db.listRules(undefined, false)) {
    emit('rule.upsert', { ...r })
  }

  for (const { entity, aliases } of db.listAllEntities()) {
    emit('entity.upsert', {
      id: entity.id,
      scopeId: entity.scopeId,
      name: entity.name,
      kind: entity.kind,
      summary: entity.summary,
      aliases,
    })
  }

  for (const f of db.listFacts({ includeHistory: true, includeArchived: true })) {
    emit('fact.upsert', { ...f })
  }

  for (const e of db.listAllEdges()) {
    emit('edge.upsert', { ...e })
  }

  for (const c of db.listCommitments()) {
    emit('commitment.upsert', { ...c })
  }

  await writeAtomic(file, lines.length > 0 ? `${lines.join('\n')}\n` : '')
  db.transaction(() => {
    for (const op of applied) db.markOpApplied(op.opId, op.ts, op.host)
  })
  return { file, count: lines.length }
}
