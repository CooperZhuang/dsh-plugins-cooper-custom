/**
 * Configuration schema & live volatile tunables for `dsh-cross-memory` v1.0.
 *
 * Preserves compatibility with existing Mac/PC `cordis.patch.yml` legacy keys
 * under `- id: memories` while slimming the UI card down to the meaningful v1.0
 * controls.
 *
 * @module dsh-cross-memory/config
 */
import z from '@deepseek-ai/schemastery'
import { isVolatile, type Volatile } from '@deepseek-ai/cosmokit'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_DENSE_MODEL, DEFAULT_DENSE_URL } from './core/embeddings.js'
import { logPath, toLogLevel } from './log.js'

export const ENTRY_ID = 'memories'
export const DEFAULT_PROJECT_ROOT_MARKERS = ['.git'] as const

export const DEFAULT_RULES_MAX_BYTES = 8192
export const DEFAULT_PERSONA_MAX_BYTES = 12000
export const DEFAULT_COMMITMENTS_MAX_BYTES = 1600
export const DEFAULT_RECALL_MODE = 'on-demand'
export const DEFAULT_RECALL_MIN_SCORE = 4
export const DEFAULT_RECALL_MIN_TERMS = 1
export const DEFAULT_RECALL_MIN_QUERY_CHARS = 6
export const DEFAULT_RECALL_MAX_PER_CONVERSATION = 8
export const DEFAULT_RECALL_MAX_BYTES = 2400
export const DEFAULT_RAG_RECALL = true
export const DEFAULT_RAG_RECALL_BYTES = 4800
export const DEFAULT_RAG_RECALL_EXCERPTS = 4
export const DEFAULT_DENSE_ENABLED = true
export const DEFAULT_EVIDENCE_MAX_DF = 0.15

export const DEFAULT_AUTO_EXTRACT_IDLE_MS = 300_000
export const DEFAULT_EXTRACT_INTERVAL_MINUTES = 30
export const DEFAULT_EXTRACT_WINDOW_MESSAGES = 60
export const DEFAULT_EXTRACT_MAX_INPUT_CHARS = 48_000
export const DEFAULT_EXTRACT_MAX_OUTPUT_TOKENS = 8192
export const DEFAULT_EXTRACT_TIMEOUT_MS = 120_000
export const DEFAULT_EXTRACT_MAX_MEMORIES = 12
export const DEFAULT_RECORD_SCOPE = 'both' as const
export const DEFAULT_MIN_IDLE_HOURS = 0.5
export const DEFAULT_MAX_AGE_DAYS = 10
export const DEFAULT_MAX_SESSIONS_PER_PASS = 2
export const DEFAULT_QUOTA_COOLDOWN_MINUTES = 30
export const DEFAULT_QUOTA_COOLDOWN_MAX_MINUTES = 480
export const DEFAULT_PEAK_HOURS = ''

export const DEFAULT_SYNC_CLOCK = '12:05,18:05'
export const DEFAULT_SYNC_INTERVAL_MINUTES = 10
export const DEFAULT_SYNC_DEBOUNCE_SECONDS = 2
export const DEFAULT_LOG_LEVEL = 'info' as const

export const RECALL_MODES = ['once', 'on-demand', 'off'] as const
export type RecallMode = (typeof RECALL_MODES)[number]

export function toRecallMode(value: unknown): RecallMode {
  return typeof value === 'string' && (RECALL_MODES as readonly string[]).includes(value)
    ? (value as RecallMode)
    : DEFAULT_RECALL_MODE
}

