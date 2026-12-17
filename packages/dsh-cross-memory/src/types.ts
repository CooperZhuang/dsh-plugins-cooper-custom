/**
 * Public types and `@deepseek-ai/dsh-llm/message` module augmentation for `dsh-cross-memory` v1.0.
 *
 * @module dsh-cross-memory/types
 */
import type { ContextFormed } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    compaction: true
  }
}

export type {
  CommitmentRow,
  CommitmentStatus,
  EdgeRow,
  EntityRow,
  FactRow,
  FeedbackSignal,
  MemoryKind,
  RuleEnforcement,
  RuleRow,
  ScopeRow,
  TurnRow,
  WatermarkRow,
} from './core/db.js'
export type { EpisodeExcerpt, RetrievalHit } from './core/retrieve.js'

export const MEMORY_KINDS = ['fact', 'preference', 'knowledge', 'failure', 'procedure'] as const
export type MemoryScope = 'global' | 'project'
export type MemoryDurability = 'durable' | 'snapshot'

/** Source tag identifying messages injected by this plugin (prefix-cache safe). */
export const MEMORY_SOURCE_KIND = 'plugin:memories' as const

export type MemoryMessageSource = { kind: typeof MEMORY_SOURCE_KIND } & ContextFormed

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    memories: MemoryMessageSource
  }
}

export function toMemoryKind(value: unknown): 'fact' | 'preference' | 'knowledge' | 'failure' | 'procedure' {
  return typeof value === 'string' && (MEMORY_KINDS as readonly string[]).includes(value)
    ? (value as 'fact' | 'preference' | 'knowledge' | 'failure' | 'procedure')
    : 'fact'
}

export function toMemoryDurability(value: unknown): MemoryDurability {
  return value === 'snapshot' ? 'snapshot' : 'durable'
}
