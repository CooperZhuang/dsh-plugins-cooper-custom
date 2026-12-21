/**
 * Tests for lossless legacy store migration (entries, projects, persona, loops.json, dense.db).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { encodeFloat32, MemoryDb } from '../core/db.js'
import { migrateLegacyStore } from '../core/migrate.js'

test('migrateLegacyStore imports markdown entries, persona, loops, and dense.db vectors losslessly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-migrate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  await mkdir(join(dir, 'entries'), { recursive: true })
  await mkdir(join(dir, 'archive'), { recursive: true })
  await mkdir(join(dir, 'persona'), { recursive: true })
  await mkdir(join(dir, 'projects', 'demo', 'entries'), { recursive: true })

  await writeFile(join(dir, 'persona', 'human.md'), '# Persona\n\n- 中文短句直给\n', 'utf8')
  await writeFile(join(dir, 'persona', '.locked'), '1', 'utf8')

  await writeFile(join(dir, 'entries', 'use-pnpm.md'), [
    '---',
    'id: use-pnpm',
    'scope: global',
    'kind: preference',
    'title: 全仓统一用 pnpm',
    'tags: tooling',
    'keys: pnpm, npm',
    'pinned: true',
    'solidified: true',
    'created: 2026-10-01T00:00:00.000Z',
    'updated: 2026-10-02T00:00:00.000Z',
    'source: user',
    'uses: 9',
    '---',
    '',
    '禁止在 workspace 根目录直接跑 npm install。',
    '',
  ].join('\n'), 'utf8')

  await writeFile(join(dir, 'archive', 'old-fact.md'), [
    '---',
    'id: old-fact',
    'scope: global',
    'kind: fact',
    'title: 旧环境笔记',
    'tags:',
    'created: 2026-09-01T00:00:00.000Z',
    'updated: 2026-09-01T00:00:00.000Z',
    'source: auto',
    'uses: 0',
    '---',
    '',
    '已退役的配置说明。',
    '',
  ].join('\n'), 'utf8')

  await writeFile(join(dir, 'projects', 'demo', 'project.json'), JSON.stringify({
    name: 'demo',
    slug: 'demo',
    root: '/tmp/demo',
    origin: 'github.com/CooperZhuang/demo',
    updatedAt: 1000,
  }), 'utf8')

  await writeFile(join(dir, 'projects', 'demo', 'entries', 'port.md'), [
    '---',
    'id: port',
    'scope: project',
    'kind: fact',
    'title: Demo 端口配置',
    'tags: demo',
    'created: 2026-11-01T00:00:00.000Z',
    'updated: 2026-11-01T00:00:00.000Z',
    'source: tool',
    'uses: 3',
    '---',
    '',
    '开发服务固定在 4102 端口。',
    '',
  ].join('\n'), 'utf8')

  await writeFile(join(dir, 'loops.json'), JSON.stringify({
    version: 1,
    loops: [{ id: 'loop-1', text: '提交 v1.0 发版检查', status: 'open', createdAt: 1000, updatedAt: 1000 }],
  }), 'utf8')

  // Create matching dense.db entry for use-pnpm
  const denseDbPath = join(dir, 'dense.db')
  const ddb = new DatabaseSync(denseDbPath)
  ddb.exec('CREATE TABLE vectors (model TEXT NOT NULL, hash TEXT NOT NULL, vec BLOB NOT NULL, PRIMARY KEY (model, hash))')
  const docText = ['全仓统一用 pnpm', 'pnpm', 'npm', 'tooling', '禁止在 workspace 根目录直接跑 npm install。'].join('\n')
  const hash = createHash('sha1').update(docText).digest('hex').slice(0, 16)
  ddb.prepare('INSERT INTO vectors VALUES (?, ?, ?)').run('qwen3-embedding:0.6b', hash, encodeFloat32(new Float32Array([0.5, 0.5, 0.5])))
  ddb.close()

  const db = new MemoryDb(dir)
  const report = await migrateLegacyStore(db, dir, {
    host: 'mac-test',
    denseDbPath,
    createBackup: true,
    indexSessions: false,
  })

  assert.equal(report.skipped, false)
  assert.ok(report.backupDir && existsSync(join(report.backupDir, 'manifest.sha256.json')))
  assert.equal(report.manifestCount >= 4, true)
  assert.equal(report.personaImported, true)
  assert.equal(report.facts, 2)
  assert.equal(report.archivedFacts, 1)
  assert.equal(report.rules, 1)
  assert.equal(report.commitments, 1)
  assert.equal(report.vectorsImported, 1)

  // Legacy markdown files remain untouched
  assert.equal(existsSync(join(dir, 'entries', 'use-pnpm.md')), true)
  const manifest = JSON.parse(await readFile(join(report.backupDir!, 'manifest.sha256.json'), 'utf8')) as { files: unknown[] }
  assert.equal(manifest.files.length, report.manifestCount)

  // Second run is idempotent
  const second = await migrateLegacyStore(db, dir, { host: 'mac-test', denseDbPath })
  assert.equal(second.skipped, true)
  db.close()
})

test('migrateLegacyStore maps loops.json state (expired/done/open) and openedAt accurately', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v1-loops-mig-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'loops.json'), JSON.stringify({
    version: 1,
    loops: [
      { id: 'loop-exp', text: '十月过期任务', state: 'expired', openedAt: 1793000000000 },
      { id: 'loop-done', text: '已完成任务无 closedAt', state: 'done', openedAt: 1793100000000 },
      { id: 'loop-open', text: '真实未完成任务', state: 'open', openedAt: 1793200000000 },
    ],
  }), 'utf8')

  const db = new MemoryDb(dir)
  const report = await migrateLegacyStore(db, dir, { host: 'mac-test', createBackup: false, indexSessions: false })
  assert.equal(report.commitments, 3)

  const cExp = db.getCommitment('loop-exp')
  const cDone = db.getCommitment('loop-done')
  const cOpen = db.getCommitment('loop-open')
  assert.equal(cExp?.status, 'dropped')
  assert.equal(cExp?.createdAt, 1793000000000)
  assert.equal(cDone?.status, 'done')
  assert.equal(cDone?.createdAt, 1793100000000)
  assert.equal(cOpen?.status, 'open')
  assert.equal(cOpen?.createdAt, 1793200000000)
  db.close()
})
