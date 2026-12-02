/**
 * Trailing status markers, exactly as the harness bash tool renders them
 * (`dsh-tool-bash`'s `renderResult` / `renderPromoted`). They are the model's
 * contract for exit status, so they must survive condensation byte-for-byte.
 *
 * @module dsh-rtk-slim/markers
 */

/** One trailing status marker line. `[status: …]` is `job_output`'s own line. */
const MARKER = /^\[(?:exit code: -?\d+|timed out after \d+ms|stopped: [^\]]*|status: [^\]]*|killed by signal: [^\]]*|sandbox: [^\]]*|still running after \d+ms; moved to background job [^\]]+)\]$/

/** Opening words of the guidance paragraph that follows a background promotion. */
const BACKGROUND_GUIDANCE = 'The command keeps running in the background.'

/** A rendered tool result split into condenser input and verbatim status tail. */
export interface SplitMarkers {
  /** Text rtk may condense. */
  body: string
  /** Trailing status block, re-attached verbatim; `''` when nothing matched. */
  tail: string
}

/**
 * Split the trailing status block off a rendered tool result.
 * @param text - full rendered tool result.
 * @returns the body to condense and the tail to preserve.
 */
export function splitTailMarkers(text: string): SplitMarkers {
  if (text.length === 0) return { body: '', tail: '' }
  // Scan backwards from the end so multi-MB outputs are not split into arrays.
  let end = text.length
  while (end > 0 && text[end - 1] === '\n') end -= 1
  if (end === 0) return { body: text, tail: '' }

  const tailLines: string[] = []
  let pos = end
  const popLine = (): { line: string; prevEnd: number } | undefined => {
    if (pos <= 0) return undefined
    const nl = text.lastIndexOf('\n', pos - 1)
    const lineStart = nl === -1 ? 0 : nl + 1
    return { line: text.slice(lineStart, pos), prevEnd: nl }
  }

  const last = popLine()
  if (last === undefined) return { body: text, tail: '' }

  let consumedGuidance = false
  if (last.line.startsWith(BACKGROUND_GUIDANCE) && last.prevEnd > 0) {
    const prevNl = text.lastIndexOf('\n', last.prevEnd - 1)
    const prevLine = text.slice(prevNl === -1 ? 0 : prevNl + 1, last.prevEnd)
    if (MARKER.test(prevLine)) {
      tailLines.unshift(last.line)
      pos = last.prevEnd
      consumedGuidance = true
    }
  }

  while (pos > 0) {
    const cur = popLine()
    if (cur === undefined || !MARKER.test(cur.line)) break
    tailLines.unshift(cur.line)
    pos = cur.prevEnd
  }

  if (tailLines.length === 0 && !consumedGuidance) return { body: text, tail: '' }
  const body = pos <= 0 ? '' : text.slice(0, pos)
  const trailingNewlines = text.slice(end)
  const tail = `${tailLines.join('\n')}${trailingNewlines}`
  return { body, tail }
}

/**
 * Re-attach a split `tail`. `joinTailMarkers(...split(x)) === x` for every `x`.
 * @param body - condensed body.
 * @param tail - status block produced by {@link splitTailMarkers}.
 * @returns the reassembled text.
 */
export function joinTailMarkers(body: string, tail: string): string {
  if (tail === '') return body
  return body === '' ? tail : `${body}\n${tail}`
}
