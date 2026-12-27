#!/usr/bin/env node
/**
 * Standalone stdio MCP server for `dsh-cross-memory` v1.0 backed by {@link MemoryEngine}.
 *
 * Reads/writes `<memoriesDir>/memory.db` + append-only `ops/`, automatically
 * replaying unseen multi-machine ops and auto-migrating legacy Markdown stores
 * on first access while keeping legacy files untouched on disk.
 *
 * Exposes all legacy Antigravity MCP tools (`memory_persona`, `memory_search`,
 * `memory_read`, `memory_write`, `memory_projects`) plus v1.0 capabilities
 * (`memory_timeline`, `memory_episodes`, `memory_commitments`).
 *
 * @module dsh-cross-memory/mcp
 */
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { CommitmentStatus, MemoryKind } from './core/db.js'
import { DEFAULT_DENSE_MODEL, DEFAULT_DENSE_URL, warmFactVectors } from './core/embeddings.js'
import { MemoryEngine } from './core/engine.js'
import { renderCompactHit, renderFactDetail, renderRetrievalHit } from './core/retrieve.js'
import { GLOBAL_SCOPE } from './core/scope.js'
import { toMemoryDurability, toMemoryKind } from './types.js'

const VALID_COMMITMENT_STATUSES = new Set<CommitmentStatus>(['open', 'waiting', 'done', 'dropped'])

function parseOptionalTimestamp(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const ms = /^-?\d+(\.\d+)?$/u.test(trimmed) ? Number(trimmed) : Date.parse(trimmed)
  return Number.isFinite(ms) ? ms : undefined
}

const require = createRequire(import.meta.url)
const PKG_VERSION: string = (() => {
  try {
    const pkg = require('../package.json') as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '1.0.0'
  } catch {
    return '1.0.0'
  }
})()

const DEFAULT_PROTOCOL_VERSION = '2024-11-05'

export interface McpServerOptions {
  readonly memoriesDir: string
  readonly dshHome?: string
  readonly denseEnabled: boolean
  readonly denseUrl: string
  readonly denseModel: string
}

export interface JsonRpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

export const MCP_TOOLS = [
  {
    name: 'memory_persona',
    description: 'Read user profile & active L1 rules: working conventions, standards, environment, and communication preferences.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'memory_search',
    description: 'Search L2 facts across global and/or project scopes via FTS5 BM25 + entity graph + local dense RRF. Omit query to browse recent entries.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (Chinese or English).' },
        scope: { type: 'string', enum: ['global', 'project', 'all'] },
        projectRoot: { type: 'string', description: 'Absolute path of the workspace root.' },
        projectSlug: { type: 'string', description: 'Explicit project slug or canonical scopeId.' },
        kind: { type: 'string', enum: ['fact', 'preference', 'knowledge', 'failure', 'procedure'] },
        tags: { type: 'array', items: { type: 'string' } },
        includeHistory: { type: 'boolean', description: 'Include superseded historical facts.' },
        compact: { type: 'boolean', description: 'Return compact 1-line index entries (progressive disclosure) without full body.' },
        limit: { type: 'integer', minimum: 1, maximum: 25 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    description: 'Read full body and bi-temporal metadata of one fact by id (supports both v1 ULID and legacy ids).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        scope: { type: 'string', enum: ['global', 'project'] },
        projectRoot: { type: 'string' },
        projectSlug: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_write',
    description: 'Write or supersede a durable memory fact. Credentials are redacted automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'project'] },
        title: { type: 'string' },
        body: { type: 'string' },
        kind: { type: 'string', enum: ['fact', 'preference', 'knowledge', 'failure', 'procedure'] },
        entity: { type: 'string' },
        aliases: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        keys: { type: 'array', items: { type: 'string' } },
        appliesTo: { type: 'string' },
        durability: { type: 'string', enum: ['durable', 'snapshot'] },
        asOf: { type: 'string', description: 'ISO date or epoch ms for snapshot readings.' },
        pinned: { type: 'boolean' },
        permanent: { type: 'boolean' },
        projectRoot: { type: 'string' },
        projectSlug: { type: 'string' },
      },
      required: ['scope', 'title', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_projects',
    description: 'List canonical project scopes with their origins, legacy slugs, roots, and active fact counts.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'memory_timeline',
    description: 'Trace bi-temporal change history of an entity, topic, or fact id.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Entity name, fact id, or topic query.' },
        projectRoot: { type: 'string' },
        projectSlug: { type: 'string' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_episodes',
    description: 'Search L3 lossless historical conversation turns.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        projectRoot: { type: 'string' },
        projectSlug: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 12 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_commitments',
    description: 'List open/waiting commitments or update a commitment status.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional commitment id to update.' },
        status: { type: 'string', enum: ['open', 'waiting', 'done', 'dropped'] },
        text: { type: 'string', description: 'Create a new commitment when set.' },
      },
      additionalProperties: false,
    },
  },
] as const