export const Config = z.object({
  dshHome: z.string(),
  memoriesDir: z.string(),
  projectRootMarkers: z.array(z.string()).default([...DEFAULT_PROJECT_ROOT_MARKERS]),
  logFile: z.string(),

  // v1.0 Primary Push + Pull Tunables
  rulesMaxBytes: z.number().default(DEFAULT_RULES_MAX_BYTES).description('会话开头 <rules> 与画像推送字节预算。').volatile(),
  personaMaxBytes: z.number().default(DEFAULT_PERSONA_MAX_BYTES).description('画像正文在 <rules> 块内的最大字节预算。').volatile(),
  commitmentsMaxBytes: z.number().default(DEFAULT_COMMITMENTS_MAX_BYTES).description('未闭环承诺 <open-commitments> 推送字节预算。').volatile(),
  recallMode: z.string().default(DEFAULT_RECALL_MODE).description('on-demand 在相关提问时按需补注；once 仅会话开始注入规则；off 关闭自动注入。').volatile(),
  recallMinScore: z.number().default(DEFAULT_RECALL_MIN_SCORE).description('自动补注的 BM25 相关性下限。').volatile(),
  recallMinTerms: z.number().default(DEFAULT_RECALL_MIN_TERMS).description('自动补注需命中的强字段词数下限。').volatile(),
  recallMinQueryChars: z.number().default(DEFAULT_RECALL_MIN_QUERY_CHARS).description('触发自动补注的最短用户消息字数。').volatile(),
  recallMaxPerConversation: z.number().default(DEFAULT_RECALL_MAX_PER_CONVERSATION).description('单次自动补注最多携带的事实条数。').volatile(),
  recallMaxBytes: z.number().default(DEFAULT_RECALL_MAX_BYTES).description('单次自动补注的字节预算。').volatile(),
  ragRecall: z.boolean().default(DEFAULT_RAG_RECALL).description('同时检索 L3 历史原始对话回合。').volatile(),
  ragRecallBytes: z.number().default(DEFAULT_RAG_RECALL_BYTES).description('L3 原始对话片段字节上限。').volatile(),
  ragRecallExcerpts: z.number().default(DEFAULT_RAG_RECALL_EXCERPTS).description('单次最多附带的 L3 原始片段条数。').volatile(),
  denseEnabled: z.boolean().default(DEFAULT_DENSE_ENABLED).description('开启本地向量语义通道与 BM25+实体做 RRF 融合。').volatile(),
  denseUrl: z.string().default(DEFAULT_DENSE_URL).description('本地 embedding 服务地址。').volatile(),
  denseModel: z.string().default(DEFAULT_DENSE_MODEL).description('本地 embedding 模型名称。').volatile(),
  evidenceMaxDf: z.number().default(DEFAULT_EVIDENCE_MAX_DF).description('高频词文档比例阈值（超过则降权）。').volatile(),

  // Background Ingestion
  autoExtract: z.boolean().default(true).description('会话空闲后抽取 L1/L2/L4 结构化记忆。').volatile(),
  autoExtractIdleMs: z.number().default(DEFAULT_AUTO_EXTRACT_IDLE_MS).description('会话空闲后触发抽取的等待毫秒数。').volatile(),
  extractIntervalMinutes: z.number().default(DEFAULT_EXTRACT_INTERVAL_MINUTES).description('定期后台维护间隔（分钟，0 关闭：检查到期承诺与补齐缺失向量）。').volatile(),
  extractWindowMessages: z.number().default(DEFAULT_EXTRACT_WINDOW_MESSAGES).description('单次抽取窗口最多包含的消息数。').volatile(),
  extractMaxInputChars: z.number().default(DEFAULT_EXTRACT_MAX_INPUT_CHARS).description('单次抽取最大输入字符数。').volatile(),
  extractMaxOutputTokens: z.number().default(DEFAULT_EXTRACT_MAX_OUTPUT_TOKENS).description('单次抽取最大输出 token 数。').volatile(),
  extractTimeoutMs: z.number().default(DEFAULT_EXTRACT_TIMEOUT_MS).description('抽取调用超时（毫秒）。').volatile(),
  extractMaxMemories: z.number().default(DEFAULT_EXTRACT_MAX_MEMORIES).description('单次抽取最多提取的条数。').volatile(),
  recordScope: z.union([z.const('work'), z.const('both')]).default(DEFAULT_RECORD_SCOPE).description('抽取范围：work 仅工作，both 工作与个人。').volatile(),
  minIdleHours: z.number().default(DEFAULT_MIN_IDLE_HOURS).description('会话抽取前最短空闲小时数。').volatile(),
  maxAgeDays: z.number().default(DEFAULT_MAX_AGE_DAYS).description('超过该天数未活跃的旧会话不再自动抽取。').volatile(),
  maxSessionsPerPass: z.number().default(DEFAULT_MAX_SESSIONS_PER_PASS).description('每轮后台最多抽取的会话数。').volatile(),
  extractProvider: z.string().default('').description('后台抽取指定 provider（空则复用会话路由）。').volatile(),
  extractModel: z.string().default('').description('后台抽取指定 model（空则复用会话路由）。').volatile(),
  pauseOnQuotaError: z.boolean().default(true).description('遇到配额错误时进入退避冷却。').volatile(),
  quotaCooldownMinutes: z.number().default(DEFAULT_QUOTA_COOLDOWN_MINUTES).description('配额错误基础退避分钟数。').volatile(),
  quotaCooldownMaxMinutes: z.number().default(DEFAULT_QUOTA_COOLDOWN_MAX_MINUTES).description('配额错误最大退避分钟数。').volatile(),
  peakHours: z.string().default(DEFAULT_PEAK_HOURS).description('避开高峰调度的时段。').volatile(),

  // L4 Bark Notices
  noticesEnabled: z.boolean().default(true).description('到期待办通过 Bark 推送提醒。').volatile(),
  noticeQuietHours: z.string().default('').description('免打扰时段，如 "22:00-08:00"。').volatile(),
  barkConfigPath: z.string().default('').description('Bark 配置文件路径（空则读 ~/.config/bark/bark.json）。').volatile(),
  barkGroup: z.string().default('dsh-memory').description('Bark 推送分组名。').volatile(),

  // Multi-machine Append-Only Ops Sync
  syncRemote: z.string().default('').description('Git 远端仓库地址（只追踪 ops/ 与无冲突增量）。').volatile(),
  syncClock: z.string().default(DEFAULT_SYNC_CLOCK).description('本地同步时间点（HH:MM 逗号分隔）。').volatile(),
  syncIntervalMinutes: z.number().default(DEFAULT_SYNC_INTERVAL_MINUTES).description('定期后台同步间隔（分钟）。').volatile(),
  syncDebounceSeconds: z.number().default(DEFAULT_SYNC_DEBOUNCE_SECONDS).description('本地提交合并延迟（秒）。').volatile(),

  // Surface toggles & logging
  enableTool: z.boolean().default(true).description('注册面向模型的 memory 工具。').volatile(),
  enableCommand: z.boolean().default(true).description('注册 /memories 斜杠命令。').volatile(),
  logLevel: z.string().default(DEFAULT_LOG_LEVEL).description('日志等级：off/error/warn/info/debug。').volatile(),
  traceMaintenance: z.boolean().default(false).description('记录维护明细到 info 级别。').volatile(),

  // Legacy cordis.patch.yml compatibility keys (accepted silently so profile overrides never break)
  maxSummaryBytes: z.number().default(8192).volatile(),
  maxSummaryEntries: z.number().default(20).volatile(),
  globalSummaryEntries: z.number().default(6).volatile(),
  globalSummaryBytes: z.number().default(1200).volatile(),
  summaryFreshSlots: z.number().default(3).volatile(),
  rawRecall: z.boolean().default(false).volatile(),
  rawRecallBytes: z.number().default(2400).volatile(),
  rawRecallExcerpts: z.number().default(3).volatile(),
  ragRecallSessions: z.number().default(0).volatile(),
  ragRecallChars: z.number().default(2000).volatile(),
  injectDelta: z.boolean().default(false).volatile(),
  deltaMaxBytes: z.number().default(0).volatile(),
  rotationEntries: z.number().default(0).volatile(),
  rotationEveryTurns: z.number().default(0).volatile(),
  maxEntriesPerScope: z.number().default(0).volatile(),
  maxUnusedDays: z.number().default(0).volatile(),
  snapshotMaxAgeDays: z.number().default(0).volatile(),
  dedupeSimilarity: z.number().default(0.75).volatile(),
  sweepIntervalHours: z.number().default(0).volatile(),
  consolidate: z.boolean().default(false).volatile(),
  consolidateCooldownHours: z.number().default(6).volatile(),
  consolidateMaxEntries: z.number().default(64).volatile(),
  consolidateTimeoutMs: z.number().default(180_000).volatile(),
  consolidateProvider: z.string().default('').volatile(),
  consolidateModel: z.string().default('').volatile(),
  autoDecideMinConfidence: z.number().default(0.7).volatile(),
  solidifyEnabled: z.boolean().default(false).volatile(),
  solidifyMinUses: z.number().default(3).volatile(),
  solidifyMinAgeDays: z.number().default(7).volatile(),
  solidifyReviewIntervalDays: z.number().default(30).volatile(),
  solidifyMaxEntries: z.number().default(30).volatile(),
  reflectionEnabled: z.boolean().default(false).volatile(),
  noticeGate: z.boolean().default(false).volatile(),
  syncConflictProvider: z.string().default('').volatile(),
  syncConflictModel: z.string().default('').volatile(),
})

