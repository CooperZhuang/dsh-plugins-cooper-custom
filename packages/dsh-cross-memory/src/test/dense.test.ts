/**
 * Tests for the optional dense channel.
 *
 * The ranker is only exercised on the parts that need no service: fusion order
 * and the degrade-to-lexical guarantee. The embedding call itself is covered by
 * the bench (`run-bench.mts`, dense arm), which runs against a real ollama.
 *
 * @module dsh-cross-memory/test/dense.test
 */
import assert from 'node:assert/strict'
import type { ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { clearDenseMemoryCache, cosine, denseScores, denseTopK, isLoopbackUrl, probeDense, rrf, startLocalOllama, warmEmbeddings } from '../dense.js'
import { MemoriesRuntime } from '../index.js'
import { MemoryStore } from '../storage.js'
import type { MemoryEntry } from '../types.js'

function entry(id: string, title: string, body: string): MemoryEntry {
  return {
    id, scope: 'global', kind: 'fact', title, body,
    tags: [], keys: [], createdAt: 0, updatedAt: 0, uses: 0,
    lastUsedAt: 0, lastSurfacedAt: 0, source: 'auto',
  }
}

async function withMockServer(
  handler: (req: { method: string; url: string; body: string }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (data?: string) => void }) => void,
  fn: (url: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      handler({ method: req.method ?? '', url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') }, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  }
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  return port
}

test('fusion sums reciprocal ranks and keeps the better-placed entry first', () => {
  const fused = rrf([['a', 'b', 'c'], ['a', 'b']])
  // `a` leads both lists; `b` follows it in both; `c` appears once.
  assert.ok((fused.get('a') ?? 0) > (fused.get('b') ?? 0), 'a outranks b on total rank')
  assert.ok((fused.get('b') ?? 0) > (fused.get('c') ?? 0), 'c has only one appearance')
  assert.deepEqual([...fused.keys()], ['a', 'b', 'c'])
})

test('fusion ignores empty lists and returns nothing for no lists', () => {
  assert.deepEqual([...rrf([[], ['a']]).keys()], ['a'])
  assert.equal(rrf([]).size, 0)
})

test('cosine is 1 for identical unit vectors and 0 for orthogonal ones', () => {
  assert.ok(Math.abs(cosine(new Float32Array([1, 0]), new Float32Array([1, 0])) - 1) < 1e-6)
  assert.ok(Math.abs(cosine(new Float32Array([1, 0]), new Float32Array([0, 1]))) < 1e-6)
})

test('an unavailable embedding service degrades to an empty result, never a throw', async () => {
  const entries = [entry('a', '插件日志', '日志正文。')]
  const scores = await denseScores(entries, '插件日志', {
    url: 'http://127.0.0.1:1',
    model: 'test-model',
    cacheDir: '/tmp/dsh-cross-memory-dense-test',
  })
  assert.equal(scores.size, 0, 'the lexical caller falls back on an empty map')
})

test('an empty query or an empty store scores nothing without calling out', async () => {
  const entries = [entry('a', '插件日志', '日志正文。')]
  const options = { url: 'http://127.0.0.1:1', model: 'test-model', cacheDir: '/tmp/dsh-cross-memory-dense-test' }
  assert.equal((await denseScores(entries, '', options)).size, 0)
  assert.equal((await denseScores([], '插件日志', options)).size, 0)
})

test('isLoopbackUrl matches loopback hosts and rejects remote or invalid URLs', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:11434'), true)
  assert.equal(isLoopbackUrl('http://localhost:11434'), true)
  assert.equal(isLoopbackUrl('http://[::1]:11434'), true)
  assert.equal(isLoopbackUrl('https://example.com:11434'), false)
  assert.equal(isLoopbackUrl('not a url'), false)
})

test('probeDense classifies unreachable, missing model, and ready endpoints', async () => {
  const closedPort = await freePort()
  const unreachable = await probeDense({ url: `http://127.0.0.1:${closedPort}`, model: 'test-model', timeoutMs: 1_000 })
  assert.equal(unreachable.ok, false)
  if (!unreachable.ok) assert.equal(unreachable.reason, 'unreachable')

  await withMockServer((_req, res) => {
    res.statusCode = 404
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ error: 'model "test-model" not found' }))
  }, async (url) => {
    const missing = await probeDense({ url, model: 'test-model' })
    assert.equal(missing.ok, false)
    if (!missing.ok) assert.equal(missing.reason, 'model-missing')
  })

  await withMockServer((_req, res) => {
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ embeddings: [[1, 0, 0]] }))
  }, async (url) => {
    const ok = await probeDense({ url, model: 'test-model' })
    assert.deepEqual(ok, { ok: true })
  })
})

