/**
 * Canonical project scope resolution (`global` vs `proj:<sha256>`).
 *
 * Unlike v0.2's basename-only slug (which collided across unrelated repos with
 * the same folder name), v1.0 keys each project scope by:
 *   1. `proj:<sha256(normalized_git_origin).slice(0, 16)>` when an `origin` remote exists,
 *   2. `proj:path:<sha256(normalized_root).slice(0, 16)>` when no git remote exists,
 *   3. `global` when `cwd` is absent, inside `$DSH_HOME`, or has no project root.
 *
 * The same repository on Mac and Windows therefore resolves to the exact same
 * `scopeId` automatically.
 *
 * @module dsh-cross-memory/core/scope
 */
import { createHash } from 'node:crypto'
import { basename, resolve } from 'node:path'
import { gitOrigin, normalizeGitUrl } from '../git-origin.js'
import { findProjectRoot, isWithin } from '../workspace.js'

/** Resolved scope identity persisted in the `scopes` table. */
export interface ScopeIdentity {
  readonly scopeId: string
  readonly kind: 'global' | 'project'
  readonly canonicalOrigin: string
  readonly displayName: string
  readonly rootPath: string
  readonly legacySlug: string
}

/** Stable global scope identity. */
export const GLOBAL_SCOPE: ScopeIdentity = {
  scopeId: 'global',
  kind: 'global',
  canonicalOrigin: '',
  displayName: 'global',
  rootPath: '',
  legacySlug: '',
}

/** Lowercase, hyphenated directory slug matching legacy `projects/<slug>`. */
export function slugifyName(value: string): string {
  const slug = value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64)
  return slug.length > 0 ? slug : 'memory'
}

/** Compute canonical `scopeId` from a normalized origin or absolute path. */
export function computeProjectScopeId(origin: string | undefined, rootPath: string): string {
  if (origin !== undefined && origin.length > 0) {
    const normalized = normalizeGitUrl(origin) ?? origin.trim()
    return `proj:${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`
  }
  const normalizedRoot = resolve(rootPath).replace(/[\\/]+$/u, '').toLowerCase()
  return `proj:path:${createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 16)}`
}

/** Whether a directory belongs to the harness internal home (`$DSH_HOME`) or root. */
export function isCatchAllDirectory(cwd: string | undefined, dshHome: string): boolean {
  if (cwd === undefined || cwd.trim().length === 0) return true
  const resolved = resolve(cwd)
  return isWithin(resolve(dshHome), resolved)
}

/** Resolve the canonical scope for a session `cwd`. */
export async function resolveScopeIdentity(
  cwd: string | undefined,
  dshHome: string,
  markers: readonly string[] = ['.git'],
  overrides: readonly (readonly [string, string])[] = [],
): Promise<ScopeIdentity> {
  if (cwd === undefined || cwd.trim().length === 0 || isCatchAllDirectory(cwd, dshHome)) {
    return GLOBAL_SCOPE
  }
  const resolved = resolve(cwd)
  const root = await findProjectRoot(resolved, markers)
  if (isCatchAllDirectory(root, dshHome)) return GLOBAL_SCOPE
  const overrideHit = overrides.find(([dir]) => isWithin(resolve(dir), resolved))
  if (overrideHit !== undefined) {
    const slug = slugifyName(overrideHit[1])
    return {
      scopeId: `proj:slug:${slug}`,
      kind: 'project',
      canonicalOrigin: '',
      displayName: overrideHit[1].trim() || slug,
      rootPath: root,
      legacySlug: slug,
    }
  }
  const origin = await gitOrigin(root)
  const name = basename(root.replace(/[\\/]+$/u, '')) || 'workspace'
  return {
    scopeId: computeProjectScopeId(origin, root),
    kind: 'project',
    canonicalOrigin: origin ?? '',
    displayName: name,
    rootPath: root,
    legacySlug: slugifyName(name),
  }
}