export interface MemoriesSettings {
  rulesMaxBytes: number
  personaMaxBytes: number
  commitmentsMaxBytes: number
  recallMode: RecallMode
  recallMinScore: number
  recallMinTerms: number
  recallMinQueryChars: number
  recallMaxPerConversation: number
  recallMaxBytes: number
  ragRecall: boolean
  ragRecallBytes: number
  ragRecallExcerpts: number
  denseEnabled: boolean
  denseUrl: string
  denseModel: string
  evidenceMaxDf: number
  autoExtract: boolean
  autoExtractIdleMs: number
  extractIntervalMinutes: number
  extractWindowMessages: number
  extractMaxInputChars: number
  extractMaxOutputTokens: number
  extractTimeoutMs: number
  extractMaxMemories: number
  recordScope: 'work' | 'both'
  minIdleHours: number
  maxAgeDays: number
  maxSessionsPerPass: number
  extractProvider: string
  extractModel: string
  pauseOnQuotaError: boolean
  quotaCooldownMinutes: number
  quotaCooldownMaxMinutes: number
  peakHours: string
  noticesEnabled: boolean
  noticeQuietHours: string
  barkConfigPath: string
  barkGroup: string
  syncRemote: string
  syncClock: string
  syncIntervalMinutes: number
  syncDebounceSeconds: number
  enableTool: boolean
  enableCommand: boolean
  logLevel: string
  traceMaintenance: boolean
}

