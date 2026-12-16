/**
 * Optional dense channel: embeddings for the turns the lexical ranker cannot
 * reach.
 *
 * Why it exists as an option rather than the default. On the clean query batch
 * the RRF hybrid of BM25 and `qwen3-embedding:0.6b` measured: R@1 74.7 against
 * BM25's 76.0, R@5 96.0 against 92.0, and — the point — **1 miss out of 150
 * against BM25's 5**. The gain is almost entirely in the entries that share no
 * word with the query at all, which is exactly the failure mode of a short,
 * context-dependent turn (「附件」 against a memory filed as 「邮件写作风格」).
 *
 * It costs a local embedding service and a first-pass embedding of the store,
 * so it is off unless configured, and every failure here degrades to the lexical
 * result instead of failing the recall.
 *
 * @module dsh-cross-memory/dense
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MemoryEntry } from './types.js'

/** Where the embedding service is reached; the harness never calls outside the machine by default. */
export const DEFAULT_DENSE_URL = 'http://127.0.0.1:11434'

/** The model the bench measured. Any embedding model works; the cache is keyed by name. */
export const DEFAULT_DENSE_MODEL = 'qwen3-embedding:0.6b'

/** Minimum cosine similarity required when dense recall rescues a zero-overlap turn. */
export const DEFAULT_DENSE_FALLBACK_MIN_SCORE = 0.58

/** Settings for one dense pass. */
export interface DenseOptions {
  /** Base URL of the embedding service, e.g. `http://127.0.0.1:11434`. */
  readonly url: string
  /** Model name. */
  readonly model: string
  /** Directory holding the JSON vector cache. */
  readonly cacheDir: string
  /** Optional HTTP request timeout in milliseconds (default 5000). */
  readonly timeoutMs?: number
}

/** The searchable text of one entry, the same fields the lexical index reads. */
function documentText(entry: MemoryEntry): string {
  return [entry.title, ...(entry.keys ?? []), ...(entry.tags ?? []), entry.appliesTo ?? '', (entry.body ?? '').slice(0, 2000)]
    .filter((part) => part.length > 0)
    .join('\n')
}

/** A vector cache keyed by text hash, shared by every caller in one process. */
interface CacheFile {
  readonly model: string
  readonly vectors: Record<string, string>
}

const hashOf = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 16)

/** Decode one base64 float32 blob (alignment-safe copy). */
function decode(blob: string): Float32Array {
  const buffer = Buffer.from(blob, 'base64')
  const aligned = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
  return new Float32Array(aligned)
}

/** Unit-normalize a vector, so cosine is a dot product. */
function normalize(vector: Float32Array): Float32Array {
  let norm = 0
  for (const value of vector) norm += value * value
  norm = Math.sqrt(norm) || 1
  const out = new Float32Array(vector.length)
  for (let index = 0; index < vector.length; index += 1) out[index] = vector[index]! / norm
  return out
}

function isConnRefused(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { code?: unknown; cause?: { code?: unknown } }
  return record.code === 'ECONNREFUSED' || record.cause?.code === 'ECONNREFUSED'
}

const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'])

function isUnreachable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { code?: unknown; cause?: { code?: unknown } }
  return (typeof record.code === 'string' && UNREACHABLE_CODES.has(record.code))
    || (typeof record.cause?.code === 'string' && UNREACHABLE_CODES.has(record.cause.code))
}

function combineSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([timeout, signal])
}

/** Whether a URL targets the local loopback interface. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url)
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}

/** Result of checking whether the local embedding service and model are ready. */
export type ProbeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'unreachable' | 'model-missing' | 'error'; readonly message: string }

/**
 * Probe the embedding endpoint with one tiny request without reading the
 * on-disk vector cache or retrying on connection failure.
 */
export async function probeDense(
  options: Pick<DenseOptions, 'url' | 'model' | 'timeoutMs'>,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const endpoint = `${options.url.replace(/\/+$/u, '')}/api/embed`
  try {
    signal?.throwIfAborted()
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: options.model, input: ['warm-up'] }),
      signal: combineSignal(options.timeoutMs ?? 5_000, signal),
    })
    if (!response.ok) {
      const text = (await response.text()).trim()
      const message = `${response.status}: ${text}`
      if (response.status === 404 || /not found/iu.test(text)) {
        return { ok: false, reason: 'model-missing', message }
      }
      return { ok: false, reason: 'error', message }
    }
    const payload: unknown = await response.json()
    const vectors = (payload as { embeddings?: unknown }).embeddings
    if (!Array.isArray(vectors) || vectors.length !== 1) {
      return {
        ok: false,
        reason: 'error',
        message: `embedding service returned ${Array.isArray(vectors) ? vectors.length : 'no'} vectors for probe`,
      }
    }
    return { ok: true }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: isUnreachable(error) ? 'unreachable' : 'error', message }
  }
}

