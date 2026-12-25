/**
 * Skill drafts and their promotion into the harness's skill roots.
 *
 * Consolidation can notice that several memories describe one repeatable
 * procedure. Writing that straight into `$DSH_HOME/skills` would silently grow
 * the model's skill catalog from a background pass, so the draft lands in the
 * memory store instead and a human promotes it:
 *
 * ```text
 * $DSH_HOME/memories/skills/<name>/SKILL.md   # draft, not yet loaded by DSH
 * $DSH_HOME/skills/<name>/SKILL.md            # promoted, now in the catalog
 * ```
 *
 * Promotion is explicit (`/memories promote <name>`) and idempotent: the file
 * written is exactly the shape `@deepseek-ai/dsh-skill-filesystem` parses
 * (`name` + `description` frontmatter in a per-skill directory).
 *
 * @module dsh-cross-memory/skills
 */
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface SkillDraft {
  readonly name: string
  readonly description: string
  readonly steps: readonly string[]
}

function yamlScalar(value: string): string {
  return `"${value
    .replace(/\\/gu, '\\\\')
    .replace(/"/gu, '\\"')
    .replace(/\r\n|\r|\n/gu, '\\n')
    .replace(/\t/gu, '\\t')}"`
}

/** The skill-name grammar the harness loader accepts. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Whether a filesystem error means "absent". */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

/** Whether one path exists. */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

/** Normalize a proposed name into the harness grammar, or `undefined`. */
export function normalizeSkillName(value: string): string | undefined {
  const name = value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 64)
  return SKILL_NAME.test(name) ? name : undefined
}

/**
 * Render one draft as the markdown the harness loader reads.
 * @param draft - the proposed skill.
 * @returns a `SKILL.md` body with the required frontmatter.
 */
export function renderSkillFile(draft: SkillDraft): string {
  return [
    '---',
    `name: ${draft.name}`,
    `description: ${yamlScalar(draft.description)}`,
    '---',
    '',
    ...draft.steps.map((step, index) => `${index + 1}. ${step}`),
    '',
  ].join('\n')
}

/** Where skill drafts live inside the memory store. */
export function draftRoot(memoriesDir: string): string {
  return join(memoriesDir, 'skills')
}

/** Where the harness discovers promoted skills. */
export function promotionRoot(dshHome: string): string {
  return join(dshHome, 'skills')
}

/**
 * Write or replace one skill draft in the memory store.
 *
 * The write is atomic at the file level (a temp file renamed over the target),
 * so a crash cannot leave a half-written `SKILL.md` that the loader would then
 * try to parse.
 *
 * @param memoriesDir - the memory store root.
 * @param draft - the skill to stage.
 * @returns the absolute path of the staged file.
 */
