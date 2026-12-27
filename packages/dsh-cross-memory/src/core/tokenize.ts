/**
 * Shared tokenizer, FTS5 query compiler, similarity helper, and secret redactor.
 *
 * Used identically during FTS5 indexing (L2 facts, L3 turns), FTS5 search,
 * exact strong-field term verification, and near-duplicate comparison.
 *
 * @module dsh-cross-memory/core/tokenize
 */

const HAN_RUN = /[\p{Script=Han}]+/gu
const ASCII_TOKEN = /[a-z0-9][a-z0-9_./:-]*/gu

/** Low-information terms dropped from evidence counting and strict AND queries. */
export const STOP_TERMS = new Set([
  'the', 'a', 'an', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'been',
  'in', 'on', 'at', 'to', 'of', 'for', 'with', 'by', 'from', 'as', 'it',
  'this', 'that', 'what', 'how', 'when', 'where', 'why', 'which', 'who',
  'do', 'does', 'did', 'can', 'could', 'will', 'would', 'should', 'have', 'has',
  '什么', '怎么', '如何', '这个', '那个', '这些', '那些', '上次', '之前', '请问',
  '帮我', '一下', '一个', '一些', '东西', '事情', '可以', '没有', '是不是', '好的',
  '谢谢', '感谢', '知道', '看看', '继续', '问题', '情况', '这里', '那里', '这样', '那样',
  '刚才', '刚刚', '那段', '这段', '对不', '不对', '看下', '我看', '现在', '已经',
  '还是', '就是', '如果', '因为', '所以', '但是', '不过', '应该', '需要', '或者',
  '然后', '其实', '目前', '另外', '我们', '你们', '他们', '开始', '觉得', '好像', '可能',
])

/** Split an identifier into normalized sub-parts (`fooBar_baz/qux` -> `foobar`, `baz`, `qux`, `foo`, `bar`). */
function expandAsciiParts(token: string, out: string[]): void {
  out.push(token)
  const segments = token.split(/[_./:-]+/u).filter((part) => part.length > 0)
  if (segments.length > 1) {
    for (const seg of segments) {
      if (seg.length >= 2) out.push(seg)
    }
  }
}

/**
 * Tokenize text into lowercase ASCII/technical tokens + overlapping CJK bigrams.
 *
 * Single isolated CJK characters (length 1) are kept because terms like `钱`,
 * `票`, `茶` often carry meaning when standalone. Multi-character CJK runs emit
 * overlapping bigrams (`你好世界` -> `你好`, `好世`, `世界`), matching the
 * proven retrieval precision without flooding DF with unigrams.
 */
export function tokenize(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  if (normalized.trim().length === 0) return []
  const tokens: string[] = []

  const asciiMatches = normalized.match(ASCII_TOKEN)
  if (asciiMatches !== null) {
    for (const raw of asciiMatches) {
      if (raw.length === 1 && !/[0-9]/u.test(raw)) continue
      expandAsciiParts(raw, tokens)
    }
  }

  const hanMatches = normalized.match(HAN_RUN)
  if (hanMatches !== null) {
    for (const run of hanMatches) {
      if (run.length === 1) {
        tokens.push(run)
        continue
      }
      for (let index = 0; index <= run.length - 2; index += 1) {
        tokens.push(run.slice(index, index + 2))
      }
    }
  }
  return tokens
}

/** Extract unique non-stop query terms preserving order. */
export function queryTerms(text: string, maxTerms = 24, fallbackOnAllStop = true): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const token of tokenize(text)) {
    if (seen.has(token) || STOP_TERMS.has(token)) continue
    seen.add(token)
    result.push(token)
    if (result.length >= maxTerms) break
  }
  if (result.length === 0 && fallbackOnAllStop) {
    for (const token of tokenize(text)) {
      if (seen.has(token)) continue
      seen.add(token)
      result.push(token)
      if (result.length >= maxTerms) break
    }
  }
  return result
}

/**
 * Format text as space-separated FTS5 tokens.
 *
 * Strips characters that can confuse FTS5 `unicode61` boundaries cleanly so
 * technical tokens like `v0.2.22` and CJK bigrams stay aligned between index and query.
 */
