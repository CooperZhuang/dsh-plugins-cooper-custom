# dsh-folder-path

A DeepSeek Harness (DSH) Web plugin: paste a **folder** you just copied in Windows Explorer or macOS
Finder into the composer (`Ctrl+V` / `Cmd+V`) and get its **absolute path as text**, instead of the
stock "upload failed" dead end.

- Copy one folder → `Ctrl+V` (`Cmd+V` on macOS) → the draft gets `D:\work\data\2026Q1` or `/Users/me/work/data`
- Copy several folders → one path per line
- Ordinary text, images and real files paste exactly as before (the plugin only takes over when the
  paste payload actually contains a directory)

## The problem it solves

The browser is a sandbox: page JavaScript never sees a local file's disk path. Pasting a folder hands
the page a `File` with `size: 0` and `type: ''` — its bytes cannot be read, so DSH's upload path must
fail — and the path itself is not in the payload at all (`File.name` is just the basename).

The clipboard, however, is process-wide: on the machine running the host, it holds exactly the file
list you just copied. So the **host half** reads the platform clipboard's file list — CF_HDROP on
Windows, NSPasteboard file URLs on macOS — and hands the real absolute paths back to the browser half.

## Requirements

Windows (the clipboard is read through PowerShell 5.1 `System.Windows.Forms`) or macOS (system
`osascript`). Other platforms answer `unsupported-platform`; the client shows a notice and inserts no
path.

## Install

```sh
dsh plugin --profile <profile> add dsh-folder-path
```

Replace `<profile>` with the target profile name (for example `desktop` for the desktop app, `web` for `dsh web`).

From a source checkout:

```sh
git clone https://github.com/CooperZhuang/dsh-plugins-cooper-custom.git
dsh plugin --profile <profile> add ./dsh-plugins-cooper-custom/packages/dsh-folder-path
```

Then refresh the page. Since Desktop Beta 2.0.18-beta.1 (core 0.2.1-rc.2) a newly added bundle row
is usually hot-mounted, so the host needs no restart; **earlier versions require restarting
`dsh web`**. Restarting once is always safe when in doubt.

Check it mounted: `dsh --profile <profile> --dump-config` should show a `# == dsh-folder-path` layer.

### Uninstall

```sh
dsh plugin --profile <profile> remove dsh-folder-path
```

Restart the host once afterwards.

## Compatibility

This package declares `engines.dsh: ^0.2.1-rc.2 || ^0.2.2-alpha.2 || ^0.2.3-alpha.1 || ^0.3.0-rc.1` and Node.js `>=24`. It was checked
item by item against **DSH 0.2.1-rc.2** (npm `@deepseek-ai/dsh` 0.2.1-rc.2): installing, composing,
the host route and the browser half all work as before. If a kernel interface changes, the worst case is
that the plugin stops taking over folder pastes and behaviour falls back to stock — the original
paste/upload path is never broken. The plugin touches exactly this much of the kernel:

| Kernel interface | Used for |
|---|---|
| the `webServer` service: `ctx.inject(['webServer'])` + `ctx.webServer.register({ kind: 'exact', … })` | the host half registers its exact route |
| `ctx.effect` / `ctx.logger` | mounting and cleaning up the route, warning on a failed clipboard probe |
| the plugin entry's `name` / `apply(ctx, config)` shape | how the host half is loaded |
| `package.json`'s `dsh.bundle.patch` and `dsh.client.platform` | the bundle patch layer and the browser half's module registration |
| `exports['./client']` + `window.__ModuleLoader__.load({ id, factory })` | how the browser half is loaded |

The plugin involves **no subagents**, so the kernel 0.2.1-rc.2 subagent convention
(`startActivation({provider, request})`, Agent Presets) changes nothing for it. `test/manifest.test.ts`
and `test/client.test.ts` pin the list above in the test suite.

## Use

1. Select one or more folders in Explorer / Finder and press `Ctrl+C` (`Cmd+C` on macOS)
2. Return to the DSH Web composer and press `Ctrl+V` (`Cmd+V` on macOS)
3. The paths appear in the draft; when the host cannot resolve them, a notice appears and the draft is
   left untouched

## How it works

| Half | Where | Job |
|---|---|---|
| Host `lib/index.js` | host process (`webServer`) | exact route `POST /dsh-folder-path/api/v1/clipboard-paths`: read the platform clipboard's file list (CF_HDROP on Windows, NSPasteboard on macOS), match the folder names the browser reported, answer with the real absolute paths |
| Client `lib/client.js` | browser (`__ModuleLoader__` bundle) | capture-phase `paste` interception, only when the payload contains a directory; asks the host, then inserts the text through DSH's own paste path |

