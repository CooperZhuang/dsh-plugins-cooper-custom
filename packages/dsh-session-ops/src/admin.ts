/**
 * `dsh-session-ops` 的**删除半边**（原 `dsh-session-admin` 插件的 Host 半边）。
 *
 * 这一半的代码搬自原 `dsh-session-admin` 的 `lib/index.js`，只有四处差异：
 *   - 插件 entry 的 `name` / `inject` / `SETTINGS_NS` / `Config` / `resolveConfig` / `apply`
 *     上移到 `lib/index.js`——合并后的包只有一个 entry、一份配置 schema、一个 `apply`；
 *   - `API_PREFIX` 改名 `ADMIN_API_PREFIX`（搬迁半边占着 `MOVE_API_PREFIX`）；
 *   - 配置键 `allowHosts` 改名 `adminAllowHosts`（两半的信任栅栏语义不同，见 `lib/index.js`）；
 *   - 原 `apply` 里"建配置/建日志/订阅 volatile/看 enabled"那段上移到入口，剩下的接线
 *     成为 `mountAdmin(ctx, config, log)`。
 * 其余一字未动：扫描与范围筛选、逐条守卫、`/session-admin/api` 的方法表、
 * `session_admin` 工具定义、Host 头版信任栅栏，连注释都保持原样。
 *
 * 能力：把会话的持久化数据真正从磁盘移除。一个会话在磁盘上最多占三处：
 *   - `<home>/sessions/<项目目录键>/<session-id>/`   ← 会话日志（jsonl.zstd）
 *   - `<home>/storages/session_projcache/sessions/<session-id>.json` ← 投影缓存
 *   - `<home>/rewind-snapshots/<session-id>/`        ← 回退快照（可有可无）
 * 三处一起删，并顺手清掉因此变空的项目目录。
 *
 * 另外对外提供一条**只读**探针 `/session-admin/api/health`：一次 `sessionPersistence.stat()`
 * 返回某条会话的日志路径、字节数、压缩格式、格式分类、工作区归属与驻留/运行状态，供
 * 会话面板的「会话日志」section 使用。它**不整读日志**（`readStoredLog` 会把整条 zstd
 * 帧链解压），也不做全量扫描。
 *
 * 刻意零 `@deepseek-ai/*` 运行时依赖：只用 Node 内置模块和一份 schemastery 配置
 * schema。工具注册用普通对象（与 `dsh-subagent-in-process-driver` 同款），不做
 * `defineTool` 导入——profile 的 node_modules 里未必解析得到 `@deepseek-ai/dsh-tools`。
 * 代价是 `parameters` / `output.schema` 都必须自己写成**已编译的 JSON Schema**：
 * register 不做编译，只把对象原样透传给 provider（详见 `TOOL_PARAMETERS` 注释）。
 *
 * @module dsh-session-ops/admin
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { SessionHeader } from './store/frames.js'
import { readSessionHeader } from './store/frames.js'
import { dshHome } from './store/host.js'
import type { LogFn } from './store/host.js'
import { createApiHandler } from './store/http.js'
import type { HttpRequest } from './store/http.js'
import { decodeProjectKey } from './store/paths.js'
import {
  releaseSessionEverywhere,
  residentSessionIds,
  runningSessionIds,
  workspaceOwningSession,
} from './store/registry.js'
import type { WorkspaceRegistryLike } from './store/registry.js'
import { messageOf } from './store/util.js'
import type { SessionOpsConfig } from './index.js'

/** HTTP 路由前缀（两半各一条，合并后仍然分开）。 */
export const ADMIN_API_PREFIX = '/session-admin/api'

// ---------------------------------------------------------------------------
// 日志 / $DSH_HOME（实现在共享的 `lib/store/host.js`）
// ---------------------------------------------------------------------------

/**
 * `$DSH_HOME`（环境变量优先，默认 `~/.dsh`）。
 *
 * 实现在 `lib/store/host.js`——它与搬迁半边用的是同一份；
 * 这里再导出，保持本仓库的公开面不变。
 */
export { dshHome }

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

/**
 * 把 `sessions/` 下的项目目录键还原成路径。
 *
 * 实现在 `lib/store/paths.js`：它与搬迁半边的 `projectKey`
 * 是同一套规则的两个方向，规则只该有一份。这里再导出，保持本仓库的公开面不变。
 */
export { decodeProjectKey }


/** 路径是否落在某个根目录内部（防目录穿越）。 */
export function isInside(root: string, candidate: string): boolean {
  const r = resolve(root)
  const c = resolve(candidate)
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep)
}

// ---------------------------------------------------------------------------
// 会话头
// ---------------------------------------------------------------------------

/*
 * 会话头的读取（文件名过滤、zstd 解压、首行 JSON、`路径:mtime:size` 缓存）已经搬到
 * 共享包的 `readSessionHeader`：它与 `dsh-session-move` 的帧级读取器共用同一套
 * 「什么算会话日志」的判定（`isSessionLogFile`）。
 *
 * 使用约定（两边一致）：解压失败（截断、缺 zstd 支持、文件根本不存在）返回
 * `undefined`，调用方按「未知」处理——不要在这里抛。
 */

// ---------------------------------------------------------------------------
// 扫描
// ---------------------------------------------------------------------------

/** `storages/workspace.json` 里本模块用到的部分（宿主私有格式）。 */
interface WorkspaceJson {
  tables?: {
    workspaces?: Record<string, {
      path?: unknown
      title?: unknown
      sessionIds?: unknown
      defaultEnvironmentId?: unknown
    }>
    environments?: Record<string, { resources?: unknown }>
  }
  global?: { archivedSessionIds?: unknown }
}

/** 从 `workspace.json` 重新组装出来的一行工作区视图。 */
interface WorkspaceRow {
  workspaceId: string
  path?: unknown
  title?: unknown
  sessionIds: unknown[]
}

/** {@link readWorkspace} 的索引结果。 */
interface WorkspaceIndex {
  workspaces: WorkspaceRow[]
  accounted: Set<unknown>
  archived: Set<unknown>
  byId?: Map<unknown, WorkspaceRow>
}

/** 读取工作区注册表；缺失或损坏时退化成「没有工作区」。 */
function readWorkspace(home: string): WorkspaceIndex {
  const file = join(home, 'storages', 'workspace.json')
  const empty: WorkspaceIndex = { workspaces: [], accounted: new Set(), archived: new Set() }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as WorkspaceJson
    const byId = new Map<unknown, WorkspaceRow>()
    const accounted = new Set<unknown>()
    const workspaces: WorkspaceRow[] = []
    const environments = parsed?.tables?.environments ?? {}
    for (const [workspaceId, workspace] of Object.entries(parsed?.tables?.workspaces ?? {})) {
      const sessionIds = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
      // 注意：workspace.json 里的工作区对象自身不带 id，它只存在于外层键上，
      // 所以这里必须重新组装一份带 workspaceId 的视图再进索引——直接存原始对象
      // 会让所有工作区守卫静默失效（owner.workspaceId === undefined）。
      // 0.4 的 workspace 存储域是版本 3：目录从默认环境的第一个资源读，
      // 旧版本记录里的 `path` 只作为降级兜底。
      const environmentId = typeof workspace.defaultEnvironmentId === 'string' ? workspace.defaultEnvironmentId : undefined
      const resources = environmentId === undefined ? undefined : environments[environmentId]?.resources
      const primary = Array.isArray(resources) ? resources[0] as { kind?: unknown; path?: unknown } | undefined : undefined
      const path = primary?.kind === 'dir' && typeof primary.path === 'string'
        ? primary.path
        : workspace.path
      const view: WorkspaceRow = { workspaceId, path, title: workspace.title, sessionIds }
      for (const id of sessionIds) {
        accounted.add(id)
        byId.set(id, view)
      }
      workspaces.push(view)
    }
    const archived = new Set<unknown>(
      Array.isArray(parsed?.global?.archivedSessionIds) ? parsed.global.archivedSessionIds : [],
    )
    return { workspaces, accounted, archived, byId }
  } catch {
    return empty
  }
}

/** 会话目录的 mtime——轻量扫描时用作 `updatedAt` 的替代。 */
function dirMtime(dir: string): number {
  try {
    return statSync(dir).mtimeMs
  } catch {
    return 0
  }
}