export function defaultMcpOptions(env: NodeJS.ProcessEnv = process.env): McpServerOptions {
  const dshHome = env['DSH_HOME']?.trim() || join(homedir(), '.dsh')
  const memoriesDir = resolve(env['DSH_MEMORIES_DIR']?.trim() || join(dshHome, 'memories'))
  const denseEnv = env['DSH_MEMORY_DENSE']?.trim().toLowerCase()
  const denseEnabled = denseEnv === undefined ? true : !(denseEnv === '0' || denseEnv === 'false' || denseEnv === 'off')
  const denseUrl = env['DSH_MEMORY_DENSE_URL']?.trim() || DEFAULT_DENSE_URL
  const denseModel = env['DSH_MEMORY_DENSE_MODEL']?.trim() || DEFAULT_DENSE_MODEL
  return { memoriesDir, dshHome, denseEnabled, denseUrl, denseModel }
}

function textResult(text: string, isError = false): { content: { type: 'text'; text: string }[]; isError?: boolean } {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] }
}

async function resolveProjectScopeId(engine: MemoryEngine, projectRootArg: unknown, projectSlugArg: unknown): Promise<{ scopeId: string; identity?: Awaited<ReturnType<MemoryEngine['resolveScope']>> } | undefined> {
  if (typeof projectRootArg === 'string' && projectRootArg.trim().length > 0) {
    const identity = await engine.resolveScope(resolve(projectRootArg.trim()))
    return identity.kind === 'project' ? { scopeId: identity.scopeId, identity } : undefined
  }
  if (typeof projectSlugArg === 'string' && projectSlugArg.trim().length > 0) {
    const row = engine.db.findScopeBySlugOrOrigin(projectSlugArg.trim())
    return row !== undefined ? { scopeId: row.scopeId } : undefined
  }
  return undefined
}