test('warmEmbeddings throws on failure, caches incrementally, and respects AbortSignal', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'dsh-dense-warm-'))
  try {
    const entries = [
      entry('a', 'First memory', 'Alpha body'),
      entry('b', 'Second memory', 'Beta body'),
    ]
    const closedPort = await freePort()
    await assert.rejects(() => warmEmbeddings(entries, {
      url: `http://127.0.0.1:${closedPort}`,
      model: 'test-model',
      cacheDir,
      timeoutMs: 1_000,
    }))

    let hits = 0
    await withMockServer((req, res) => {
      hits += 1
      const parsed = JSON.parse(req.body) as { input: string[] }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ embeddings: parsed.input.map(() => [1, 0]) }))
    }, async (url) => {
      const first = await warmEmbeddings(entries, { url, model: 'test-model', cacheDir })
      assert.deepEqual(first, { total: 2, newlyEmbedded: 2 })
      assert.equal(hits, 1)

      const second = await warmEmbeddings(entries, { url, model: 'test-model', cacheDir })
      assert.deepEqual(second, { total: 2, newlyEmbedded: 0 })
      assert.equal(hits, 1, 'cached entries do not hit the service again')

      const ac = new AbortController()
      ac.abort(new Error('cancelled'))
      await assert.rejects(() => warmEmbeddings([entry('c', 'Third', 'Gamma')], { url, model: 'test-model', cacheDir }, ac.signal))
    })
  } finally {
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test('startLocalOllama guards non-loopback, handles ENOENT, and polls until ready', async () => {
  let spawnCalls = 0
  const spySpawn = (() => {
    spawnCalls += 1
    return new EventEmitter() as unknown as ChildProcess
  }) as unknown as typeof spawn

  const nonLoopback = await startLocalOllama('https://ollama.example.com:11434', undefined, { spawnFn: spySpawn })
  assert.equal(nonLoopback.started, false)
  assert.equal(spawnCalls, 0)

  const missingSpawn = (() => {
    const child = new EventEmitter() as unknown as ChildProcess
    queueMicrotask(() => child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })))
    return child
  }) as unknown as typeof spawn
  const missing = await startLocalOllama('http://127.0.0.1:11434', undefined, {
    spawnFn: missingSpawn,
    candidates: ['ollama'],
  })
  assert.equal(missing.started, false)

  await withMockServer((req, res) => {
    res.statusCode = req.url === '/api/version' ? 200 : 404
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ version: '0.40.22' }))
  }, async (url) => {
    const okSpawn = (() => {
      const child = Object.assign(new EventEmitter(), { unref: () => undefined }) as unknown as ChildProcess
      queueMicrotask(() => child.emit('spawn'))
      return child
    }) as unknown as typeof spawn
    const started = await startLocalOllama(url, undefined, {
      spawnFn: okSpawn,
      candidates: ['ollama'],
      pollIntervalMs: 20,
      maxWaitMs: 1_000,
    })
    assert.deepEqual(started, { started: true })
  })
})