export const MEMORIES_SETTINGS_DEFAULTS: MemoriesSettings = {
  rulesMaxBytes: DEFAULT_RULES_MAX_BYTES,
  personaMaxBytes: DEFAULT_PERSONA_MAX_BYTES,
  commitmentsMaxBytes: DEFAULT_COMMITMENTS_MAX_BYTES,
  recallMode: DEFAULT_RECALL_MODE,
  recallMinScore: DEFAULT_RECALL_MIN_SCORE,
  recallMinTerms: DEFAULT_RECALL_MIN_TERMS,
  recallMinQueryChars: DEFAULT_RECALL_MIN_QUERY_CHARS,
  recallMaxPerConversation: DEFAULT_RECALL_MAX_PER_CONVERSATION,
  recallMaxBytes: DEFAULT_RECALL_MAX_BYTES,
  ragRecall: DEFAULT_RAG_RECALL,
  ragRecallBytes: DEFAULT_RAG_RECALL_BYTES,
  ragRecallExcerpts: DEFAULT_RAG_RECALL_EXCERPTS,
  denseEnabled: DEFAULT_DENSE_ENABLED,
  denseUrl: DEFAULT_DENSE_URL,
  denseModel: DEFAULT_DENSE_MODEL,
  evidenceMaxDf: DEFAULT_EVIDENCE_MAX_DF,
  autoExtract: true,
  autoExtractIdleMs: DEFAULT_AUTO_EXTRACT_IDLE_MS,
  extractIntervalMinutes: DEFAULT_EXTRACT_INTERVAL_MINUTES,
  extractWindowMessages: DEFAULT_EXTRACT_WINDOW_MESSAGES,
  extractMaxInputChars: DEFAULT_EXTRACT_MAX_INPUT_CHARS,
  extractMaxOutputTokens: DEFAULT_EXTRACT_MAX_OUTPUT_TOKENS,
  extractTimeoutMs: DEFAULT_EXTRACT_TIMEOUT_MS,
  extractMaxMemories: DEFAULT_EXTRACT_MAX_MEMORIES,
  recordScope: DEFAULT_RECORD_SCOPE,
  minIdleHours: DEFAULT_MIN_IDLE_HOURS,
  maxAgeDays: DEFAULT_MAX_AGE_DAYS,
  maxSessionsPerPass: DEFAULT_MAX_SESSIONS_PER_PASS,
  extractProvider: '',
  extractModel: '',
  pauseOnQuotaError: true,
  quotaCooldownMinutes: DEFAULT_QUOTA_COOLDOWN_MINUTES,
  quotaCooldownMaxMinutes: DEFAULT_QUOTA_COOLDOWN_MAX_MINUTES,
  peakHours: DEFAULT_PEAK_HOURS,
  noticesEnabled: true,
  noticeQuietHours: '',
  barkConfigPath: '',
  barkGroup: 'dsh-memory',
  syncRemote: '',
  syncClock: DEFAULT_SYNC_CLOCK,
  syncIntervalMinutes: DEFAULT_SYNC_INTERVAL_MINUTES,
  syncDebounceSeconds: DEFAULT_SYNC_DEBOUNCE_SECONDS,
  enableTool: true,
  enableCommand: true,
  logLevel: DEFAULT_LOG_LEVEL,
  traceMaintenance: false,
}

