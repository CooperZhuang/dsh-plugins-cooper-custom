/**
 * Local vector embeddings stored inside SQLite `vectors` (Float32 BLOB).
 *
 * Uses optional local Ollama (`qwen3-embedding:0.6b` by default) with silent
 * lexical fallback when unreachable, plus fast in-memory normalized cosine
 * search over cached SQLite BLOBs.
 *
 * @module dsh-cross-memory/core/embeddings
 */
import { spawn } from 'node:child_process'
import { factTextHash } from './db.js'
import type { FactRow, MemoryDb } from './db.js'

export const DEFAULT_DENSE_URL = 'http://127.0.0.1:11434'
export const DEFAULT_DENSE_MODEL = 'qwen3-embedding:0.6b'
export const DEFAULT_DENSE_FALLBACK_MIN_SCORE = 0.58
export const DENSE_COOLDOWN_MS = 90_000

const denseCooldownUntil = new Map<string, number>()

/** Clear Ollama circuit-breaker cooldown (used by tests or after restarting Ollama). */
export function resetDenseCooldown(): void {
  denseCooldownUntil.clear()
}

export interface DenseOptions {
  readonly enabled: boolean
  readonly url: string
  readonly model: string
  readonly timeoutMs?: number
  readonly retries?: number
  readonly cooldownBucket?: 'query' | 'warm'
}

export interface VectorSearchHit {
  readonly targetId: string
  readonly similarity: number
}

/** Unit-normalize a vector so cosine similarity becomes a plain dot product. */
export function normalizeVector(vec: Float32Array): Float32Array {
  let normSq = 0
  for (let index = 0; index < vec.length; index += 1) {
    const v = vec[index] ?? 0
    normSq += v * v
  }
  const norm = Math.sqrt(normSq) || 1
  const out = new Float32Array(vec.length)
  for (let index = 0; index < vec.length; index += 1) {
    out[index] = (vec[index] ?? 0) / norm
  }
  return out
}

/** Cosine similarity between two equal-length vectors. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let index = 0; index < len; index += 1) {
    const va = a[index] ?? 0
    const vb = b[index] ?? 0
    dot += va * vb
    na += va * va
    nb += vb * vb
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom > 0 ? dot / denom : 0
}

/** Whether a URL points at the local loopback interface. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url)
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}

export type ProbeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'unreachable' | 'model-missing' | 'error'; readonly message: string }

function combineSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([timeout, signal])
}

/** Probe the configured embedding endpoint without mutating anything. */
export async function probeDense(
  options: Pick<DenseOptions, 'url' | 'model' | 'timeoutMs'>,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const endpoint = `${options.url.replace(/\/+$/u, '')}/api/embed`
  try {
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
    const payload = (await response.json()) as { embeddings?: unknown }
    if (!Array.isArray(payload.embeddings) || payload.embeddings.length !== 1) {
      return { ok: false, reason: 'error', message: 'unexpected embedding payload shape' }
    }
    return { ok: true }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    const message = error instanceof Error ? error.message : String(error)
    const code = typeof error === 'object' && error !== null ? String((error as { code?: unknown }).code ?? '') : ''
    return {
      ok: false,
      reason: code === 'ECONNREFUSED' || /ECONNREFUSED|ENOTFOUND|fetch failed/iu.test(message) ? 'unreachable' : 'error',
      message,
    }
  }
}

const DEFAULT_OLLAMA_CANDIDATES: readonly string[] = process.platform === 'darwin'
  ? ['ollama', '/usr/local/bin/ollama', '/opt/homebrew/bin/ollama', '/Applications/Ollama.app/Contents/Resources/ollama']
  : ['ollama']

/** Attempt to start local `ollama serve` if URL is loopback. */
export async function startLocalOllama(
  url: string,
  signal?: AbortSignal,
  maxWaitMs = 10_000,
): Promise<{ readonly started: boolean; readonly reason?: string }> {
  if (!isLoopbackUrl(url)) return { started: false, reason: 'non-loopback url' }
  if (signal?.aborted) return { started: false, reason: 'aborted' }
  let spawned = false
  for (const bin of DEFAULT_OLLAMA_CANDIDATES) {
    try {
      const ok = await new Promise<boolean>((resolve) => {
        const child = spawn(bin, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true })
        child.once('spawn', () => { child.unref?.(); resolve(true) })
        child.once('error', () => resolve(false))
      })
      if (ok) {
        spawned = true
        break
      }
    } catch {
      // try next candidate
    }
  }
  if (!spawned) return { started: false, reason: 'ollama binary not found' }
  const versionUrl = `${url.replace(/\/+$/u, '')}/api/version`
  const deadline = Date.now() + maxWaitMs
  while (!signal?.aborted && Date.now() < deadline) {
    try {
      const res = await fetch(versionUrl, { signal: combineSignal(1_000, signal) })
      if (res.ok) return { started: true }
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  return { started: false, reason: 'timed out waiting for ollama' }
}

/** Call Ollama `/api/embed` and return unit-normalized Float32Arrays. Returns `[]` on error (with circuit-breaker cooldown). */
export async function embedTexts(
  texts: readonly string[],
  options: Pick<DenseOptions, 'url' | 'model' | 'timeoutMs' | 'retries'> & { readonly cooldownBucket?: 'query' | 'warm' },
  signal?: AbortSignal,
): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  const baseUrl = options.url.replace(/\/+$/u, '')
  const key = `${options.cooldownBucket ?? 'query'}|${baseUrl}|${options.model}`
  if (Date.now() < (denseCooldownUntil.get(key) ?? 0)) return []

  const endpoint = `${baseUrl}/api/embed`
  const maxAttempts = Math.max(1, (options.retries ?? 1) + 1)
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) return []
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: options.model, input: texts }),
        signal: combineSignal(options.timeoutMs ?? 2_000, signal),
      })
      if (!response.ok) {
        denseCooldownUntil.set(key, Date.now() + DENSE_COOLDOWN_MS)
        return []
      }
      const payload = (await response.json()) as { embeddings?: unknown }
      if (!Array.isArray(payload.embeddings) || payload.embeddings.length !== texts.length) {
        denseCooldownUntil.set(key, Date.now() + DENSE_COOLDOWN_MS)
        return []
      }
      const vecs: Float32Array[] = []
      for (const row of payload.embeddings) {
        if (!Array.isArray(row) || row.length === 0 || !row.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          denseCooldownUntil.set(key, Date.now() + DENSE_COOLDOWN_MS)
          return []
        }
        vecs.push(normalizeVector(Float32Array.from(row)))
      }
      denseCooldownUntil.delete(key)
      return vecs
    } catch {
      if (attempt + 1 < maxAttempts) await new Promise((r) => setTimeout(r, 150))
    }
  }
  if (!signal?.aborted) denseCooldownUntil.set(key, Date.now() + DENSE_COOLDOWN_MS)
  return []
}