/** 一个会话目录的磁盘占用。 */
interface DiskUsage {
  bytes: number
  files: number
  updatedAt: number
}

/** 为一个会话目录算出磁盘占用。 */
function measure(dir: string): DiskUsage {
  let bytes = 0
  let files = 0
  let newest = 0
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop() as string
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(child)
        continue
      }
      try {
        const stat = statSync(child)
        bytes += stat.size
        files += 1
        if (stat.mtimeMs > newest) newest = stat.mtimeMs
      } catch {
        /* 单个文件读不到就跳过 */
      }
    }
  }
  return { bytes, files, updatedAt: newest }
}

/** 扫描出来的一条会话记录。 */
export interface SessionRecord {
  id: string
  dir: string
  project: string
  cwd: string | null
  title: string | null
  origin: string | null
  parentSessionId: string | null
  isSeeded: boolean | null
  headerReadable: boolean
  workspaceId: string | null
  workspaceTitle: string | null
  ungrouped: boolean
  archived: boolean
  subagent: boolean
  cwdMissing: boolean
  temp: boolean
  bytes: number
  files: number
  updatedAt: number
  hasProjCache: boolean
  hasRewind: boolean
}

/** {@link SessionAdmin.scan} 的选项。 */
export interface ScanOptions {
  /** `false` 跳过逐会话的体积统计（只要个数的调用方用它压开销）。 */
  measure?: boolean
}

/** {@link SessionAdmin.select} 的范围查询。 */
export interface SelectQuery {
  scope?: string
  cwdPrefix?: string
  search?: string
}

/** {@link SessionAdmin.remove} 的选项。 */
export interface RemoveOptions {
  dryRun?: boolean
  includeWorkspace?: boolean
  includeArchived?: boolean
  includeSubagent?: boolean
  includeLive?: boolean
  /** **正在跑**、因此现在不能删的 id 集合。 */
  live?: Set<string>
  callerSessionId?: string
  maxBatch?: number
}

/** {@link SessionAdmin.remove} 里逐条的结果。 */
export interface RemoveResult {
  id: string
  status: 'skipped' | 'would-remove' | 'failed' | 'removed'
  reason?: string
  bytes?: number
}

/** {@link SessionAdmin.remove} 的汇总。 */
export interface RemoveReport {
  /** 早退（目标集合为空）时这个键不存在——与改动前的返回形状一致。 */
  dryRun?: boolean
  removed: number
  reclaimed: number
  pruned: string[]
  results: RemoveResult[]
}

/**
 * {@link SessionAdmin.probe} 的结论：一条会话现在能不能删、不能删的理由。
 *
 * `reason` 与 {@link RemoveResult.reason} 同一套取值，客户端直接用同一张文案表。
 */
export interface ProbeVerdict {
  sessionId: string
  removable: boolean
  reason?: string
}

/** {@link createSessionAdmin} 的选项。 */
export interface CreateSessionAdminOptions {
  /** DSH 主目录（默认 `dshHome()`）。 */
  home?: string
  /** 视为「临时目录」的前缀。 */
  tempRoots?: string[]
  /** 删文件**之前**把一个会话从登记表里摘掉的异步回调。 */
  releaseSession?: (sessionId: string) => Promise<unknown>
}

/** projcache 里的一条摘要（标题 / cwd 的兜底来源）。 */
interface ProjCacheSummary {
  found: boolean
  cwd: string | undefined
  title: string | null
}

/** `storages/session_projcache/sessions/<id>.json` 里本模块用到的部分。 */
interface ProjCacheJson {
  record?: {
    identity?: { cwd?: unknown; createdAt?: unknown }
    rows?: { title?: { val?: unknown } }
  }
}

/** 会话管理员（扫描 / 过滤 / 删除三个入口）。 */
export interface SessionAdmin {
  home: string
  sessionsRoot: string
  projcacheRoot: string
  rewindRoot: string
  scan(options?: ScanOptions): SessionRecord[]
  select(records: SessionRecord[], query?: SelectQuery): SessionRecord[]
  remove(ids: string[], options?: RemoveOptions): Promise<RemoveReport>
  probe(id: string, options?: RemoveOptions): ProbeVerdict
}

/**
 * 构造一个会话管理员。所有根目录都可注入，便于在测试里指向沙箱。
 * @param options - `home`（DSH 主目录）、`tempRoots`（视为「临时目录」的前缀）、
 *   `releaseSession`（删文件**之前**把一个会话从登记表里摘掉的异步回调；见 `remove`）。
 * @returns 扫描 / 过滤 / 删除三个入口。
 */