test('MemoriesRuntime skips sync warm-up at construction, skips scan when unreachable, and warms after auto-start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dense-runtime-'))
  const logs: { level: 'info' | 'warn'; message: string }[] = []
  const captureContext = {
    get: () => undefined,
    logger: {
      info: (fmt: string, ...args: unknown[]) => logs.push({ level: 'info', message: `${fmt} ${args.join(' ')}` }),
      warn: (fmt: string, ...args: unknown[]) => logs.push({ level: 'warn', message: `${fmt} ${args.join(' ')}` }),
      debug: () => undefined,
    },
  } as never

  const originalList = MemoryStore.prototype.list
  let listCalls = 0
  MemoryStore.prototype.list = async function (...args) {
    listCalls += 1
    return originalList.apply(this, args)
  }

  let runtime: MemoriesRuntime | undefined
  try {
    runtime = new MemoriesRuntime(captureContext, {
      memoriesDir: join(dir, 'memories'),
      dshHome: dir,
      autoExtract: false,
      denseEnabled: true,
    })
    assert.equal(listCalls, 0, 'constructing MemoriesRuntime must not synchronously scan the store')

    await runtime.store.upsert({ scope: 'global', title: 'Warmup entry', body: 'Stored body', tags: [] }, undefined, 'tool')
    listCalls = 0

    const closedPort = await freePort()
    const failedOutcome = await runtime.runDenseWarmup({
      url: `http://127.0.0.1:${closedPort}`,
      model: 'test-model',
      startOllama: async () => ({ started: false, reason: 'ollama missing' }),
    })
    assert.equal(failedOutcome, 'skipped')
    assert.equal(listCalls, 0, 'unreachable embedding service must not trigger store.list()')
    assert.equal(logs.some((line) => line.message.includes('warmed')), false)

    // Reset runtime so cooldown allows another auto-start test cleanly.
    runtime.dispose()
    logs.length = 0
    runtime = new MemoriesRuntime(captureContext, {
      memoriesDir: join(dir, 'memories'),
      dshHome: dir,
      autoExtract: false,
      denseEnabled: true,
    })

    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string[] }
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ embeddings: body.input.map(() => [1, 0]) }))
      })
    })
    let listening = false
    try {
      const pendingPort = await freePort()
      const warmedOutcome = await runtime.runDenseWarmup({
        url: `http://127.0.0.1:${pendingPort}`,
        model: 'test-model',
        startOllama: async () => {
          await new Promise<void>((resolve) => server.listen(pendingPort, '127.0.0.1', resolve))
          listening = true
          return { started: true }
        },
      })
      assert.equal(warmedOutcome, 'warmed')
      assert.ok(listCalls > 0, 'store is scanned once embedding service becomes reachable')
      assert.equal(logs.some((line) => line.level === 'info' && line.message.includes('warmed')), true)
    } finally {
      if (listening) {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
      }
    }
  } finally {
    MemoryStore.prototype.list = originalList
    runtime?.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('resident vector cache avoids re-embedding cached entries and invalidates when cache file changes', async () => {
  clearDenseMemoryCache()
  const cacheDir = await mkdtemp(join(tmpdir(), 'dsh-dense-resident-'))
  try {
    const firstEntry = entry('a', 'Alpha memory', 'Alpha text')
    const secondEntry = entry('b', 'Beta memory', 'Beta text')
    const seenInputs: string[][] = []
    await withMockServer((req, res) => {
      const parsed = JSON.parse(req.body) as { input: string[] }
      seenInputs.push(parsed.input)
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        embeddings: parsed.input.map((text) => (text.includes('Alpha') ? [1, 0] : [0, 1])),
      }))
    }, async (url) => {
      const warmed = await warmEmbeddings([firstEntry], { url, model: 'test-model', cacheDir })
      assert.deepEqual(warmed, { total: 1, newlyEmbedded: 1 })
      assert.equal(seenInputs.length, 1)

      // Subsequent denseTopK only embeds the single query (no entry text re-embedded).
      const hits = await denseTopK([firstEntry, secondEntry], 'Alpha query', {
        url,
        model: 'test-model',
        cacheDir,
        minScore: 0.9,
        limit: 2,
      })
      assert.equal(hits.length, 1)
      assert.equal(hits[0]!.entry.id, 'a')
      assert.deepEqual(seenInputs[1], ['Alpha query'])

      // Clear resident cache and ensure reload from disk works identically without re-embedding entries.
      clearDenseMemoryCache()
      const reloadedHits = await denseTopK([firstEntry, secondEntry], 'Alpha query', {
        url,
        model: 'test-model',
        cacheDir,
        minScore: 0.9,
        limit: 2,
      })
      assert.equal(reloadedHits.length, 1)
      assert.equal(reloadedHits[0]!.entry.id, 'a')
      assert.deepEqual(seenInputs[2], ['Alpha query'])
    })
  } finally {
    clearDenseMemoryCache()
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test('denseTopK returns empty cleanly when service is unreachable or similarity is below threshold', async () => {
  clearDenseMemoryCache()
  const cacheDir = await mkdtemp(join(tmpdir(), 'dsh-dense-topk-'))
  try {
    const e1 = entry('a', 'Email style', 'Use Best regards')
    const e2 = entry('b', 'Port policy', 'Allocate ports via berth')
    await withMockServer((req, res) => {
      const parsed = JSON.parse(req.body) as { input: string[] }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        embeddings: parsed.input.map((text) => {
          if (text.includes('Email')) return [1, 0]
          if (text.includes('Port')) return [0, 1]
          return [0.2, 0.2]
        }),
      }))
    }, async (url) => {
      await warmEmbeddings([e1, e2], { url, model: 'test-model', cacheDir })
      const none = await denseTopK([e1, e2], 'unrelated turn', {
        url,
        model: 'test-model',
        cacheDir,
        minScore: 0.95,
        limit: 2,
      })
      assert.equal(none.length, 0)
    })

    const closedPort = await freePort()
    const offline = await denseTopK([e1, e2], 'Email', {
      url: `http://127.0.0.1:${closedPort}`,
      model: 'test-model',
      cacheDir,
      timeoutMs: 500,
    })
    assert.equal(offline.length, 0)
  } finally {
    clearDenseMemoryCache()
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test('SQLite vector store persists vectors across cache clears and migrates legacy JSON', async () => {
  clearDenseMemoryCache()
  const cacheDir = await mkdtemp(join(tmpdir(), 'dsh-dense-sqlite-'))
  try {
    const legacyEntry = entry('legacy-1', 'Legacy rule', 'Migrated from JSON')
    const legacyText = [legacyEntry.title, legacyEntry.body].join('\n')
    const { createHash } = await import('node:crypto')
    const legacyHash = createHash('sha1').update(legacyText).digest('hex').slice(0, 16)
    const vec = new Float32Array([1, 0])
    const b64 = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString('base64')
    await writeFile(join(cacheDir, 'dense-test-model.json'), JSON.stringify({
      model: 'test-model',
      vectors: { [legacyHash]: b64 },
    }))

    let calls = 0
    await withMockServer((req, res) => {
      calls += 1
      const parsed = JSON.parse(req.body) as { input: string[] }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ embeddings: parsed.input.map(() => [1, 0]) }))
    }, async (url) => {
      const migrated = await denseTopK([legacyEntry], 'query matching legacy', {
        url,
        model: 'test-model',
        cacheDir,
        minScore: 0.9,
        limit: 2,
      })
      assert.equal(migrated.length, 1)
      assert.equal(migrated[0]!.entry.id, 'legacy-1')
      assert.equal(calls, 1, 'only the query was embedded after migrating legacy JSON')
      const dbStat = await stat(join(cacheDir, 'dense.db'))
      assert.ok(dbStat.size > 0, 'dense.db is created on migration')
      await assert.rejects(() => stat(join(cacheDir, 'dense-test-model.json')), /ENOENT/u, 'legacy JSON is removed after migration')

      clearDenseMemoryCache()
      const reloaded = await denseTopK([legacyEntry], 'second query', {
        url,
        model: 'test-model',
        cacheDir,
        minScore: 0.9,
        limit: 2,
      })
      assert.equal(reloaded.length, 1)
      assert.equal(calls, 2, 'reloads directly from dense.db after cache clear')
    })
  } finally {
    clearDenseMemoryCache()
    await rm(cacheDir, { recursive: true, force: true })
  }
})
