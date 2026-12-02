/**
 * Family detection: decide whether `rtk pipe -f <filter>` is provably
 * applicable to this text. A wrong `-f` destroys content (measured: 751 B of
 * unrelated text collapsed to 4 lines), so anything unrecognised falls through
 * to a bare `rtk pipe`, which passes unrecognised text through byte-for-byte.
 *
 * @module dsh-rtk-slim/sniff
 */

const CARGO_RUNNING = /^running \d+ tests?$/m
const CARGO_RESULT = /^test result:/m
const PYTEST_HEADER = /^=+ .*test session starts.* =+$/m
const PYTEST_OUTCOME = /^\S+::\S+ (?:PASSED|FAILED|ERROR)/m
const GIT_ONELINE = /^[0-9a-f]{7,40} \S/
const GIT_COMMIT = /^commit [0-9a-f]{40}$/m
const GREP_LINE = /^[^\s:]*[/.][^\s:]*:\d+:/
const BARE_LINE = /^\S+$/

/**
 * @param text - text to scan.
 * @param re - pattern to count (compiled global).
 * @returns number of matching lines.
 */
const SNIFF_SAMPLE_CHARS = 64 * 1024

function sampleOf(text: string): string {
  return text.length <= SNIFF_SAMPLE_CHARS ? text : text.slice(0, SNIFF_SAMPLE_CHARS)
}

function countLines(text: string, re: RegExp, target = Number.POSITIVE_INFINITY): number {
  const sample = sampleOf(text)
  let count = 0
  let start = 0
  while (start <= sample.length) {
    const nl = sample.indexOf('\n', start)
    const end = nl === -1 ? sample.length : nl
    const line = sample.slice(start, end)
    if (re.test(line)) {
      count += 1
      if (count >= target) return count
    }
    if (nl === -1) break
    start = nl + 1
  }
  return count
}

/** One recognised output family and the rtk filter that proves applicable. */
export interface Family {
  /** Stable family id; also the override key in config `filters`. */
  id: string
  /** rtk `-f` value this family maps to. */
  filter: string
  /** Whether this text belongs to the family. */
  test: (text: string) => boolean
}

/** Ordered families; first match wins. */
export const FAMILIES: readonly Family[] = [
  {
    id: 'cargo-test',
    filter: 'cargo-test',
    test: (text) => CARGO_RUNNING.test(text) && CARGO_RESULT.test(text),
  },
  {
    id: 'pytest',
    filter: 'pytest',
    test: (text) => PYTEST_HEADER.test(text) || PYTEST_OUTCOME.test(text),
  },
  {
    id: 'git-log',
    filter: 'git-log',
    test: (text) => countLines(text, GIT_ONELINE, 5) >= 5 || GIT_COMMIT.test(sampleOf(text)),
  },
  {
    id: 'grep',
    filter: 'grep',
    test: (text) => countLines(text, GREP_LINE, 5) >= 5,
  },
  {
    id: 'find',
    filter: 'find',
    test: (text) => {
      const bare = sampleOf(text).split('\n').filter((line) => BARE_LINE.test(line))
      if (bare.length < 10) return false
      return bare.every((line) => line.includes('/')) && bare.every((line) => !line.includes(':'))
    },
  },
]

/** Config `filters`: an explicit rtk filter per family id, or `false` to disable it. */
export type FilterOverrides = Record<string, string | false>

/** The filter decision for one text. */
export interface FilterChoice {
  /** Matched family id, or `auto` for a bare `rtk pipe`. */
  family: string
  /** rtk `-f` value; `undefined` means "bare rtk pipe". */
  filter: string | undefined
}

/**
 * @param text - body text (trailing status markers already removed).
 * @param overrides - config `filters`.
 * @returns the family and filter to use; `auto` means "bare rtk pipe".
 */
export function chooseFilter(text: string, overrides: FilterOverrides = {}): FilterChoice {
  for (const family of FAMILIES) {
    const override = overrides[family.id]
    if (override === false) continue
    if (!family.test(text)) continue
    return { family: family.id, filter: typeof override === 'string' ? override : family.filter }
  }
  return { family: 'auto', filter: undefined }
}
