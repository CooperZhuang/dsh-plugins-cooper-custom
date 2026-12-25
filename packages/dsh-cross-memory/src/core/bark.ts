/**
 * Bark-only iOS push notification channel.
 *
 * Strictly obeys user notification discipline:
 * - Single channel (Bark POST JSON to `<server>/<key>`).
 * - Never calls macOS `osascript`.
 * - Never puts Bark key or notification body into query strings.
 * - Never logs the Bark key.
 * - Checks both HTTP 2xx AND JSON `code === 200`.
 *
 * @module dsh-cross-memory/core/bark
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface BarkConfig {
  readonly server: string
  readonly key: string
  readonly group?: string
  readonly level?: string
  readonly icon?: string
}

export interface BarkSendInput {
  readonly title: string
  readonly body: string
  readonly group?: string
  readonly level?: string
  readonly icon?: string
  readonly configPath?: string
  readonly explicitConfig?: Partial<BarkConfig>
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

export interface BarkSendResult {
  readonly ok: boolean
  readonly status?: number
  readonly reason?: string
}

/** Default path where Cooper stores Bark credentials on Mac & PC (`chmod 600`). */
export function defaultBarkConfigPath(): string {
  return join(homedir(), '.config', 'bark', 'bark.json')
}

/** Load Bark config from explicit overrides or `~/.config/bark/bark.json`. */
export async function loadBarkConfig(
  configPath?: string,
  explicit?: Partial<BarkConfig>,
): Promise<BarkConfig | undefined> {
  const rawPath = configPath !== undefined && configPath.trim().length > 0 ? configPath.trim() : defaultBarkConfigPath()
  const path = rawPath.startsWith('~/') || rawPath.startsWith('~\\') ? join(homedir(), rawPath.slice(2)) : rawPath
  let fileCfg: Partial<BarkConfig> = {}
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    fileCfg = {
      ...typeof parsed['server'] === 'string' ? { server: parsed['server'] } : {},
      ...typeof parsed['key'] === 'string' ? { key: parsed['key'] } : {},
      ...typeof parsed['group'] === 'string' ? { group: parsed['group'] } : {},
      ...typeof parsed['level'] === 'string' ? { level: parsed['level'] } : {},
      ...typeof parsed['icon'] === 'string' ? { icon: parsed['icon'] } : {},
    }
  } catch {
    // Missing or unreadable bark config file is handled cleanly below.
  }

  const key = (explicit?.key ?? fileCfg.key ?? '').trim()
  if (key.length === 0) return undefined
  const server = (explicit?.server ?? fileCfg.server ?? 'https://api.day.app').trim().replace(/\/+$/u, '')
  const group = explicit?.group ?? fileCfg.group
  const level = explicit?.level ?? fileCfg.level
  const icon = explicit?.icon ?? fileCfg.icon
  return {
    server,
    key,
    ...group !== undefined && group.length > 0 ? { group } : {},
    ...level !== undefined && level.length > 0 ? { level } : {},
    ...icon !== undefined && icon.length > 0 ? { icon } : {},
  }
}

/** Send one concise Bark push notification via POST JSON. Never throws. */
export async function sendBarkNotification(input: BarkSendInput): Promise<BarkSendResult> {
  const config = await loadBarkConfig(input.configPath, input.explicitConfig)
  if (config === undefined) {
    return { ok: false, reason: 'bark config or key missing (~/.config/bark/bark.json)' }
  }
  const fetchFn = input.fetchImpl ?? fetch
  const endpoint = `${config.server}/${encodeURIComponent(config.key)}`
  const payload: Record<string, string> = {
    title: input.title.slice(0, 120),
    body: input.body.slice(0, 600),
    group: input.group ?? config.group ?? 'dsh-memory',
    level: input.level ?? config.level ?? 'timeSensitive',
  }
  const icon = input.icon ?? config.icon
  if (icon !== undefined && icon.length > 0) payload['icon'] = icon

  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(input.timeoutMs ?? 6_000),
    })
    const text = await response.text()
    let code: unknown
    try {
      code = (JSON.parse(text) as { code?: unknown }).code
    } catch {
      code = undefined
    }
    if (!response.ok || code !== 200) {
      return {
        ok: false,
        status: response.status,
        reason: `HTTP ${response.status} body=${text.slice(0, 200)}`,
      }
    }
    return { ok: true, status: response.status }
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      reason: rawMsg.split(config.key).join('[REDACTED]').split(encodeURIComponent(config.key)).join('[REDACTED]'),
    }
  }
}
