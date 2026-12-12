# dsh-session-ops

Session operations for DeepSeek Harness (DSH): **really delete** persisted sessions and **move**
sessions between workspaces while keeping the workspace registry consistent.

One package, one host-plugin row, two halves:

| Half | What it does | Entry points |
| --- | --- | --- |
| delete | filter by ungrouped / temp / archive / subagent, batch select, per-session guards; removes data from disk | HTTP `/session-admin/api/*`, model tool `session_admin`, right-pane "会话管理" tab, conversation-header trash icon, settings page "会话工具" |
| move | relocate the log, rewrite `header.cwd`, follow workspace membership; optional memory follow (off by default) | HTTP `/session-move/api/*`, model tool `session_move`, right-pane "会话归位" tab, session context menu |
| workspace | register an **existing absolute directory** as a workspace (idempotent: an already-registered directory is returned unchanged); never moves a session | model tool `workspace_create` only — the panel's 「新建工作区…」button and its HTTP route were removed in 0.2.12 because the official **Add workspace** covers that surface |

The session-storage primitives live in this package under `lib/store/` (project-directory key
codec, `session[.vN].jsonl[.zstd]` frame read/write, workspace registry, `$DSH_HOME` and file
logging, HTTP plumbing) and are shared by both halves.

## Install

```bash
dsh plugin --profile <profile> add dsh-session-ops
```

Restart the host afterwards (or let DSH recompose the profile according to its hot-load rules).
The plugin row is declared in the bundled `cordis.patch.yml`; its entry id is `session-toolbox`.

## ⚠️ Destructive deletion

"Delete" means **really delete**, not archive:

- `<DSH_HOME>/sessions/<project-key>/<session-id>/` (session log)
- `<DSH_HOME>/storages/session_projcache/sessions/<session-id>.json` (projection cache)
- `<DSH_HOME>/rewind-snapshots/<session-id>/` (rewind snapshots, if present)

All three are removed from disk, and project directories left empty are cleaned up. **There is no
trash and no undo.** Back up `$DSH_HOME` yourself; the panel provides a dry run and a one-click confirmation card, but the operator owns the outcome.

The context-menu row resolves through a **single-session probe** (`/session-admin/api/probe`): a
menu `resolve` gets a 1 s budget (`resolutionTimeoutMs`, and a timed-out provider is dropped), while
a table-wide dry run measures every session directory (≈3.6 s for 391 sessions here) — so the row
used to appear only sometimes. The probe skips byte measurement and shares the exact guard chain
with `delete`; it only decides whether the row is enabled, and `delete` re-checks every guard. The
confirmation card is drawn in the page (never `window.confirm` / `window.prompt`: Electron throws
`prompt() is not supported.`) and deliberately asks for a single click — no typed confirmation word.

Safe defaults (configurable): `allowWorkspaceSessions=false`, `allowLiveSessions=false`,
`refuseRunning=true` — workspace sessions, live sessions and mid-turn moves are refused by default.

A move is not a delete: the session directory is relocated from the old project directory to the
new one, `header.cwd` is rewritten, and workspace membership follows. On kernel 0.2.2+
`session.lock` moves with it (same inode); if the target already holds a lease the move is refused
outright rather than leaving a split lease.

## Session panel "session log" (kernel 0.2.2-rc.3+)

On kernel 0.2.2-rc.3+ the Session panel in the conversation header carries a "会话日志" section
registered by this plugin (slot `conversation.session.panel.section`, order 350, after
environment / change requests / subagents / shared tasks / background jobs). It is read-only and
shows the current Session's durable artifact:

- size, compression format (`zstd` / uncompressed), header format classification (current /
  migration-required);
- the log file's **directory** (the full file path is in the row's tooltip);
- whether the Session is resident in the Host process and mid-turn, plus its workspace.

The **directory line is the action**: clicking it opens that directory in the OS file manager
(Finder / Explorer / xdg-open). There is no separate button — the section stays one row of
badges plus one clickable path. The click sends only the Session id to
`/session-admin/api/openDir`; the Host derives the directory from its own
`sessionPersistence.stat(sessionId)` result, so the browser never gets a generic
"open any folder" capability. A failed open is reported inline instead of throwing.

The data comes from one read-only `sessionPersistence.stat(sessionId)` call
(`/session-admin/api/health`). The route **never decompresses or reads the event log** and never
enumerates all sessions; deeper checks such as frame-level verification are out of scope. It
renders a placeholder while loading so the panel never hides the section title for lack of
content, and lowers its density when shown as an overlay.