type RowField<T> = T | Volatile<T>
type RowTunables = { [K in keyof MemoriesSettings]: RowField<MemoriesSettings[K]> }

export interface MemoriesConfig extends Partial<RowTunables>, Record<string, unknown> {
  dshHome?: string
  memoriesDir?: string
  projectRootMarkers?: string[]
  projectRootOverrides?: Record<string, string>
  logFile?: string
}

export interface ResolvedConfig {
  readonly dshHome: string
  readonly memoriesDir: string
  readonly projectRootMarkers: readonly string[]
  readonly projectRootOverrides: readonly (readonly [string, string])[]
  readonly logFile: string
  readonly tunables: MemoriesSettings
}

function positive(value: number | undefined, fallback: number, min = 1): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return value < min ? min : Math.trunc(value)
}

function decimal(value: number | undefined, fallback: number, min = 0): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return value < min ? min : value
}

function clampUnit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  if (value <= 0) return 0
  return value >= 1 ? 1 : value
}

export function normalizeSettings(input: Partial<MemoriesSettings> | undefined): MemoriesSettings {
  const v = input ?? {}
  const provider = v.extractProvider?.trim() ?? ''
  const model = v.extractModel?.trim() ?? ''
  return {
    rulesMaxBytes: positive(v.rulesMaxBytes, DEFAULT_RULES_MAX_BYTES, 0),
    personaMaxBytes: positive(v.personaMaxBytes, DEFAULT_PERSONA_MAX_BYTES, 0),
    commitmentsMaxBytes: positive(v.commitmentsMaxBytes, DEFAULT_COMMITMENTS_MAX_BYTES, 0),
    recallMode: toRecallMode(v.recallMode),
    recallMinScore: positive(v.recallMinScore, DEFAULT_RECALL_MIN_SCORE, 0),
    recallMinTerms: positive(v.recallMinTerms, DEFAULT_RECALL_MIN_TERMS, 0),
    recallMinQueryChars: positive(v.recallMinQueryChars, DEFAULT_RECALL_MIN_QUERY_CHARS, 0),
    recallMaxPerConversation: positive(v.recallMaxPerConversation, DEFAULT_RECALL_MAX_PER_CONVERSATION, 0),
    recallMaxBytes: positive(v.recallMaxBytes, DEFAULT_RECALL_MAX_BYTES, 0),
    ragRecall: v.ragRecall ?? DEFAULT_RAG_RECALL,
    ragRecallBytes: positive(v.ragRecallBytes, DEFAULT_RAG_RECALL_BYTES, 0),
    ragRecallExcerpts: positive(v.ragRecallExcerpts, DEFAULT_RAG_RECALL_EXCERPTS, 0),
    denseEnabled: v.denseEnabled ?? DEFAULT_DENSE_ENABLED,
    denseUrl: v.denseUrl?.trim() || DEFAULT_DENSE_URL,
    denseModel: v.denseModel?.trim() || DEFAULT_DENSE_MODEL,
    evidenceMaxDf: clampUnit(v.evidenceMaxDf, DEFAULT_EVIDENCE_MAX_DF),
    autoExtract: v.autoExtract ?? true,
    autoExtractIdleMs: positive(v.autoExtractIdleMs, DEFAULT_AUTO_EXTRACT_IDLE_MS, 1000),
    extractIntervalMinutes: decimal(v.extractIntervalMinutes, DEFAULT_EXTRACT_INTERVAL_MINUTES),
    extractWindowMessages: positive(v.extractWindowMessages, DEFAULT_EXTRACT_WINDOW_MESSAGES),
    extractMaxInputChars: positive(v.extractMaxInputChars, DEFAULT_EXTRACT_MAX_INPUT_CHARS),
    extractMaxOutputTokens: positive(v.extractMaxOutputTokens, DEFAULT_EXTRACT_MAX_OUTPUT_TOKENS),
    extractTimeoutMs: positive(v.extractTimeoutMs, DEFAULT_EXTRACT_TIMEOUT_MS),
    extractMaxMemories: positive(v.extractMaxMemories, DEFAULT_EXTRACT_MAX_MEMORIES),
    recordScope: v.recordScope === 'work' ? 'work' : DEFAULT_RECORD_SCOPE,
    minIdleHours: decimal(v.minIdleHours, DEFAULT_MIN_IDLE_HOURS),
    maxAgeDays: positive(v.maxAgeDays, DEFAULT_MAX_AGE_DAYS, 0),
    maxSessionsPerPass: positive(v.maxSessionsPerPass, DEFAULT_MAX_SESSIONS_PER_PASS),
    extractProvider: provider.length > 0 && model.length > 0 ? provider : '',
    extractModel: provider.length > 0 && model.length > 0 ? model : '',
    pauseOnQuotaError: v.pauseOnQuotaError ?? true,
    quotaCooldownMinutes: positive(v.quotaCooldownMinutes, DEFAULT_QUOTA_COOLDOWN_MINUTES, 0),
    quotaCooldownMaxMinutes: positive(v.quotaCooldownMaxMinutes, DEFAULT_QUOTA_COOLDOWN_MAX_MINUTES, 0),
    peakHours: (v.peakHours ?? '').replace(/\s+/gu, ' ').trim(),
    noticesEnabled: v.noticesEnabled ?? true,
    noticeQuietHours: v.noticeQuietHours?.trim() ?? '',
    barkConfigPath: v.barkConfigPath?.trim() ?? '',
    barkGroup: v.barkGroup?.trim() || 'dsh-memory',
    syncRemote: v.syncRemote?.trim() ?? '',
    syncClock: v.syncClock?.trim() ?? DEFAULT_SYNC_CLOCK,
    syncIntervalMinutes: positive(v.syncIntervalMinutes, DEFAULT_SYNC_INTERVAL_MINUTES, 0),
    syncDebounceSeconds: positive(v.syncDebounceSeconds, DEFAULT_SYNC_DEBOUNCE_SECONDS, 0),
    enableTool: v.enableTool ?? true,
    enableCommand: v.enableCommand ?? true,
    logLevel: toLogLevel(v.logLevel, DEFAULT_LOG_LEVEL),
    traceMaintenance: v.traceMaintenance ?? false,
  }
}