export async function writeDraft(memoriesDir: string, draft: SkillDraft): Promise<string> {
  const name = normalizeSkillName(draft.name)
  if (name === undefined) throw new Error(`dsh-cross-memory: invalid skill name ${JSON.stringify(draft.name)}`)
  const dir = join(draftRoot(memoriesDir), name)
  const path = join(dir, 'SKILL.md')
  await mkdir(dir, { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`
  await writeFile(temp, renderSkillFile({ ...draft, name }), 'utf8')
  await rename(temp, path)
  return path
}

/** One staged draft as reported to a human. */
export interface StagedSkill {
  /** Skill name. */
  readonly name: string
  /** Description from the draft's frontmatter, when present. */
  readonly description: string
  /** Absolute path of the draft file. */
  readonly path: string
}

/**
 * List the staged drafts that still need a human.
 *
 * `promote` copies rather than moves, so the draft outlives the promotion on
 * purpose — it is the provenance. The cost was the notice: the banner kept
 * counting promoted skills as pending, and on a real store it read "4 pending"
 * when three of them had been live for a week. A draft whose promoted copy is
 * byte-identical is not waiting for anybody, so it is not listed.
 *
 * @param memoriesDir - the memory store root.
 * @param dshHome - the harness home; when given, already-promoted drafts are skipped.
 * @returns the drafts still pending, name-sorted.
 */
export async function listDrafts(memoriesDir: string, dshHome?: string): Promise<StagedSkill[]> {
  const root = draftRoot(memoriesDir)
  const promoted = dshHome === undefined ? undefined : promotionRoot(dshHome)
  let names: string[]
  try {
    const dirents = await readdir(root, { withFileTypes: true })
    names = dirents.filter((dirent) => dirent.isDirectory()).map((dirent) => dirent.name).sort()
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const staged: StagedSkill[] = []
  for (const name of names) {
    const path = join(root, name, 'SKILL.md')
    if (!(await exists(path))) continue
    const text = await readFile(path, 'utf8')
    if (promoted !== undefined) {
      const live = await readFile(join(promoted, name, 'SKILL.md'), 'utf8').catch(() => undefined)
      if (live === text) continue
    }
    staged.push({ name, description: descriptionOf(text), path })
  }
  return staged
}

/**
 * Read the description out of one `SKILL.md` frontmatter block.
 *
 * Drafts written by this module carry a double-quoted scalar (see
 * {@link yamlScalar}); a hand-edited file may carry a plain one, so both are
 * accepted and the quotes are stripped only when they wrap the whole value.
 */
function descriptionOf(text: string): string {
  const end = text.indexOf('\n---', 3)
  const header = end < 0 ? '' : text.slice(3, end)
  for (const line of header.split('\n')) {
    const separator = line.indexOf(':')
    if (separator < 0) continue
    if (line.slice(0, separator).trim().toLowerCase() !== 'description') continue
    const raw = line.slice(separator + 1).trim()
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      return raw.slice(1, -1).replace(/\\([nt"\\])/gu, (_, ch: string) =>
        ch === 'n' ? '\n' : ch === 't' ? '\t' : ch)
    }
    return raw
  }
  return ''
}

/**
 * Copy one staged draft into the harness's skill root.
 *
 * Copies rather than moves, so the memory store keeps the provenance and the
 * promoted file is an independent artifact a human can edit. Re-promoting an
 * unchanged draft is a no-op, which is what makes it a safe retry.
 *
 * It REFUSES one case: overwriting a promoted copy that is newer than the draft.
 * A draft is staged once and then forgotten while the promoted skill keeps being
 * edited, so "re-promote" is the one action that can silently roll a live skill
 * back — measured on a real store, one draft was four days older than its
 * promoted copy and still said "must restart the host 2.0.17" where the live
 * skill said "2.0.18-beta.1 can hot-mount".
 *
 * @param memoriesDir - the memory store root.
 * @param dshHome - the harness home whose `skills/` the loader scans.
 * @param name - the draft to promote.
 * @returns the absolute path of the promoted skill, or `undefined` when no such draft exists.
 * @throws when the promoted copy is newer than the draft it would replace.
 */
export async function promote(memoriesDir: string, dshHome: string, name: string): Promise<string | undefined> {
  const normalized = normalizeSkillName(name)
  if (normalized === undefined) return undefined
  const source = join(draftRoot(memoriesDir), normalized, 'SKILL.md')
  if (!(await exists(source))) return undefined
  const text = await readFile(source, 'utf8')
  const target = join(promotionRoot(dshHome), normalized, 'SKILL.md')
  const live = await readFile(target, 'utf8').catch(() => undefined)
  if (live === text) return target
  if (live !== undefined) {
    const [sourceTime, liveTime] = await Promise.all([
      stat(source).then((info) => info.mtimeMs).catch(() => 0),
      stat(target).then((info) => info.mtimeMs).catch(() => 0),
    ])
    if (liveTime > sourceTime) {
      throw new Error(`dsh-cross-memory: refusing to overwrite \`${normalized}\`: the promoted copy is newer than the staged draft, and re-promoting would roll the live skill back. Run /memories discard ${normalized} instead.`)
    }
  }
  await mkdir(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, text, 'utf8')
  await rename(temp, target)
  return target
}

/** Remove one staged draft. */
export async function discardDraft(memoriesDir: string, name: string): Promise<boolean> {
  const normalized = normalizeSkillName(name)
  if (normalized === undefined) return false
  const dir = join(draftRoot(memoriesDir), normalized)
  if (!(await exists(dir))) return false
  await rm(dir, { recursive: true, force: true })
  return true
}
