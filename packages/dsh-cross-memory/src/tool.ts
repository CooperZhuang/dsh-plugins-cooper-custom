/**
 * Unified model-facing `memory` tool backed by {@link MemoryEngine}.
 *
 * Supports:
 * - `write`: store/supersede L2 fact (or L1 `rule` / L4 `commitment`).
 * - `search`: hybrid FTS5 + entity graph + Float32 dense retrieval (supports `includeHistory`).
 * - `read`: inspect full fact detail (with validity window).
 * - `forget`: permanently delete a fact or archive it.
 * - `evidence`: show L3 original conversation turns linked via `sourceTurnId` (or legacy session notes).
 * - `timeline`: trace bi-temporal evolution of an entity or topic.
 * - `episodes`: search L3 raw historical turns across all persisted sessions.
 * - `rule`: list / add / remove L1 rules.
 * - `commitment`: list / add / transition L4 commitments (`open|waiting|done|dropped`).
 *
 * @module dsh-cross-memory/tool
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { MemoriesRuntime } from './index.js'
import type { CommitmentStatus, FactRow } from './core/db.js'
import { renderFactDetail, renderRetrievalHit } from './core/retrieve.js'
import { redactSecrets } from './core/tokenize.js'

const SCOPES = ['global', 'project'] as const
const KINDS = ['fact', 'preference', 'knowledge', 'failure', 'procedure'] as const
const ACTIONS = ['write', 'search', 'read', 'forget', 'evidence', 'timeline', 'episodes', 'rule', 'commitment'] as const

const DESCRIPTION = [
  'Unified cross-session memory backed by SQLite (L1 Rules, L2 Bi-Temporal Entity Facts, L3 Episodic Turns, L4 Commitments).',
  '',
  '- write: record or supersede a durable fact (`scope="global"|"project"`). Same entity/title supersedes old facts cleanly while keeping history.',
  '- search: hybrid lexical + entity + vector retrieval across active facts (set `includeHistory=true` for superseded history).',
  '- read: inspect full metadata and valid interval of one fact by id.',
  '- forget: remove a fact by id.',
  '- evidence: inspect original L3 conversation turns behind a fact (`id`) or session (`evidenceSession`).',
  '- timeline: inspect bi-temporal change history (`query` or `id`).',
  '- episodes: search raw L3 historical conversation turns directly (`query`).',
  '- rule: add or delete an L1 hard/soft rule (`title` + `body`, or `id` with `forget`).',
  '- commitment: create (`body`/`title`) or update status (`id` + `status=open|waiting|done|dropped`) of an L4 commitment.',
].join('\n')

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    action: { type: 'string', required: true, enum: [...ACTIONS] },
    message: { type: 'string', required: true },
    results: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          scope: { type: 'string', required: true },
          title: { type: 'string', required: true },
          body: { type: 'string', required: true },
          tags: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
    },
  },
} as const

function toResult(fact: FactRow) {
  return {
    id: fact.id,
    scope: fact.scopeId === 'global' ? 'global' : 'project',
    title: fact.title,
    body: fact.body,
    tags: [...fact.tags],
  }
}

export function registerMemoryTool(ctx: Context, runtime: MemoriesRuntime): () => void {
  return ctx.tools.register(defineTool({
    name: 'memory',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [...ACTIONS],
        description: 'Operation: write, search, read, forget, evidence, timeline, episodes, rule, commitment.',
      },
      scope: {
        type: 'string',
        enum: [...SCOPES],
        description: 'global (all projects) or project (current workspace).',
      },
      title: { type: 'string', description: 'Short imperative heading (max 120 chars).' },
      body: { type: 'string', description: 'Fact/rule/commitment content.' },
      entity: { type: 'string', description: 'Primary entity name for entity-scoped linking & supersession.' },
      aliases: { type: 'array', items: { type: 'string' }, description: 'Entity aliases for exact lookup.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Lowercase tags.' },
      keys: { type: 'array', items: { type: 'string' }, description: 'Bilingual search terms / identifiers.' },
      kind: { type: 'string', enum: [...KINDS], description: 'fact, preference, knowledge, failure, procedure.' },
      appliesTo: { type: 'string', description: 'When this fact applies.' },
      durability: { type: 'string', enum: ['durable', 'snapshot'] },
      asOf: { type: 'string', description: 'ISO date or epoch ms for snapshot readings.' },
      pinned: { type: 'boolean' },
      permanent: { type: 'boolean' },
      enforcement: { type: 'string', enum: ['hard', 'soft'], description: 'rule enforcement level.' },
      status: { type: 'string', enum: ['open', 'waiting', 'done', 'dropped'], description: 'commitment status.' },
      dueAt: { type: 'string', description: 'ISO date or epoch ms for commitment deadline.' },
      includeHistory: { type: 'boolean', description: 'search: include superseded historical facts.' },
      query: { type: 'string', description: 'search/timeline/episodes query.' },
      id: { type: 'string', description: 'Target record id.' },
      evidenceSession: { type: 'string', description: 'Session id for L3 evidence lookup.' },
      limit: { type: 'integer', description: 'Max results (default 8, max 25).' },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
      presentationMeta: (_args, value) => ({ action: value.action, count: value.results.length }),
    },
    isConcurrencySafe: (args) =>
      args.action === 'search' || args.action === 'read' || args.action === 'evidence'
      || args.action === 'timeline' || args.action === 'episodes',
    async execute(args, exec: ToolRunContext) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('dsh-cross-memory: the memory tool requires an owning agent session')
      const session = agent.session
      const scopeIdentity = await runtime.resolveSessionScope(session)
      const scopeIds = args.scope === 'global'
        ? ['global']
        : args.scope === 'project'
          ? [scopeIdentity.scopeId]
          : scopeIdentity.scopeId === 'global'
            ? ['global']
            : [scopeIdentity.scopeId, 'global']

      switch (args.action) {
        case 'write': {
          if (args.scope === undefined) throw new Error('dsh-cross-memory: write requires scope (global or project)')
          const title = args.title?.trim()
          const body = args.body?.trim()
          if (!title) throw new Error('dsh-cross-memory: write requires non-empty title')
          if (!body) throw new Error('dsh-cross-memory: write requires non-empty body')
          const asOf = args.asOf === undefined ? undefined : Date.parse(args.asOf)
          if (args.asOf !== undefined && !Number.isFinite(asOf)) {
            throw new Error('dsh-cross-memory: asOf must be an ISO date or epoch ms')
          }
          const res = await runtime.engine.writeFact({
            scope: args.scope,
            title,
            body,
            tags: args.tags ?? [],
            ...args.kind !== undefined ? { kind: args.kind } : {},
            ...args.entity !== undefined ? { entity: args.entity } : {},
            ...args.aliases !== undefined ? { aliases: args.aliases } : {},
            ...args.keys !== undefined ? { keys: args.keys } : {},
            ...args.appliesTo !== undefined ? { appliesTo: args.appliesTo } : {},
            ...args.durability !== undefined ? { durability: args.durability } : {},
            ...asOf !== undefined ? { asOf } : {},
            ...args.pinned !== undefined ? { pinned: args.pinned } : {},
            ...args.permanent !== undefined ? { permanent: args.permanent } : {},
            source: 'tool',
            sourceSession: session.id,
          }, scopeIdentity)
          runtime.notifyWrite()
          const scopeLabel = res.fact.scopeId === 'global' ? 'global' : 'project'
          const sup = res.supersededId ? ` (superseded ${res.supersededId})` : ''
          return {
            ok: true,
            action: args.action,
            message: `${res.action === 'created' ? 'Remembered' : res.action === 'superseded' ? 'Updated/superseded' : 'Updated'} ${scopeLabel} fact "${res.fact.title}" (id=${res.fact.id})${sup}.`,
            results: [toResult(res.fact)],
          }
        }

        case 'search': {
          const limit = Math.min(Math.max(args.limit ?? 8, 1), 25)
          const query = args.query?.trim() ?? ''
          const hits = await runtime.engine.searchFacts(query, {
            scopeIds,
            limit,
            ...args.kind !== undefined ? { kinds: [args.kind] } : {},
            ...args.tags !== undefined ? { tags: args.tags } : {},
            ...args.includeHistory !== undefined ? { includeHistory: args.includeHistory } : {},
          })
          if (hits.length === 0) {
            const vocab = query.length > 0 ? runtime.engine.suggestVocabulary(scopeIds, 10) : []
            const hint = vocab.length > 0 ? ` Store aliases/tags: ${vocab.join(', ')}.` : ''
            return {
              ok: true,
              action: args.action,
              message: query.length === 0 ? 'No facts stored yet.' : `No memories match ${JSON.stringify(query)}.${hint}`,
              results: [],
            }
          }
          for (const hit of hits) {
            runtime.engine.recordFeedback('fact', hit.fact.id, 'used', session.id, query)
          }
          return {
            ok: true,
            action: args.action,
            message: [`${hits.length} ${hits.length === 1 ? 'memory' : 'memories'}:`, ...hits.map((h, i) => renderRetrievalHit(h, i))].join('\n'),
            results: hits.map((h) => toResult(h.fact)),
          }
        }

        case 'read': {
          const id = args.id?.trim()
          if (!id) throw new Error('dsh-cross-memory: read requires id')
          const fact = runtime.engine.readFact(id)
          if (fact === undefined) {
            return { ok: false, action: args.action, message: `No memory with id ${JSON.stringify(id)}.`, results: [] }
          }
          runtime.engine.recordFeedback('fact', fact.id, 'used', session.id, 'read')
          return { ok: true, action: args.action, message: renderFactDetail(fact), results: [toResult(fact)] }
        }

        case 'forget': {
          const id = args.id?.trim()
          if (!id) throw new Error('dsh-cross-memory: forget requires id')
          const deleted = await runtime.engine.forgetFact(id)
          if (!deleted) {
            return { ok: false, action: args.action, message: `No memory with id ${JSON.stringify(id)}.`, results: [] }
          }
          runtime.notifyWrite()
          return { ok: true, action: args.action, message: `Deleted memory ${JSON.stringify(id)}.`, results: [] }
        }

        case 'evidence': {
          const targetId = args.id?.trim()
          let targetSession = args.evidenceSession?.trim()
          const lines: string[] = []
          if (targetId) {
            const fact = runtime.engine.readFact(targetId)
            if (fact === undefined) {
              return { ok: false, action: args.action, message: `No memory with id ${JSON.stringify(targetId)}.`, results: [] }
            }
            lines.push(`Fact ${JSON.stringify(fact.title)} (id=${fact.id}):`)
            if (fact.sourceTurnId !== undefined) {
              const turn = runtime.engine.db.getTurn(fact.sourceTurnId)
              if (turn !== undefined) {
                const around = runtime.engine.db.listSessionTurns(turn.sessionId, Math.max(0, turn.seq - 2), turn.seq + 2)
                lines.push(`Source turns (session=${turn.sessionId} @seq ${turn.seq}):`)
                for (const t of around) lines.push(`[seq=${t.seq}] ${t.role.toUpperCase()}: ${t.text}`)
                return { ok: true, action: args.action, message: lines.join('\n'), results: [toResult(fact)] }
              }
            }
            if (!targetSession && fact.sourceSession.length > 0) targetSession = fact.sourceSession
          }
          if (!targetSession) throw new Error('dsh-cross-memory: evidence requires id or evidenceSession')

          const turns = runtime.engine.db.listSessionTurns(targetSession)
          if (turns.length > 0) {
            const slice = turns.slice(0, 12).map((t) => `[seq=${t.seq}] ${t.role.toUpperCase()}: ${t.text}`)
            return { ok: true, action: args.action, message: [`Session ${targetSession}:`, ...slice].join('\n'), results: [] }
          }
          const legacyNotePath = join(runtime.engine.memoriesDir, 'sessions', `${targetSession}.md`)
          if (existsSync(legacyNotePath)) {
            const raw = await readFile(legacyNotePath, 'utf8')
            const body = raw.replace(/^---[\s\S]*?---\s*/u, '').trim()
            return { ok: true, action: args.action, message: `Session ${targetSession}\n\n${body}`, results: [] }
          }
          return {
            ok: true,
            action: args.action,
            message: `No evidence note for session ${JSON.stringify(targetSession)} (only mined sessions have one).`,
            results: [],
          }
        }

        case 'timeline': {
          const target = args.id?.trim() || args.query?.trim()
          if (!target) throw new Error('dsh-cross-memory: timeline requires id or query')
          const chain = runtime.engine.timeline(target, scopeIds)
          if (chain.length === 0) {
            return { ok: true, action: args.action, message: `No timeline records found for ${JSON.stringify(target)}.`, results: [] }
          }
          const formatted = chain.map((f) => {
            const from = new Date(f.validFrom).toISOString().slice(0, 10)
            const to = f.validTo !== undefined ? new Date(f.validTo).toISOString().slice(0, 10) : 'present'
            return `- [${from} -> ${to}] ${f.title} (id=${f.id}): ${f.body}`
          })
          return {
            ok: true,
            action: args.action,
            message: [`Timeline (${chain.length}):`, ...formatted].join('\n'),
            results: chain.map(toResult),
          }
        }

        case 'episodes': {
          const query = args.query?.trim() ?? ''
          if (!query) throw new Error('dsh-cross-memory: episodes requires non-empty query')
          const episodes = runtime.engine.searchEpisodes(query, {
            scopeIds,
            excludeSessionId: session.id,
            limit: Math.min(Math.max(args.limit ?? 4, 1), 12),
          })
          if (episodes.length === 0) {
            return { ok: true, action: args.action, message: `No past conversation episodes matched ${JSON.stringify(query)}.`, results: [] }
          }
          const msg = episodes.map((ep, i) => `(${i + 1}) session=${ep.sessionId} @seq ${ep.anchorSeq} (${new Date(ep.ts).toISOString().slice(0, 10)}):\n${ep.text}`).join('\n\n')
          return { ok: true, action: args.action, message: msg, results: [] }
        }

        case 'rule': {
          if (args.id !== undefined && args.title === undefined && args.body === undefined) {
            const ok = await runtime.engine.deleteRule(args.id.trim())
            runtime.notifyWrite()
            return { ok, action: args.action, message: ok ? `Deleted rule ${args.id}.` : `Rule not found: ${args.id}`, results: [] }
          }
          if (args.title && args.body) {
            const rule = await runtime.engine.upsertRule({
              ...args.id ? { id: args.id } : {},
              scopeId: args.scope === 'project' ? scopeIdentity.scopeId : 'global',
              title: args.title,
              body: args.body,
              ...args.enforcement ? { enforcement: args.enforcement } : {},
              source: 'tool',
            })
            runtime.notifyWrite()
            return { ok: true, action: args.action, message: `Saved rule "${rule.title}" (id=${rule.id}, ${rule.enforcement}).`, results: [] }
          }
          const rules = runtime.engine.listRules(scopeIds, true)
          const msg = rules.length === 0 ? 'No active rules.' : rules.map((r) => `- [${r.enforcement}] ${r.title} (id=${r.id}): ${r.body}`).join('\n')
          return { ok: true, action: args.action, message: msg, results: [] }
        }

        case 'commitment': {
          if (args.id && args.status) {
            const updated = await runtime.engine.transitionCommitment(args.id, args.status as CommitmentStatus)
            if (updated === undefined) {
              return { ok: false, action: args.action, message: `Commitment not found: ${args.id}`, results: [] }
            }
            runtime.notifyWrite()
            return { ok: true, action: args.action, message: `Updated commitment ${updated.id} -> ${updated.status}.`, results: [] }
          }
          const text = (args.body ?? args.title ?? '').trim()
          if (text.length > 0) {
            const dueMs = args.dueAt ? Date.parse(args.dueAt) : undefined
            const row = await runtime.engine.upsertCommitment({
              scopeId: args.scope === 'project' ? scopeIdentity.scopeId : 'global',
              text: redactSecrets(text),
              ...args.status ? { status: args.status as CommitmentStatus } : {},
              ...dueMs !== undefined && Number.isFinite(dueMs) ? { dueAt: dueMs } : {},
              sourceSession: session.id,
            })
            runtime.notifyWrite()
            return { ok: true, action: args.action, message: `Recorded commitment "${row.text}" (id=${row.id}).`, results: [] }
          }
          const items = runtime.engine.listCommitments({ scopeIds, statuses: ['open', 'waiting'] })
          const msg = items.length === 0 ? 'No open commitments.' : items.map((c) => `- [${c.status}] ${c.text} (id=${c.id})`).join('\n')
          return { ok: true, action: args.action, message: msg, results: [] }
        }

        default:
          throw new Error(`dsh-cross-memory: unsupported action ${String(args.action)}`)
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: args.action === 'write' ? `Remember (${args.scope ?? 'auto'}): ${args.title ?? ''}` : `Memory ${args.action}`,
      kind: 'other',
      rawInput: args,
    }),
  }))
}
