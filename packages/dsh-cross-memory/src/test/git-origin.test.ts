/**
 * Unit tests for git-origin and for the origin fields storage records.
 *
 * @module dsh-cross-memory/test/git-origin.test
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gitOrigin, normalizeGitUrl } from '../git-origin.js'
import { resolveScopeIdentity } from '../core/scope.js'

/** Write a git config holding one `origin` url into `<dir>`. */
async function writeConfig(dir: string, url: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'config'), [
    '[core]',
    '\trepositoryformatversion = 0',
    '[remote "origin"]',
    `\turl = ${url}`,
    '\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '',
  ].join('\n'), 'utf8')
}

test('normalizeGitUrl folds ssh, https, credentials and suffixes into one origin', () => {
  const expected = 'github.com/owner/repo'
  for (const raw of [
    'git@github.com:owner/repo.git',
    'github.com:owner/repo',
    'ssh://git@github.com/owner/repo.git',
    'ssh://git@github.com/owner/repo',
    'git://github.com/owner/repo.git',
    'http://github.com/owner/repo',
    'https://github.com/owner/repo.git',
    'https://user:secret@github.com/owner/repo.git',
    'https://github.com/owner/repo/',
    'https://github.com/owner/repo.git/',
    'https://GitHub.com/owner/repo.git',
    'https://github.com/owner/repo.git?ref=main#readme',
    '  git@github.com:owner/repo.git  ',
  ]) {
    assert.equal(normalizeGitUrl(raw), expected, raw)
  }
  // Different repositories, and a path's case, stay distinct.
  assert.notEqual(normalizeGitUrl('https://github.com/owner/other.git'), expected)
  assert.notEqual(normalizeGitUrl('https://github.com/Owner/Repo.git'), expected)
  // Credentials are gone, so a token rotation does not look like a new project.
  assert.equal(normalizeGitUrl('https://old-token@git.example.com:8443/team/svc.git'), 'git.example.com:8443/team/svc')
})

test('normalizeGitUrl rejects values that name no repository', () => {
  for (const raw of [
    '',
    '   ',
    'github.com',
    '/Users/you/Code/alpha',
    'C:\\Users\\you\\Code\\alpha',
    'file:///tmp/repo.git',
    'https://github.com',
    'git@github.com:',
    'not a url',
  ]) {
    assert.equal(normalizeGitUrl(raw), undefined, JSON.stringify(raw))
  }
})

test('gitOrigin reads the origin remote from a .git directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-origin-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeConfig(join(root, '.git'), 'git@github.com:owner/repo.git')
  assert.equal(await gitOrigin(root), 'github.com/owner/repo')
})

test('gitOrigin follows a worktree .git file to the shared config through commondir', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-worktree-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const main = join(base, 'repo')
  const worktree = join(base, 'repo-branch')
  await writeConfig(join(main, '.git'), 'https://user:token@git.example.com/team/service.git')
  // The linked worktree's gitdir has no config of its own: `commondir` points
  // back at the main repository's `.git`, which holds the shared config.
  const linked = join(main, '.git', 'worktrees', 'branch')
  await mkdir(linked, { recursive: true })
  await writeFile(join(linked, 'commondir'), '../..\n', 'utf8')
  await mkdir(worktree, { recursive: true })
  await writeFile(join(worktree, '.git'), `gitdir: ${join('..', 'repo', '.git', 'worktrees', 'branch')}\n`, 'utf8')
  assert.equal(await gitOrigin(worktree), 'git.example.com/team/service')
})

test('gitOrigin falls back to the gitdir config when no commondir exists', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-submodule-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'sub')
  const gitDir = join(base, 'modules', 'sub')
  await writeConfig(gitDir, 'ssh://git@gitlab.example.com/group/sub.git')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, '.git'), `gitdir: ${gitDir}\n`, 'utf8')
  assert.equal(await gitOrigin(root), 'gitlab.example.com/group/sub')
})

test('gitOrigin returns undefined for a directory that is not a checkout', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-plain-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  assert.equal(await gitOrigin(root), undefined)
  // A `.git` file without the gitdir directive is not a checkout either.
  await writeFile(join(root, '.git'), 'not a gitdir\n', 'utf8')
  assert.equal(await gitOrigin(root), undefined)
})

test('a checkout without an origin remote has no project origin', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-no-remote-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.git'), { recursive: true })
  await writeFile(join(root, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8')
  assert.equal(await gitOrigin(root), undefined)
})

test('resolveScopeIdentity uses git origin when present and isolates non-git checkouts by path', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-origin-repo-'))
  const plain = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-origin-plain-'))
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-cross-memory-origin-home-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.after(() => rm(plain, { recursive: true, force: true }))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  await writeConfig(join(root, '.git'), 'git@github.com:owner/alpha.git')

  const repoScope = await resolveScopeIdentity(root, dshHome, ['.git'])
  assert.equal(repoScope.kind, 'project')
  assert.equal(repoScope.canonicalOrigin, 'github.com/owner/alpha')
  assert.match(repoScope.scopeId, /^proj:[0-9a-f]{16}$/u)

  const plainScope = await resolveScopeIdentity(plain, dshHome, ['.git'])
  assert.equal(plainScope.kind, 'project')
  assert.equal(plainScope.canonicalOrigin, '')
  assert.match(plainScope.scopeId, /^proj:path:[0-9a-f]{16}$/u)
})