export function createSessionAdmin(options: CreateSessionAdminOptions = {}): SessionAdmin {
  const home = options.home ?? dshHome()
  const sessionsRoot = join(home, 'sessions')
  const projcacheRoot = join(home, 'storages', 'session_projcache', 'sessions')
  const rewindRoot = join(home, 'rewind-snapshots')
  const tempRoots = options.tempRoots ?? [tmpdir()]
  const releaseSession = typeof options.releaseSession === 'function' ? options.releaseSession : async () => {}
  const headerCache = new Map<string, SessionHeader | undefined>()

  /**
   * 扫描磁盘上的全部会话。
   * @param options2 - `measure: false` 跳过逐会话的体积统计（要遍历每个会话目录，
   *   是这里最贵的一步）。角标那种「只要个数」的调用方用它把开销压到最低，
   *   代价是 `bytes` / `files` 为 0、`updatedAt` 退化成目录 mtime。
   * @returns 每个会话一条记录，按更新时间从新到旧。
   */
  function scan(options2: ScanOptions = {}): SessionRecord[] {
    const measureBytes = options2.measure !== false
    const workspace = readWorkspace(home)
    const temps = tempRoots.map((root) => resolve(root).toLowerCase())
    const records: SessionRecord[] = []
    let projects: string[] = []
    try {
      projects = readdirSync(sessionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      return []
    }
    for (const project of projects) {
      const projectDir = join(sessionsRoot, project)
      let sessionDirs
      try {
        sessionDirs = readdirSync(projectDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      } catch {
        continue
      }
      for (const id of sessionDirs) {
        const dir = join(projectDir, id)
        const header = readSessionHeader(dir, headerCache)
        const cached = readProjCache(id)
        const cwd = header?.cwd ?? cached.cwd ?? decodeProjectKey(project)
        const measured = measureBytes ? measure(dir) : { bytes: 0, files: 0, updatedAt: dirMtime(dir) }
        const owner = workspace.byId?.get(id)
        const cwdMissing = cwd === undefined || cwd === '' || !existsSync(cwd)
        records.push({
          id,
          dir,
          project,
          cwd: cwd ?? null,
          title: cached.title ?? null,
          origin: header?.origin ?? null,
          parentSessionId: header?.parentSession ?? null,
          isSeeded: header?.isSeeded ?? null,
          headerReadable: header !== undefined,
          workspaceId: owner?.workspaceId ?? null,
          workspaceTitle: (owner?.title as string | null | undefined) ?? null,
          ungrouped: owner === undefined,
          archived: workspace.archived.has(id),
          subagent: header?.origin === 'subagent',
          cwdMissing,
          temp:
            cwdMissing ||
            (cwd !== undefined && temps.some((root) => cwd.toLowerCase().startsWith(root))),
          bytes: measured.bytes,
          files: measured.files,
          updatedAt: measured.updatedAt,
          hasProjCache: cached.found,
          hasRewind: existsSync(join(rewindRoot, id)),
        })
      }
    }
    records.sort((a, b) => b.updatedAt - a.updatedAt)
    return records
  }

  /** projcache 里的一条摘要（标题 / cwd 的兜底来源）。 */
  function readProjCache(id: string): ProjCacheSummary {
    const file = join(projcacheRoot, `${id}.json`)
    if (!existsSync(file)) return { found: false, cwd: undefined, title: null }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as ProjCacheJson
      const record = parsed?.record ?? {}
      const title = record?.rows?.title?.val
      return {
        found: true,
        // 投影缓存是宿主私有格式：这里不做类型校验，非字符串的 cwd 会在调用方
        // 被「目录是否存在」那一步自然淘汰（与改动前的行为一致）。
        cwd: record?.identity?.cwd as string | undefined,
        title: typeof title === 'string' && title !== '' ? title : null,
      }
    } catch {
      return { found: true, cwd: undefined, title: null }
    }
  }

  /**
   * 按范围筛选会话。
   *
   * `ungrouped` 刻意与侧边栏的「未分组」**逐行等价**：DSH 的列表会隐藏子代理行与
   * 归档行，所以这里也必须排掉它们，否则面板上显示 172 条而侧边栏只有 110 条，
   * 两边对不上号，批量删除就会比用户以为的多删 62 个。要动那两类，用它们自己的
   * 范围（`archived` / `subagent`）。
   * @param records - `scan()` 的结果。
   * @param query - `scope` / `cwdPrefix` / `search`。
   * @returns 命中的记录。
   */
  function select(records: SessionRecord[], query: SelectQuery = {}): SessionRecord[] {
    const scope = query.scope ?? 'all'
    const prefix = query.cwdPrefix === undefined ? null : resolve(query.cwdPrefix).toLowerCase()
    const search = query.search === undefined ? null : String(query.search).toLowerCase()
    return records.filter((record) => {
      if (scope === 'ungrouped' && (!record.ungrouped || record.archived || record.subagent)) return false
      if (scope === 'temp' && !record.temp) return false
      if (scope === 'archived' && !record.archived) return false
      if (scope === 'subagent' && !record.subagent) return false
      if (scope === 'orphan' && record.hasProjCache) return false
      if (prefix !== null) {
        if (record.cwd === null) return false
        if (!record.cwd.toLowerCase().startsWith(prefix)) return false
      }
      if (search !== null) {
        const haystack = `${record.title ?? ''} ${record.cwd ?? ''} ${record.id}`.toLowerCase()
        if (!haystack.includes(search)) return false
      }
      return true
    })
  }

  /**
   * 一条会话现在不能删的理由；能删返回 `undefined`。
   *
   * `remove()`（真删）与 `probe()`（菜单预演）共用这一处判定，顺序也一致：
   * 两处若各写一遍，「菜单里显示可删、点下去却被拒」就会成为常态。
   *
   * `live` 是「**正在跑**」的集合，不是「Host 仍挂着」的集合。这个区分是必需的：
   *
   * 会话在创建 agent 时被 enter（dsh-agent-loop/index.js:1714），而 agent 只在被
   * dispose 时才 detach —— 长期运行的 `dsh web` 里，只要碰过就基本一直挂着。若把
   * 「挂着」当作不可删，删除功能（以及待删除队列）在真实使用中会永久失效。
   *
   * 那为什么删「挂着但空闲」的是安全的？因为删除会移除**整个会话目录**，而持久化
   * 的追加写是 `open(path, "a")`（dsh-session-persistence-jsonl/index.js:3049）：
   * 它只在文件不存在时创建文件，**不会创建父目录**。目录已经没了，于是后续写入直接
   * 拿到 ENOENT 并失败——一个响亮、局部的错误，而不是生成一个「无头日志」把整个
   * profile 的启动搞崩（那才是真正要避免的结局）。已实测该 open 语义。
   *
   * @param record - 目标会话的扫描记录。
   * @param id - 目标会话 id。
   * @param live - 正在跑一轮的会话集合。
   * @param options2 - 同一份 `RemoveOptions`（放行开关与 `callerSessionId`）。
   * @param removed - 本批已经删掉多少条（只为 `batch-limit`）。
   * @returns 拒绝理由，或 `undefined` 表示可删。
   */
  function refusalOf(
    record: SessionRecord,
    id: string,
    live: Set<string>,
    options2: RemoveOptions,
    removed: number,
  ): string | undefined {
    if (options2.callerSessionId !== undefined && id === options2.callerSessionId) return 'caller-session'
    if (live.has(id) && options2.includeLive !== true) return 'running-session'
    if (record.workspaceId !== null && options2.includeWorkspace !== true) return 'workspace-session'
    if (record.archived && options2.includeArchived !== true) return 'archived-session'
    if (record.subagent && options2.includeSubagent !== true) return 'subagent-session'
    if (removed >= (options2.maxBatch ?? 200)) return 'batch-limit'
    // 目录穿越防线：会话目录必须真的在 sessions/ 里。
    if (!isInside(sessionsRoot, record.dir)) return 'outside-sessions-root'
    return undefined
  }

  /**
   * 单条会话的删除预演：只读、毫秒级。
   *
   * 为什么要有它：菜单的 `resolve` 有 1 s 预算（`resolutionTimeoutMs`，超时整项被丢弃）。
   * 用整表 `delete` dryRun 做预演，要把每个会话目录的体积都走一遍（本机 391 条 ≈ 3.6 s），
   * 于是「删除会话…」在菜单里时有时无。这里只做 `scan({ measure: false })`（readdir +
   * 已缓存的会话头），毫秒级完成，判定与 `remove()` 逐条一致。
   *
   * 真正的删除仍然在 `remove()` 里重新过一遍守卫：预演不是执行许可。
   *
   * @param id - 目标会话 id。
   * @param options2 - 放行开关、正在跑的集合与 `callerSessionId`（与 `remove` 同形）。
   * @returns 可删与否，以及不能删的理由。
   */
  function probe(id: string, options2: RemoveOptions = {}): ProbeVerdict {
    const record = scan({ measure: false }).find((entry) => entry.id === id)
    if (record === undefined) return { sessionId: id, removable: false, reason: 'not-found' }
    const reason = refusalOf(record, id, options2.live ?? new Set<string>(), options2, 0)
    return reason === undefined ? { sessionId: id, removable: true } : { sessionId: id, removable: false, reason }
  }

  /**
   * 删除若干会话的持久化数据。
   *
   * 每条要么被删掉，要么带着一个明确的拒绝理由留下——调用方拿到的是逐条的账，
   * 不是一个布尔值。
   *
   * 删文件**之前**会先 `await releaseSession(id)`（见 `createSessionAdmin` 的
   * `releaseSession` 选项）：登记表里对会话的引用必须赶在目录消失前摘掉，否则就是
   * 一条谁也看不见、只会在被选中时炸成 ENOENT 的悬空引用。摘失败的那条不删文件。
   *
   * @param ids - 目标会话 id。
   * @param options2 - `dryRun` / `includeWorkspace` / `includeArchived` /
   *   `includeSubagent` / `includeLive` / `live`（**正在跑**、因此现在不能删的 id 集合）/
   *   `callerSessionId` / `maxBatch`。
   * @returns 逐条结果与汇总。
   */
  async function remove(ids: string[], options2: RemoveOptions = {}): Promise<RemoveReport> {
    const records = new Map(scan().map((record) => [record.id, record]))
    const live = options2.live ?? new Set<string>()
    const maxBatch = options2.maxBatch ?? 200
    const dryRun = options2.dryRun === true
    const results: RemoveResult[] = []
    let removed = 0
    let reclaimed = 0

    for (const id of ids) {
      const record = records.get(id)
      if (record === undefined) {
        results.push({ id, status: 'skipped', reason: 'not-found' })
        continue
      }
      const refused = refusalOf(record, id, live, { ...options2, maxBatch }, removed)
      if (refused !== undefined) {
        results.push({ id, status: 'skipped', reason: refused })
        continue
      }
      if (dryRun) {
        results.push({ id, status: 'would-remove', bytes: record.bytes })
        removed += 1
        reclaimed += record.bytes
        continue
      }
      /*
       * 摘登记表**必须早于删文件**。
       *
       * `workspace.json` 里有三处会记住会话：工作区的成员表、归档集合、置顶集合。
       * 删日志不碰它们中的任何一个，残留平时也看不见——直到有人选中那条死行、
       * 去打开已经不存在的日志，才炸成 ENOENT（并且是「本轮运行失败」这种
       * 让人摸不着头脑的样子）。
       *
       * 更关键的是顺序：`Workspace.sessionIds` 是**按会话头索引过滤过的视图**，
       * 目录一删，成员关系就再也查不到，残留也就永远摘不掉了。
       *
       * 摘不掉就不删：留下一条有据可查的失败，好过制造一个悬空引用。
       */
      try {
        await releaseSession(id)
      } catch (error) {
        results.push({ id, status: 'failed', reason: `workspace: ${messageOf(error)}` })
        continue
      }
      const errors: string[] = []
      try {
        rmSync(record.dir, { recursive: true, force: true })
      } catch (error) {
        errors.push(`sessions: ${messageOf(error)}`)
      }
      const cacheFile = join(projcacheRoot, `${id}.json`)
      if (existsSync(cacheFile)) {
        try {
          rmSync(cacheFile, { force: true })
        } catch (error) {
          errors.push(`projcache: ${messageOf(error)}`)
        }
      }
      const rewindDir = join(rewindRoot, id)
      if (existsSync(rewindDir) && isInside(rewindRoot, rewindDir)) {
        try {
          rmSync(rewindDir, { recursive: true, force: true })
        } catch (error) {
          errors.push(`rewind: ${messageOf(error)}`)
        }
      }
      if (errors.length > 0) {
        results.push({ id, status: 'failed', reason: errors.join('; ') })
        continue
      }
      results.push({ id, status: 'removed', bytes: record.bytes })
      removed += 1
      reclaimed += record.bytes
    }

    const pruned = dryRun ? [] : pruneEmptyProjects()
    return { dryRun, removed, reclaimed, pruned, results }
  }

  /** 清掉 `sessions/` 下因此变空的项目目录。 */
  function pruneEmptyProjects(): string[] {
    const pruned: string[] = []
    let projects
    try {
      projects = readdirSync(sessionsRoot, { withFileTypes: true }).filter((e) => e.isDirectory())
    } catch {
      return pruned
    }
    for (const entry of projects) {
      const dir = join(sessionsRoot, entry.name)
      try {
        if (readdirSync(dir).length === 0) {
          rmSync(dir, { recursive: true, force: true })
          pruned.push(entry.name)
        }
      } catch {
        /* 清不掉就留着 */
      }
    }
    return pruned
  }

  return { home, sessionsRoot, projcacheRoot, rewindRoot, scan, select, remove, probe }
}

// ---------------------------------------------------------------------------
// 浏览器信任栅栏
// ---------------------------------------------------------------------------

/** 拆出来的 `host[:port]`。 */
interface Authority {
  hostname: string
  /** 小写的完整 authority（含端口）。 */
  host: string
}

/** 拆 `host[:port]`（支持 `[::1]:3080` 形态）。 */
function parseAuthority(value: unknown): Authority | undefined {
  const text = String(value).trim()
  if (text === '') return undefined
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    if (end === -1) return undefined
    return { hostname: text.slice(1, end), host: text.toLowerCase() }
  }
  const colon = text.lastIndexOf(':')
  const hostname = colon === -1 ? text : text.slice(0, colon)
  if (hostname === '') return undefined
  return { hostname, host: text.toLowerCase() }
}

