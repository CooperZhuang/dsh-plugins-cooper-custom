/**
 * The delivery channel: one operating-system notification.
 *
 * This plugin used to hand its notices to a desktop pet plugin over the host's
 * loopback HTTP. That dependency was removed on 2026-10-28 together with the pet:
 * a notice is only worth having if it arrives without a second plugin being
 * installed, configured, authenticated, and displayed. One channel that always
 * exists beats two where one silently fails.
 *
 * @module dsh-cross-memory/notify
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Post a macOS notification asynchronously so the Host event loop is never
 * blocked waiting on AppleScript.
 *
 * Deliberately the quiet kind: no sound, no focus steal. The point is that a
 * notice is not lost, not that it interrupts. Never throws — a notification
 * channel that can break a background pass is worse than a missed notice.
 *
 * @param title - notification title.
 * @param message - notification body.
 * @returns whether `osascript` accepted it.
 */
export async function systemNotification(title: string, message: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  const script = `display notification "${message.replace(/["\\]/gu, '')}" with title "${title.replace(/["\\]/gu, '')}"`
  try {
    await execFileAsync('osascript', ['-e', script], { timeout: 3_000 })
    return true
  } catch {
    return false
  }
}
