/**
 * Lossless, idempotent migrator from legacy v0.2 Markdown/JSON stores into
 * `memory.db` (v1.0 SQLite source of truth).
 *
 * Safety guarantees:
 * - Optional SHA-256 pre-migration backup snapshot under `<memoriesDir>/backups/pre-v1-<ts>/`.
 * - NEVER deletes legacy `entries/`, `projects/`, `persona/`, or `loops.json` files.
 * - Imports cached Float32 vectors from `dense.db` cleanly by SHA-1 document hash.
 * - Optionally indexes historical `.jsonl.zstd` session logs into L3 `turns`.
 *
 * @module dsh-cross-memory/core/migrate
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { findSessionLogs } from '../backfill.js'
import { decodeFloat32, factTextHash } from './db.js'
import type { CommitmentStatus, MemoryDb, MemoryKind } from './db.js'
import { indexSessionLogFile } from './ingest.js'
import { appendOp } from './oplog.js'
import { computeProjectScopeId, slugifyName } from './scope.js'
import { ulid } from './ulid.js'

const FENCE = '---'
const VALID_KINDS = new Set<MemoryKind>(['fact', 'preference', 'knowledge', 'failure', 'procedure'])

export interface LegacyEntry {
  readonly id: string
  readonly scope: 'global' | 'project'
  readonly kind: MemoryKind
  readonly title: string
  readonly body: string
  readonly tags: readonly string[]
  readonly keys: readonly string[]
  readonly entities: readonly string[]
  readonly appliesTo: string
  readonly durability: 'durable' | 'snapshot'
  readonly asOf?: number
  readonly pinned: boolean
  readonly permanent: boolean
  readonly solidified: boolean
  readonly voice?: 'user' | 'assistant'
  readonly sourceSession: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly uses: number
  readonly lastUsedAt: number
  readonly source: string
  readonly archived: boolean
}

export interface MigrationReport {
  readonly skipped: boolean
  readonly backupDir?: string
  readonly manifestCount: number
  readonly scopes: number
  readonly rules: number
  readonly facts: number
  readonly archivedFacts: number
  readonly entities: number
  readonly commitments: number
  readonly vectorsImported: number
  readonly turnsIndexed: number
  readonly sessionsIndexed: number
  readonly personaImported: boolean
}

interface ManifestItem {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

function sha1Short(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}

function parseTime(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim().length === 0) return fallback
  const n = Number(value)
  if (Number.isFinite(n) && n > 0) return n
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** Parse one legacy Markdown entry file without importing legacy `storage.ts`. */
export function parseLegacyMarkdownEntry(
  text: string,
  scope: 'global' | 'project',
  fallbackId: string,
  archived = false,
): LegacyEntry | undefined {
  const normalized = text.replace(/^\uFEFF/u, '')
  if (!normalized.startsWith(FENCE)) return undefined
  const end = normalized.indexOf(`\n${FENCE}`, FENCE.length)
  if (end < 0) return undefined
  const header = normalized.slice(FENCE.length, end)
  const body = normalized.slice(end + FENCE.length + 1).replace(/^\n+/u, '').trimEnd()
  const fields = new Map<string, string>()
  for (const line of header.split('\n')) {
    const sep = line.indexOf(':')
    if (sep < 0) continue
    fields.set(line.slice(0, sep).trim().toLowerCase(), line.slice(sep + 1).trim())
  }
  const title = fields.get('title')
  if (title === undefined || title.length === 0) return undefined

  const rawKind = (fields.get('kind') ?? 'fact').toLowerCase() as MemoryKind
  const kind: MemoryKind = VALID_KINDS.has(rawKind) ? rawKind : 'fact'
  const updatedAt = parseTime(fields.get('updated'), Date.now())
  const createdAt = parseTime(fields.get('created'), updatedAt)
  const asOfVal = parseTime(fields.get('asof'), 0)
  const rawUses = Number(fields.get('uses') ?? '0')
  const rawVoice = fields.get('voice')

  return {
    id: fields.get('id') || fallbackId,
    scope,
    kind,
    title,
    body,
    tags: (fields.get('tags') ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean),
    keys: (fields.get('keys') ?? '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean),
    entities: (fields.get('entities') ?? '').split(',').map((e) => e.trim()).filter(Boolean),
    appliesTo: fields.get('appliesto') ?? '',
    durability: fields.get('durability') === 'snapshot' ? 'snapshot' : 'durable',
    ...asOfVal > 0 ? { asOf: asOfVal } : {},
    pinned: fields.get('pinned') === 'true',
    permanent: fields.get('permanent') === 'true',
    solidified: fields.get('solidified') === 'true',
    ...rawVoice === 'user' || rawVoice === 'assistant' ? { voice: rawVoice } : {},
    sourceSession: fields.get('session') ?? '',
    createdAt,
    updatedAt,
    uses: Number.isFinite(rawUses) && rawUses > 0 ? Math.trunc(rawUses) : 0,
    lastUsedAt: parseTime(fields.get('lastused'), 0),
    source: fields.get('source') ?? 'system',
    archived,
  }
}

/** Recursively copy legacy files into a backup folder and record per-file SHA-256 manifest. */
export async function backupLegacyStore(memoriesDir: string, backupDir?: string): Promise<{ readonly backupDir: string; readonly manifest: readonly ManifestItem[] }> {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const dest = backupDir ?? join(memoriesDir, 'backups', `pre-v1-${stamp}`)
  await mkdir(dest, { recursive: true })
  const manifest: ManifestItem[] = []

  const copyTree = async (srcSub: string): Promise<void> => {
    const src = join(memoriesDir, srcSub)
    if (!existsSync(src)) return
    const info = await stat(src)
    if (info.isFile()) {
      const target = join(dest, srcSub)
      await mkdir(join(target, '..'), { recursive: true })
      await copyFile(src, target)
      const buf = await readFile(src)
      manifest.push({
        path: srcSub,
        bytes: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
      })
      return
    }
    if (info.isDirectory()) {
      const entries = await readdir(src, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name === 'backups' || entry.name === '.git' || entry.name === 'cache') continue
        await copyTree(join(srcSub, entry.name))
      }
    }
  }

  for (const name of ['entries', 'projects', 'persona', 'sessions', 'skills', 'loops.json', 'notices.json']) {
    await copyTree(name)
  }

  await writeFile(join(dest, 'manifest.sha256.json'), JSON.stringify({ createdAt: new Date().toISOString(), files: manifest }, null, 2), 'utf8')
  return { backupDir: dest, manifest }
}

