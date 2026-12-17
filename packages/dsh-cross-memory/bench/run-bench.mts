/**
 * Retrieval bench comparing v1.0 SQLite FTS5 (`v1_fts`), v1.0 3-way Hybrid RRF
 * (`v1_hybrid`), reference Okapi BM25 (`bm25`), and `qwen3-embedding:0.6b` (`dense`).
 *
 * Usage: node bench/run-bench.mts [--limit 10] [--queries queries-b.jsonl]
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MemoryDb, factTextHash } from '../lib/core/db.js'
import { retrieveFacts } from '../lib/core/retrieve.js'
import { GLOBAL_SCOPE } from '../lib/core/scope.js'
import { tokenize } from '../lib/core/tokenize.js'
import { embedAll, cosine } from './lib/embed.mjs'

const DATA = 'bench/data'
const readJson = async (name) => JSON.parse(await readFile(join(DATA, name), 'utf8'))
const readJsonl = async (name) =>
  (await readFile(join(DATA, name), 'utf8'))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line))

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}
const LIMIT = Number(arg('limit', 10))
const QUERY_FILES = arg('queries', 'queries-a.jsonl,queries-b.jsonl').split(',')

const corpus = await readJson('corpus.json')
const queries = (await Promise.all(QUERY_FILES.map((name) => readJsonl(name.trim())))).flat()
const byId = new Map(corpus.map((entry) => [entry.id, entry]))

/* Build v1.0 SQLite in-memory database + load cached vectors */
const v1Db = new MemoryDb(':memory:')
v1Db.upsertScope(GLOBAL_SCOPE)

const docText = (entry) =>
  [entry.title, ...(entry.keys ?? []), ...(entry.tags ?? []), entry.appliesTo ?? '', (entry.body ?? '').slice(0, 2000)]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n')

const queryTexts = queries.map((item) => item.query)
const [docVectors, queryVectors] = await Promise.all([
  embedAll(corpus.map(docText), join(DATA, 'emb-docs.json')),
  embedAll(queryTexts, join(DATA, 'emb-queries.json')),
])

v1Db.transaction(() => {
  for (let i = 0; i < corpus.length; i += 1) {
    const entry = corpus[i]
    const keys = entry.keys ?? []
    const tags = entry.tags ?? []
    const appliesTo = entry.appliesTo ?? ''
    const body = entry.body ?? ''
    let entityId
    const entitySeed = (entry.entities?.[0] ?? '').trim()
    if (entitySeed.length >= 2) {
      entityId = v1Db.ensureEntity({
        scopeId: 'global',
        name: entitySeed,
        aliases: (entry.entities ?? []).slice(1),
      }).id
    }
    v1Db.upsertFact({
      id: entry.id,
      legacyId: entry.id,
      scopeId: 'global',
      entityId,
      kind: entry.kind ?? 'fact',
      title: entry.title,
      body,
      keys,
      tags,
      appliesTo,
      createdAt: entry.createdAt ?? Date.now(),
      updatedAt: entry.updatedAt ?? Date.now(),
    })
    const rawVec = docVectors[i]
    const f32 = rawVec instanceof Float32Array ? rawVec : Array.isArray(rawVec) ? Float32Array.from(rawVec) : undefined
    if (f32 !== undefined && f32.length > 0) {
      const h = factTextHash(entry.title, keys, tags, appliesTo, body)
      v1Db.upsertVector('fact', entry.id, 'qwen3-embedding:0.6b', h, f32)
    }
  }
})

/* Reference Okapi BM25 arm */
const BM25_K1 = 1.2
const BM25_B = 0.75
const docs = corpus.map((entry) => {
  const text = [entry.title, entry.title, ...(entry.keys ?? []), ...(entry.keys ?? []), ...(entry.tags ?? []), entry.appliesTo ?? '', entry.body ?? ''].join('\n')
  const terms = tokenize(text)
  const tf = new Map()
  for (const term of terms) tf.set(term, (tf.get(term) ?? 0) + 1)
  return { id: entry.id, tf, length: terms.length }
})
const df = new Map()
for (const doc of docs) for (const term of doc.tf.keys()) df.set(term, (df.get(term) ?? 0) + 1)
const avgLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length
const N = docs.length