/** Result of attempting to auto-start a local Ollama process. */
export interface StartOllamaResult {
  readonly started: boolean
  readonly reason?: string
}

const DEFAULT_OLLAMA_CANDIDATES: readonly string[] = process.platform === 'darwin'
  ? ['ollama', '/usr/local/bin/ollama', '/opt/homebrew/bin/ollama', '/Applications/Ollama.app/Contents/Resources/ollama']
  : ['ollama']

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function trySpawnCandidate(bin: string, spawnFn: typeof spawn): Promise<'spawned' | 'missing' | Error> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (outcome: 'spawned' | 'missing' | Error): void => {
      if (settled) return
      settled = true
      resolve(outcome)
    }
    try {
      const child = spawnFn(bin, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true })
      child.once('spawn', () => {
        child.unref?.()
        finish('spawned')
      })
      child.once('error', (error: NodeJS.ErrnoException) => {
        finish(error.code === 'ENOENT' ? 'missing' : error)
      })
    } catch (error) {
      const errno = error as NodeJS.ErrnoException
      finish(errno.code === 'ENOENT' ? 'missing' : (error instanceof Error ? error : new Error(String(error))))
    }
  })
}

/**
 * Start `ollama serve` in the background when `url` is loopback, then poll
 * `/api/version` until it listens or times out.
 */
export async function startLocalOllama(
  url: string,
  signal?: AbortSignal,
  options?: {
    readonly spawnFn?: typeof spawn
    readonly pollIntervalMs?: number
    readonly maxWaitMs?: number
    readonly candidates?: readonly string[]
  },
): Promise<StartOllamaResult> {
  if (!isLoopbackUrl(url)) return { started: false, reason: 'non-loopback url' }
  if (signal?.aborted) return { started: false, reason: 'aborted' }

  const spawnFn = options?.spawnFn ?? spawn
  const candidates = options?.candidates ?? DEFAULT_OLLAMA_CANDIDATES
  let spawned = false
  let lastError: Error | undefined
  for (const bin of candidates) {
    if (signal?.aborted) return { started: false, reason: 'aborted' }
    const outcome = await trySpawnCandidate(bin, spawnFn)
    if (outcome === 'spawned') {
      spawned = true
      break
    }
    if (outcome !== 'missing') lastError = outcome
  }
  if (!spawned) {
    return {
      started: false,
      reason: lastError === undefined ? 'ollama binary not found' : lastError.message,
    }
  }

  const versionUrl = `${url.replace(/\/+$/u, '')}/api/version`
  const pollIntervalMs = options?.pollIntervalMs ?? 500
  const maxWaitMs = options?.maxWaitMs ?? 10_000
  const deadline = Date.now() + maxWaitMs
  while (!signal?.aborted) {
    try {
      const response = await fetch(versionUrl, { signal: combineSignal(1_000, signal) })
      if (response.ok) return { started: true }
    } catch {
      // keep polling until deadline or abort
    }
    if (signal?.aborted) return { started: false, reason: 'aborted' }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const keptWaiting = await sleepWithAbort(Math.min(pollIntervalMs, remaining), signal)
    if (!keptWaiting) return { started: false, reason: 'aborted' }
  }
  return { started: false, reason: signal?.aborted ? 'aborted' : 'timed out waiting for ollama to listen' }
}