function buildEngine(options: McpServerOptions): MemoryEngine {
  return new MemoryEngine({
    memoriesDir: options.memoriesDir,
    ...options.dshHome !== undefined ? { dshHome: options.dshHome } : {},
    dense: { enabled: options.denseEnabled, url: options.denseUrl, model: options.denseModel },
    allowSchemaMigration: false,
  })
}

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  engine: MemoryEngine,
  options: McpServerOptions,
): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
  await engine.initialize()

  switch (name) {
    case 'memory_persona': {
      const persona = engine.getPersona()
      const rules = engine.listRules(['global'], true)
      const parts: string[] = []
      if (persona.text.length > 0) parts.push(persona.text)
      if (rules.length > 0) {
        parts.push('', '## Active L1 Rules', ...rules.slice(0, 40).map((r) => `- [${r.enforcement}] ${r.title}: ${r.body}`))
        if (rules.length > 40) parts.push(`...and ${rules.length - 40} more active rules.`)
      }
      if (parts.length === 0) return textResult('No persona profile or rules stored yet.')
      return textResult(parts.join('\n'))
    }

    case 'memory_projects': {
      const projects = engine.db.listProjectScopes()
      if (projects.length === 0) return textResult('No project memory scopes found.')
      const lines: string[] = [`${projects.length} project scopes:`]
      const counts = engine.db.countFactsByScope()
      for (const proj of projects) {
        const count = counts.get(proj.scopeId) ?? 0
        const slugLabel = proj.legacySlug && proj.legacySlug !== proj.displayName ? ` (${proj.legacySlug})` : ''
        const originLabel = proj.canonicalOrigin ? ` [${proj.canonicalOrigin}]` : proj.rootPath ? ` — ${proj.rootPath}` : ''
        lines.push(`- ${proj.scopeId}: ${proj.displayName}${slugLabel} (${count} active facts)${originLabel}`)
      }
      return textResult(lines.join('\n'))
    }

    case 'memory_search': {
      const query = typeof args['query'] === 'string' ? args['query'].trim() : ''
      const scopeArg = typeof args['scope'] === 'string' ? args['scope'] : 'all'
      const rawLimit = typeof args['limit'] === 'number' ? args['limit'] : 8
      const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 25)
      const kind = typeof args['kind'] === 'string' ? toMemoryKind(args['kind']) : undefined
      const tags = Array.isArray(args['tags']) ? args['tags'].filter((t): t is string => typeof t === 'string') : []
      const includeHistory = args['includeHistory'] === true
      const resolvedProj = await resolveProjectScopeId(engine, args['projectRoot'], args['projectSlug'])

      const scopeIds: string[] = []
      if ((scopeArg === 'all' || scopeArg === 'project') && resolvedProj !== undefined) scopeIds.push(resolvedProj.scopeId)
      if (scopeArg === 'all' || scopeArg === 'global') scopeIds.push('global')
      if (scopeIds.length === 0) return textResult('No memories available in the requested scope.')

      const hits = await engine.searchFacts(query, {
        scopeIds,
        limit,
        ...kind !== undefined ? { kinds: [kind] as readonly MemoryKind[] } : {},
        ...tags.length > 0 ? { tags } : {},
        ...includeHistory ? { includeHistory: true } : {},
      })
      if (hits.length === 0) {
        const vocab = query.length === 0 ? [] : engine.suggestVocabulary(scopeIds, 12)
        const hintLine = vocab.length === 0 ? '' : `\nAliases/tags in store: ${vocab.join(', ')}`
        return textResult(`No memories matched ${JSON.stringify(query)}.${hintLine}`)
      }
      const renderer = args['compact'] === true ? renderCompactHit : renderRetrievalHit
      return textResult([`${hits.length} memories:`, ...hits.map((h, i) => renderer(h, i))].join('\n'))
    }

    case 'memory_read': {
      const id = typeof args['id'] === 'string' ? args['id'].trim() : ''
      if (id.length === 0) return textResult('memory_read requires a non-empty id.', true)
      const resolvedProj = await resolveProjectScopeId(engine, args['projectRoot'], args['projectSlug'])
      const explicitScope = args['scope'] === 'global' ? 'global' : args['scope'] === 'project' ? resolvedProj?.scopeId : undefined
      const fact = explicitScope !== undefined
        ? engine.readFact(id, explicitScope)
        : ((resolvedProj !== undefined ? engine.readFact(id, resolvedProj.scopeId) : undefined) ?? engine.readFact(id))
      if (fact === undefined) return textResult(`Memory not found: ${id}`, true)
      return textResult(renderFactDetail(fact))
    }

    case 'memory_write': {
      const scope = args['scope'] === 'global' || args['scope'] === 'project' ? args['scope'] : undefined
      const rawTitle = typeof args['title'] === 'string' ? args['title'].trim() : ''
      const rawBody = typeof args['body'] === 'string' ? args['body'].trim() : ''
      if (scope === undefined) return textResult('memory_write requires scope ("global" or "project").', true)
      if (rawTitle.length === 0 || rawBody.length === 0) return textResult('memory_write requires non-empty title and body.', true)

      const resolvedProj = scope === 'project'
        ? await resolveProjectScopeId(engine, args['projectRoot'], args['projectSlug'])
        : undefined
      if (scope === 'project' && resolvedProj === undefined) {
        return textResult('memory_write with scope="project" requires projectRoot or projectSlug.', true)
      }

      const asOf = parseOptionalTimestamp(args['asOf'])
      if (typeof args['asOf'] === 'string' && args['asOf'].trim().length > 0 && asOf === undefined) {
        return textResult('memory_write asOf must be an ISO date or epoch ms.', true)
      }
      const res = await engine.writeFact({
        scope,
        ...resolvedProj !== undefined ? { scopeId: resolvedProj.scopeId } : {},
        title: rawTitle,
        body: rawBody,
        tags: Array.isArray(args['tags']) ? args['tags'].filter((t): t is string => typeof t === 'string') : [],
        ...Array.isArray(args['keys']) ? { keys: args['keys'].filter((k): k is string => typeof k === 'string') } : {},
        ...typeof args['entity'] === 'string' ? { entity: args['entity'] } : {},
        ...Array.isArray(args['aliases']) ? { aliases: args['aliases'].filter((a): a is string => typeof a === 'string') } : {},
        ...typeof args['kind'] === 'string' ? { kind: toMemoryKind(args['kind']) } : {},
        ...typeof args['appliesTo'] === 'string' ? { appliesTo: args['appliesTo'] } : {},
        ...typeof args['durability'] === 'string' ? { durability: toMemoryDurability(args['durability']) } : {},
        ...asOf !== undefined ? { asOf } : {},
        ...typeof args['pinned'] === 'boolean' ? { pinned: args['pinned'] } : {},
        ...typeof args['permanent'] === 'boolean' ? { permanent: args['permanent'] } : {},
        source: 'tool',
      }, resolvedProj?.identity ?? GLOBAL_SCOPE)

      if (options.denseEnabled) {
        try {
          await warmFactVectors(engine.db, { enabled: true, url: options.denseUrl, model: options.denseModel }, 8, AbortSignal.timeout(2_500))
        } catch {
          // best-effort vector warming on write
        }
      }

      return textResult(`${res.action === 'created' ? 'Remembered' : res.action === 'superseded' ? 'Superseded & updated' : 'Updated'} ${res.fact.scopeId} memory "${res.fact.title}" (id=${res.fact.id}).`)
    }

    case 'memory_timeline': {
      const target = typeof args['target'] === 'string' ? args['target'].trim() : ''
      if (!target) return textResult('memory_timeline requires target.', true)
      const resolvedProj = await resolveProjectScopeId(engine, args['projectRoot'], args['projectSlug'])
      const scopeIds = resolvedProj !== undefined ? [resolvedProj.scopeId, 'global'] : undefined
      const chain = engine.timeline(target, scopeIds)
      if (chain.length === 0) return textResult(`No timeline records found for ${JSON.stringify(target)}.`)
      return textResult(chain.map((f) => {
        const from = new Date(f.validFrom).toISOString().slice(0, 10)
        const to = f.validTo !== undefined ? new Date(f.validTo).toISOString().slice(0, 10) : 'present'
        return `- [${from} -> ${to}] ${f.title} (id=${f.id}): ${f.body}`
      }).join('\n'))
    }

    case 'memory_episodes': {
      const query = typeof args['query'] === 'string' ? args['query'].trim() : ''
      if (!query) return textResult('memory_episodes requires query.', true)
      const limit = typeof args['limit'] === 'number' ? Math.min(Math.max(Math.trunc(args['limit']), 1), 12) : 4
      const resolvedProj = await resolveProjectScopeId(engine, args['projectRoot'], args['projectSlug'])
      const scopeIds = resolvedProj !== undefined ? [resolvedProj.scopeId, 'global'] : undefined
      const episodes = engine.searchEpisodes(query, { ...scopeIds !== undefined ? { scopeIds } : {}, limit })
      if (episodes.length === 0) return textResult(`No episodic turns matched ${JSON.stringify(query)}.`)
      return textResult(episodes.map((ep, i) => `(${i + 1}) session=${ep.sessionId} @seq ${ep.anchorSeq}\n${ep.text}`).join('\n\n'))
    }

    case 'memory_commitments': {
      const id = typeof args['id'] === 'string' ? args['id'].trim() : ''
      const rawStatus = typeof args['status'] === 'string' ? args['status'].trim() : undefined
      if (rawStatus !== undefined && !VALID_COMMITMENT_STATUSES.has(rawStatus as CommitmentStatus)) {
        return textResult(`Invalid commitment status: ${rawStatus} (expected open, waiting, done, or dropped).`, true)
      }
      const status = rawStatus as CommitmentStatus | undefined
      const text = typeof args['text'] === 'string' ? args['text'].trim() : ''
      if (id.length > 0 && status !== undefined) {
        const updated = await engine.transitionCommitment(id, status)
        return updated === undefined ? textResult(`Commitment not found: ${id}`, true) : textResult(`Updated ${updated.id} -> ${updated.status}.`)
      }
      if (text.length > 0) {
        const row = await engine.upsertCommitment({ scopeId: 'global', text, ...status !== undefined ? { status } : {} })
        return textResult(`Recorded commitment "${row.text}" (id=${row.id}).`)
      }
      const list = engine.listCommitments({ statuses: ['open', 'waiting'] })
      return textResult(list.length === 0 ? 'No open commitments.' : list.map((c) => `- [${c.status}] ${c.text} (id=${c.id})`).join('\n'))
    }

    default:
      return textResult(`Unknown tool: ${name}`, true)
  }
}

