/**
 * Tests for the lightweight stdio MCP server exposing `$DSH_HOME/memories`.
 *
 * @module dsh-cross-memory/test/mcp.test
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { clearDenseMemoryCache, warmEmbeddings } from '../dense.js'
import { handleMcpRequest, defaultMcpOptions } from '../mcp.js'
import type { McpServerOptions } from '../mcp.js'
import { writePersona } from '../persona.js'
import { MemoryStore } from '../storage.js'

test('MCP server supports initialize, tools/list, persona, write (with redaction), search, read, and projects', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-mcp-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const options: McpServerOptions = {
    memoriesDir: dir,
    denseEnabled: false,
    denseUrl: 'http://127.0.0.1:11434',
    denseModel: 'qwen3-embedding:0.6b',
  }

  const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, options)
  const initResult = init?.result as { protocolVersion: string; serverInfo: { version: string } }
  assert.equal(initResult.protocolVersion, '2025-03-26')
  assert.notEqual(initResult.serverInfo.version, '0.2.14')

  const listed = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, options)
  const toolNames = ((listed?.result as { tools: { name: string }[] }).tools).map((tool) => tool.name)
  assert.deepEqual(toolNames, ['memory_persona', 'memory_search', 'memory_read', 'memory_write', 'memory_projects'])

  await writePersona(dir, '## 他怎么工作\n- 中文短句直给。')
  const personaRes = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'memory_persona', arguments: {} },
  }, options)
  const personaText = (personaRes?.result as { content: { text: string }[] }).content[0]!.text
  assert.match(personaText, /中文短句直给/u)

  // Write global memory with a Chinese password to verify automatic redaction
  const writeGlobal = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'memory_write',
      arguments: {
        scope: 'global',
        title: '路由器管理方式',
        body: '小米路由器使用 mi.sh 管理，管理密码 402402402。',
        kind: 'knowledge',
        keys: ['router', 'mi.sh'],
      },
    },
  }, options)
  assert.match((writeGlobal?.result as { content: { text: string }[] }).content[0]!.text, /Remembered global memory/u)

  // Write project memory
  const projectRoot = join(dir, 'fake-repo')
  await handleMcpRequest({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'memory_write',
      arguments: {
        scope: 'project',
        projectRoot,
        title: '构建命令用 pnpm build',
        body: '改动源码后必须运行 pnpm build 重新生成 lib/。',
        kind: 'procedure',
      },
    },
  }, options)

  // Search across project + global
  const searchRes = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: '路由器 mi.sh', projectRoot } },
  }, options)
  const searchText = (searchRes?.result as { content: { text: string }[] }).content[0]!.text
  assert.match(searchText, /路由器管理方式/u)

  // Read back and verify password was redacted
  const readRes = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'memory_read', arguments: { id: '路由器管理方式', scope: 'global' } },
  }, options)
  const readText = (readRes?.result as { content: { text: string }[] }).content[0]!.text
  assert.match(readText, /\[redacted\]/u)
  assert.doesNotMatch(readText, /402402402/u)

  // List projects
  const projectsRes = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'memory_projects', arguments: {} },
  }, options)
  const projectsText = (projectsRes?.result as { content: { text: string }[] }).content[0]!.text
  assert.match(projectsText, /fake-repo \(1 entries\)/u)
})

test('defaultMcpOptions keeps dense cache outside memoriesDir', () => {
  const opts = defaultMcpOptions({ DSH_HOME: '/tmp/fake-dsh' })
  assert.equal(opts.memoriesDir, '/tmp/fake-dsh/memories')
  assert.equal(opts.cacheDir, '/tmp/fake-dsh/cache/dsh-cross-memory')
})

test('MCP memory_search falls back to denseTopK when lexical search finds zero matches', async (t) => {
  clearDenseMemoryCache()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-dense-fallback-'))
  const cacheDir = join(dir, 'cache')
  t.after(async () => {
    clearDenseMemoryCache()
    await rm(dir, { recursive: true, force: true })
  })

  const store = new MemoryStore(dir)
  const stored = await store.upsert({
    scope: 'global',
    title: '邮件写作风格',
    body: '对外发信用英文，以顺颂商祺结尾。',
    tags: ['mail'],
  }, undefined, 'tool')

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string[] }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ embeddings: parsed.input.map(() => [1, 0]) }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))))
  const port = (server.address() as AddressInfo).port
  const denseUrl = `http://127.0.0.1:${port}`

  await warmEmbeddings([stored.entry], { url: denseUrl, model: 'test-model', cacheDir })

  const options: McpServerOptions = {
    memoriesDir: dir,
    cacheDir,
    denseEnabled: true,
    denseUrl,
    denseModel: 'test-model',
  }
  const res = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: '附件', scope: 'global' } },
  }, options)
  const text = (res?.result as { content: { text: string }[] }).content[0]!.text
  assert.match(text, /邮件写作风格/u)
})

test('MCP memory_search performs one-hop expansion along shared keys/tags', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-expand-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new MemoryStore(dir)
  await store.upsert({
    scope: 'global',
    title: 'Unrelated entry alpha',
    body: 'Completely separate database backup policy.',
    tags: ['sqlite'],
  }, undefined, 'tool')
  await store.upsert({
    scope: 'global',
    title: 'Unrelated entry beta',
    body: 'Completely separate terminal font preference.',
    tags: ['ui'],
  }, undefined, 'tool')
  await store.upsert({
    scope: 'global',
    title: 'Seed target',
    body: 'Publish worker via wrangler.',
    tags: ['cloudflare', 'edge-chain'],
    keys: ['wrangler', 'edge-bundle'],
  }, undefined, 'tool')
  await store.upsert({
    scope: 'global',
    title: 'Follow-up secret check',
    body: 'Verify credential rotation after rollouts.',
    tags: ['cloudflare', 'edge-chain'],
    keys: ['edge-bundle'],
  }, undefined, 'tool')

  const options: McpServerOptions = {
    memoriesDir: dir,
    denseEnabled: false,
    denseUrl: 'http://127.0.0.1:11434',
    denseModel: 'qwen3-embedding:0.6b',
  }
  const res = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: 'wrangler', scope: 'global' } },
  }, options)
  const text = (res?.result as { content: { text: string }[] }).content[0]!.text
  assert.match(text, /Seed target/u)
  assert.match(text, /Follow-up secret check.*via=/u)
})