On 0.2.1 hosts the slot is not declared: the registration stays pending without an error, and the
tabs, header icon, context menu, model tools and both HTTP prefixes keep working.

## Configuration

The plugin row has one shared `enabled` master switch; every other key is independent:

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | master switch; `false` registers no host routes or tools (the browser half still loads its tabs) |
| `root` | `''` | session root override; empty reads `sessionPersistence.root` (`$DSH_HOME/sessions` for the jsonl backend) |
| `adminAllowHosts` | `[]` | delete-half LAN trust list (parsed from the `Host` header) |
| `moveAllowHosts` | `[]` | move-half LAN trust list (exact `Host` header match) |
| `headerDeleteButton` | `true` | conversation-header trash icon (icon + two confirmations) |
| `allowWorkspaceSessions` | `false` | allow deleting sessions that belong to a workspace |
| `allowLiveSessions` | `false` | allow deleting sessions still loaded in the host |
| `maxBatch` | `200` | per-call batch delete limit |
| `refuseRunning` | `true` | refuse moving a session that is mid-turn |
| `maxSessions` | `2000` | max sessions listed by the move panel |
| `memoryFollow` | `off` | project-memory follow: `off` / `copy` / `move` (`move` is irreversible) |
| `repairForkChildrenOnBoot` | `true` | re-file fork children whose membership was lost, at boot |

The two trust keys **cannot** be merged: the delete half decides loopback from the `Host` header and
matches `adminAllowHosts` as a `host` or `host:port` authority, while the move half decides loopback
from the socket's `remoteAddress` and matches `moveAllowHosts` against the exact `Host` value. Both
reject `sec-fetch-site: cross-site` and cross-origin `Origin`; merging them would change one half's
observable behaviour. Both only affect LAN access, and only loopback is trusted by default.

The browser half registers one config card on the Plugins page: slot `plugins.bundle.config`, key =
the package name `dsh-session-ops`, carrying the seven volatile knobs (4 delete + 3 move). Saving
writes back to the profile's `cordis.patch.yml`; no restart needed.

## Compatibility

- Node.js `>=24`
- DSH `^0.2.1-rc.2 || ^0.2.2-alpha.2 || ^0.2.3-alpha.1`

The session context menu needs the kernel's `@deepseek-ai/dsh-client-ui-context-menu` service
(0.2.2+); without it only those two menu entries are missing — tabs, tools and HTTP endpoints keep
working. Moving `session.lock` and the boot-time fork-child repair both follow the 0.2.2+
persistence implementation. The Session panel's "会话日志" section needs 0.2.2-rc.3+ (the slot is
declared by `@deepseek-ai/dsh-client-ui-session-panel`); on older kernels the registration stays
pending without an error.

## Troubleshooting artifacts

Two file logs keep their original line formats (historical artifacts, deliberately not unified):

- `$DSH_HOME/logs/dsh-session-admin.log` — `[iso] level message`
- `$DSH_HOME/logs/dsh-session-move.log` — `iso [level] message`

Key move/repair lines: `membership repair mounted`, `membership: attached fork child …`,
`membership: attach failed …`, `membership sweep: re-attached N of M fork child(ren) …`.

## Using it as a library

`lib/store/` is independent of the plugin lifecycle and has zero `@deepseek-ai/*` dependencies, so it
can be imported on its own. Two entries are published:

```js
// package root: same surface as the former shared session-store entry
import { projectKey, readSessionHeader, hasZstd } from 'dsh-session-ops'

// or the explicit layered subpath
import { projectKey, readSessionHeader, hasZstd } from 'dsh-session-ops/store'
```

## Development

```bash
npm run build     # host tsc (src/ -> lib/, lib/types/), client tsc (client/ -> .client-build/),
                  # then scripts/build-client.mts emits the browser bundle to lib/client.js
npm test          # build, then node --test on test/**/*.test.ts (Node >= 24 runs TS natively)
```

All hand-written code is TypeScript now: host code in `src/`, the browser half in `client/`
(a plain classic-script IIFE for `window.__ModuleLoader__`, so it is emitted as one file rather
than bundled). `lib/**/*.js` and `lib/types/` are build output committed with the repo (so a
checkout/profile install works without a build); `test/*.ts` is run directly by Node, never emitted.

## License

MIT © 2026 Cooper Zhuang