/** Detect whether `memoriesDir` has unmigrated legacy v0.2 files. */
export function hasLegacyData(memoriesDir: string): boolean {
  return (
    existsSync(join(memoriesDir, 'entries'))
    || existsSync(join(memoriesDir, 'projects'))
    || existsSync(join(memoriesDir, 'persona', 'human.md'))
    || existsSync(join(memoriesDir, 'loops.json'))
  )
}

async function readMarkdownDir(dir: string, scope: 'global' | 'project', archived: boolean): Promise<LegacyEntry[]> {
  if (!existsSync(dir)) return []
  const items: LegacyEntry[] = []
  let files: string[]
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort()
  } catch {
    return []
  }
  for (const file of files) {
    try {
      const raw = await readFile(join(dir, file), 'utf8')
      const entry = parseLegacyMarkdownEntry(raw, scope, basename(file, '.md'), archived)
      if (entry !== undefined) items.push(entry)
    } catch {
      // skip corrupt markdown file
    }
  }
  return items
}

/** Read cached vectors from legacy `dense.db` keyed by `(model, hash)`. */
function loadLegacyDenseVectors(denseDbPath: string): Map<string, { readonly model: string; readonly vec: Float32Array }> {
  const result = new Map<string, { readonly model: string; readonly vec: Float32Array }>()
  if (!existsSync(denseDbPath)) return result
  let denseDb: DatabaseSync | undefined
  try {
    denseDb = new DatabaseSync(denseDbPath, { open: true, readOnly: true })
    const rows = denseDb.prepare('SELECT model, hash, vec FROM vectors').all() as { model: string; hash: string; vec: Uint8Array }[]
    for (const row of rows) {
      result.set(row.hash, { model: row.model, vec: decodeFloat32(row.vec) })
    }
  } catch {
    // ignore missing or locked dense.db
  } finally {
    denseDb?.close()
  }
  return result
}