function armBm25(query) {
  const terms = [...new Set(tokenize(query))]
  return docs
    .map((doc) => {
      let score = 0
      for (const term of terms) {
        const frequency = doc.tf.get(term)
        if (frequency === undefined) continue
        const idf = Math.log(1 + (N - df.get(term) + 0.5) / (df.get(term) + 0.5))
        score += idf * ((frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * (1 - BM25_B + (BM25_B * doc.length) / avgLength)))
      }
      return { id: doc.id, score }
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, LIMIT)
    .map((item) => item.id)
}

function armDense(index) {
  const queryVector = queryVectors[index]
  return corpus
    .map((entry, docIndex) => ({ id: entry.id, score: cosine(queryVector, docVectors[docIndex]) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, LIMIT)
    .map((item) => item.id)
}

async function armV1Fts(query) {
  const hits = await retrieveFacts(v1Db, query, { scopeIds: ['global'], limit: LIMIT })
  return hits.map((h) => h.fact.id)
}

async function armV1Hybrid(index) {
  const queryVector = queryVectors[index]
  const precomputed = queryVector === undefined
    ? undefined
    : queryVector instanceof Float32Array
      ? queryVector
      : Float32Array.from(queryVector)
  const hits = await retrieveFacts(v1Db, queries[index].query, {
    scopeIds: ['global'],
    limit: LIMIT,
    dense: { enabled: true, url: 'http://127.0.0.1:1', model: 'qwen3-embedding:0.6b' },
    precomputedQueryVec: precomputed,
  })
  return hits.map((h) => h.fact.id)
}

function metrics(rankings) {
  const result = { 'R@1': 0, 'R@3': 0, 'R@5': 0, 'R@10': 0, 'MRR@10': 0, misses: 0, bytes: 0 }
  for (let index = 0; index < queries.length; index += 1) {
    const expected = queries[index].id
    const list = rankings[index]
    const rank = list.indexOf(expected)
    if (rank === 0) result['R@1'] += 1
    if (rank >= 0 && rank < 3) result['R@3'] += 1
    if (rank >= 0 && rank < 5) result['R@5'] += 1
    if (rank >= 0 && rank < LIMIT) result['R@10'] += 1
    if (rank >= 0 && rank < 10) result['MRR@10'] += 1 / (rank + 1)
    if (rank < 0 || rank >= LIMIT) result.misses += 1
    const injected = list.slice(0, 4).map((id) => byId.get(id)).filter(Boolean)
    result.bytes += injected.reduce((sum, entry) => sum + Buffer.byteLength(`${entry.title}\n${entry.body ?? ''}`), 0)
  }
  const total = queries.length
  for (const key of ['R@1', 'R@3', 'R@5', 'R@10', 'MRR@10']) result[key] = (result[key] / total) * 100
  result.bytes = Math.round(result.bytes / total)
  return result
}

const rankings = {}
const latency = {}

for (const [name, fn] of [
  ['bm25', async (i) => armBm25(queries[i].query)],
  ['dense', async (i) => armDense(i)],
  ['v1_fts', async (i) => armV1Fts(queries[i].query)],
  ['v1_hybrid', async (i) => armV1Hybrid(i)],
]) {
  const started = process.hrtime.bigint()
  const out = []
  for (let i = 0; i < queries.length; i += 1) out.push(await fn(i))
  rankings[name] = out
  latency[name] = Number(process.hrtime.bigint() - started) / 1e6 / queries.length
}

const rows = Object.keys(rankings).map((name) => ({ arm: name, ...metrics(rankings[name]), ms: latency[name] }))
rows.sort((a, b) => b['MRR@10'] - a['MRR@10'])

const pad = (value, width) => String(value).padStart(width)
console.log(`\nqueries ${queries.length} · corpus ${corpus.length} · limit ${LIMIT}\n`)
console.log('arm              R@1    R@3    R@5   R@10  MRR@10   miss  bytes  ms/q')
for (const row of rows) {
  console.log(
    `${row.arm.padEnd(15)}${pad(row['R@1'].toFixed(1), 7)}${pad(row['R@3'].toFixed(1), 7)}${pad(row['R@5'].toFixed(1), 7)}${pad(row['R@10'].toFixed(1), 7)}${pad(row['MRR@10'].toFixed(1), 7)}${pad(row.misses, 7)}${pad(row.bytes, 7)}${pad(row.ms.toFixed(2), 7)}`
  )
}

await writeFile(join(DATA, 'results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), queryCount: queries.length, rows }, null, 2))
v1Db.close()