Insertion does not poke the DOM: the client re-dispatches a synthetic `paste` carrying only
`text/plain`, which reaches the editor's **native text-paste command** (draft state, command menu,
undo history and existing chips all stay intact). Engines that refuse to construct a `ClipboardEvent`
with clipboard data fall back to `document.execCommand('insertText')`.

The host reads the clipboard per platform. Windows uses PowerShell
(`System.Windows.Forms.Clipboard`) and emits **base64(UTF-8 JSON)**, so paths with Chinese characters
or spaces survive the redirected process's code page. macOS uses `osascript -l JavaScript` to read the
NSPasteboard's `public.file-url` entries and merges Finder's legacy `NSFilenamesPboardType` list, so a
multi-selection cannot collapse into one item; directory versus file is decided on the host side
(`stat` on macOS, `Directory::Exists` in the PowerShell probe). Concurrent pastes share one probe.

## Configuration

Every knob is optional and lives in the profile patch layer (`~/.dsh/profiles/web/cordis.patch.yml`,
or this package's own `cordis.patch.yml`, which `dsh plugin add` wires in):

```yaml
- insert:
    - id: folder-path
      name: dsh-folder-path
      config:
        enabled: true          # false mounts the host half inert: no route is registered, so a folder paste only shows a notice
        timeoutMs: 5000        # per-probe budget
        powershell: powershell.exe   # also settable via DSH_FOLDER_PATH_POWERSHELL
        osascript: /usr/bin/osascript # also settable via DSH_FOLDER_PATH_OSASCRIPT
        allowNonLoopback: false      # true = let a remote browser read this host's clipboard
```

## Security boundary

- **Read-only**: the route only reads the clipboard; files are never opened, copied or uploaded
- **Loopback only** by default (`remote-not-supported`), so a remote browser is never handed the
  *host machine's* paths
- **Same-origin**: a request carrying `Origin` must match `Host`, else 403
- **No guessing**: the reported folder name must match a clipboard entry; otherwise the request fails
  loudly instead of returning a plausible-looking wrong path
- **No caching**: `cache-control: no-store`

## Known limitations

- **Windows and macOS only.** Other platforms answer `unsupported-platform` and the client shows a notice.
- **Paste only, not drag-and-drop.** A drop payload carries no disk path either; this plugin does not
  guess, so dropping a folder keeps the stock behaviour.
- **Remote access cannot reach your clipboard.** Over a LAN address, port forward or jump host the
  clipboard belongs to the machine running the host. That is rejected by default;
  `allowNonLoopback: true` reads the host's clipboard instead (only sensible when the browser and the
  host are the same machine reached through a LAN IP).
- Windows requires PowerShell 5.1 with `System.Windows.Forms`; if policy blocks it the route answers
  `clipboard-error` and the client explains.
- macOS uses the system `osascript`; reading the pasteboard needs no TCC grant and raises no
  "allow clipboard access" prompt. Only the standard copy flavours (`public.file-url`,
  `NSFilenamesPboardType`) are recognised — an app that puts files on the pasteboard in a private
  format will not be read.

## Development

```sh
npm run build   # host tsc (src/index.ts -> lib/index.js, declarations in lib/types) and client tsc
                # (client/index.ts -> .client-build/index.js); then scripts/build-client.mts writes lib/client.js
npm test        # builds both halves, then host route / browser-half contract / manifest contract tests
                # (node --test, no DSH server needed)
```

Browser-side debugging hooks (devtools console):

```js
await __dshFolderPath.probe(['folder-name'])   // ask the host directly
__dshFolderPath.insert(document.querySelector('[contenteditable]'), 'text')
```

After changing the **browser half**: `npm run build`, then refresh the page — **no host restart
needed**. `dsh-client-hmr` polls every client bundle every 500 ms, recomputes the revision after a
rebuild and pushes it to the page. Only **adding** a client module needs a restart (the startup scan
decides which client modules exist).

After changing the **host half**: you must **restart the host process** (the host goes through Node's
ESM cache, so the running copy of the code does not change with it). In the Desktop app, quit the app
completely and reopen it — closing the window is not quitting.

## Credits

The architecture follows the macOS plugin [jhuanxx44/dsh-paste-path](https://github.com/jhuanxx44/dsh-paste-path)
(copy in Finder → host reads the pasteboard → Ctrl+V inserts the path): its loopback/same-origin
checks, host-side system-clipboard reads and the "the clipboard belongs to the machine running dsh"
boundary all carry over. This plugin brings the same idea to the Windows clipboard and triggers on
the **paste event's directory payload** (Windows offers no cheap pasteboard change counter to poll).

## License

MIT