/** 本机回环字面量。 */
function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.endsWith('.localhost')
}

/** 配置里的额外 authority 是否覆盖该请求。 */
function isAllowedAuthority(authority: Authority, allowHosts: string[]): boolean {
  return allowHosts.some((entry) => {
    const parsed = parseAuthority(entry)
    if (parsed === undefined) return false
    return parsed.host === authority.host || parsed.hostname === authority.hostname
  })
}

/**
 * 判断一个请求是否有权访问本插件的路由。
 *
 * 本机 `dsh web` 常被绑到 `0.0.0.0`（局域网访问），所以「能连上端口」不等于
 * 「是这台机器上的人」：非回环 authority 默认一律拒绝，除非在配置的
 * `allowHosts` 里显式列出。同时拒绝 `sec-fetch-site: cross-site` 和跨源 Origin。
 *
 * **这份栅栏刻意留在本仓库**：`dsh-session-move` 那份按 socket 的 `remoteAddress`
 * 判断回环、`allowHosts` 只做精确字符串匹配，既不解析 authority 也不看
 * `sec-fetch-site`/`Origin`——两边语义不同，合并必然改掉其中一边的对外行为。
 * 共享包只提供路由骨架（`createApiHandler`），栅栏以回调形式传进去。
 * @param req - Node HTTP 请求。
 * @param allowHosts - 额外信任的 authority 列表。
 * @returns 是否放行。
 */