/** Document text used for embedding a fact (matches legacy `src/dense.ts` schema). */
export function factEmbedText(fact: Pick<FactRow, 'title' | 'keys' | 'tags' | 'appliesTo' | 'body'>): string {
  return [fact.title, ...fact.keys, ...fact.tags, fact.appliesTo, fact.body.slice(0, 2000)]
    .filter((part) => part.length > 0)
    .join('\n')
}

/** Per-DB in-memory vector cache invalidated cleanly by `db.cacheVersion()`. */
interface CachedVectorIndex {
  readonly version: string
  readonly model: string
  readonly rows: readonly { readonly targetId: string; readonly vec: Float32Array }[]
}

const vectorCache = new WeakMap<MemoryDb, CachedVectorIndex>()

/** Scan cached vectors in `memory.db` and return top-K matches by dot product (unit-normalized). */
export function vectorSearch(
  db: MemoryDb,
  targetType: 'fact' | 'rule' | 'turn',
  queryVec: Float32Array,
  model: string,
  allowedIds?: ReadonlySet<string>,
  limit = 40,
): VectorSearchHit[] {
  const normalizedQuery = normalizeVector(queryVec)
  let rows: readonly { readonly targetId: string; readonly vec: Float32Array }[]
  if (targetType === 'fact') {
    const version = db.cacheVersion()
    const cached = vectorCache.get(db)
    if (cached !== undefined && cached.version === version && cached.model === model) {
      rows = cached.rows
    } else {
      const loaded = db.listVectors('fact', model).map((r) => ({ targetId: r.targetId, vec: normalizeVector(r.vec) }))
      vectorCache.set(db, { version, model, rows: loaded })
      rows = loaded
    }
  } else {
    rows = db.listVectors(targetType, model).map((r) => ({ targetId: r.targetId, vec: normalizeVector(r.vec) }))
  }

  const hits: VectorSearchHit[] = []
  for (const row of rows) {
    if (allowedIds !== undefined && !allowedIds.has(row.targetId)) continue
    if (row.vec.length !== normalizedQuery.length) continue
    let similarity = 0
    for (let i = 0; i < normalizedQuery.length; i += 1) {
      similarity += normalizedQuery[i]! * row.vec[i]!
    }
    if (similarity > 0) hits.push({ targetId: row.targetId, similarity })
  }
  hits.sort((a, b) => b.similarity - a.similarity)
  return hits.slice(0, limit)
}

/** Incrementally embed missing or stale active facts into SQLite `vectors`. */
export async function warmFactVectors(
  db: MemoryDb,
  options: DenseOptions,
  batchSize = 24,
  signal?: AbortSignal,
): Promise<{ readonly embedded: number; readonly skipped: number }> {
  if (!options.enabled) return { embedded: 0, skipped: 0 }
  db.purgeDeadFactVectors(options.model)
  const existing = new Map(db.listVectors('fact', options.model).map((v) => [v.targetId, v.contentHash]))
  const facts = db.listFacts({ includeHistory: false, includeArchived: false, limit: 10_000 })
  const todo: { readonly fact: FactRow; readonly hash: string; readonly text: string }[] = []
  let skipped = 0
  for (const fact of facts) {
    const hash = factTextHash(fact.title, fact.keys, fact.tags, fact.appliesTo, fact.body)
    if (existing.get(fact.id) === hash) {
      skipped += 1
      continue
    }
    todo.push({ fact, hash, text: factEmbedText(fact) })
  }
  if (todo.length === 0) return { embedded: 0, skipped }

  let embedded = 0
  for (let offset = 0; offset < todo.length; offset += batchSize) {
    if (signal?.aborted) break
    const chunk = todo.slice(offset, offset + batchSize)
    const vecs = await embedTexts(
      chunk.map((item) => item.text),
      { ...options, cooldownBucket: 'warm', timeoutMs: Math.max(options.timeoutMs ?? 0, 15_000) },
      signal,
    )
    if (vecs.length !== chunk.length) break
    db.transaction(() => {
      for (let index = 0; index < chunk.length; index += 1) {
        const item = chunk[index]
        const vec = vecs[index]
        if (item !== undefined && vec !== undefined) {
          db.upsertVector('fact', item.fact.id, options.model, item.hash, vec)
          embedded += 1
        }
      }
    })
  }
  return { embedded, skipped }
}