export function tokenizeForFts(text: string): string {
  const tokens = tokenize(text)
  if (tokens.length === 0) return ''
  return tokens.map((token) => token.replace(/[^a-z0-9\p{Script=Han}_-]/gu, ' ')).join(' ').trim()
}

/** Escape a single term as an FTS5 phrase/token literal. */
function quoteFtsTerm(term: string): string | undefined {
  const cleaned = term.replace(/"/gu, '').replace(/[^a-z0-9\p{Script=Han}_-]/gu, ' ').trim()
  if (cleaned.length === 0) return undefined
  const parts = cleaned.split(/\s+/u).filter((p) => p.length > 0)
  if (parts.length === 0) return undefined
  if (parts.length === 1) return `"${parts[0]}"`
  return `"${parts.join(' ')}"`
}

/** Compiled FTS5 MATCH expressions. */
export interface CompiledFtsQuery {
  readonly terms: readonly string[]
  readonly ftsOr: string | undefined
  readonly ftsAnd: string | undefined
}

/** Compile a natural-language query into FTS5 OR and AND match strings. */
export function buildFtsQuery(query: string, maxTerms = 20, fallbackOnAllStop = true): CompiledFtsQuery {
  const terms = queryTerms(query, maxTerms, fallbackOnAllStop)
  const quoted = terms.map(quoteFtsTerm).filter((item): item is string => item !== undefined)
  const unique = [...new Set(quoted)]
  if (unique.length === 0) return { terms: [], ftsOr: undefined, ftsAnd: undefined }
  if (unique.length === 1) return { terms, ftsOr: unique[0], ftsAnd: unique[0] }
  return {
    terms,
    ftsOr: unique.join(' OR '),
    ftsAnd: unique.slice(0, 6).join(' AND '),
  }
}

/** Compute Jaccard similarity over tokenized sets in `[0, 1]`. */
export function tokenJaccard(left: string, right: string): number {
  const a = new Set(tokenize(left))
  const b = new Set(tokenize(right))
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const token of a) {
    if (b.has(token)) shared += 1
  }
  const union = a.size + b.size - shared
  return union === 0 ? 0 : shared / union
}

/** Patterns that look like credentials and must never enter memory or turn indexes. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/gu,
  /\bglpat-[A-Za-z0-9_-]{16,}/gu,
  /\b(?:sk|pk|xox[baprs])-[A-Za-z0-9_-]{16,}/gu,
  /\b(?:AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/gu,
  /[a-z][a-z0-9+.-]*:\/\/[^:\s/]+:[^@\s/]+@/giu,
  /https?:\/\/api\.day\.app\/[A-Za-z0-9_-]{12,}/giu,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}\b/gu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
  /\b(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|token)\b\s*[:=]\s*["']?(?![~./])[^\s"',;]{6,}["']?/giu,
  /(?:(?:管理|登录|管理员|默认|root|wifi|路由器|邮箱|应用)?(?:密码|口令|授权码|密钥|秘钥|私钥|凭证))\s*(?:[:=：为是]\s*)(?![不无别空未缺占位示例~./])["'「『]?[A-Za-z0-9!@#$%^&*_.-]{4,}["'」』]?/giu,
  /\b(?:Bearer\s+[\w.-]{20,}|Basic\s+[A-Za-z0-9+/=]{16,})/gu,
  /^Cookie:\s*[^\r\n]+/gimu,
]

const PRIVATE_TAG = /<private>[\s\S]*?<\/private>/giu
const ECHOED_MEMORY_BLOCK = /<(?:rules|recall|open-commitments|memory-context)>[\s\S]*?<\/(?:rules|recall|open-commitments|memory-context)>/giu

/** Strip `<private>...</private>` blocks and echoed memory injection tags before indexing/extraction. */
export function stripPrivateAndMemoryTags(text: string): string {
  return text
    .replace(PRIVATE_TAG, '')
    .replace(ECHOED_MEMORY_BLOCK, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/** Scrub credential-shaped strings before persisting text to SQLite or oplogs. */
export function redactSecrets(text: string): string {
  let clean = text
  for (const pattern of SECRET_PATTERNS) clean = clean.replace(pattern, '[REDACTED]')
  return clean
}