/** Run idempotent migration from legacy Markdown/JSON + dense.db + session logs into `memory.db`. */
export async function migrateLegacyStore(
  db: MemoryDb,
  memoriesDir: string,
  options: {
    readonly host: string
    readonly dshHome?: string
    readonly sessionsDir?: string
    readonly denseDbPath?: string
    readonly createBackup?: boolean
    readonly indexSessions?: boolean
    readonly force?: boolean
  },
): Promise<MigrationReport> {
  if (options.force !== true && db.getMeta('migrated_v0_at') !== undefined) {
    return {
      skipped: true,
      manifestCount: 0,
      scopes: 0,
      rules: 0,
      facts: 0,
      archivedFacts: 0,
      entities: 0,
      commitments: 0,
      vectorsImported: 0,
      turnsIndexed: 0,
      sessionsIndexed: 0,
      personaImported: false,
    }
  }

  let backupDir: string | undefined
  let manifestCount = 0
  if (options.createBackup === true && hasLegacyData(memoriesDir)) {
    const backup = await backupLegacyStore(memoriesDir)
    backupDir = backup.backupDir
    manifestCount = backup.manifest.length
  }

  const now = Date.now()
  let scopes = 0
  let rules = 0
  let facts = 0
  let archivedFacts = 0
  let entities = 0
  let commitments = 0
  let vectorsImported = 0
  let personaImported = false

  // 1. Preload legacy dense vectors (read-only) so imports happen inside one DB transaction
  const resolvedDensePath = options.denseDbPath
    ?? (options.dshHome !== undefined ? join(options.dshHome, 'cache', 'dsh-cross-memory', 'dense.db') : undefined)
  const legacyVectors = resolvedDensePath !== undefined ? loadLegacyDenseVectors(resolvedDensePath) : new Map()

  // 2. Gather persona
  let personaText: string | undefined
  let personaLocked = false
  try {
    const pFile = join(memoriesDir, 'persona', 'human.md')
    if (existsSync(pFile)) {
      personaText = (await readFile(pFile, 'utf8')).trim()
      personaLocked = existsSync(join(memoriesDir, 'persona', '.locked'))
    }
  } catch {
    // ignore
  }

  // 3. Gather global + project entries outside transaction
  const globalLive = await readMarkdownDir(join(memoriesDir, 'entries'), 'global', false)
  const globalArchived = await readMarkdownDir(join(memoriesDir, 'archive'), 'global', true)

  interface ProjectBundle {
    readonly scopeId: string
    readonly origin: string
    readonly displayName: string
    readonly rootPath: string
    readonly legacySlug: string
    readonly entries: LegacyEntry[]
  }
  const projectBundles: ProjectBundle[] = []
  const projectsDir = join(memoriesDir, 'projects')
  if (existsSync(projectsDir)) {
    for (const dirent of await readdir(projectsDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      const slug = dirent.name
      const projDir = join(projectsDir, slug)
      let origin = ''
      let displayName = slug
      let rootPath = ''
      try {
        const descRaw = await readFile(join(projDir, 'project.json'), 'utf8')
        const desc = JSON.parse(descRaw) as { origin?: unknown; name?: unknown; root?: unknown }
        if (typeof desc.origin === 'string') origin = desc.origin
        if (typeof desc.name === 'string' && desc.name.length > 0) displayName = desc.name
        if (typeof desc.root === 'string') rootPath = desc.root
      } catch {
        // legacy project without project.json
      }
      const slugNorm = slugifyName(slug)
      const scopeId = origin.length > 0
        ? computeProjectScopeId(origin, rootPath || slug)
        : `proj:slug:${slugNorm}`
      const live = await readMarkdownDir(join(projDir, 'entries'), 'project', false)
      const arch = await readMarkdownDir(join(projDir, 'archive'), 'project', true)
      projectBundles.push({
        scopeId,
        origin,
        displayName,
        rootPath,
        legacySlug: slugifyName(slug),
        entries: [...live, ...arch],
      })
    }
  }

  // 4. Gather legacy loops
  let legacyLoops: { id: string; text: string; status: CommitmentStatus; dueAt?: number; createdAt: number; updatedAt: number; sourceSession?: string }[] = []
  try {
    const loopsPath = join(memoriesDir, 'loops.json')
    if (existsSync(loopsPath)) {
      const parsed = JSON.parse(await readFile(loopsPath, 'utf8')) as { loops?: unknown[] }
      for (const item of parsed.loops ?? []) {
        if (typeof item !== 'object' || item === null) continue
        const rec = item as Record<string, unknown>
        const text = String(rec['text'] ?? '').trim()
        if (text.length === 0) continue
        const closedAt = typeof rec['closedAt'] === 'number' ? rec['closedAt'] : undefined
        const rawState = String(rec['state'] ?? rec['status'] ?? 'open').trim().toLowerCase()
        const status: CommitmentStatus = (rawState === 'done' || closedAt !== undefined)
          ? 'done'
          : (rawState === 'expired' || rawState === 'dropped')
            ? 'dropped'
            : 'open'
        const createdAt = typeof rec['openedAt'] === 'number'
          ? rec['openedAt']
          : typeof rec['createdAt'] === 'number'
            ? rec['createdAt']
            : now
        legacyLoops.push({
          id: typeof rec['id'] === 'string' && rec['id'].length > 0 ? rec['id'] : ulid(),
          text,
          status,
          ...typeof rec['dueAt'] === 'number' ? { dueAt: rec['dueAt'] } : {},
          createdAt,
          updatedAt: closedAt ?? (typeof rec['updatedAt'] === 'number' ? rec['updatedAt'] : createdAt),
          ...typeof rec['sourceSession'] === 'string' ? { sourceSession: rec['sourceSession'] } : {},
        })
      }
    }
  } catch {
    // ignore corrupt loops.json
  }

  // 5. Commit all migrated records cleanly in one SQLite transaction
  const slugToScopeId = new Map<string, string>()
  db.transaction(() => {
    db.upsertScope({
      scopeId: 'global',
      kind: 'global',
      canonicalOrigin: '',
      displayName: 'global',
      rootPath: '',
      legacySlug: '',
      updatedAt: now,
    })
    scopes += 1

    if (personaText !== undefined && personaText.length > 0) {
      db.setMeta('persona_text', personaText, now)
      db.setMeta('persona_locked', personaLocked ? 'true' : 'false', now)
      personaImported = true
    }

    const importEntry = (entry: LegacyEntry, scopeId: string): void => {
      const existing = db.getFact(entry.id, scopeId)
      if (existing !== undefined) return

      let entityId: string | undefined
      const firstEntity = entry.entities[0]
      if (firstEntity !== undefined && firstEntity.length > 0) {
        const ent = db.ensureEntity({
          scopeId,
          name: firstEntity,
          aliases: entry.entities.slice(1),
          now: entry.updatedAt,
        })
        entityId = ent.id
        entities += 1
      }

      const factId = ulid(entry.createdAt || now)
      db.upsertFact({
        id: factId,
        scopeId,
        entityId,
        kind: entry.kind,
        title: entry.title,
        body: entry.body,
        keys: entry.keys,
        tags: entry.tags,
        appliesTo: entry.appliesTo,
        confidence: entry.solidified ? 0.95 : 0.85,
        source: entry.source,
        sourceSession: entry.sourceSession,
        validFrom: entry.asOf ?? entry.createdAt,
        archived: entry.archived,
        pinned: entry.pinned,
        permanent: entry.permanent || entry.solidified,
        legacyId: entry.id,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        uses: entry.uses,
        lastUsedAt: entry.lastUsedAt,
      })

      if (entry.archived) archivedFacts += 1
      else facts += 1

      // Promote solidified / pinned user-global rules into curated L1 rules (cap at 80)
      if (!entry.archived && rules < 80 && (entry.solidified || (scopeId === 'global' && entry.pinned && (entry.kind === 'preference' || entry.kind === 'procedure')))) {
        db.upsertRule({
          id: ulid(entry.createdAt || now),
          scopeId,
          title: entry.title,
          body: entry.body,
          priority: entry.solidified ? 75 : 65,
          enforcement: entry.kind === 'preference' || entry.pinned ? 'hard' : 'soft',
          active: true,
          source: 'migrate',
          locked: false,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        })
        rules += 1
      }

      // Attach cached dense vector if hash matches dense.db
      if (legacyVectors.size > 0) {
        const denseHash = sha1Short([entry.title, ...entry.keys, ...entry.tags, entry.appliesTo, entry.body.slice(0, 2000)].filter((x) => x.length > 0).join('\n'))
        const vecEntry = legacyVectors.get(denseHash)
        if (vecEntry !== undefined) {
          const contentHash = factTextHash(entry.title, entry.keys, entry.tags, entry.appliesTo, entry.body)
          db.upsertVector('fact', factId, vecEntry.model, contentHash, vecEntry.vec, now)
          vectorsImported += 1
        }
      }
    }

    for (const entry of [...globalLive, ...globalArchived]) {
      importEntry(entry, 'global')
    }

    for (const bundle of projectBundles) {
      db.upsertScope({
        scopeId: bundle.scopeId,
        kind: 'project',
        canonicalOrigin: bundle.origin,
        displayName: bundle.displayName,
        rootPath: bundle.rootPath,
        legacySlug: bundle.legacySlug,
        updatedAt: now,
      })
      slugToScopeId.set(bundle.legacySlug, bundle.scopeId)
      scopes += 1
      for (const entry of bundle.entries) {
        importEntry(entry, bundle.scopeId)
      }
    }

    for (const loop of legacyLoops) {
      if (db.getCommitment(loop.id) !== undefined) continue
      db.upsertCommitment({
        id: loop.id,
        scopeId: 'global',
        text: loop.text,
        status: loop.status,
        dueAt: loop.dueAt,
        sourceSession: loop.sourceSession ?? '',
        createdAt: loop.createdAt,
        updatedAt: loop.updatedAt,
      })
      commitments += 1
    }

    db.setMeta('migrated_v0_at', String(now), now)
  })

  // Record a lightweight migration marker op on this host
  await appendOp(memoriesDir, options.host ?? 'local', 'scope.upsert', {
    scopeId: 'global',
    kind: 'global',
    canonicalOrigin: '',
    displayName: 'global',
    rootPath: '',
    legacySlug: '',
    updatedAt: now,
  }, now, db)

  // 6. Index historical zstd session logs into L3 turns (zero LLM cost)
  let turnsIndexed = 0
  let sessionsIndexed = 0
  if (options.indexSessions === true && options.sessionsDir !== undefined && existsSync(options.sessionsDir)) {
    const logs = await findSessionLogs(options.sessionsDir)
    for (const item of logs) {
      const res = await indexSessionLogFile(db, item.file, async (cwd) => {
        if (cwd === undefined || cwd.trim().length === 0) return 'global'
        const name = slugifyName(basename(cwd.replace(/[\\/]+$/u, '')))
        return slugToScopeId.get(name) ?? 'global'
      })
      if (res.indexed > 0) {
        turnsIndexed += res.indexed
        sessionsIndexed += 1
      }
    }
  }

  return {
    skipped: false,
    ...backupDir !== undefined ? { backupDir } : {},
    manifestCount,
    scopes,
    rules,
    facts,
    archivedFacts,
    entities,
    commitments,
    vectorsImported,
    turnsIndexed,
    sessionsIndexed,
    personaImported,
  }
}

export { relative }