export function plainRow(config: MemoriesConfig): MemoriesConfig {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [key, isVolatile(value) ? value.get() : value]),
  ) as MemoriesConfig
}

function flatTunables(row: MemoriesConfig): Partial<MemoriesSettings> {
  const source = row as Record<string, unknown>
  const tunables: Partial<MemoriesSettings> = {}
  for (const key of Object.keys(MEMORIES_SETTINGS_DEFAULTS) as (keyof MemoriesSettings)[]) {
    const value = source[key]
    if (value !== undefined) (tunables as Record<string, unknown>)[key] = value
  }
  return tunables
}

export function readTunables(config: MemoriesConfig): MemoriesSettings {
  return normalizeSettings(flatTunables(plainRow(config)))
}

function expandHome(path: string): string {
  if (path === '~') return homedir()
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

export function resolveConfig(config: MemoriesConfig = {}): ResolvedConfig {
  const row = plainRow(config)
  const dshHome = resolveDshHome(typeof row.dshHome === 'string' ? row.dshHome : undefined)
  const memoriesDir = typeof row.memoriesDir === 'string' && row.memoriesDir.trim().length > 0
    ? row.memoriesDir
    : `${dshHome}/memories`
  const markers = (Array.isArray(row.projectRootMarkers) ? row.projectRootMarkers : [...DEFAULT_PROJECT_ROOT_MARKERS])
    .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
  const overrides = Object.entries((row.projectRootOverrides as Record<string, string> | undefined) ?? {})
    .filter(([prefix, root]) => prefix.trim().length > 0 && typeof root === 'string' && root.trim().length > 0)
    .map(([prefix, root]) => [resolve(expandHome(prefix.trim())), resolve(expandHome(root.trim()))] as const)
    .sort((left, right) => right[0].length - left[0].length)
  return {
    dshHome,
    memoriesDir,
    projectRootMarkers: markers.length > 0 ? markers : [...DEFAULT_PROJECT_ROOT_MARKERS],
    projectRootOverrides: overrides,
    logFile: typeof row.logFile === 'string' ? row.logFile.trim() : logPath(dshHome),
    tunables: normalizeSettings(flatTunables(row)),
  }
}
