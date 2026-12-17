/**
 * Monotonic Crockford Base32 ULID generator.
 *
 * Every v1.0 record (rules, entities, facts, edges, turns, commitments, ops)
 * is keyed by an immutable ULID instead of a mutable title slug.
 *
 * @module dsh-cross-memory/core/ulid
 */
import { randomBytes } from 'node:crypto'

const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const TIME_LEN = 10
const RAND_LEN = 16
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u

let lastTime = -1
const lastRand = new Uint8Array(10)

/** Encode 48-bit timestamp into 10 Crockford Base32 characters. */
function encodeTime(now: number): string {
  let time = Math.max(0, Math.trunc(now))
  const chars = new Array<string>(TIME_LEN)
  for (let index = TIME_LEN - 1; index >= 0; index -= 1) {
    chars[index] = ENCODING[time % 32] ?? '0'
    time = Math.floor(time / 32)
  }
  return chars.join('')
}

/** Encode 80-bit random buffer into 16 Crockford Base32 characters. */
function encodeRandom(bytes: Uint8Array): string {
  const chars: string[] = []
  let buffer = 0
  let bits = 0
  for (let index = 0; index < bytes.length; index += 1) {
    buffer = (buffer << 8) | (bytes[index] ?? 0)
    bits += 8
    while (bits >= 5) {
      bits -= 5
      chars.push(ENCODING[(buffer >>> bits) & 31] ?? '0')
    }
  }
  while (chars.length < RAND_LEN) chars.push('0')
  return chars.slice(0, RAND_LEN).join('')
}

/** Increment the 80-bit random state by 1 for monotonic ordering within the same millisecond. */
function incrementLastRand(): boolean {
  for (let index = lastRand.length - 1; index >= 0; index -= 1) {
    const value = (lastRand[index] ?? 0) + 1
    if (value <= 255) {
      lastRand[index] = value
      return true
    }
    lastRand[index] = 0
  }
  return false
}

/** Generate a monotonic 26-character ULID. */
export function ulid(now = Date.now()): string {
  let stamp = Math.max(0, Math.trunc(now))
  if (stamp <= lastTime) {
    if (!incrementLastRand()) {
      stamp = lastTime + 1
      randomBytes(10).copy(lastRand)
      lastTime = stamp
    } else {
      stamp = lastTime
    }
  } else {
    lastTime = stamp
    randomBytes(10).copy(lastRand)
  }
  return encodeTime(stamp) + encodeRandom(lastRand)
}

/** Check whether a string has valid ULID syntax. */
export function isUlid(value: string): boolean {
  return ULID_PATTERN.test(value)
}
