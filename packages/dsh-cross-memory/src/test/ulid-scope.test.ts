/**
 * Tests for ULID monotonic keys & canonical scope identity (`gitOrigin` vs basename).
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryEngine } from '../core/engine.js'
import { resolveScopeIdentity } from '../core/scope.js'
import { isUlid, ulid } from '../core/ulid.js'

test('ulid generates valid 26-char strictly monotonic IDs within the same millisecond', () => {
  const fixedNow = 1_766_000_000_000
  const ids = Array.from({ length: 50 }, () => ulid(fixedNow))
  for (let i = 0; i < ids.length; i += 1) {
    assert.equal(isUlid(ids[i]!), true)
    if (i > 0) assert.ok(ids[i]! > ids[i - 1]!, `expected ${ids[i]} > ${ids[i - 1]}`)
  }
  assert.equal(isUlid('not-a-ulid'), false)
})

test('same git remote at different filesystem checkouts resolves to identical canonical scopeId', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-v1-scope-'))
  const dshHome = join(base, 'dsh-home')
  const macCheckout = join(base, 'mac', 'repo-copy')
  const pcCheckout = join(base, 'pc', 'different-folder-name')
  t.after(() => rm(base, { recursive: true, force: true }))

  await mkdir(join(dshHome), { recursive: true })
  await mkdir(join(macCheckout, '.git'), { recursive: true })
  await mkdir(join(pcCheckout, '.git'), { recursive: true })
  await writeFile(join(macCheckout, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:CooperZhuang/demo.git\n', 'utf8')
  await writeFile(join(pcCheckout, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/CooperZhuang/demo\n', 'utf8')

  const s1 = await resolveScopeIdentity(macCheckout, dshHome)
  const s2 = await resolveScopeIdentity(pcCheckout, dshHome)
  assert.equal(s1.scopeId, s2.scopeId)
  assert.equal(s1.canonicalOrigin, 'github.com/CooperZhuang/demo')
})

test('unrelated repos with identical folder basename never collide', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-v1-collision-'))
  const dshHome = join(base, 'dsh-home')
  const appA = join(base, 'work', 'app')
  const appB = join(base, 'personal', 'app')
  t.after(() => rm(base, { recursive: true, force: true }))

  await mkdir(join(dshHome), { recursive: true })
  await mkdir(join(appA, '.git'), { recursive: true })
  await mkdir(join(appB, '.git'), { recursive: true })
  await writeFile(join(appA, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:orgA/app.git\n', 'utf8')
  await writeFile(join(appB, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:orgB/app.git\n', 'utf8')

  const a = await resolveScopeIdentity(appA, dshHome)
  const b = await resolveScopeIdentity(appB, dshHome)
  assert.notEqual(a.scopeId, b.scopeId)
})

test('sessions opened inside $DSH_HOME or without cwd map cleanly to global scope', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-v1-global-'))
  const dshHome = join(base, 'dsh-home')
  const sub = join(dshHome, 'profiles', 'desktop')
  t.after(() => rm(base, { recursive: true, force: true }))
  await mkdir(sub, { recursive: true })

  assert.equal((await resolveScopeIdentity(undefined, dshHome)).scopeId, 'global')
  assert.equal((await resolveScopeIdentity(dshHome, dshHome)).scopeId, 'global')
  assert.equal((await resolveScopeIdentity(sub, dshHome)).scopeId, 'global')
})

test('MemoryEngine.resolveScope matches unique legacySlug when origin is missing but isolates distinct origins', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-v1-scope-slug-'))
  const memDir = join(base, 'memories')
  const dshHome = join(base, 'dsh-home')
  const pcNoGit = join(base, 'pc', 'my-app')
  const distinctGit = join(base, 'other', 'my-app')
  t.after(() => rm(base, { recursive: true, force: true }))

  await mkdir(memDir, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  await mkdir(pcNoGit, { recursive: true })
  await mkdir(join(distinctGit, '.git'), { recursive: true })
  await writeFile(join(pcNoGit, '.git'), 'gitdir: missing\n', 'utf8').catch(() => undefined)
  await rm(join(pcNoGit, '.git'), { force: true })
  await writeFile(join(pcNoGit, 'marker.txt'), 'x', 'utf8')
  await writeFile(join(distinctGit, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:orgB/my-app.git\n', 'utf8')

  const engine = new MemoryEngine({ memoriesDir: memDir, dshHome, projectRootMarkers: ['.git', 'marker.txt'] })
  engine.db.upsertScope({
    scopeId: 'proj:slug:my-app',
    kind: 'project',
    canonicalOrigin: '',
    displayName: 'my-app',
    rootPath: '',
    legacySlug: 'my-app',
    updatedAt: 1000,
  })

  // Checkout without git origin resolves cleanly to existing unique `proj:slug:my-app`
  const resolvedNoGit = await engine.resolveScope(pcNoGit)
  assert.equal(resolvedNoGit.scopeId, 'proj:slug:my-app')

  // Backfill origin onto proj:slug:my-app, then check a distinct git remote is NOT merged into it
  engine.db.upsertScope({
    scopeId: 'proj:slug:my-app',
    kind: 'project',
    canonicalOrigin: 'github.com/orgA/my-app',
    displayName: 'my-app',
    rootPath: '',
    legacySlug: 'my-app',
    updatedAt: 2000,
  })
  const resolvedOther = await engine.resolveScope(distinctGit)
  assert.notEqual(resolvedOther.scopeId, 'proj:slug:my-app')
  engine.close()
})