export function isTrustedRequest(req: HttpRequest, allowHosts: string[] = []): boolean {
  const rawHost = req?.headers?.host
  if (typeof rawHost !== 'string') return false
  const authority = parseAuthority(rawHost)
  if (authority === undefined) return false
  const remote = req.socket?.remoteAddress
  if (typeof remote === 'string' && remote.length > 0) {
    if (!isLoopback(remote) && !isAllowedAuthority(authority, allowHosts)) return false
  }
  if (!isLoopback(authority.hostname) && !isAllowedAuthority(authority, allowHosts)) return false
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers?.origin
  if (origin === undefined) return true
  try {
    // 头可能是数组（重复头）；`URL` 的入参本来就是字符串，这里按原语义做一次 ToString。
    return new URL(String(origin)).host.toLowerCase() === authority.host.toLowerCase()
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// HTTP 接口
// ---------------------------------------------------------------------------

/*
 * JSON 响应封装与请求体读取已经搬到共享包（`writeJson` / `readJsonBody`），路由骨架
 * 由 `createApiHandler` 提供。**两处差异按原样保留**，因为它们是对外可观测的：
 *   - 本插件的响应带 `content-length`（`contentLength: true`），move 那份不带；
 *   - 本插件的请求体是「宽松」读法（不 trim、不校验类型、空 body 返回 `{}`），
 *     move 那份要求必须是普通对象。
 */

/** 浏览器的列表/计数载荷（`GET` 时全是 query string，都是字符串）。 */
interface ListPayload extends SelectQuery {
  limit?: number
}

/** 浏览器的删除载荷（`POST` JSON 体）。 */
interface DeletePayload extends ListPayload {
  sessionIds?: string[]
  dryRun?: boolean
  includeWorkspace?: boolean
  includeArchived?: boolean
  includeSubagent?: boolean
  includeLive?: boolean
  callerSessionId?: string
}

/** 浏览器的单条删除预演载荷（右键菜单用；与 `DeletePayload` 的守卫开关同形）。 */
interface ProbePayload {
  sessionId?: string
  includeWorkspace?: boolean
  includeArchived?: boolean
  includeSubagent?: boolean
  includeLive?: boolean
  callerSessionId?: string
}

/** 进程内会话集合的两个查询（界面提示用，不做守卫）。 */
interface Holds {
  resident: () => Set<string>
  running: () => Set<string>
}

/** `health` 的载荷（浏览器半边 POST `{sessionId}`）。 */
interface HealthPayload {
  sessionId?: unknown
}

/**
 * `ctx.sessionPersistence.stat()` 返回快照里本模块用到的部分。
 *
 * 形状对应内核 0.2.3 的 `SessionPersistenceSnapshot`：`sizeBytes` / `formatStatus` /
 * `location` 都只有**落盘的实体工件**才有（尚未落盘的新会话或后端不暴露文件时为 undefined）。
 * 刻意声明成可选字段而不是照抄内核类型：本包对 `@deepseek-ai/*` 只做最小本地接口。
 */
export interface StoredSessionSnapshotLike {
  header?: Record<string, unknown> | undefined
  revision?: unknown
  /** 物理文件字节数（JSONL 后端）。 */
  sizeBytes?: unknown
  /** 头部格式分类（`'current'` / `'migration-required'`）。 */
  formatStatus?: unknown
  /** 逻辑事件数（后端能便宜给出时才有）。 */
  eventCount?: unknown
  /** 物理文件位置（JSONL 后端；未落盘的新会话没有）。 */
  location?: { kind?: unknown; path?: unknown } | undefined
}

/** `health` 用到的持久化后端子集（`ctx.sessionPersistence`）。 */
export interface SessionPersistenceStatLike {
  /**
   * 只读观察一条会话：一次 stat + 一次头部读，**不解压事件日志**。
   * 会话不存在时返回 undefined。
   *
   * 调用方必须写成 `persistence.stat(id)`：内核实现依赖 `this`
   * （`this.ensureRootEncoding()` / `this.tracker` / `this.findLog`），摘成游离
   * 函数调用会拿到 `this === undefined`，直接抛 TypeError。
   */
  stat?: ((sessionId: string) => Promise<StoredSessionSnapshotLike | undefined>) | undefined
  /** 压缩格式（jsonl 后端为 `'zstd'`；未压缩为空字符串）。 */
  compression?: unknown
}

/** `health` 的数据源：持久化后端 + 工作区归属查询。 */
export interface HealthSource {
  persistence?: SessionPersistenceStatLike | undefined
  /** 会话所属工作区 id；不属于任何工作区时 null。 */
  workspaceIdOf: (sessionId: string) => string | null
}

/** {@link SessionHealth} 里 `found:false` 的机器可读原因。 */
export type SessionHealthReason = 'not-found' | 'persistence-unavailable' | 'read-failed'

/**
 * 「本会话日志」的只读观察结果（`/session-admin/api/health` 的 `value`）。
 *
 * 一次 `sessionPersistence.stat()` 就够：**不 list、不 scan、不整读日志**。
 */
export interface SessionHealth {
  id: string
  /** 宿主上是否有这条会话的落盘工件。 */
  found: boolean
  /** 会话日志的物理路径；后端没有实体文件（未落盘）时为 null。 */
  path: string | null
  /** 会话日志所在目录（`dirname(path)`）；后端没有实体文件时为 null。 */
  dir: string | null
  /** 物理文件字节数；后端给不出时为 null。 */
  sizeBytes: number | null
  /** 压缩格式（`'zstd'` / `''` 未压缩）；后端不暴露时为 null。 */
  compression: string | null
  /** 头部格式分类（`'current'` / `'migration-required'`）；后端给不出时为 null。 */
  formatStatus: string | null
  /** 所属工作区 id；不属于任何工作区时为 null。 */
  workspaceId: string | null
  /** Host 进程里挂着这条会话。 */
  resident: boolean
  /** 这条会话正在跑一轮。 */
  running: boolean
  /** `found:false` 时的原因。 */
  reason?: SessionHealthReason
  /** `reason: 'read-failed'` 时的错误正文。 */
  message?: string
}

/**
 * 校验 `health` 的会话 id。
 *
 * 会话 id 是不透明标识，不允许带路径分隔符：`stat` 之后各后端会自己拼路径，这里先挡
 * 一道目录穿越（`../../x`）与明显非法的输入，让浏览器拿到 400 + 结构化错误，而不是
 * 一句后端抛出的裸异常。**不做 trim**——id 原样交给后端，避免"看起来一样其实不是同一条"。
 * @param value - 请求里的 `sessionId`。
 * @returns 合法 id。
 * @throws 类型/长度/路径分隔符不合法时抛 `Error`（路由层会包成 400）。
 */
function requireSessionId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('sessionId must be a string')
  if (value.length === 0) throw new Error('sessionId must not be empty')
  if (value.length > 512) throw new Error('sessionId is too long (max 512 characters)')
  if (value === '.' || value === '..' || value.includes('/') || value.includes('\\') || value.includes('\0')) {
    throw new Error('sessionId must not contain a path separator')
  }
  return value
}

/** 后端声明的压缩格式；拿不到就是 null（不猜一个默认值）。 */
function compressionOf(source: HealthSource): string | null {
  const value = source.persistence?.compression
  return typeof value === 'string' ? value : null
}

/** 界面提示用的驻留查询：服务缺失/抛错一律当作「不驻留」，不让面板整块失败。 */
function residentOf(holds: Holds, sessionId: string): boolean {
  try {
    return holds.resident().has(sessionId)
  } catch {
    return false
  }
}

/** 界面提示用的「在跑」查询：与 {@link residentOf} 同样的降级策略。 */
function runningOf(holds: Holds, sessionId: string): boolean {
  try {
    return holds.running().has(sessionId)
  } catch {
    return false
  }
}

/** 归属查询的安全包装：注册表缺失/抛错时按「不属于任何工作区」处理。 */
function workspaceIdOf(registry: WorkspaceRegistryLike | undefined, sessionId: string): string | null {
  try {
    if (registry === undefined || typeof registry.list !== 'function') return null
    const workspaces = registry.list()
    // 完整记账在 `workspace.record.sessionIds`；老实体没有 record 时退回过滤后的成员视图。
    const owner = workspaceOwningSession(workspaces, sessionId)
    if (owner !== undefined) return owner.id === undefined ? null : String(owner.id)
    for (const workspace of workspaces) {
      if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) {
        return workspace.id === undefined ? null : String(workspace.id)
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 只读地观察一条会话的日志工件。
 *
 * 只调用一次 `sessionPersistence.stat()`：**绝不整读日志**（`readStoredLog` 会把整个
 * zstd 帧链解压，一条几百 MB 的会话能卡住面板）。三种失败都收敛成结构化结果，
 * 分别给面板「没这条会话」「宿主不支持」「读取失败」三种话术。
 * @param sessionId - 请求里的会话 id（会先校验）。
 * @param source - 持久化后端与归属查询（见 {@link HealthSource}）。
 * @param holds - `{resident, running}`。
 * @returns 观察结果。
 * @throws 会话 id 不合法（交给路由层转 400）。
 */
export async function sessionHealth(
  sessionId: unknown,
  source: HealthSource,
  holds: Holds,
): Promise<SessionHealth> {
  const id = requireSessionId(sessionId)
  const base: SessionHealth = {
    id,
    found: false,
    path: null,
    dir: null,
    sizeBytes: null,
    compression: compressionOf(source),
    formatStatus: null,
    workspaceId: source.workspaceIdOf(id) ?? null,
    resident: residentOf(holds, id),
    running: runningOf(holds, id),
  }
  // 必须**在接收者上**调用：内核 JSONL 后端的 `stat` 是原型方法，方法体第一句读
  // `this.ensureRootEncoding()`（还有 `this.tracker` / `this.findLog`）。摘成游离函数
  // 再 `stat(id)` 会以 `this === undefined` 调用，抛
  // `Cannot read properties of undefined (reading 'ensureRootEncoding')`——
  // 0.2.4 的「会话日志」section 就是这么整块报「读取失败」的。
  const persistence = source.persistence
  if (typeof persistence?.stat !== 'function') {
    return { ...base, reason: 'persistence-unavailable' }
  }
  let snapshot: StoredSessionSnapshotLike | undefined
  try {
    snapshot = await persistence.stat(id)
  } catch (error) {
    return { ...base, reason: 'read-failed', message: messageOf(error) }
  }
  if (snapshot === undefined || snapshot === null) return { ...base, reason: 'not-found' }
  const path = typeof snapshot.location?.path === 'string' ? snapshot.location.path : null
  return {
    ...base,
    found: true,
    path,
    dir: path === null ? null : dirname(path),
    sizeBytes:
      typeof snapshot.sizeBytes === 'number' && Number.isFinite(snapshot.sizeBytes)
        ? snapshot.sizeBytes
        : null,
    formatStatus: typeof snapshot.formatStatus === 'string' ? snapshot.formatStatus : null,
  }
}

/** 打开一个目录的宿主动作（默认调用系统文件管理器；测试可替换）。 */
export type DirOpener = (dir: string) => Promise<void>

/**
 * 用系统文件管理器打开目录：macOS `open`、Windows `explorer`、其余 `xdg-open`。
 *
 * `detached + unref` 让子进程脱离 Host 的生命周期——面板点一下不该在 Host 里留下
 * 一个常驻子进程；只等 `spawn` 事件确认命令确实起来，不等它退出。
 * @returns 打开动作。
 */
export function systemDirOpener(): DirOpener {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
  return (dir: string) =>
    new Promise<void>((resolveOpen, rejectOpen) => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(command, [dir], { detached: true, stdio: 'ignore' })
      } catch (error) {
        rejectOpen(error)
        return
      }
      child.once('error', (error) => rejectOpen(error))
      child.once('spawn', () => {
        child.unref()
        resolveOpen()
      })
    })
}

/** 当前生效的打开动作；测试通过 {@link __setDirOpenerForTests} 替换。 */
let dirOpener: DirOpener = systemDirOpener()

/**
 * 仅供测试：替换/还原 {@link openSessionDir} 使用的系统打开动作。
 * @param opener - 假的打开动作；传 undefined 还原为真实实现。
 */
export function __setDirOpenerForTests(opener: DirOpener | undefined): void {
  dirOpener = opener ?? systemDirOpener()
}

/** `openDir` 的载荷（浏览器半边 POST `{sessionId}`）。 */
interface OpenDirPayload {
  sessionId?: unknown
}

/** `/session-admin/api/openDir` 的结果。 */
export interface OpenDirResult {
  ok: boolean
  /** 打开（或失败时想打开）的目录。 */
  dir?: string | null
  /** `ok:false` 的机器可读原因。 */
  reason?: 'not-found' | 'persistence-unavailable' | 'read-failed' | 'no-directory' | 'open-failed'
  /** `open-failed` 时的错误正文。 */
  message?: string
}

/**
 * 在系统文件管理器里打开一条会话的日志目录。
 *
 * 目录由 Host 从 `sessionPersistence.stat()` 的结果推导，**浏览器不能传任意路径**——
 * 这个动作只可能打开本机会话日志所在目录，不构成通用的「打开任意文件夹」接口。
 * @param sessionId - 请求里的会话 id（会先校验，非法时抛给路由层转 400）。
 * @param source - 持久化后端与归属查询。
 * @param holds - `{resident, running}`。
 * @returns 结构化结果（`ok` + `dir` / 失败原因）。
 */
export async function openSessionDir(
  sessionId: unknown,
  source: HealthSource,
  holds: Holds,
): Promise<OpenDirResult> {
  const health = await sessionHealth(sessionId, source, holds)
  if (health.found !== true) return { ok: false, reason: health.reason ?? 'not-found' }
  if (health.dir === null) return { ok: false, reason: 'no-directory' }
  try {
    await dirOpener(health.dir)
  } catch (error) {
    return { ok: false, reason: 'open-failed', message: messageOf(error), dir: health.dir }
  }
  return { ok: true, dir: health.dir }
}

/** `GET` 与 `POST` 共用的方法表。 */
function buildApi(
  admin: SessionAdmin,
  config: SessionOpsConfig,
  log: LogFn,
  holds: Holds,
  health: HealthSource,
) {
  return {
    /**
     * 浏览器半边需要的界面开关。
     *
     * 客户端读不到 Host 侧的部署配置，所以凡是「要不要渲染某个入口」这类决定，
     * 都得由 Host 显式告诉它。配置缺失或请求失败时客户端一律按「不渲染危险入口」
     * 处理，因此这里的默认值必须是安全的那一侧。
     */
    async config() {
      return {
        headerDeleteButton: config.headerDeleteButton === true,
        allowWorkspaceSessions: config.allowWorkspaceSessions === true,
        allowLiveSessions: config.allowLiveSessions === true,
        maxBatch: config.maxBatch,
      }
    },
    /**
     * 一条会话的只读日志工件摘要（会话面板「会话日志」section 用）。
     *
     * 刻意不走 `list()` / `scan()`：一次 `sessionPersistence.stat()` 只碰这一条会话的
     * 文件元数据，面板打开是 O(1) 次 stat，与这台机器上有多少条会话无关。
     * 会话不存在 / 宿主不支持 / 读取失败都返回 200 + `{found:false, reason}`；只有非法
     * id 会抛给路由层变成 400（结构化信封）。
     */
    async health(payload: HealthPayload) {
      return sessionHealth(payload?.sessionId, health, holds)
    },
    /**
     * 在系统文件管理器里打开一条会话的日志目录（会话面板「会话日志」的按钮）。
     *
     * 只按 sessionId 打开本机已知的会话目录，不接受任意路径；非法 id 走 400。
     */
    async openDir(payload: OpenDirPayload) {
      return openSessionDir(payload?.sessionId, health, holds)
    },
    /**
     * 只要个数的轻量查询，供电标这类高频调用方使用。
     *
     * 与 `list` 的区别是跳过体积统计——那一步要递归遍历每个会话目录，是扫描里
     * 最贵的部分。角标只关心「有多少条」，不需要知道它们多大。
     */
    async count(payload: ListPayload) {
      const records = admin.scan({ measure: false })
      return {
        total: records.length,
        matched: admin.select(records, payload).length,
        scope: payload?.scope ?? 'all',
      }
    },
    /**
     * 单条会话的删除预演（右键菜单用）。
     *
     * 菜单的 `resolve` 有 1 s 预算（`resolutionTimeoutMs`，超时整项被丢弃）。整表
     * `delete` dryRun 要把每个会话目录的体积都走一遍（本机 391 条 ≈ 3.6 s），于是
     * 「删除会话…」在菜单里时有时无。这个方法只做无体积统计的扫描 + 同一份守卫判定，
     * 毫秒级返回 `{removable, reason}`，判定与 `delete` 逐条一致。
     *
     * 它**不是执行许可**：`delete` 会重新过一遍守卫。
     */
    async probe(payload: ProbePayload) {
      const sessionId = payload?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionId is required')
      return admin.probe(sessionId, {
        includeWorkspace: payload?.includeWorkspace === true || config.allowWorkspaceSessions,
        includeArchived: payload?.includeArchived === true,
        includeSubagent: payload?.includeSubagent === true,
        includeLive: payload?.includeLive === true || config.allowLiveSessions,
        live: holds.running(),
        callerSessionId:
          typeof payload?.callerSessionId === 'string' ? payload.callerSessionId : undefined,
      })
    },
    /** 扫描会话并按范围返回。 */
    async list(payload: ListPayload) {
      const records = admin.scan()
      const selected = admin.select(records, payload)
      const groupCounts: Record<string, number> = {}
      for (const record of records) {
        const key = record.workspaceTitle ?? 'ungrouped'
        groupCounts[key] = (groupCounts[key] ?? 0) + 1
      }
      return {
        total: records.length,
        matched: selected.length,
        groups: groupCounts,
        sessions: selected.slice(0, payload?.limit ?? 2000).map((record) => ({
          id: record.id,
          title: record.title,
          cwd: record.cwd,
          workspaceTitle: record.workspaceTitle,
          ungrouped: record.ungrouped,
          archived: record.archived,
          subagent: record.subagent,
          temp: record.temp,
          cwdMissing: record.cwdMissing,
          live: holds.resident().has(record.id),
          running: holds.running().has(record.id),
          bytes: record.bytes,
          files: record.files,
          updatedAt: record.updatedAt,
        })),
        truncated: selected.length > (payload?.limit ?? 2000),
      }
    },
    /** 删除：先按范围解析出目标集合，再逐条过守卫。 */
    async delete(payload: DeletePayload) {
      const explicit = Array.isArray(payload?.sessionIds) ? payload.sessionIds : null
      const targets =
        explicit !== null
          ? explicit
          : admin.select(admin.scan(), payload).map((record) => record.id)
      if (targets.length === 0) return { removed: 0, reclaimed: 0, results: [], pruned: [] }
      const result = await admin.remove(targets, {
        dryRun: payload?.dryRun === true,
        includeWorkspace: payload?.includeWorkspace === true || config.allowWorkspaceSessions,
        includeArchived: payload?.includeArchived === true,
        includeSubagent: payload?.includeSubagent === true,
        includeLive: payload?.includeLive === true || config.allowLiveSessions,
        live: holds.running(),
        callerSessionId: typeof payload?.callerSessionId === 'string' ? payload.callerSessionId : undefined,
        maxBatch: config.maxBatch,
      })
      if (result.removed > 0 && result.dryRun !== true) {
        log('info', `deleted ${result.removed} session(s), reclaimed ${result.reclaimed} bytes`)
      }
      return result
    },
  }
}

// ---------------------------------------------------------------------------
// 模型侧工具
// ---------------------------------------------------------------------------

const SCOPE_VALUES = ['all', 'ungrouped', 'temp', 'archived', 'subagent', 'orphan']

/**
 * 工具的输入 schema。
 *
 * 必须是**真正的 JSON Schema**：`ctx.tools.register()` 收的是「已编译」的
 * `ToolDefinition`，不会再做编译。逐属性 `required: true` 的 schemastery 方言只有
 * `defineTool()` 会转成 JSON Schema（见 dsh-tools 的
 * `parameterSchemaSpecToJsonSchema`），而 register 会把传进来的对象原样透传给
 * provider：
 *   register → schemas() → requestWithMessages() → `{type:'function', function:{parameters}}`
 * 没有根 `type: 'object'` 时，DeepSeek 直接回 400：
 *   `Invalid schema for function 'session_admin': schema must be a JSON Schema of 'type: "object"', got 'type: null'.`
 * 注册本身不会报错（`register()` 只校验 `output.schema`），所以故障只在每次请求时
 * 爆出来。字段类型一律照 `assertSupportedJsonSchema` 的子集写
 * （type/oneOf/properties/required/additionalProperties/items/enum/const + 注解）。
 */
const TOOL_PARAMETERS = {
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'delete'],
      description:
        'list = enumerate matching sessions; delete = remove them.',
    },
    scope: {
      type: 'string',
      enum: SCOPE_VALUES,
      description: 'Which sessions are in range. Defaults to all.',
    },
    sessionIds: {
      type: 'array',
      items: { type: 'string', description: 'One exact session id.' },
      description: 'Explicit ids to delete. When present, scope only narrows nothing — these ids are the target set.',
    },
    cwdPrefix: {
      type: 'string',
      description: 'Only sessions whose working directory starts with this path.',
    },
    search: {
      type: 'string',
      description: 'Case-insensitive substring match over title, working directory, and session id.',
    },
    includeWorkspace: {
      type: 'boolean',
      description: 'Allow deleting sessions attached to a workspace (default false).',
    },
    includeArchived: {
      type: 'boolean',
      description: 'Allow deleting archived sessions (default false).',
    },
    includeSubagent: {
      type: 'boolean',
      description: 'Allow deleting subagent child sessions (default false).',
    },
    dryRun: {
      type: 'boolean',
      description:
        'Report what would be deleted without touching anything. Takes precedence over confirm: when true, nothing is removed even if confirm is also true.',
    },
    confirm: {
      type: 'boolean',
      description:
        'Must be true for action="delete" to actually remove data (and dryRun must not be true).',
    },
    limit: {
      type: 'integer',
      description: 'Maximum rows returned by action="list" (default 200).',
    },
  },
}