export async function handleMcpRequest(
  request: JsonRpcRequest,
  options: McpServerOptions,
  engine?: MemoryEngine,
): Promise<JsonRpcResponse | undefined> {
  const id = request.id
  const isNotification = id === undefined
  const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id: id ?? null, result })
  const fail = (code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

  switch (request.method) {
    case 'initialize': {
      const requested = typeof request.params?.['protocolVersion'] === 'string'
        ? request.params['protocolVersion']
        : DEFAULT_PROTOCOL_VERSION
      return ok({
        protocolVersion: requested,
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-cross-memory', version: PKG_VERSION },
      })
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return undefined
    case 'ping':
      return isNotification ? undefined : ok({})
    case 'tools/list':
      return ok({ tools: MCP_TOOLS })
    case 'tools/call': {
      const owned = engine ?? buildEngine(options)
      const toolName = typeof request.params?.['name'] === 'string' ? request.params['name'] : ''
      const toolArgs = typeof request.params?.['arguments'] === 'object' && request.params['arguments'] !== null
        ? request.params['arguments'] as Record<string, unknown>
        : {}
      try {
        const result = await executeTool(toolName, toolArgs, owned, options)
        return ok(result)
      } catch (error) {
        return ok(textResult(`Error: ${error instanceof Error ? error.message : String(error)}`, true))
      } finally {
        if (engine === undefined) owned.close()
      }
    }
    default:
      return isNotification ? undefined : fail(-32601, `Method not found: ${request.method}`)
  }
}

export function startStdioServer(options: McpServerOptions = defaultMcpOptions()): void {
  const engine = buildEngine(options)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let pending = Promise.resolve()
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let parsed: JsonRpcRequest
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`)
      return
    }
    pending = pending.then(async () => {
      const response = await handleMcpRequest(parsed, options, engine)
      if (response !== undefined) process.stdout.write(`${JSON.stringify(response)}\n`)
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`dsh-cross-memory-mcp error: ${msg}\n`)
    })
  })
  rl.on('close', () => {
    void pending.finally(() => engine.close())
  })
}

const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isDirectRun) startStdioServer()