/** One embedding call, retried twice: ollama drops the first request after idle. */
async function callService(
  url: string,
  model: string,
  texts: readonly string[],
  timeoutMs = 5_000,
  signal?: AbortSignal,
): Promise<Float32Array[]> {
  const endpoint = `${url.replace(/\/+$/u, '')}/api/embed`
  for (let attempt = 0; attempt < 3; attempt += 1) {
    signal?.throwIfAborted()
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, input: texts }),
        signal: combineSignal(timeoutMs, signal),
      })
      if (!response.ok) throw new Error(`embedding service ${response.status}: ${await response.text()}`)
      const payload: unknown = await response.json()
      const vectors = (payload as { embeddings?: number[][] }).embeddings
      if (!Array.isArray(vectors) || vectors.length !== texts.length) {
        throw new Error(`embedding service returned ${Array.isArray(vectors) ? vectors.length : 'no'} vectors for ${texts.length} texts`)
      }
      return vectors.map((vector) => normalize(Float32Array.from(vector)))
    } catch (error) {
      if (attempt === 2 || signal?.aborted || isConnRefused(error)) throw error
      const keptWaiting = await sleepWithAbort(600, signal)
      if (!keptWaiting) throw signal?.reason ?? error
    }
  }
  throw new Error('unreachable')
}

/** In-memory decoded cache keyed by `<dbPath>\0<model>` so recalls avoid disk I/O and duplicate base64 strings. */
interface ResidentCache {
  readonly model: string
  dbSig: string
  readonly decoded: Map<string, Float32Array>
}

const residentCaches = new Map<string, ResidentCache>()

/** Clear the process-wide resident dense vector cache (intended for tests). */
export function clearDenseMemoryCache(): void {
  residentCaches.clear()
}

function dbPathFor(cacheDir: string): string {
  return join(cacheDir, 'dense.db')
}

function legacyCachePathFor(options: Pick<DenseOptions, 'cacheDir' | 'model'>): string {
  return `${options.cacheDir}/dense-${options.model.replace(/[^a-z0-9._-]/giu, '_')}.json`
}

function cacheKeyFor(dbPath: string, model: string): string {
  return `${dbPath}\u0000${model}`
}

async function statSig(path: string): Promise<string> {
  try {
    const st = await stat(path)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return '0:0'
  }
}

async function dbSignature(dbPath: string): Promise<string> {
  const [main, wal] = await Promise.all([statSig(dbPath), statSig(`${dbPath}-wal`)])
  return main === '0:0' && wal === '0:0' ? '' : `${main}|${wal}`
}

function openVectorDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA wal_autocheckpoint = 64;
    CREATE TABLE IF NOT EXISTS vectors (
      model TEXT NOT NULL,
      hash TEXT NOT NULL,
      vec BLOB NOT NULL,
      PRIMARY KEY (model, hash)
    );
  `)
  return db
}

function vectorToBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
}

function blobToVector(blob: Uint8Array): Float32Array {
  const copy = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
  return new Float32Array(copy)
}

async function tryReadLegacyJson(path: string, model: string): Promise<Map<string, Float32Array> | undefined> {
  try {
    const candidate = JSON.parse(await readFile(path, 'utf8')) as CacheFile
    if (candidate.model !== model || typeof candidate.vectors !== 'object' || candidate.vectors === null) {
      return undefined
    }
    const entries = new Map<string, Float32Array>()
    for (const [key, blob] of Object.entries(candidate.vectors)) {
      if (typeof blob !== 'string' || blob.length === 0) continue
      const vector = decode(blob)
      if (vector.length > 0) entries.set(key, vector)
    }
    return entries
  } catch {
    return undefined
  }
}

async function loadResidentCache(options: Pick<DenseOptions, 'cacheDir' | 'model'>): Promise<ResidentCache> {
  const dbPath = dbPathFor(options.cacheDir)
  const key = cacheKeyFor(dbPath, options.model)
  const existingSig = await dbSignature(dbPath)
  const cached = residentCaches.get(key)
  if (cached !== undefined && existingSig.length > 0 && cached.dbSig === existingSig) {
    return cached
  }

  const legacyPath = legacyCachePathFor(options)
  let hasLegacy = false
  if (existingSig.length === 0) {
    try {
      await stat(legacyPath)
      hasLegacy = true
    } catch {
      hasLegacy = false
    }
    if (!hasLegacy) {
      residentCaches.delete(key)
      return { model: options.model, dbSig: '', decoded: new Map() }
    }
  }

  await mkdir(options.cacheDir, { recursive: true })
  const db = openVectorDb(dbPath)
  const decoded = new Map<string, Float32Array>()
  let migratedLegacy = false
  try {
    const countRow = db.prepare('SELECT count(*) AS cnt FROM vectors WHERE model = ?').get(options.model) as { cnt: number } | undefined
    if ((countRow?.cnt ?? 0) === 0) {
      const legacy = await tryReadLegacyJson(legacyPath, options.model)
      if (legacy !== undefined && legacy.size > 0) {
        const insert = db.prepare('INSERT OR REPLACE INTO vectors (model, hash, vec) VALUES (?, ?, ?)')
        db.exec('BEGIN')
        try {
          for (const [hash, vector] of legacy) {
            insert.run(options.model, hash, vectorToBlob(vector))
            decoded.set(hash, vector)
          }
          db.exec('COMMIT')
          migratedLegacy = true
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      }
    } else {
      migratedLegacy = true
    }
    if (decoded.size === 0) {
      const rows = db.prepare('SELECT hash, vec FROM vectors WHERE model = ?').all(options.model) as { hash: string; vec: Uint8Array }[]
      for (const row of rows) {
        if (typeof row.hash !== 'string' || !(row.vec instanceof Uint8Array) || row.vec.byteLength === 0) continue
        decoded.set(row.hash, blobToVector(row.vec))
      }
    }
  } finally {
    db.close()
  }
  if (migratedLegacy && decoded.size > 0) {
    await rm(legacyPath, { force: true }).catch(() => undefined)
  }

  const dbSig = await dbSignature(dbPath)
  const resident: ResidentCache = { model: options.model, dbSig, decoded }
  residentCaches.set(key, resident)
  return resident
}

async function persistVectors(cacheDir: string, model: string, rows: readonly { key: string; vector: Float32Array }[]): Promise<string> {
  await mkdir(cacheDir, { recursive: true })
  const dbPath = dbPathFor(cacheDir)
  const db = openVectorDb(dbPath)
  try {
    const insert = db.prepare('INSERT OR REPLACE INTO vectors (model, hash, vec) VALUES (?, ?, ?)')
    db.exec('BEGIN')
    try {
      for (const row of rows) insert.run(model, row.key, vectorToBlob(row.vector))
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {
    db.close()
  }
  return await dbSignature(dbPath)
}

async function embedInternal(
  texts: readonly string[],
  options: DenseOptions,
  persistCount: number,
  signal?: AbortSignal,
): Promise<{ readonly vectors: Float32Array[]; readonly newlyEmbedded: number }> {
  const resident = await loadResidentCache(options)
  const missing: { key: string; text: string; persist: boolean }[] = []
  const ephemeral = new Map<string, Float32Array>()
  const persistedNew: { key: string; vector: Float32Array }[] = []
  const seen = new Set<string>()
  for (let index = 0; index < texts.length; index += 1) {
    const text = texts[index]!
    const key = hashOf(text)
    if (resident.decoded.has(key) || seen.has(key)) continue
    seen.add(key)
    missing.push({ key, text, persist: index < persistCount })
  }
  const BATCH = 16
  for (let start = 0; start < missing.length; start += BATCH) {
    signal?.throwIfAborted()
    const batch = missing.slice(start, start + BATCH)
    const batchVectors = await callService(options.url, options.model, batch.map((item) => item.text), options.timeoutMs, signal)
    for (let index = 0; index < batch.length; index += 1) {
      const vector = batchVectors[index]!
      const item = batch[index]!
      if (item.persist) {
        resident.decoded.set(item.key, vector)
        persistedNew.push({ key: item.key, vector })
      } else {
        ephemeral.set(item.key, vector)
      }
    }
  }
  if (persistedNew.length > 0) {
    resident.dbSig = await persistVectors(options.cacheDir, options.model, persistedNew)
    residentCaches.set(cacheKeyFor(dbPathFor(options.cacheDir), options.model), resident)
  }
  const vectors = texts.map((text) => {
    const key = hashOf(text)
    return resident.decoded.get(key) ?? ephemeral.get(key) ?? new Float32Array(0)
  })
  return { vectors, newlyEmbedded: persistedNew.length }
}

/**
 * Embed texts, reusing the on-disk and in-memory caches.
 *
 * Failures propagate: the caller decides whether to fall back. The cache is
 * written atomically only after every batch succeeded, so a partial run never
 * poisons it. Ephemeral texts (like one-off queries) can pass `persistCount`
 * to avoid bloating the on-disk cache with unshared query vectors.
 *
 * @param texts - texts to embed, in order.
 * @param options - service location, model, and cache directory.
 * @param persistCount - how many leading items belong in the persistent cache (defaults to all).
 * @param signal - optional abort signal.
 * @returns one unit vector per text.
 */
export async function embed(
  texts: readonly string[],
  options: DenseOptions,
  persistCount = texts.length,
  signal?: AbortSignal,
): Promise<Float32Array[]> {
  const { vectors } = await embedInternal(texts, options, persistCount, signal)
  return vectors
}

/**
 * Warm the on-disk vector cache for a batch of entries without decoding vectors
 * unnecessarily or suppressing failures.
 */
export async function warmEmbeddings(
  entries: readonly MemoryEntry[],
  options: DenseOptions,
  signal?: AbortSignal,
): Promise<{ readonly total: number; readonly newlyEmbedded: number }> {
  if (entries.length === 0) return { total: 0, newlyEmbedded: 0 }
  const { newlyEmbedded } = await embedInternal(entries.map(documentText), options, entries.length, signal)
  return { total: entries.length, newlyEmbedded }
}

/**
 * Semantic fallback recall over already-cached entry vectors when lexical
 * matching admits nothing. Only embeds the single query; never blocks an
 * interactive turn by embedding uncached entries.
 */
export async function denseTopK(
  entries: readonly MemoryEntry[],
  query: string,
  options: DenseOptions & { readonly minScore?: number; readonly limit?: number },
  signal?: AbortSignal,
): Promise<readonly { readonly entry: MemoryEntry; readonly similarity: number }[]> {
  if (entries.length === 0 || query.trim().length === 0) return []
  const minScore = options.minScore ?? DEFAULT_DENSE_FALLBACK_MIN_SCORE
  const limit = options.limit ?? 2
  if (limit <= 0) return []
  try {
    const resident = await loadResidentCache(options)
    if (resident.decoded.size === 0) return []
    const candidates: { entry: MemoryEntry; vector: Float32Array }[] = []
    for (const entry of entries) {
      const vector = resident.decoded.get(hashOf(documentText(entry)))
      if (vector !== undefined) candidates.push({ entry, vector })
    }
    if (candidates.length === 0) return []
    const [queryVector] = await callService(options.url, options.model, [query], options.timeoutMs, signal)
    if (queryVector === undefined || queryVector.length === 0) return []
    const scored: { entry: MemoryEntry; similarity: number }[] = []
    for (const candidate of candidates) {
      const similarity = cosine(candidate.vector, queryVector)
      if (similarity >= minScore) scored.push({ entry: candidate.entry, similarity })
    }
    scored.sort((left, right) => right.similarity - left.similarity)
    return scored.slice(0, limit)
  } catch {
    return []
  }
}

/**
 * Cosine similarity of two unit vectors (a dot product).
 * @param left - one vector.
 * @param right - the other.
 * @returns similarity in `[-1, 1]`.
 */
export function cosine(left: Float32Array, right: Float32Array): number {
  let sum = 0
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) sum += left[index]! * right[index]!
  return sum
}

/**
 * Score every entry against one query by embedding.
 *
 * @param entries - the entries to score.
 * @param query - the turn.
 * @param options - service location, model, and cache directory.
 * @returns id → cosine similarity; empty when the service is unavailable.
 */
export async function denseScores(entries: readonly MemoryEntry[], query: string, options: DenseOptions): Promise<Map<string, number>> {
  const scores = new Map<string, number>()
  if (entries.length === 0 || query.trim().length === 0) return scores
  try {
    const vectors = await embed([...entries.map(documentText), query], options, entries.length)
    const queryVector = vectors[vectors.length - 1]!
    if (queryVector.length === 0) return scores
    for (let index = 0; index < entries.length; index += 1) {
      scores.set(entries[index]!.id, cosine(vectors[index]!, queryVector))
    }
  } catch {
    // Dense is an optional channel: an unavailable service must never fail a recall.
    return new Map()
  }
  return scores
}

/**
 * Reciprocal rank fusion.
 *
 * The two channels disagree about scale, not about order, so their ranks are
 * fused instead of their scores: each list contributes `1 / (k + rank)`, and
 * the constant keeps a first place worth about twice a tenth.
 *
 * @param lists - ranked id lists, best first.
 * @param k - fusion constant; 60 is the usual value.
 * @returns id → fused score, descending.
 */
export function rrf(lists: readonly (readonly string[])[], k = 60): Map<string, number> {
  const fused = new Map<string, number>()
  for (const list of lists) {
    list.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (k + rank + 1)))
  }
  return new Map([...fused.entries()].sort((left, right) => right[1] - left[1]))
}