/**
 * 工具的输出 schema。
 *
 * 同样是**真正的 JSON Schema**，`required` 是对象级的字符串数组。`register()` 会对
 * 它跑 `assertSupportedJsonSchema`，写成逐属性 `required: true` 的方言会直接抛
 * `JsonSchemaError`，而插件加载失败会连带整个 profile 启动失败。
 *
 * 也只声明自己完全掌控类型的字段：会话行里 `title` / `cwd` / `workspaceTitle`
 * 都可能是 null，一律交给 `additionalProperties` 兜住，不做类型约束。
 */
const TOOL_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  required: ['ok', 'summary'],
  properties: {
    ok: { type: 'boolean', description: 'Whether the call itself succeeded.' },
    summary: { type: 'string', description: 'One-line human summary of the outcome.' },
    total: { type: 'integer' },
    matched: { type: 'integer' },
    removed: { type: 'integer' },
    skipped: { type: 'integer' },
    reclaimedBytes: { type: 'integer' },
    dryRun: { type: 'boolean' },
    rejections: {
      type: 'array',
      description: 'Rows the guards refused, with the machine-readable reason.',
      items: {
        type: 'object',
        additionalProperties: true,
        required: ['id', 'reason'],
        properties: {
          id: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
  },
}

/** 人可读的字节数。 */
function human(bytes: number): string {
  if (!Number.isFinite(bytes)) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

/** `session_admin` 工具收到的参数（模型侧）。 */
interface AdminToolArgs {
  action?: string
  scope?: string
  sessionIds?: string[]
  cwdPrefix?: string
  search?: string
  includeWorkspace?: boolean
  includeArchived?: boolean
  includeSubagent?: boolean
  dryRun?: boolean
  confirm?: boolean
  limit?: number
}

/** 工具执行上下文里本工具用到的部分（调用者会话 id）。 */
interface ToolExecutionContext {
  agent?: { session?: { id?: string } } | undefined
}

/** 工具返回的一句话结论之外，允许带任意附加字段（JSON Schema 用 additionalProperties 兜）。 */
interface AdminToolResult {
  ok: boolean
  summary: string
  [key: string]: unknown
}

/**
 * 会话管理工具的注册体。
 * @param admin - 会话管理员。
 * @param config - 插件配置。
 * @param log - 日志函数。
 * @param holds - `{resident, running}`：进程仍挂着的会话集合，以及其中**正在跑**的那部分。
 * @param health - 只读日志探针的数据源（与 HTTP `health` 方法共用）。
 * @returns `ctx.tools.register` 接受的普通对象定义。
 */
function buildTool(
  admin: SessionAdmin,
  config: SessionOpsConfig,
  log: LogFn,
  holds: Holds,
  health: HealthSource,
) {
  const api = buildApi(admin, config, log, holds, health)
  return {
    name: 'session_admin',
    description:
      'List or permanently delete persisted DSH sessions on this machine. DSH itself can only archive (hide) a session; this tool removes its durable data (session log, projection cache, rewind snapshots) and drops the session from its Workspace membership, archive set and pin set, so no dangling reference is left behind. ' +
      'Always start with action="list" plus a scope to see exactly what is in range, then call action="delete" with the SAME scope and confirm=true. ' +
      'Scope values: all (every persisted session), ungrouped (exactly the rows the sidebar shows under Ungrouped — no workspace, and neither archived nor a subagent child), temp (sessions whose working directory is gone or under the OS temp dir), archived, subagent, orphan (no session log left, only a stale cache entry). ' +
      'Sessions that belong to a workspace, are currently open/running, are archived, or are subagent children are REFUSED unless you pass the matching include* flag; report those refusals to the user instead of retrying blindly. ' +
      'Pass dryRun=true to preview exactly what would be removed — dryRun takes precedence over confirm and never deletes anything. ' +
      'Deletion is irreversible — there is no undo and no trash.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT,
      render: (_args: unknown, value: { summary: string }) => [{ type: 'text', text: value.summary }],
    },
    presentCall: (args: AdminToolArgs) => ({
      card: 'generic',
      title: args.action === 'delete' ? 'Delete sessions' : 'List sessions',
      kind: 'other',
      rawInput: { action: args.action, scope: args.scope ?? 'all' },
    }),
    async execute(args: AdminToolArgs, exec?: ToolExecutionContext): Promise<AdminToolResult> {
      const scope = args.scope ?? 'all'
      const callerSessionId = exec?.agent?.session?.id
      if (args.action === 'list') {
        const payload: ListPayload = {
          scope,
          cwdPrefix: args.cwdPrefix,
          search: args.search,
          limit: Math.max(1, Math.min(Number(args.limit ?? 200), 2000)),
        }
        const value = await api.list(payload)
        const head = `Scope "${scope}": ${value.matched} of ${value.total} sessions match.`
        return {
          ok: true,
          total: value.total,
          matched: value.matched,
          sessions: value.sessions,
          summary: `${head} ${value.truncated ? '(list truncated) ' : ''}${value.sessions
            .slice(0, 12)
            .map((s) => `${s.id} — ${s.title ?? '(untitled)'} [${s.cwd ?? 'unknown cwd'}]`)
            .join(' | ')}`,
        }
      }
      if (args.action !== 'delete') {
        return {
          ok: false,
          error: `Unsupported action: ${String(args.action ?? '')}`,
          summary: `Unsupported action "${String(args.action ?? '')}". Expected "list" or "delete".`,
        }
      }
      // `dryRun` 的语义是「绝不落盘」，优先级高于 `confirm`：`confirm=true` 只是
      // 「允许真删」的前置条件，不能反过来把 dryRun 盖掉。2026-11-07 修：此前只在
      // confirm !== true 时才走预演，confirm=true 时 dryRun 被静默忽略、直接真删。
      const dryRun = args.dryRun === true || args.confirm !== true
      if (dryRun) {
        // 不真删：把它们当作一次预演，把「确认后会发生什么」原样回给模型。
        const payload: DeletePayload = {
          scope,
          sessionIds: args.sessionIds,
          cwdPrefix: args.cwdPrefix,
          search: args.search,
          dryRun: true,
          includeWorkspace: args.includeWorkspace === true,
          includeArchived: args.includeArchived === true,
          includeSubagent: args.includeSubagent === true,
          callerSessionId,
        }
        const value = await api.delete(payload)
        const rejections = value.results.filter((r) => r.status === 'skipped')
        return {
          ok: true,
          dryRun: true,
          removed: 0,
          matched: value.results.length,
          reclaimedBytes: value.reclaimed,
          rejections: rejections.map((r) => ({ id: r.id, reason: r.reason })),
          summary: `DRY RUN — nothing was deleted (${args.dryRun === true ? 'dryRun=true' : 'confirm is not true'}). ${value.results.length} session(s) in range, ${value.reclaimed} bytes would be reclaimed. ${rejections.length} would be refused (${summarizeReasons(rejections)}). Re-issue with dryRun=false and confirm=true to proceed.`,
        }
      }
      const value = await api.delete({
        scope,
        sessionIds: args.sessionIds,
        cwdPrefix: args.cwdPrefix,
        search: args.search,
        dryRun: false,
        includeWorkspace: args.includeWorkspace === true,
        includeArchived: args.includeArchived === true,
        includeSubagent: args.includeSubagent === true,
        callerSessionId,
      })
      const failures = value.results.filter((r) => r.status === 'failed')
      const rejections = value.results.filter((r) => r.status === 'skipped')
      return {
        ok: true,
        removed: value.removed,
        skipped: rejections.length,
        reclaimedBytes: value.reclaimed,
        dryRun: false,
        rejections: rejections.map((r) => ({ id: r.id, reason: r.reason })),
        summary:
          `Deleted ${value.removed} session(s), reclaimed ${human(value.reclaimed)}.` +
          (value.pruned.length > 0 ? ` Pruned ${value.pruned.length} empty project dir(s).` : '') +
          (rejections.length > 0 ? ` Refused ${rejections.length}: ${summarizeReasons(rejections)}.` : '') +
          (failures.length > 0 ? ` Failed ${failures.length}: ${failures.map((r) => `${r.id} (${r.reason})`).join('; ')}.` : ''),
      }
    },
  }
}

/** 把拒绝理由压成 `reason×n` 形式的一句话。 */
function summarizeReasons(results: ReadonlyArray<{ reason?: string }>): string {
  const counts = new Map<string | undefined, number>()
  for (const result of results) counts.set(result.reason, (counts.get(result.reason) ?? 0) + 1)
  return [...counts.entries()].map(([reason, count]) => `${reason}×${count}`).join(', ')
}

// ---------------------------------------------------------------------------
// Cordis 装配
// ---------------------------------------------------------------------------

/**
 * Host cordis 上下文里删除半边用到的那部分（最小本地接口，见 `src/index.ts` 的说明）。
 */
export interface AdminContext {
  logger?: Record<string, ((message: string) => unknown) | undefined> | undefined
  effect: (fn: () => unknown, label?: string) => unknown
  get: (name: string) => any
  webServer: { register(options: unknown): unknown }
  tools: { register(definition: unknown): unknown }
  workspaceRegistry: WorkspaceRegistryLike
  /**
   * 会话持久化后端（可选）：只有只读的 `health` 探针用到它的 `stat` / `compression`。
   * 缺失或没有 `stat` 时面板显示「宿主不支持」，删除/搬迁的其余入口不受影响。
   */
  sessionPersistence?: SessionPersistenceStatLike | undefined
}

/**
 * 挂载删除半边：路由 + 工具。
 *
 * 与搬迁半边刻意不同的三点（原样保留的理由）：
 *   - 信任栅栏按 `Host` 头判断（`isTrustedRequest`），额外拒绝 `sec-fetch-site: cross-site`
 *     与跨源 `Origin`；搬迁半边看 socket 的 `remoteAddress`；
 *   - 响应带 `content-length`；
 *   - 请求体按**宽松模式**读（空白 body 走 `JSON.parse` 报错，非对象不拦）。
 *
 * @param ctx - Host cordis 上下文（`webServer` / `tools` / `sessions` / `workspaceRegistry` /
 *   `sessionPersistence`；后者只用于只读的 `health` 探针，缺失时降级为「宿主不支持」）。
 * @param config - 已解包的**活配置对象**：身份由入口保持，volatile 更新时原地覆盖，
 *   所以下面这些闭包自动看到最新值。
 * @param log - `(level, message) => void`（入口传的是 admin 那套行格式的文件日志）。
 * @returns 无。
 */
export function mountAdmin(ctx: AdminContext, config: SessionOpsConfig, log: LogFn): void {
  /**
   * 把一个即将被删除的会话从它登记过的每个持久结构里摘掉。
   *
   * 实现（工作区成员表 + 归档集合 + 置顶集合，且**必须早于删文件**）在共享包
   * `releaseSessionEverywhere` 里——`dsh-session-move` 面对的是同一张登记表，
   * 「成员表是按会话头过滤过的视图」这条事实只该写一遍。
   *
   * @param sessionId - 即将删除的会话 id。
   * @returns 全部持久写入完成之后 resolve。
   */
  const releaseSession = (sessionId: string) => releaseSessionEverywhere(ctx.workspaceRegistry, sessionId)
  const admin = createSessionAdmin({ releaseSession })
  /**
   * Host 进程里仍挂着的会话（`ctx.sessions.list()`）。
   *
   * 注意这**不等于**「正在用」：会话是在创建 agent 时被 enter 的
   * （dsh-agent-loop/index.js:1714 `agent.ctx.sessions.enter(session)`），而 agent 只在
   * 被 dispose 时才 detach——一个长期运行的 `dsh web` 里，只要碰过就基本一直挂着。
   * 所以这个集合只用来做界面提示，不用来做删除守卫。
   */
  const residentIds = () => residentSessionIds(ctx.get('sessions'))
  /**
   * 真正不能删的：**这一轮还在跑**的会话。删它会让进行中的写入失败、把这一轮弄坏，
   * 所以一律拒绝（`allowLiveSessions` 可强行放行）。
   *
   * 驻留但空闲的会话不在这个集合里，理由见 `remove()` 里 live 守卫的注释：整目录删除
   * 之后 Host 再写只会得到 ENOENT（`open(path,'a')` 不创建父目录），不会生成无头日志。
   *
   * 拿不到 agent 服务时**保守退化**为「全部驻留会话都算在跑」——宁可拒绝，不可误删。
   * 这条退化策略与 `dsh-session-move` 的「未知」策略不同，所以两份都留在共享包里
   * （`runningSessionIds` 与 `agentSessionStatus`），各自用各自的那一个。
   */
  const runningIds = () => runningSessionIds(residentIds(), ctx.get('agents'))
  const holds: Holds = { resident: residentIds, running: runningIds }
  /**
   * 只读日志探针的数据源：「本会话日志」section 每次打开只要这一条会话的文件元数据，
   * 所以它走 `sessionPersistence.stat()`，而不是 `scan()`/`list()` 那种全量枚举。
   */
  const health: HealthSource = {
    persistence: ctx.sessionPersistence,
    workspaceIdOf: (sessionId) => workspaceIdOf(ctx.workspaceRegistry, sessionId),
  }
  const api = buildApi(admin, config, log, holds, health)
  log('info', `mounted: home=${admin.home} prefix=${ADMIN_API_PREFIX} allowHosts=[${config.adminAllowHosts.join(', ')}]`)

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ADMIN_API_PREFIX,
        // 路由骨架（403/404/200/400 的响应体、方法名解析、GET 走 query）在共享包里；
        // 三件"只有本插件才有的策略"以参数传进去：
        //   - 信任栅栏（Host 头 + Origin/sec-fetch-site 版，见 isTrustedRequest）；
        //   - 响应带 content-length（本插件原有行为）；
        //   - 请求体按**宽松模式**读（默认），与 move 的严格模式不同。
        handler: createApiHandler({
          prefix: ADMIN_API_PREFIX,
          methods: api,
          trustRequest: (req) => isTrustedRequest(req, config.adminAllowHosts),
          contentLength: true,
          log,
        }),
      }),
    'dsh-session-admin: api route',
  )

  ctx.effect(
    () => ctx.tools.register(buildTool(admin, config, log, holds, health)),
    'dsh-session-admin: session_admin tool',
  )
}

// 2026-09-25：本文件由 dsh-session-admin/lib/index.js 逐字搬入 dsh-session-ops（合并包）。
