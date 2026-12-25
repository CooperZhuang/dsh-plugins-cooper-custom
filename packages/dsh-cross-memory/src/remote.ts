/**
 * Host->browser Typert Remote surface for the Memories settings page.
 *
 * Preserves the legacy wire contract (`overview`, `list`, `add`, `forget`,
 * `promoteSkill`, `discardSkill`, `persona`, `savePersona`) while backing
 * everything with {@link MemoryEngine} and exposing v1.0 L1 rules & L4 commitments.
 *
 * @module dsh-cross-memory/remote
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { CommitmentStatus, FactRow, MemoryKind, RuleEnforcement } from './core/db.js'
import type { MemoryEngine } from './core/engine.js'
import { GLOBAL_SCOPE } from './core/scope.js'
import { discardDraft, listDrafts, promote } from './skills.js'
import { MEMORY_KINDS, toMemoryKind } from './types.js'

export const REMOTE_PACKAGE = 'dsh-cross-memory'
export const REMOTE_SERVICE = 'memories'
export const REMOTE_NAMESPACE = 'memories'

export type WireShape =
  | 'text'
  | 'number'
  | 'flag'
  | 'persona'
  | 'overview'
  | 'entries'
  | 'entry'
  | 'removed'
  | 'skill'
  | 'discard'
  | 'rules'
  | 'rule'
  | 'commitments'
  | 'commitment'

export interface WireParameter {
  readonly name: string
  readonly wire: string
  readonly shape: WireShape
  readonly optional?: true
}

export interface WireInvocation {
  readonly method: string
  readonly parameters: readonly WireParameter[]
  readonly result: WireShape
}

export const REMOTE_INVOCATION_DATA: readonly WireInvocation[] = [
  { method: 'overview', parameters: [], result: 'overview' },
  {
    method: 'list',
    parameters: [
      { name: 'project', wire: 'project', shape: 'text', optional: true },
      { name: 'scope', wire: 'scope', shape: 'text', optional: true },
      { name: 'query', wire: 'query', shape: 'text', optional: true },
      { name: 'kind', wire: 'kind', shape: 'text', optional: true },
      { name: 'limit', wire: 'limit', shape: 'number', optional: true },
    ],
    result: 'entries',
  },
  {
    method: 'add',
    parameters: [
      { name: 'project', wire: 'project', shape: 'text', optional: true },
      { name: 'scope', wire: 'scope', shape: 'text' },
      { name: 'kind', wire: 'kind', shape: 'text', optional: true },
      { name: 'title', wire: 'title', shape: 'text' },
      { name: 'body', wire: 'body', shape: 'text' },
      { name: 'tags', wire: 'tags', shape: 'text', optional: true },
    ],
    result: 'entry',
  },
  {
    method: 'forget',
    parameters: [
      { name: 'project', wire: 'project', shape: 'text', optional: true },
      { name: 'scope', wire: 'scope', shape: 'text' },
      { name: 'id', wire: 'id', shape: 'text' },
    ],
    result: 'removed',
  },
  { method: 'promoteSkill', parameters: [{ name: 'name', wire: 'name', shape: 'text' }], result: 'skill' },
  { method: 'discardSkill', parameters: [{ name: 'name', wire: 'name', shape: 'text' }], result: 'discard' },
  { method: 'persona', parameters: [], result: 'persona' },
  {
    method: 'savePersona',
    parameters: [
      { name: 'text', wire: 'text', shape: 'text' },
      { name: 'locked', wire: 'locked', shape: 'flag' },
    ],
    result: 'persona',
  },
  { method: 'rules', parameters: [], result: 'rules' },
  {
    method: 'saveRule',
    parameters: [
      { name: 'title', wire: 'title', shape: 'text' },
      { name: 'body', wire: 'body', shape: 'text' },
      { name: 'enforcement', wire: 'enforcement', shape: 'text', optional: true },
    ],
    result: 'rule',
  },
  { method: 'removeRule', parameters: [{ name: 'id', wire: 'id', shape: 'text' }], result: 'removed' },
  { method: 'commitments', parameters: [], result: 'commitments' },
  {
    method: 'setCommitmentStatus',
    parameters: [
      { name: 'id', wire: 'id', shape: 'text' },
      { name: 'status', wire: 'status', shape: 'text' },
    ],
    result: 'commitment',
  },
]

export interface CodecSchema { parse(value: unknown): unknown }
export interface StrictCodec { readonly mode: 'strict'; readonly typeSymbol: string; create(): CodecSchema }
export interface RemoteDescriptor {
  readonly id: string
  readonly service: string
  readonly namespace: string
  readonly method: string
  readonly invocation: { readonly kind: 'direct' }
  readonly parameters: readonly { readonly name: string; readonly wire: string; readonly source: 'json'; readonly codec: StrictCodec; readonly acceptsUndefined?: true }[]
  readonly result: StrictCodec
}
export interface RemoteContribution {
  readonly package: string
  readonly face: 'host'
  readonly schemas: readonly unknown[]
  readonly invocations: readonly RemoteDescriptor[]
  readonly model: { readonly services: readonly unknown[]; readonly events: readonly unknown[]; readonly objects: readonly unknown[] }
}
export interface TypertRegistryLike { register(contribution: RemoteContribution): () => Promise<void> | void }

function asRecord(value: unknown, subject: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`dsh-cross-memory: ${subject} must be an object`)
  return value as Record<string, unknown>
}
function asText(value: unknown, subject: string): string {
  if (typeof value !== 'string') throw new TypeError(`dsh-cross-memory: ${subject} must be a string`)
  return value
}
function asCount(value: unknown, subject: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`dsh-cross-memory: ${subject} must be a number`)
  return value
}
function asFlag(value: unknown, subject: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`dsh-cross-memory: ${subject} must be a boolean`)
  return value
}
function asList(value: unknown, subject: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`dsh-cross-memory: ${subject} must be an array`)
  return value
}

function parseEntryView(value: unknown): Record<string, unknown> {
  const view = asRecord(value, 'entry')
  return {
    id: asText(view['id'], 'entry.id'),
    scope: asText(view['scope'], 'entry.scope'),
    kind: asText(view['kind'], 'entry.kind'),
    title: asText(view['title'], 'entry.title'),
    body: asText(view['body'], 'entry.body'),
    tags: asList(view['tags'], 'entry.tags').map((t) => asText(t, 'entry.tag')),
    appliesTo: asText(view['appliesTo'], 'entry.appliesTo'),
    sourceSession: asText(view['sourceSession'], 'entry.sourceSession'),
    createdAt: asCount(view['createdAt'], 'entry.createdAt'),
    updatedAt: asCount(view['updatedAt'], 'entry.updatedAt'),
    uses: asCount(view['uses'], 'entry.uses'),
    lastUsedAt: asCount(view['lastUsedAt'], 'entry.lastUsedAt'),
    source: asText(view['source'], 'entry.source'),
    ...view['solidified'] === undefined ? {} : { solidified: asFlag(view['solidified'], 'entry.solidified') },
    ...view['reviewedAt'] === undefined ? {} : { reviewedAt: asCount(view['reviewedAt'], 'entry.reviewedAt') },
  }
}

function hostCodec(shape: WireShape): StrictCodec {
  const parse = (value: unknown): unknown => {
    switch (shape) {
      case 'text': return asText(value, 'argument')
      case 'number': return asCount(value, 'argument')
      case 'flag': return asFlag(value, 'argument')
      case 'overview': {
        const view = asRecord(value, 'overview')
        return {
          storePath: asText(view['storePath'], 'overview.storePath'),
          globalCount: asCount(view['globalCount'], 'overview.globalCount'),
          projects: asList(view['projects'], 'overview.projects').map((p) => {
            const pv = asRecord(p, 'project')
            return {
              slug: asText(pv['slug'], 'project.slug'),
              name: asText(pv['name'], 'project.name'),
              root: asText(pv['root'], 'project.root'),
              count: asCount(pv['count'], 'project.count'),
              updatedAt: asCount(pv['updatedAt'], 'project.updatedAt'),
            }
          }),
          drafts: asList(view['drafts'], 'overview.drafts').map((d) => {
            const dv = asRecord(d, 'draft')
            return {
              name: asText(dv['name'], 'draft.name'),
              description: asText(dv['description'], 'draft.description'),
              promoted: asFlag(dv['promoted'], 'draft.promoted'),
            }
          }),
          kinds: asList(view['kinds'], 'overview.kinds').map((k) => asText(k, 'overview.kind')),
        }
      }
      case 'entries': {
        const view = asRecord(value, 'entries')
        return {
          entries: asList(view['entries'], 'entries.entries').map(parseEntryView),
          total: asCount(view['total'], 'entries.total'),
        }
      }
      case 'entry': return { entry: parseEntryView(asRecord(value, 'entry')['entry']) }
      case 'removed': return { removed: asFlag(asRecord(value, 'removed')['removed'], 'removed.removed') }
      case 'skill': {
        const v = asRecord(value, 'skill')
        return { name: asText(v['name'], 'skill.name'), path: asText(v['path'], 'skill.path') }
      }
      case 'discard': {
        const v = asRecord(value, 'discard')
        return { name: asText(v['name'], 'discard.name'), removed: asFlag(v['removed'], 'discard.removed') }
      }
      case 'persona': {
        const v = asRecord(value, 'persona')
        return { text: asText(v['text'], 'persona.text'), locked: asFlag(v['locked'], 'persona.locked') }
      }
      case 'rule': {
        const v = asRecord(value, 'rule')
        return {
          id: asText(v['id'], 'rule.id'),
          scopeId: asText(v['scopeId'], 'rule.scopeId'),
          title: asText(v['title'], 'rule.title'),
          body: asText(v['body'], 'rule.body'),
          enforcement: asText(v['enforcement'], 'rule.enforcement'),
        }
      }
      case 'rules': {
        const v = asRecord(value, 'rules')
        return { rules: asList(v['rules'], 'rules.rules').map((item) => hostCodec('rule').create().parse(item)) }
      }
      case 'commitment': {
        const v = asRecord(value, 'commitment')
        return {
          id: asText(v['id'], 'commitment.id'),
          text: asText(v['text'], 'commitment.text'),
          status: asText(v['status'], 'commitment.status'),
          updatedAt: asCount(v['updatedAt'], 'commitment.updatedAt'),
        }
      }
      case 'commitments': {
        const v = asRecord(value, 'commitments')
        return { commitments: asList(v['commitments'], 'commitments.commitments').map((item) => hostCodec('commitment').create().parse(item)) }
      }
    }
  }
  return { mode: 'strict', typeSymbol: `${REMOTE_PACKAGE}#${shape}`, create: () => ({ parse }) }
}

export function expandInvocations(
  data: readonly WireInvocation[],
  codecOf: (shape: WireShape) => StrictCodec = hostCodec,
): readonly RemoteDescriptor[] {
  return data.map((invocation) => ({
    id: `${REMOTE_PACKAGE}#${REMOTE_NAMESPACE}/${invocation.method}`,
    service: REMOTE_SERVICE,
    namespace: REMOTE_NAMESPACE,
    method: invocation.method,
    invocation: { kind: 'direct' as const },
    parameters: invocation.parameters.map((parameter) => ({
      name: parameter.name,
      wire: parameter.wire,
      source: 'json' as const,
      codec: codecOf(parameter.shape),
      ...parameter.optional === true ? { acceptsUndefined: true as const } : {},
    })),
    result: codecOf(invocation.result),
  }))
}

export const REMOTE_CONTRIBUTION: RemoteContribution = {
  package: REMOTE_PACKAGE,
  face: 'host',
  schemas: [],
  invocations: expandInvocations(REMOTE_INVOCATION_DATA),
  model: { services: [], events: [], objects: [] },
}

export interface EntryView {
  readonly id: string
  readonly scope: string
  readonly kind: string
  readonly title: string
  readonly body: string
  readonly tags: readonly string[]
  readonly appliesTo: string
  readonly sourceSession: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly uses: number
  readonly lastUsedAt: number
  readonly source: string
  readonly solidified?: boolean
}

function entryView(fact: FactRow): EntryView {
  return {
    id: fact.id,
    scope: fact.scopeId === 'global' ? 'global' : 'project',
    kind: fact.kind,
    title: fact.title,
    body: fact.body,
    tags: [...fact.tags],
    appliesTo: fact.appliesTo,
    sourceSession: fact.sourceSession,
    createdAt: fact.createdAt,
    updatedAt: fact.updatedAt,
    uses: fact.uses,
    lastUsedAt: fact.lastUsedAt,
    source: fact.source,
    ...fact.permanent ? { solidified: true } : {},
  }
}

export interface OverviewView {
  readonly storePath: string
  readonly globalCount: number
  readonly projects: readonly { readonly slug: string; readonly name: string; readonly root: string; readonly count: number; readonly updatedAt: number }[]
  readonly drafts: readonly { readonly name: string; readonly description: string; readonly promoted: boolean }[]
  readonly kinds: readonly string[]
}

export interface PersonaView {
  readonly text: string
  readonly locked: boolean
}

export interface RemoteHost {
  readonly engine: MemoryEngine
  readonly dshHome: string
  readonly onWrite?: () => void
}

export interface MemoriesRemote {
  overview(): Promise<OverviewView>
  list(project?: string, scope?: string, query?: string, kind?: string, limit?: number): Promise<{ readonly entries: readonly EntryView[]; readonly total: number }>
  add(project?: string, scope?: string, kind?: string, title?: string, body?: string, tags?: string): Promise<{ readonly entry: EntryView }>
  forget(project?: string, scope?: string, id?: string): Promise<{ readonly removed: boolean }>
  promoteSkill(name?: string): Promise<{ readonly name: string; readonly path: string }>
  discardSkill(name?: string): Promise<{ readonly name: string; readonly removed: boolean }>
  persona(): Promise<PersonaView>
  savePersona(text?: string, locked?: boolean): Promise<PersonaView>
  rules(): Promise<{ readonly rules: readonly { readonly id: string; readonly scopeId: string; readonly title: string; readonly body: string; readonly enforcement: string }[] }>
  saveRule(title?: string, body?: string, enforcement?: string): Promise<{ readonly id: string; readonly scopeId: string; readonly title: string; readonly body: string; readonly enforcement: string }>
  removeRule(id?: string): Promise<{ readonly removed: boolean }>
  commitments(): Promise<{ readonly commitments: readonly { readonly id: string; readonly text: string; readonly status: string; readonly updatedAt: number }[] }>
  setCommitmentStatus(id?: string, status?: string): Promise<{ readonly id: string; readonly text: string; readonly status: string; readonly updatedAt: number }>
}

const MAX_PAGE = 200

function kindOf(value: string | undefined): MemoryKind | undefined {
  return MEMORY_KINDS.includes(value as MemoryKind) ? (value as MemoryKind) : undefined
}

export function createRemoteService(host: RemoteHost): MemoriesRemote & { readonly typertRemote: unknown } {
  const { engine, dshHome } = host

  const resolveProjectScopeId = (slugOrId: string | undefined): string | undefined => {
    const wanted = (slugOrId ?? '').trim()
    if (wanted.length === 0) return undefined
    return engine.db.findScopeBySlugOrOrigin(wanted)?.scopeId
  }

  const isPromoted = (name: string): boolean => existsSync(join(dshHome, 'skills', name, 'SKILL.md'))

  const service: MemoriesRemote = {
    async overview(): Promise<OverviewView> {
      const drafts = await listDrafts(engine.memoriesDir, dshHome)
      const projectRows = engine.db.listProjectScopes()
      const counts = engine.db.countFactsByScope()
      const projects = projectRows.map((p) => ({
        slug: p.scopeId,
        name: p.displayName,
        root: p.rootPath,
        count: counts.get(p.scopeId) ?? 0,
        updatedAt: p.updatedAt,
      }))
      return {
        storePath: engine.memoriesDir,
        globalCount: counts.get('global') ?? 0,
        projects,
        drafts: drafts.map((d) => ({ name: d.name, description: d.description, promoted: isPromoted(d.name) })),
        kinds: [...MEMORY_KINDS],
      }
    },

    async list(project?: string, scope?: string, query?: string, kind?: string, limit?: number) {
      const page = Math.min(MAX_PAGE, Math.max(1, Math.trunc(limit ?? 50)))
      const projScope = resolveProjectScopeId(project)
      const scopeIds: string[] = []
      if (scope === 'global') scopeIds.push('global')
      else if (scope === 'project') {
        if (projScope !== undefined) scopeIds.push(projScope)
      } else {
        scopeIds.push('global')
        if (projScope !== undefined) scopeIds.push(projScope)
      }
      if (scopeIds.length === 0) return { entries: [], total: 0 }

      const k = kindOf(kind)
      const trimmedQuery = (query ?? '').trim()
      const hits = await engine.searchFacts(trimmedQuery, {
        scopeIds,
        limit: Math.max(page, 1000),
        ...k !== undefined ? { kinds: [k] } : {},
      })
      let total: number
      if (trimmedQuery.length === 0 && k === undefined) {
        const counts = engine.db.countFactsByScope()
        total = scopeIds.reduce((sum, id) => sum + (counts.get(id) ?? 0), 0)
      } else {
        total = hits.length
      }
      return {
        entries: hits.slice(0, page).map((h) => entryView(h.fact)),
        total,
      }
    },

    async add(project?: string, scope?: string, kind?: string, title?: string, body?: string, tags?: string) {
      const target = scope === 'project' ? 'project' : 'global'
      const projScope = target === 'project' ? resolveProjectScopeId(project) : undefined
      if (target === 'project' && projScope === undefined) {
        throw new Error('dsh-cross-memory: no project scope matches that slug; a project scope appears once a session has run in that workspace')
      }
      const heading = (title ?? '').trim()
      const text = (body ?? '').trim()
      if (heading.length === 0 || text.length === 0) {
        throw new Error('dsh-cross-memory: a memory needs both a title and a body')
      }
      const keywords = (tags ?? '').split(',').map((t) => t.trim()).filter(Boolean)
      const res = await engine.writeFact({
        scope: target,
        ...projScope !== undefined ? { scopeId: projScope } : {},
        kind: toMemoryKind(kind),
        title: heading,
        body: text,
        tags: keywords,
        source: 'user',
      }, GLOBAL_SCOPE)
      host.onWrite?.()
      return { entry: entryView(res.fact) }
    },

    async forget(_project?: string, _scope?: string, id?: string) {
      const removed = await engine.forgetFact((id ?? '').trim())
      if (removed) host.onWrite?.()
      return { removed }
    },

    async promoteSkill(name?: string) {
      const wanted = (name ?? '').trim()
      const path = await promote(engine.memoriesDir, dshHome, wanted)
      if (path === undefined) throw new Error(`dsh-cross-memory: no staged skill draft named ${JSON.stringify(wanted)}`)
      return { name: wanted, path }
    },

    async discardSkill(name?: string) {
      const wanted = (name ?? '').trim()
      return { name: wanted, removed: await discardDraft(engine.memoriesDir, wanted) }
    },

    async persona(): Promise<PersonaView> {
      return engine.getPersona()
    },

    async savePersona(text?: string, locked?: boolean): Promise<PersonaView> {
      const saved = await engine.setPersona(text ?? '', locked === true)
      host.onWrite?.()
      return saved
    },

    async rules() {
      const items = engine.listRules(undefined, true)
      return {
        rules: items.map((r) => ({ id: r.id, scopeId: r.scopeId, title: r.title, body: r.body, enforcement: r.enforcement })),
      }
    },

    async saveRule(title?: string, body?: string, enforcement?: string) {
      const t = (title ?? '').trim()
      const b = (body ?? '').trim()
      if (t.length === 0 || b.length === 0) throw new Error('dsh-cross-memory: a rule needs title and body')
      const rule = await engine.upsertRule({
        title: t,
        body: b,
        enforcement: (enforcement === 'hard' ? 'hard' : 'soft') as RuleEnforcement,
        source: 'user',
      })
      host.onWrite?.()
      return { id: rule.id, scopeId: rule.scopeId, title: rule.title, body: rule.body, enforcement: rule.enforcement }
    },

    async removeRule(id?: string) {
      const removed = await engine.deleteRule((id ?? '').trim())
      if (removed) host.onWrite?.()
      return { removed }
    },

    async commitments() {
      const items = engine.listCommitments()
      return {
        commitments: items.map((c) => ({ id: c.id, text: c.text, status: c.status, updatedAt: c.updatedAt })),
      }
    },

    async setCommitmentStatus(id?: string, status?: string) {
      const nextRaw = (status ?? 'done').trim()
      if (nextRaw !== 'open' && nextRaw !== 'waiting' && nextRaw !== 'done' && nextRaw !== 'dropped') {
        throw new Error(`dsh-cross-memory: invalid commitment status (${nextRaw})`)
      }
      const next = nextRaw as CommitmentStatus
      const updated = await engine.transitionCommitment((id ?? '').trim(), next)
      if (updated === undefined) throw new Error(`dsh-cross-memory: commitment not found (${id})`)
      host.onWrite?.()
      return { id: updated.id, text: updated.text, status: updated.status, updatedAt: updated.updatedAt }
    },
  }

  Object.defineProperty(service, 'typertRemote', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: { service, serviceKey: REMOTE_SERVICE, namespace: REMOTE_NAMESPACE },
  })
  return service as unknown as MemoriesRemote & { readonly typertRemote: unknown }
}
