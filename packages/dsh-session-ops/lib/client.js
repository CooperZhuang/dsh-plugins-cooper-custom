"use strict";
/**
 * `dsh-session-ops` 浏览器半边。
 *
 * 作为包的 `./client` 产物发布：DSH 客户端模块系统把它当普通经典脚本加载
 * （`window.__ModuleLoader__.load({ id, factory })`），React 由外壳预置
 * （`factory(require)` 里 `require('react')`）。刻意写成无打包器的普通脚本。
 *
 * 这个文件是**两个原插件浏览器半边的合并**：
 *   - 删除半边：`dsh-session-admin/lib/client.js`（右栏「会话管理」页签 + 会话标题栏
 *     垃圾桶图标 + 设置页 section + 那 4 个删除旋钮）；
 *   - 搬迁半边：`dsh-session-move/lib/client.js`（右栏「会话归位」页签 +
 *     那 3 个搬迁旋钮）。左栏底部那个 ⇄ 入口已按 2026-10-26 的要求去掉。
 *
 * 合并方式（为了可逐字核对）：两半各自原封不动地待在一个**块作用域**里
 * （`{ ... }`），块里的常量/组件名互不冲突，所以一行都不用重命名；块尾把该半边的
 * `{ inject, apply }` 交给外层，外层合成一个插件对象。两个半边互不知道对方。
 *
 * ## 对外契约（与合并前逐字一致）
 *
 *   - 页签：kind/id 仍是 `dsh-session-admin:manager`（+`…:manager-via-better-sidebar`）
 *     与 `dsh-session-move:panel`（+`…:panel-via-better-sidebar`），标题分别是
 *     「会话管理」「会话归位」，角标语义不变（删除半边：未分组条数；搬迁半边：无）；
 *   - 会话标题栏垃圾桶的 id `dsh-session-admin:delete-current`（仍然是**图标**，
 *     开关由 Host 的 `headerDeleteButton` 决定，默认开启，删除要过一次确认卡片）；
 *   - 数据面仍然只打各自的前缀：`/session-admin/api` 与 `/session-move/api`。
 *
 * ## 统一右键菜单（DSH 0.2.2-rc.1 起）
 *
 * 会话行右键 / Shift+F10 的菜单里有两项本插件的动作，两半各注册一个 `target:'session'`
 * 的贡献（各自用自己的 HTTP 客户端，互不依赖），合起来是两项：
 *
 *   - 「移动会话到工作区…」（搬迁半边，order 500）：菜单里只判断能不能搬并写出理由，
 *     点下去时重新读一次 Host 状态，然后打开既有右栏「会话归位」面板并选中这条会话；
 *   - 「删除会话…」（删除半边，order 620，`afterContent` 与原生「归档」同区）：与标题栏
 *     垃圾桶**共用** `deleteSessionFlow`（预演 → 确认卡片 → 删除），`run` 里会再预演
 *     一次，所以菜单打开到点下去之间状态变了也不会绕过守卫。
 *
 * 两项的图标注册在 `contextMenu.icon` 的 keyed slot 上；没有 `contextMenus` 服务
 * （0.2.1 及更早的外壳）时这两项整体缺席，其它注册照旧——服务是**可选**注入的。
 *
 * ## 合并的那一处：配置卡片
 *
 * 合并前是两张卡片（`dsh-session-admin#session-admin` / `dsh-session-move#session-move`），
 * 现在只有**一张**，7 个 volatile 旋钮全在（删除 4 个 + 搬迁 3 个）。搬迁半边的卡片
 * 代码就此删除，它的 3 个字段与 `enum` 控件形态并入删除半边那张卡片。
 *
 * 2026-09-25 起这张卡片挂在**插件页**：槽 `plugins.bundle.config`、key = 包名
 * `dsh-session-ops`，渲染在本组合包页面的「描述与行之间」。原来那处
 * `plugins.row.config`（key `dsh-session-ops#session-toolbox`）随之摘掉——同一份
 * 表单只留一处。设置页的 `settings.section`（标签「会话工具」）**保留**：那是清理面板
 * 页，不是配置菜单。卡片体一个字符都没改：这个槽不传 `form`，所以注册项的 `inject`
 * 把 `ctx.configForms.get('session-toolbox')` 的 `{ state, mutate }` 喂给它。
 *
 * ## 会话面板（0.2.2-rc.3+）：只读的「会话日志」section
 *
 * 会话标题栏的「会话面板」里注册一个只读 section（`conversation.session.panel.section`、
 * id `dsh-session-ops:session`、order 350）：一次 `/session-admin/api/health`（Host 侧
 * `sessionPersistence.stat`）展示日志路径 / 大小 / 压缩格式 / 格式分类 / 驻留与运行状态。
 * 不整读日志；0.2.1 宿主没有这个槽时注册挂起、不报错。
 *
 * @module dsh-session-ops/client
 */
;
(function () {
    const PACKAGE = 'dsh-session-ops';
    // ───────────────────────────────────────────────────────────────────────
    // 删除半边（原 dsh-session-admin/lib/client.js，逐字搬入）
    //
    // 块作用域：两半的常量/组件同名（S、API、createApi、createConfigCard…）也不会撞车，
    // 因此**半边的每一行都是原文件的原字节**（只改了行尾：原 client.js 是 CRLF，这里是 LF）。
    // 唯一被改的是 `factory: (require) => {` → `sessionAdminHalf = (require) => {`。
    // ───────────────────────────────────────────────────────────────────────
    /** 删除半边的插件对象，块尾交给外层合成（见文件末尾的 `target.load`）。 */
    let sessionAdminHalf;
    {
        const API = '/session-admin/api';
        /**
         * 页签标识。两条注册路径**必须用不同的字符串**，这是实测出来的硬约束：
         *
         * betterSidebar 把描述符的 `id` 直接当成原生 `kind` 注册
         * （dsh-better-sidebar/lib/client.js:17034 `kind: descriptor.id`）。如果我们
         * 原生那条也用同一个 kind，那么「先撤原生、再注册 betterSidebar」的做法挡不住
         * 冲突——实测里原生的 dispose 不是同步生效的，两条会短暂并存，于是：
         *   `sidebarRight: tab kind "…" is already registered (extension)`
         * 换个 kind 就从根本上不可能撞，也不必去赌 dispose 的时序。
         *
         * 代价是打开页签时不知道当前是哪条在生效，所以 `openManagerTab` 两个都试。
         */
        const TAB_ID = 'dsh-session-admin:manager';
        /** 走 betterSidebar 时用的描述符 id（不透明，但必须与 TAB_ID 不同）。 */
        const BETTER_TAB_ID = 'dsh-session-admin:manager-via-better-sidebar';
        /** 跨入口传递的预设筛选（设置页/头部按钮 → 管理面板）。 */
        const pending = { cwdPrefix: undefined, scope: undefined };
        const S = {
            root: { padding: '4px 2px', fontSize: 13, color: 'inherit', display: 'flex', flexDirection: 'column', gap: 10 },
            bar: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
            select: { padding: '4px 8px', fontSize: 12.5, borderRadius: 6, border: '1px solid var(--dsh-border, #d0d5dd)', background: 'transparent', color: 'inherit' },
            input: { padding: '4px 8px', fontSize: 12.5, borderRadius: 6, border: '1px solid var(--dsh-border, #d0d5dd)', background: 'transparent', color: 'inherit', flex: '1 1 140px', minWidth: 120 },
            button: { padding: '5px 10px', fontSize: 12.5, borderRadius: 6, border: '1px solid var(--dsh-border, #d0d5dd)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
            danger: { padding: '5px 10px', fontSize: 12.5, borderRadius: 6, border: '1px solid transparent', background: 'var(--dsh-danger, #d92d20)', color: '#fff', cursor: 'pointer' },
            primary: { padding: '5px 10px', fontSize: 12.5, borderRadius: 6, border: '1px solid transparent', background: 'var(--dsh-accent, #4d6bfe)', color: '#fff', cursor: 'pointer' },
            muted: { fontSize: 12, opacity: 0.62 },
            error: { fontSize: 12.5, color: 'var(--dsh-danger, #d92d20)' },
            list: { border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.22))', borderRadius: 8, maxHeight: 420, overflow: 'auto' },
            row: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '6px 8px', overflow: 'hidden', borderTop: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.16))' },
            rowFirst: { borderTop: 'none' },
            title: { fontSize: 12.5, lineHeight: 1.4, wordBreak: 'break-word', overflowWrap: 'anywhere' },
            path: { fontSize: 11.5, opacity: 0.6, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
            badge: { fontSize: 10.5, padding: '0 5px', borderRadius: 999, border: '1px solid var(--dsh-border, #d0d5dd)', opacity: 0.75, whiteSpace: 'nowrap' },
            result: { border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.22))', borderRadius: 8, padding: '8px 10px', fontSize: 12 },
            headerIconButton: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, padding: 6, border: 'none', borderRadius: 28, background: 'transparent', color: 'inherit', cursor: 'pointer', flex: 'none', opacity: 0.78 },
            // 「会话日志」section：只读的一小块元数据，没有表单与列表。
            log: { display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 },
            logRow: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 },
            logPath: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11, lineHeight: 1.4, opacity: 0.62, wordBreak: 'break-all' },
            logPathDense: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', wordBreak: 'normal' },
            // 目录本身就是「打开」的入口：不额外占一行、不再画一颗按钮，悬停时用下划线提示可点。
            logPathAction: { display: 'block', width: '100%', textAlign: 'left', padding: 0, border: 'none', background: 'none', color: 'inherit', cursor: 'pointer' },
            logPathHover: { opacity: 0.95, textDecoration: 'underline' },
        };
        /**
         * 面板的两种排版。
         *
         * 同一个组件在两个容器里渲染，宿主的尺寸约束完全不同：
         *   - 右侧面板页签：容器有确定高度，列表应当**撑满**它，否则下面的空间全空着
         *     （这正是把 420px 上限直接搬进页签的后果）。
         *   - 设置弹窗：容器是普通文档流，没有确定高度，给一个上限反而更好——列表自己
         *     滚动，而不是把弹窗无限拉长。
         * 所以 `fill` 由调用方给：页签传 true，设置页不传。
         */
        const S_FILL = {
            root: { height: '100%', minHeight: 0, boxSizing: 'border-box' },
            list: { maxHeight: 'none', flex: '1 1 auto', minHeight: 0 },
        };
        /** 人可读字节数。 */
        function human(bytes) {
            if (!Number.isFinite(bytes) || bytes <= 0)
                return '0 B';
            const units = ['B', 'KB', 'MB', 'GB'];
            let value = bytes;
            let unit = 0;
            while (value >= 1024 && unit < units.length - 1) {
                value /= 1024;
                unit += 1;
            }
            return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
        }
        /** 同一时刻只留一张确认卡片；重入按取消处理，不叠第二张。 */
        let confirmDeletionOpen = false;
        /**
         * 删除确认：画在页面里的确认卡片，`Promise<boolean>`。
         *
         * **不能用 `window.prompt` / `window.confirm`**：DSH Desktop 跑在 Electron 里，
         * `window.prompt` 直接抛 `prompt() is not supported.`（0.2.3-alpha.3 实测），旧实现
         * 因此永远卡在「输入确认词」那一步，界面上只剩一句
         * `删除失败：prompt() is not supported.`——功能看起来像坏了，其实一次都没删过。
         * 卡片挂在 `document.body` 上，不依赖宿主对话框，桌面端与浏览器行为一致。
         *
         * 一步：说明删什么，点「删除」即可。「删除」是危险色按钮且排在最后，误点仍要
         * 多走一步；Esc、取消、点遮罩都按取消处理。
         *
         * @param summary - 这次删除的对象描述（条数、体积或会话 id）。
         * @returns 用户是否确认删除。
         */
        function confirmDeletion(summary) {
            if (confirmDeletionOpen)
                return Promise.resolve(false);
            confirmDeletionOpen = true;
            return new Promise((resolve) => {
                const overlay = document.createElement('div');
                overlay.style.position = 'fixed';
                overlay.style.inset = '0';
                overlay.style.zIndex = '2147483000';
                overlay.style.display = 'flex';
                overlay.style.alignItems = 'center';
                overlay.style.justifyContent = 'center';
                overlay.style.padding = '24px';
                overlay.style.background = 'rgba(0, 0, 0, 0.42)';
                const card = document.createElement('div');
                card.setAttribute('role', 'alertdialog');
                card.setAttribute('aria-modal', 'true');
                card.style.width = '100%';
                card.style.maxWidth = '400px';
                card.style.boxSizing = 'border-box';
                card.style.display = 'flex';
                card.style.flexDirection = 'column';
                card.style.gap = '10px';
                card.style.padding = '16px';
                card.style.borderRadius = '12px';
                card.style.border = '1px solid var(--dsw-alias-border-l2, var(--dsh-border, #d0d5dd))';
                card.style.background = 'var(--dsw-alias-bg-overlay, var(--dsh-surface, #fff))';
                card.style.color = 'inherit';
                card.style.boxShadow = '0 12px 32px rgba(0, 0, 0, 0.28)';
                const what = document.createElement('div');
                what.style.fontSize = '13px';
                what.style.lineHeight = '1.55';
                what.textContent = summary;
                const note = document.createElement('div');
                note.style.fontSize = '12px';
                note.style.lineHeight = '1.5';
                note.style.color = 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))';
                note.textContent = '会话日志、投影缓存与回退快照一并移除，无法撤销。';
                const bar = document.createElement('div');
                bar.style.display = 'flex';
                bar.style.gap = '8px';
                bar.style.justifyContent = 'flex-end';
                const dismiss = document.createElement('button');
                dismiss.type = 'button';
                dismiss.textContent = '取消';
                dismiss.style.cssText =
                    'padding:5px 12px;font-size:12.5px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2, #d0d5dd);background:transparent;color:inherit;cursor:pointer';
                const accept = document.createElement('button');
                accept.type = 'button';
                accept.textContent = '删除';
                accept.style.cssText =
                    'padding:5px 12px;font-size:12.5px;border-radius:8px;border:1px solid transparent;background:var(--dsw-alias-state-error-primary, #d92d20);color:#fff;cursor:pointer';
                let settled = false;
                function finish(confirmed) {
                    if (settled)
                        return;
                    settled = true;
                    confirmDeletionOpen = false;
                    dismiss.removeEventListener('click', onDismiss);
                    accept.removeEventListener('click', onAccept);
                    overlay.removeEventListener('mousedown', onBackdrop);
                    document.removeEventListener('keydown', onKey, true);
                    if (overlay.parentNode !== null)
                        overlay.parentNode.removeChild(overlay);
                    resolve(confirmed);
                }
                function onDismiss() {
                    finish(false);
                }
                function onAccept() {
                    finish(true);
                }
                function onBackdrop(event) {
                    if (event.target === overlay)
                        finish(false);
                }
                function onKey(event) {
                    if (event.key !== 'Escape')
                        return;
                    if (typeof event.preventDefault === 'function')
                        event.preventDefault();
                    if (typeof event.stopPropagation === 'function')
                        event.stopPropagation();
                    finish(false);
                }
                dismiss.addEventListener('click', onDismiss);
                accept.addEventListener('click', onAccept);
                overlay.addEventListener('mousedown', onBackdrop);
                // Esc 兜底：捕获阶段监听，输入框有焦点时也收得到。
                document.addEventListener('keydown', onKey, true);
                card.appendChild(what);
                card.appendChild(note);
                bar.appendChild(dismiss);
                bar.appendChild(accept);
                card.appendChild(bar);
                overlay.appendChild(card);
                document.body.appendChild(overlay);
                if (typeof dismiss.focus === 'function')
                    dismiss.focus();
            });
        }
        /** 时间戳 → `MM-DD HH:mm`。 */
        function stamp(ms) {
            if (!Number.isFinite(ms) || ms <= 0)
                return '';
            const d = new Date(ms);
            const pad = (n) => String(n).padStart(2, '0');
            return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }
        /**
         * Host 侧 API 客户端。
         *
         * `signal` 是给右键菜单的 `resolve` 用的：菜单一关，Host 还没答完的那次查询就该
         * 作废（否则除了 prepare 被丢弃，还会白扫一遍目录）。
         */
        function createApi() {
            async function call(method, payload, signal) {
                const response = await fetch(`${API}/${method}`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify(payload ?? {}),
                    ...(signal === undefined ? null : { signal }),
                });
                let body;
                try {
                    body = await response.json();
                }
                catch {
                    throw new Error(`HTTP ${response.status}`);
                }
                if (body === null || typeof body !== 'object' || body.ok !== true) {
                    throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
                }
                return body.value;
            }
            return { call };
        }
        // ── 「本会话日志」section（DSH 0.2.2-rc.3+ 的会话面板） ─────────────────────
        //
        // 数据来自 Host 的只读 `health` 方法：一次 `sessionPersistence.stat()`，不整读日志。
        // 这一段与右栏页签、标题栏垃圾桶完全解耦——它只读，不参与删除/搬迁。
        /**
         * 「会话日志」section 的数据面：按 sessionId 缓存 + 同一会话单飞 + 切会话取消。
         *
         * 做成独立对象而不是组件里的 useState，有三个理由：
         *   - 面板每次展开都会重新挂载 section，缓存要跨挂载保留，否则每次展开都重新 stat；
         *   - 切 `sessionId` 时必须能**主动 abort** 上一条在途请求（慢会话的结果回来时界面
         *     已经在看另一条会话了）；
         *   - 注册项通过 `inject` 把它交给组件，测试可以直接拿到它验证取消行为，不用渲染 React。
         * @param api - 删除半边的 Host API 客户端（与页面共用 `/session-admin/api` 前缀）。
         * @returns 数据面：`entryOf` / `load` / `refresh` / `subscribe` / `abort`。
         */
        function createSessionLogHealth(api) {
            /** sessionId → `{state, value?, message?, at?}`。 */
            const entries = new Map();
            /** sessionId → 在途请求的 AbortController。 */
            const controllers = new Map();
            const listeners = new Set();
            const notify = () => {
                for (const listener of [...listeners]) {
                    try {
                        listener();
                    }
                    catch {
                        /* 单个订阅者失败不影响其它 */
                    }
                }
            };
            const setEntry = (sessionId, entry) => {
                entries.set(sessionId, entry);
                notify();
            };
            const isCurrent = (sessionId, controller) => controllers.get(sessionId) === controller;
            const dropController = (sessionId, controller) => {
                if (isCurrent(sessionId, controller))
                    controllers.delete(sessionId);
            };
            /**
             * 取消**其它**会话的在途请求。面板同一时刻只显示一条会话，切走之后旧请求的结果
             * 已经没人看；只取消别的 id，不碰当前 id 自己的请求。
             */
            function abortOthers(sessionId) {
                for (const [other, controller] of [...controllers]) {
                    if (other === sessionId)
                        continue;
                    controllers.delete(other);
                    try {
                        controller.abort();
                    }
                    catch {
                        /* 已结束的控制器再 abort 也无害 */
                    }
                }
            }
            /**
             * 读一条会话的日志摘要。
             * @param sessionId - 会话 id。
             * @param options - `{force: true}` 跳过缓存（手动刷新）；默认命中 ready 缓存直接返回。
             * @returns 该会话的最新条目（被取消/失败时也 resolve，状态里写着原因）。
             */
            async function load(sessionId, options = {}) {
                if (typeof sessionId !== 'string' || sessionId === '')
                    return undefined;
                const cached = entries.get(sessionId);
                if (options.force !== true && cached !== undefined && cached.state === 'ready')
                    return cached;
                abortOthers(sessionId);
                if (controllers.has(sessionId))
                    return entries.get(sessionId);
                const controller = new AbortController();
                controllers.set(sessionId, controller);
                // 这次 loading 的身份标记：被取消时只撤掉自己写入的那条，不覆盖后来者的条目。
                const token = {};
                setEntry(sessionId, { state: 'loading', value: cached?.value, at: cached?.at, token });
                try {
                    const value = await api.call('health', { sessionId }, controller.signal);
                    dropController(sessionId, controller);
                    if (controller.signal.aborted)
                        return entries.get(sessionId);
                    setEntry(sessionId, { state: 'ready', value, at: Date.now() });
                }
                catch (error) {
                    dropController(sessionId, controller);
                    if (controller.signal.aborted) {
                        // 取消不是失败：把这次 loading 撤掉，回到取消前的样子。
                        const current = entries.get(sessionId);
                        if (current?.token === token) {
                            if (cached === undefined) {
                                entries.delete(sessionId);
                                notify();
                            }
                            else {
                                setEntry(sessionId, cached);
                            }
                        }
                        return entries.get(sessionId);
                    }
                    setEntry(sessionId, {
                        state: 'error',
                        message: String(error?.message ?? error),
                        value: cached?.value,
                        at: cached?.at,
                    });
                }
                return entries.get(sessionId);
            }
            return {
                /** 当前已知条目；没有就是 undefined（首次加载中）。 */
                entryOf(sessionId) {
                    return entries.get(sessionId);
                },
                load,
                /** 手动刷新：绕过缓存。 */
                refresh(sessionId) {
                    return load(sessionId, { force: true });
                },
                /** 订阅状态变化；返回退订函数。 */
                subscribe(listener) {
                    listeners.add(listener);
                    return () => {
                        listeners.delete(listener);
                    };
                },
                /**
                 * 在系统文件管理器里打开该会话日志所在目录。
                 *
                 * 只把 sessionId 交给 Host（目录由 Host 从 stat 结果推导），浏览器拿不到任意
                 * 路径的打开能力；失败时返回结构化原因，交给按钮显示一句话。
                 * @param sessionId - 会话 id。
                 * @returns `{ok:true, dir}` 或 `{ok:false, reason, message?}`（请求本身失败也算结果）。
                 */
                async openDir(sessionId) {
                    try {
                        const result = await api.call('openDir', { sessionId });
                        return typeof result === 'object' && result !== null ? result : { ok: false, reason: 'unknown' };
                    }
                    catch (error) {
                        return { ok: false, reason: 'request-failed', message: String(error?.message ?? error) };
                    }
                },
                /** 取消某条会话的在途请求（section 卸载时用：没人等这个结果了）。 */
                abort(sessionId) {
                    const controller = controllers.get(sessionId);
                    if (controller === undefined)
                        return;
                    controllers.delete(sessionId);
                    try {
                        controller.abort();
                    }
                    catch {
                        /* 同上 */
                    }
                },
            };
        }
        /** `formatStatus` 的界面文案。 */
        function describeFormat(status) {
            if (status === 'current')
                return '格式正常';
            if (status === 'migration-required')
                return '需要迁移';
            return '格式未知';
        }
        /** 压缩格式的界面文案（`''` 是内核 jsonl 后端的「未压缩」）。 */
        function describeCompression(compression) {
            if (compression === 'zstd')
                return 'zstd';
            if (compression === '')
                return '未压缩';
            if (typeof compression === 'string' && compression !== '')
                return compression;
            return '压缩未知';
        }
        /** `found:false` 的一句话原因。 */
        function describeMissingLog(entry) {
            const reason = entry?.value?.reason;
            if (reason === 'not-found')
                return '宿主上没有这条会话的日志';
            if (reason === 'persistence-unavailable')
                return '宿主未暴露会话持久化 stat，读不到日志信息';
            if (reason === 'read-failed')
                return `读取失败：${entry?.value?.message ?? '未知错误'}`;
            return '没有可显示的日志信息';
        }
        /** 「打开目录」失败时的界面文案。 */
        function describeOpenFailure(reason) {
            if (reason === 'not-found')
                return '这条会话已不在磁盘上';
            if (reason === 'persistence-unavailable')
                return '宿主未暴露会话持久化 stat';
            if (reason === 'read-failed')
                return '读取会话失败';
            if (reason === 'no-directory')
                return '这条会话还没有落盘文件';
            if (reason === 'open-failed')
                return '系统没能打开目录';
            if (reason === 'request-failed')
                return '请求失败';
            return '打开失败';
        }
        /** 从文件路径取目录（浏览器里没有 node:path，只做最小处理）。 */
        function dirOfFile(path) {
            const text = String(path);
            const index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
            return index > 0 ? text.slice(0, index) : text;
        }
        /**
         * 「会话日志」section：只读展示本会话的落盘工件。
         *
         * 加载中也要渲染占位：这个槽**内容为空时连 section 标题都不画**，返回 null 会让
         * 整个入口看起来不存在。overlay 展示时降密度（路径单行省略、格式徽章只在不正常时出现）。
         * @param React - 外壳预置的 React。
         * @param fallbackHealth - 数据面；注册项的 `inject` 会给同一个对象。
         * @returns React 组件。
         */
        function createSessionLogSection(React, fallbackHealth) {
            const h = React.createElement;
            return function SessionLogSection(props) {
                const health = props?.health ?? fallbackHealth;
                const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : '';
                const dense = props?.presentation === 'overlay';
                const [, setTick] = React.useState(0);
                React.useEffect(() => {
                    let alive = true;
                    const unsubscribe = health.subscribe(() => {
                        if (alive)
                            setTick((value) => value + 1);
                    });
                    void health.load(sessionId);
                    return () => {
                        alive = false;
                        unsubscribe();
                        health.abort(sessionId);
                    };
                }, [sessionId]);
                const entry = health.entryOf(sessionId);
                const [openState, setOpenState] = React.useState({ kind: 'idle', message: '' });
                const [openHover, setOpenHover] = React.useState(false);
                React.useEffect(() => {
                    setOpenState({ kind: 'idle', message: '' });
                }, [sessionId]);
                // 失败/读取中只给「重试」；有数据时目录本身就是打开入口——刷新按钮对只读面板没有意义。
                const retryButton = h('button', { type: 'button', style: S.button, onClick: () => void health.refresh(sessionId) }, '重试');
                if (entry === undefined || entry.state === 'error') {
                    return h('div', { style: S.log }, h('div', { style: entry === undefined ? S.muted : S.error }, entry === undefined ? '读取中…' : `读取失败：${entry.message}`), entry === undefined ? null : retryButton);
                }
                const value = entry.value;
                if (value === undefined || value?.found !== true) {
                    return h('div', { style: S.log }, h('div', { style: S.muted }, describeMissingLog(entry)), retryButton);
                }
                const badges = [
                    h('span', {
                        key: 'size',
                        style: S.badge,
                        title: Number.isFinite(value.sizeBytes) ? `${value.sizeBytes} B` : undefined,
                    }, Number.isFinite(value.sizeBytes) ? human(value.sizeBytes) : '大小未知'),
                ];
                // overlay 只保留「不正常」的格式提示：正常时不再占一行。
                if (!dense || (value.formatStatus !== undefined && value.formatStatus !== null && value.formatStatus !== 'current')) {
                    badges.push(h('span', { key: 'format', style: S.badge }, describeFormat(value.formatStatus)));
                    badges.push(h('span', { key: 'compression', style: S.badge }, describeCompression(value.compression)));
                }
                if (value.running === true)
                    badges.push(h('span', { key: 'running', style: S.badge }, '运行中'));
                if (value.resident === true)
                    badges.push(h('span', { key: 'resident', style: S.badge }, '驻留'));
                if (entry.state === 'loading')
                    badges.push(h('span', { key: 'loading', style: S.muted }, '刷新中…'));
                // 界面上直接给「目录」而不是长文件路径：点目录就是在文件管理器里打开它。
                // 不再单独画一颗按钮——一行元信息 + 一行可点的目录就是这个 section 的全部内容。
                const dir = typeof value.dir === 'string' ? value.dir : value.path === null ? null : dirOfFile(value.path);
                const openDir = () => {
                    if (dir === null || openState.kind === 'opening')
                        return;
                    const targetId = sessionId;
                    setOpenState({ kind: 'opening', message: '' });
                    void health.openDir(targetId).then((result) => {
                        if (result?.ok === true)
                            setOpenState({ kind: 'opened', message: '已在文件管理器中打开' });
                        else
                            setOpenState({ kind: 'error', message: describeOpenFailure(result?.reason) });
                    });
                };
                const feedback = openState?.kind === 'opened' || openState?.kind === 'error'
                    ? h('div', { style: openState.kind === 'error' ? S.error : S.muted }, openState.message)
                    : null;
                const dirAction = dir === null
                    ? null
                    : h('button', {
                        type: 'button',
                        title: `点击在文件管理器中打开此目录\n${value.path ?? dir}`,
                        style: {
                            ...S.logPath,
                            ...S.logPathAction,
                            ...(dense ? S.logPathDense : null),
                            ...(openHover ? S.logPathHover : null),
                        },
                        onMouseEnter: () => setOpenHover(true),
                        onMouseLeave: () => setOpenHover(false),
                        onClick: openDir,
                    }, dir);
                return h('div', { style: S.log }, h('div', { style: S.logRow }, badges), dirAction, feedback);
            };
        }
        /**
         * 「未分组有多少条」的角标数据源。
         *
         * 角标函数必须是同步且极便宜的——betterSidebar 每次渲染页签栏都会调它一次，
         * 所以这里只读一个缓存值，真正的取值走轻量的 `count` 接口（Host 侧跳过体积
         * 统计）。刷新节奏取两分钟：它只是个提示，不值得为此常驻轮询。
         */
        function createBadge(api) {
            const state = { value: null, timer: undefined };
            const refresh = async () => {
                try {
                    const value = await api.call('count', { scope: 'ungrouped' });
                    const matched = value?.matched;
                    state.value = Number.isFinite(matched) && matched > 0 ? matched : null;
                }
                catch {
                    /* 取不到就沿用上一次的值，不影响其它功能 */
                }
            };
            return {
                get value() {
                    return state.value;
                },
                refresh,
                start() {
                    void refresh();
                    if (state.timer === undefined) {
                        state.timer = setInterval(() => {
                            if (typeof document !== 'undefined' && document.hidden)
                                return;
                            void refresh();
                        }, 120_000);
                    }
                },
                stop() {
                    if (state.timer !== undefined) {
                        clearInterval(state.timer);
                        state.timer = undefined;
                    }
                },
            };
        }
        /**
         * 拒绝理由 → 中文说明。
         *
         * 每条都要回答「那我该怎么办」，而不是只宣告「不行」：`running-session` 是用户最常
         * 撞上的一条（他正开着的会话通常就是 Host 持有的那个），只写「不允许」会看起来
         * 像功能坏了。它其实是有条件的：会话空闲后（一轮跑完）就不再被持有，那时可以删；
         * 换句话说这不是永久拒绝，而是「现在不行」。
         */
        const REASONS = {
            'running-session': '会话正在运行中（这一轮还没结束）——它跑完就能删；不能边跑边删，那会让这一轮正在进行的写入失败',
            'workspace-session': '属于某个工作区（在面板里显式勾选可放行）',
            'archived-session': '已归档（在面板里选「已归档」范围可放行）',
            'subagent-session': '是子代理子会话（在面板里选「子代理会话」范围可放行）',
            'caller-session': '是当前这个会话本身',
            'batch-limit': '超出单次批量上限',
            'outside-sessions-root': '目录不在 sessions 根下（已拒绝）',
            'not-found': '已经不存在',
        };
        /**
         * 同一批理由的**短句版**：右键菜单里一行字放不下上面那些完整解释。
         *
         * 菜单不是面板，没有第二行可以展开说；禁用项只给一句「现在为什么不行」，完整
         * 解释仍留给面板里的预演结果。
         */
        const REASONS_SHORT = {
            'running-session': '会话运行中，这一轮跑完才能删',
            'workspace-session': '属于某个工作区，需要显式放行',
            'archived-session': '已归档，需要显式放行',
            'subagent-session': '子代理子会话，需要显式放行',
            'caller-session': '不能删当前这个会话',
            'batch-limit': '超出单次批量上限',
            'outside-sessions-root': '目录不在 sessions 根下',
            'not-found': '已经不存在',
        };
        /**
         * 「会话管理」组件：列表 + 范围筛选 + 多选 + 预演/删除。
         * @param React - 外壳预置的 React。
         * @param api - Host API 客户端。
         * @returns React 组件。
         */
        function createManager(React, api, badge) {
            const h = React.createElement;
            return function SessionManager(props) {
                const fill = props?.fill === true;
                const [scope, setScope] = React.useState(pending.scope ?? 'ungrouped');
                const [search, setSearch] = React.useState('');
                const [cwdPrefix, setCwdPrefix] = React.useState(pending.cwdPrefix ?? '');
                const [data, setData] = React.useState(undefined);
                const [selected, setSelected] = React.useState(() => new Set());
                const [busy, setBusy] = React.useState(false);
                const [failure, setFailure] = React.useState(undefined);
                const [result, setResult] = React.useState(undefined);
                const [showAll, setShowAll] = React.useState(false);
                const loadSeqRef = React.useRef(0);
                const load = React.useCallback(async () => {
                    const seq = ++loadSeqRef.current;
                    setBusy(true);
                    setFailure(undefined);
                    try {
                        const value = await api.call('list', {
                            scope,
                            search: search === '' ? undefined : search,
                            cwdPrefix: cwdPrefix === '' ? undefined : cwdPrefix,
                            limit: 2000,
                        });
                        if (seq !== loadSeqRef.current)
                            return;
                        setData(value);
                        setSelected(new Set());
                    }
                    catch (error) {
                        if (seq !== loadSeqRef.current)
                            return;
                        setFailure(String(error?.message ?? error));
                    }
                    finally {
                        if (seq === loadSeqRef.current)
                            setBusy(false);
                    }
                }, [scope, search, cwdPrefix]);
                const firstLoadRef = React.useRef(true);
                React.useEffect(() => {
                    if (firstLoadRef.current) {
                        firstLoadRef.current = false;
                        void load();
                        return undefined;
                    }
                    const timer = setTimeout(() => void load(), search === '' ? 0 : 250);
                    return () => clearTimeout(timer);
                }, [load, search]);
                const rows = data?.sessions ?? [];
                const visible = showAll ? rows : rows.slice(0, 200);
                function toggle(id) {
                    setSelected((current) => {
                        const next = new Set(current);
                        if (next.has(id))
                            next.delete(id);
                        else
                            next.add(id);
                        return next;
                    });
                }
                async function run(dryRun) {
                    const ids = [...selected];
                    if (ids.length === 0)
                        return;
                    const bytes = rows.filter((r) => selected.has(r.id)).reduce((sum, r) => sum + (r.bytes ?? 0), 0);
                    if (dryRun !== true) {
                        if (!(await confirmDeletion(`将永久删除 ${ids.length} 个会话（约 ${human(bytes)}）。`)))
                            return;
                    }
                    setBusy(true);
                    setFailure(undefined);
                    setResult(undefined);
                    try {
                        const value = await api.call('delete', {
                            sessionIds: ids,
                            dryRun: dryRun === true,
                            // 显式勾选即显式同意：管理面板放行工作区/归档/子代理三类
                            // （这三类只在「按范围批量」的模型侧路径上默认被拦）。
                            includeWorkspace: true,
                            includeArchived: true,
                            includeSubagent: true,
                        });
                        setResult(value);
                        if (dryRun !== true) {
                            await load();
                            // 删完立刻更新角标，不让它挂着一个旧数字。
                            void badge?.refresh?.();
                        }
                    }
                    catch (error) {
                        setFailure(String(error?.message ?? error));
                    }
                    finally {
                        setBusy(false);
                    }
                }
                const refusalRows = result === undefined
                    ? []
                    : result.results.filter((r) => r.status === 'skipped' || r.status === 'failed');
                const head = h('div', { style: S.bar }, h('select', {
                    style: S.select,
                    value: scope,
                    onChange: (event) => setScope(event.target.value),
                }, h('option', { value: 'ungrouped' }, '未分组'), h('option', { value: 'temp' }, '临时/失效目录'), h('option', { value: 'archived' }, '已归档'), h('option', { value: 'subagent' }, '子代理会话'), h('option', { value: 'all' }, '全部会话')), h('input', {
                    style: S.input,
                    placeholder: '搜索标题 / 目录 / id',
                    value: search,
                    onChange: (event) => setSearch(event.target.value),
                }), h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => void load() }, busy ? '读取中…' : '刷新'));
                const pathBar = cwdPrefix === ''
                    ? null
                    : h('div', { style: S.bar }, h('span', { style: S.badge }, `目录筛选：${cwdPrefix}`), h('button', { type: 'button', style: S.button, onClick: () => setCwdPrefix('') }, '清除'));
                const toolbar = h('div', { style: S.bar }, h('button', {
                    type: 'button',
                    style: S.button,
                    disabled: rows.length === 0,
                    onClick: () => setSelected((current) => current.size === rows.length ? new Set() : new Set(rows.map((r) => r.id))),
                }, selected.size === rows.length && rows.length > 0 ? '取消全选' : `全选 ${rows.length} 条`), h('span', { style: S.muted }, `已选 ${selected.size} 条`), h('button', { type: 'button', style: S.button, disabled: busy || selected.size === 0, onClick: () => void run(true) }, '预演'), h('button', { type: 'button', style: S.danger, disabled: busy || selected.size === 0, onClick: () => void run(false) }, '永久删除'), data === undefined
                    ? null
                    : h('span', { style: S.muted }, `共 ${data.total} 个会话，命中 ${data.matched} 个${data.truncated ? '（已截断）' : ''}`));
                const list = rows.length === 0
                    ? h('div', { style: S.muted }, busy ? '读取中…' : '这个范围下没有会话。')
                    : h('div', { style: fill ? { ...S.list, ...S_FILL.list } : S.list }, visible.map((row, index) => h('div', { key: row.id, style: index === 0 ? { ...S.row, ...S.rowFirst } : S.row }, h('input', {
                        type: 'checkbox',
                        checked: selected.has(row.id),
                        onChange: () => toggle(row.id),
                    }), h('div', { style: { flex: 1, minWidth: 0 } }, h('div', { style: S.title }, row.title ?? '(无标题)'), h('div', { style: S.path, title: row.cwd ?? '' }, row.cwd ?? '(目录未知)'), h('div', { style: { ...S.bar, marginTop: 3, gap: 5 } }, row.live ? h('span', { style: { ...S.badge, color: 'var(--dsh-accent, #4d6bfe)' } }, '使用中') : null, row.ungrouped ? h('span', { style: S.badge }, '未分组') : h('span', { style: S.badge }, row.workspaceTitle ?? '工作区'), row.archived ? h('span', { style: S.badge }, '已归档') : null, row.subagent ? h('span', { style: S.badge }, '子代理') : null, row.temp ? h('span', { style: S.badge }, '临时/失效') : null, h('span', { style: S.badge }, human(row.bytes)), h('span', { style: S.badge }, stamp(row.updatedAt)))))), rows.length > visible.length
                        ? h('div', { style: { padding: 8 } }, h('button', { type: 'button', style: S.button, onClick: () => setShowAll(true) }, `还有 ${rows.length - visible.length} 条，显示全部`))
                        : null);
                const resultBox = result === undefined
                    ? null
                    : h('div', { style: S.result }, h('div', null, result.dryRun === true
                        ? `预演：命中 ${result.results.length} 条，可删 ${result.removed} 条，可释放 ${human(result.reclaimed)}。`
                        : `已删除 ${result.removed} 个会话，释放 ${human(result.reclaimed)}。` +
                            (result.pruned?.length > 0 ? ` 清理了 ${result.pruned.length} 个空项目目录。` : '')), refusalRows.length > 0
                        ? h('div', { style: { marginTop: 6 } }, h('div', { style: S.muted }, `未处理 ${refusalRows.length} 条：`), refusalRows.slice(0, 12).map((row) => h('div', { key: row.id, style: S.muted }, `${row.id} — ${REASONS[row.reason] ?? row.reason}`)), refusalRows.length > 12 ? h('div', { style: S.muted }, `…以及另外 ${refusalRows.length - 12} 条`) : null)
                        : null);
                // 待删除队列：条目、状态、撤销、立即重试。
                return h('div', { style: fill ? { ...S.root, ...S_FILL.root } : S.root }, h('div', { style: S.muted }, 'DSH 只能「归档」（隐藏）会话；这里做的是把会话的持久化数据真正从磁盘移除。删除会弹一张确认卡片，确认后不可恢复。'), head, pathBar, toolbar, failure !== undefined ? h('div', { style: S.error }, `失败：${failure}`) : null, list, resultBox);
            };
        }
        /** 右侧页签的标题条。 */
        function createTabTitle(React) {
            const h = React.createElement;
            return function SessionAdminTabTitle() {
                return h('span', { style: { fontSize: 12.5 } }, '会话管理');
            };
        }
        /** 右键菜单里「删除会话」的图标 key（同时是 `contextMenu.icon` 槽的 key）。 */
        const DELETE_MENU_ICON = 'session-toolbox.delete-session';
        /**
         * 垃圾桶字形，内联 SVG。
         *
         * 描边风格（Lucide 的 `trash-2`），不是实心填充：相邻的头部图标都是细描边，
         * 实心字形在 16px 下会显得又黑又笨重。viewBox 用 24 是为了沿用 Lucide 的坐标，
         * 实际渲染缩到 16。标题栏图标与右键菜单图标共用这一份字形。
         *
         * 刻意不 require `@deepseek-ai/dsh-client-ui-primitives`：那个模块表在版本间
         * 漂过（本仓库踩过第三方 UI 插件因它整体不可用的坑），一个 16×16 的图形不值得
         * 为它引一条跨版本依赖。
         */
        const TRASH_GLYPHS = [
            'M3 6h18',
            'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6',
            'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
            'M10 11v6',
            'M14 11v6',
        ];
        /**
         * 垃圾桶图标组件（16×16），标题栏与右键菜单共用。
         * @param React - 外壳预置的 React。
         * @returns 图标组件。
         */
        function createTrashIcon(React) {
            return function TrashIcon() {
                return React.createElement('svg', {
                    width: 16,
                    height: 16,
                    viewBox: '0 0 24 24',
                    fill: 'none',
                    stroke: 'currentColor',
                    strokeWidth: 1.7,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                    'aria-hidden': 'true',
                    focusable: 'false',
                }, TRASH_GLYPHS.map((d, index) => React.createElement('path', { key: index, d })));
            };
        }
        /** 当前选中的会话 id；拿不到（没有会话服务 / 老外壳）时为 undefined。 */
        function currentSessionId(ctx) {
            /*
             * 0.2.3 起 `ctx.sessions.list.getSnapshot().current` 没了：`SessionListState` 只剩
             * `ids` / `byId` / `phase` / `projectionsBySession`，当前选中会话搬到
             * `ctx.uiSession.adapter.current`（`StandardSourceBinding`，值里带 sessionId）。
             * 之前只读旧字段，于是标题栏垃圾桶永远报「没有选中会话」。
             */
            try {
                const binding = ctx?.uiSession?.adapter?.current?.getSnapshot?.();
                const id = binding?.sessionId ?? binding?.owner?.sessionId;
                if (typeof id === 'string' && id !== '')
                    return id;
            }
            catch {
                /* 换下一个来源 */
            }
            try {
                return ctx.sessions.list.getSnapshot().current;
            }
            catch {
                return undefined;
            }
        }
        /**
         * 会话被真删掉之后离开它。
         *
         * 数据已经没了，界面不能停在它上面：继续在这个会话里发消息，Host 会往已删除的
         * 目录重新写日志——那正是「无头日志」的由来，而删除守卫正是为了避免它。
         */
        function leaveDeletedSession(ctx) {
            /*
             * 0.2.3 的 `ctx.sessions` 没有 `create()`：新会话入口在 `ctx.uiWorkspace`
             * （`startSession` / `connectWorkspace`）。先试新入口，旧宿主退回 `sessions.create`。
             */
            try {
                if (typeof ctx?.uiWorkspace?.startSession === 'function') {
                    ctx.uiWorkspace.startSession();
                    return;
                }
            }
            catch {
                /* 退到旧入口 */
            }
            try {
                ctx.sessions.create();
                return;
            }
            catch {
                /* 建不出新会话就退回整页刷新 */
            }
            try {
                window.location.reload();
            }
            catch {
                /* 已经无可挽回，界面刷新失败也不影响数据层 */
            }
        }
        /**
         * 单条删除预演：优先 Host 的 `probe`，老宿主退回整表 dryRun。
         *
         * 为什么不是直接 dryRun：`delete` 的 dryRun 要把每个会话目录的体积都走一遍
         * （本机 391 条约 3.6 s），而菜单的 `resolve` 只有 1 s 预算，超时整项被丢弃，
         * 表现就是「删除会话…」在右键菜单里时有时无；确认卡片也要等这 3.6 s 才出现。
         * `probe`（0.2.8 起）只做无体积统计的扫描 + 同一份守卫判定，毫秒级。
         *
         * 老宿主没有这个方法（404 / bad-request），退回 dryRun —— 慢，但判定同样权威，
         * 且这条路径上的失败会照旧抛给调用方。
         *
         * @param api - Host API 客户端。
         * @param sessionId - 目标会话 id。
         * @param signal - 菜单关闭时作废在途请求。
         * @returns `{ removable, reason? }`，与 `delete` 的逐条结果同义。
         */
        async function probeDeletion(api, sessionId, signal = undefined) {
            const scope = { includeWorkspace: true, includeArchived: true, includeSubagent: true };
            try {
                const verdict = await api.call('probe', { sessionId, ...scope }, signal);
                if (typeof verdict?.removable === 'boolean')
                    return verdict;
            }
            catch (error) {
                // 被取消（菜单关了）就不再发第二个请求。
                if (signal?.aborted === true)
                    throw error;
            }
            const report = await api.call('delete', { sessionIds: [sessionId], dryRun: true, ...scope }, signal);
            const row = report?.results?.[0];
            return { sessionId, removable: report?.removed > 0, reason: row?.reason };
        }
        /**
         * 删除一个会话的整条流程：预演 → 确认卡片 → 删除。
         *
         * 标题栏垃圾桶与右键菜单共用这一段：两处删的是同一个东西，只是入口不同，守卫与
         * 确认必须逐字一致，否则「从菜单删」就等于绕开「从图标删」的那些检查。
         *
         * 预演不只是让用户先看一眼：删除守卫的逐条拒绝理由要扫过目录、过完所有守卫才拿
         * 得到，所以它同时是「现在到底能不能删」的唯一权威答案。
         *
         * @param ctx - 插件上下文（删的是当前会话时需要它离开）。
         * @param api - Host API 客户端。
         * @param sessionId - 目标会话 id。
         * @returns `{ ok: true }` 删掉了；`{ ok: false, note? }` 没删，note 是给用户看的一句话
         *   （用户在确认框里取消时没有 note，不该冒出一条消息）。
         */
        async function deleteSessionFlow(ctx, api, sessionId) {
            // 与标题栏同一个口径：显式入口即显式同意，放行工作区 / 归档 / 子代理三类。
            const target = {
                sessionIds: [sessionId],
                includeWorkspace: true,
                includeArchived: true,
                includeSubagent: true,
            };
            // 预演只判「现在能不能删」；预演不是执行许可，下面那次 delete 会重新过守卫。
            const verdict = await probeDeletion(api, sessionId);
            if (verdict?.removable !== true) {
                return { ok: false, note: REASONS[verdict?.reason] ?? verdict?.reason ?? '无法删除' };
            }
            if (!(await confirmDeletion(`永久删除会话 ${sessionId}？`)))
                return { ok: false };
            const value = await api.call('delete', target);
            const outcome = value.results[0];
            if (outcome?.status !== 'removed') {
                return { ok: false, note: REASONS[outcome?.reason] ?? outcome?.reason ?? '删除失败' };
            }
            return { ok: true };
        }
        /**
         * 会话标题栏的垃圾桶图标：删除当前会话。
         *
         * 形态是「图标 + 确认卡片」而不是带字面标签的按钮：标签会招来点击，而这里删的
         * 正是你正在用的会话。图标不占字面位置，误点最多弹出一个确认框。
         */
        function createHeaderButton(React, ctx, api) {
            const h = React.createElement;
            const TrashIcon = createTrashIcon(React);
            return function SessionAdminHeaderButton(props) {
                const [busy, setBusy] = React.useState(false);
                const [note, setNote] = React.useState(undefined);
                async function onClick() {
                    // 标题栏这一格由外壳按会话挂载，`sessionId` 是外壳给的标准 props（最权威）；
                    // 老外壳没有这个 prop 时才回落到「当前选中会话」的查询。
                    const id = props?.sessionId ?? currentSessionId(ctx);
                    if (id === undefined) {
                        setNote('没有选中会话');
                        return;
                    }
                    setBusy(true);
                    setNote(undefined);
                    try {
                        const result = await deleteSessionFlow(ctx, api, id);
                        if (result.ok === true) {
                            // 删掉的正是当前会话：先离开它，再让这条界面自然消失。
                            leaveDeletedSession(ctx);
                            return;
                        }
                        setNote(result.note);
                    }
                    catch (error) {
                        setNote(String(error?.message ?? error));
                    }
                    finally {
                        setBusy(false);
                    }
                }
                return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } }, h('button', {
                    type: 'button',
                    style: S.headerIconButton,
                    disabled: busy,
                    title: '删除当前会话（需确认，不可恢复）',
                    'aria-label': '删除当前会话',
                    'aria-busy': busy ? 'true' : undefined,
                    onClick: () => void onClick(),
                }, h(TrashIcon, null)), note !== undefined ? h('span', { style: { ...S.muted, maxWidth: 220 } }, note) : null);
            };
        }
        /**
         * 构造右键菜单「删除会话…」的 resolve。
         *
         * 菜单打开时先预演一次：能删就给出可点的一项；不能删就把它标成 disabled，并把
         * **一句人话理由**写进 label——菜单里没有第二行，理由只能跟在标题后面。
         *
         * 真正的删除在 `run` 里重跑 `deleteSessionFlow`（它自己会再预演一遍）：从菜单打开
         * 到点下去之间，会话可能已经跑起来、被归档，或者被别人删掉，预演结果不能当作执行
         * 许可。这就是「run 里重新校验」的那一步。
         *
         * @param ctx - 插件上下文（`ctx.sessions` 用来判断删的是不是当前会话）。
         * @returns `(menus, target, signal) => Promise<MenuAction[]>`。
         */
        function createResolveDeleteSessionMenu(ctx) {
            return async function resolveDeleteSessionMenu(menus, target, signal) {
                const sessionId = target?.sessionId;
                if (typeof sessionId !== 'string' || sessionId.length === 0)
                    return [];
                const api = createApi();
                const base = {
                    id: 'delete-session',
                    icon: { key: DELETE_MENU_ICON },
                    danger: true,
                    // 与原生「归档」同区（footer）：两者都是对整条会话的收尾动作，排最后不易误点。
                    afterContent: true,
                    failureLabel: '删除失败，请稍后再试',
                };
                const run = async () => {
                    // 先记下删的是不是当前会话：删完再问就未必问得到（列表/索引可能已经更新）。
                    const wasCurrent = currentSessionId(ctx) === sessionId;
                    try {
                        const result = await deleteSessionFlow(ctx, api, sessionId);
                        if (result.ok === true) {
                            if (wasCurrent)
                                leaveDeletedSession(ctx);
                            menus.notify('已删除会话', true);
                            return;
                        }
                        if (result.note !== undefined)
                            menus.notify(result.note, false);
                    }
                    catch (error) {
                        menus.notify(`删除失败：${String(error?.message ?? error)}`, false);
                    }
                };
                let probe;
                try {
                    probe = await probeDeletion(api, sessionId, signal);
                }
                catch (error) {
                    // 菜单在请求途中被关掉了：静默作废（registry 会丢弃这份结果）。
                    if (signal?.aborted === true)
                        return [];
                    return [
                        {
                            ...base,
                            label: `删除会话…（现在读不到 Host 状态：${String(error?.message ?? error)}）`,
                            disabled: true,
                        },
                    ];
                }
                if (probe?.removable !== true) {
                    const why = REASONS_SHORT[probe?.reason] ?? probe?.reason ?? '现在不能删';
                    return [{ ...base, label: `删除会话…（${why}）`, disabled: true }];
                }
                return [{ ...base, label: '删除会话…', run }];
            };
        }
        /** 设置页里的清理面板：复用管理组件，另给一个「在右侧面板打开」。 */
        function createSettingsSection(React, openManagerTab, SessionAdminManager) {
            const h = React.createElement;
            return function SessionAdminSettingsSection() {
                return h('div', null, h('p', { style: { ...S.muted, marginTop: 0 } }, '批量清理会话数据。右侧面板里也有同一份界面。'), h('div', { style: { ...S.bar, marginBottom: 8 } }, h('button', { type: 'button', style: S.button, onClick: () => openManagerTab() }, '在右侧面板打开')), h(SessionAdminManager, {}));
            };
        }
        // 本插件在 profile 里的 entry id（`- id: session-toolbox`，由 cordis.patch.yml 声明）。
        // 它同时是 Host 设置命名空间的 key 与 `ctx.configForms.get(...)` 的 key。合并后只有
        // 这一张卡片，键也就只有一个：`session-toolbox`。
        const CONFIG_ENTRY_ID = 'session-toolbox';
        /**
         * 插件页上本组合包页面的**配置卡片**。
         *
         * 注册进 `plugins.bundle.config`（key 是**包的 package name**），渲染在该组合包页面的
         * 「描述与行之间」——官方插件放配置的位置。这个槽**不**把共享表单传进来（不像
         * `plugins.row.config` 传 `{ state, mutate }`），所以注册项的 `inject` 自己把
         * `ctx.configForms.get(CONFIG_ENTRY_ID)` 的同一份 `{ state, mutate }` 作为 `form`
         * 喂给这张卡片；卡片体与当年挂 `plugins.row.config` 时逐字相同。
         *
         * **只有宿主 `Config` 里标了 `.volatile()` 的字段在这里可改**：命名空间正是由
         * volatile 字段撑起来的，只有它被服务时快照才可写。
         * `enabled` / `root` / `adminAllowHosts` / `moveAllowHosts` 是组合事实（挂载期决定
         * 注册什么、会话根与两条信任栅栏），刻意不标 volatile，因此不在这张表里——要改请改
         * profile 的 patch。两半的旋钮合并成这一张卡片，卡片注册只有一处。
         */
        function createConfigCard(React) {
            const h = React.createElement;
            /** 字段表：key 必须与宿主 `Config` 的 volatile 字段一一对应（合并后一共 7 个）。 */
            const FIELDS = [
                {
                    key: 'headerDeleteButton',
                    kind: 'boolean',
                    label: '标题栏删除图标',
                    hint: '在会话标题栏显示垃圾桶图标（默认开启）。它是图标而不是按钮，且删除要过一次确认卡片。改完刷新页面生效。',
                },
                {
                    key: 'allowLiveSessions',
                    kind: 'boolean',
                    label: '允许删除正在运行的会话',
                    hint: '默认否。打开后可以删掉仍然挂在 Host 进程里的会话（正在浏览或正在跑）。',
                },
                {
                    key: 'allowWorkspaceSessions',
                    kind: 'boolean',
                    label: '允许删除工作区会话',
                    hint: '默认否。打开后可以删掉「属于某个工作区」的会话。',
                },
                {
                    key: 'maxBatch',
                    kind: 'number',
                    label: '单次最多删除',
                    hint: '一次调用最多删多少个会话（默认 200），防手滑。',
                },
                {
                    key: 'refuseRunning',
                    kind: 'boolean',
                    label: '拒绝搬迁正在跑的会话',
                    hint: '默认开启。搬运期间该会话的写入句柄可能落盘，关掉它要自己承担风险。',
                },
                {
                    key: 'maxSessions',
                    kind: 'number',
                    label: '归位列表一次最多返回',
                    hint: '`/session-move/api/list` 一次最多返回多少条会话（浏览器半边还会再筛选）。默认 2000。',
                },
                {
                    key: 'memoryFollow',
                    kind: 'enum',
                    label: '项目记忆跟随',
                    hint: 'off（默认）只在报告里给只读预览；copy 把本会话产出的条目复制到目标工作区；move 复制后从源移除——不可逆。',
                    options: [
                        ['off', 'off（只给预览，推荐）'],
                        ['copy', 'copy（复制到目标工作区）'],
                        ['move', 'move（复制后从源移除，不可逆）'],
                    ],
                },
            ];
            const S = {
                card: { border: '1px solid var(--dsh-border, #d0d5dd)', borderRadius: 10, padding: '16px 18px', margin: '0 0 14px' },
                title: { margin: '0 0 6px', fontSize: 15, fontWeight: 600 },
                intro: { margin: '0 0 14px', fontSize: 12.5, lineHeight: 1.6, opacity: 0.75 },
                row: { padding: '10px 0', borderTop: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.22))' },
                rowHead: { display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' },
                label: { fontSize: 13, fontWeight: 500 },
                badge: { fontSize: 11, padding: '1px 6px', borderRadius: 999, border: '1px solid var(--dsh-border, #d0d5dd)', opacity: 0.7 },
                hint: { margin: '4px 0 0', fontSize: 12, lineHeight: 1.6, opacity: 0.66 },
                control: { marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 },
                input: { padding: '5px 8px', fontSize: 13, borderRadius: 6, border: '1px solid var(--dsh-border, #d0d5dd)', background: 'transparent', color: 'inherit', minWidth: 140 },
                actions: { marginTop: 16, display: 'flex', gap: 8, alignItems: 'center' },
                button: { padding: '6px 14px', fontSize: 13, borderRadius: 6, border: '1px solid var(--dsh-border, #d0d5dd)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
                buttonPrimary: { padding: '6px 14px', fontSize: 13, borderRadius: 6, border: '1px solid transparent', background: 'var(--dsh-accent, #4d6bfe)', color: '#fff', cursor: 'pointer' },
                error: { fontSize: 12.5, color: 'var(--dsh-danger, #d92d20)' },
                muted: { fontSize: 12, opacity: 0.6 },
                link: { fontSize: 12, background: 'none', border: 'none', padding: 0, color: 'inherit', opacity: 0.66, cursor: 'pointer', textDecoration: 'underline' },
            };
            const SUMMARY = '会话工具箱：真正删除持久化会话，或把会话搬到另一个工作区。';
            /** 已保存值 → 控件草稿。 */
            function toDraft(field, value) {
                if (field.kind === 'boolean')
                    return value === true;
                if (field.kind === 'enum')
                    return typeof value === 'string' && value.length > 0 ? value : field.options[0][0];
                return value === undefined || value === null ? '' : String(value);
            }
            /** 草稿是否非法（只有数字会非法）。 */
            function isInvalid(field, draft) {
                if (field.kind !== 'number')
                    return false;
                if (draft === '')
                    return true;
                const n = Number(draft);
                return !Number.isInteger(n) || n < 1;
            }
            /** 草稿 → 写回本行 entry 配置的值。 */
            function toValue(field, draft) {
                if (field.kind === 'boolean')
                    return draft === true;
                if (field.kind === 'enum')
                    return String(draft);
                return Number(draft);
            }
            /** 该字段是否「已被用户层覆盖」。 */
            function isOverridden(user, key) {
                return user !== null && typeof user === 'object' && Object.hasOwn(user, key);
            }
            return function SessionToolboxConfigCard(props) {
                const [drafts, setDrafts] = React.useState({});
                const [resets, setResets] = React.useState({});
                const [fence, setFence] = React.useState(undefined);
                const [saving, setSaving] = React.useState(false);
                const [failure, setFailure] = React.useState(undefined);
                // 注册项的 `inject` 把共享表单的 `{ state, mutate }` 作为 `form` 传进来；命名空间
                // 不是「Host 在服务的设置命名空间」时快照是 undefined（见 dsh-client-ui-settings
                // 的 ConfigFormController 与 dsh-client-ui-plugin-manager 的 formFor）。
                const [, setRevisionTick] = React.useState(0);
                const form = props.form;
                React.useEffect(() => {
                    if (typeof form?.subscribe !== 'function')
                        return undefined;
                    return form.subscribe(() => setRevisionTick((n) => n + 1));
                }, [form]);
                const snapshot = form !== undefined && form !== null
                    ? (typeof form.getState === 'function' ? form.getState() : form.state)
                    : undefined;
                const writable = snapshot !== undefined && snapshot.writable !== false;
                if (props.view === 'summary')
                    return h('span', null, SUMMARY);
                if (snapshot === undefined) {
                    return h('p', { style: S.muted }, 'Host 没有把这一行服务成可写的设置命名空间——只有标了 volatile 的字段才会出现在这里。');
                }
                const value = snapshot.value !== null && typeof snapshot.value === 'object' ? snapshot.value : {};
                const user = snapshot.user !== null && typeof snapshot.user === 'object' ? snapshot.user : {};
                const dirty = Object.keys(drafts).length > 0 || Object.keys(resets).length > 0;
                /** 某字段当前该显示什么：优先本地草稿，否则回落到已保存值。 */
                function draftOf(field) {
                    if (Object.hasOwn(drafts, field.key))
                        return drafts[field.key];
                    return toDraft(field, value[field.key]);
                }
                function edit(field, next) {
                    if (fence === undefined)
                        setFence(snapshot.revision);
                    setResets((current) => {
                        if (!Object.hasOwn(current, field.key))
                            return current;
                        const copy = { ...current };
                        delete copy[field.key];
                        return copy;
                    });
                    setDrafts((current) => ({ ...current, [field.key]: next }));
                }
                /** 标记该字段恢复默认：写回时发 unset，让它重新继承部署层与 schema 默认值。 */
                function restore(field) {
                    if (fence === undefined)
                        setFence(snapshot.revision);
                    setDrafts((current) => {
                        if (!Object.hasOwn(current, field.key))
                            return current;
                        const copy = { ...current };
                        delete copy[field.key];
                        return copy;
                    });
                    setResets((current) => ({ ...current, [field.key]: true }));
                }
                function discard() {
                    setDrafts({});
                    setResets({});
                    setFence(undefined);
                    setFailure(undefined);
                }
                async function save() {
                    const ops = [];
                    for (const key of Object.keys(resets))
                        ops.push({ op: 'unset', path: [key] });
                    for (const key of Object.keys(drafts)) {
                        const field = FIELDS.find((f) => f.key === key);
                        if (field === undefined)
                            continue;
                        ops.push({ op: 'set', path: [key], value: toValue(field, drafts[key]) });
                    }
                    if (ops.length === 0) {
                        discard();
                        return;
                    }
                    setSaving(true);
                    setFailure(undefined);
                    try {
                        await form.mutate(ops, fence);
                        setDrafts({});
                        setResets({});
                        setFence(undefined);
                    }
                    catch (error) {
                        setFailure(error !== null && typeof error === 'object' && typeof error.message === 'string'
                            ? error.message
                            : String(error));
                    }
                    finally {
                        setSaving(false);
                    }
                }
                const blocked = !writable || saving || FIELDS.some((field) => Object.hasOwn(drafts, field.key) && isInvalid(field, drafts[field.key]));
                const rows = FIELDS.map((field) => {
                    const draft = draftOf(field);
                    const overridden = isOverridden(user, field.key);
                    let control;
                    if (field.kind === 'boolean') {
                        control = h('input', {
                            type: 'checkbox',
                            checked: draft === true,
                            disabled: !writable || saving,
                            onChange: (event) => edit(field, event.target.checked),
                        });
                    }
                    else if (field.kind === 'enum') {
                        control = h('select', {
                            style: S.input,
                            value: draft,
                            disabled: !writable || saving,
                            onChange: (event) => edit(field, event.target.value),
                        }, field.options.map(([optionValue, optionLabel]) => h('option', { key: optionValue, value: optionValue }, optionLabel)));
                    }
                    else {
                        control = h('input', {
                            type: 'number',
                            style: S.input,
                            value: draft,
                            disabled: !writable || saving,
                            onChange: (event) => edit(field, event.target.value),
                        });
                    }
                    return h('div', { key: field.key, style: S.row }, h('div', { style: S.rowHead }, h('span', { style: S.label }, field.label), overridden
                        ? h('span', null, h('span', { style: S.badge }, '已覆盖'), ' ', h('button', { type: 'button', style: S.link, onClick: () => restore(field) }, '恢复默认'))
                        : null), h('p', { style: S.hint }, field.hint), h('div', { style: S.control }, control, field.kind === 'number' && isInvalid(field, draft) ? h('span', { style: S.error }, '需要 ≥ 1 的整数') : null));
                });
                return h('div', { style: S.card }, h('h3', { style: S.title }, '会话工具箱配置'), h('p', { style: S.intro }, '这些是本行（dsh-session-ops）的 volatile 旋钮——删除半边 4 个 + 搬迁半边 3 个：保存即写回 profile 的 cordis.patch.yml，Loader 原地换引用，不用重启、也不用重挂。'), rows, h('div', { style: S.actions }, h('button', { type: 'button', style: blocked ? S.button : S.buttonPrimary, disabled: blocked, onClick: save }, saving ? '保存中…' : '保存'), h('button', { type: 'button', style: S.button, disabled: !dirty || saving, onClick: discard }, '放弃更改'), failure !== undefined ? h('span', { style: S.error }, `保存失败：${failure}`) : null, !writable ? h('span', { style: S.muted }, '当前部署的设置不可写') : null));
            };
        }
        sessionAdminHalf = (require) => {
            const React = require('react');
            /** 在调用方插件的生命周期上挂载三张脸。 */
            /**
             * 在调用方插件的生命周期上挂载删除半边的三张脸（设置页 section、标题栏垃圾桶、
             * 右栏页签）+ 插件页配置卡片。**函数体逐字来自 dsh-session-admin/lib/client.js**，
             * 只是外面多了一层块作用域与 `sessionAdminHalf` 箭头函数（合并需要，见文件头）。
             */
            function apply(ctx) {
                const api = createApi();
                const badge = createBadge(api);
                badge.start();
                ctx.effect(() => () => badge.stop(), 'dsh-session-admin: badge refresh timer');
                const SessionAdminManager = createManager(React, api, badge);
                // 右侧面板的控制器是可选依赖：`ctx.get` 对没 inject 过的服务不保证拿得到，
                // 所以走 inject 回调把实例存下来，服务缺失时按钮静默无效。
                let sidebarRight;
                ctx.inject(['sidebarRight'], (injected) => {
                    sidebarRight = injected.get('sidebarRight');
                    return () => {
                        sidebarRight = undefined;
                    };
                });
                const openManagerTab = () => {
                    if (sidebarRight === undefined || typeof sidebarRight.openTab !== 'function')
                        return;
                    // 不知道当前是哪条注册在生效，两个 kind 都试一遍。
                    for (const kind of [TAB_ID, BETTER_TAB_ID]) {
                        try {
                            sidebarRight.openTab(kind);
                            return;
                        }
                        catch {
                            /* 换下一个 */
                        }
                    }
                };
                // 1) 设置页：一个独立的 section（合并后只有这一个 section）。
                //
                // 它是**清理面板页**（复用管理组件 + 一个「在右侧面板打开」的快捷入口），不是配置
                // 菜单——配置那张卡片从来不在这一页，2026-09-25 起它挂在插件页的
                // `plugins.bundle.config`（见下面第 4 条）。所以这一项与 dsh-cross-memory 的「记忆页」
                // 同类，保留。
                ctx.slots.inject('settings.section', () => ctx.slots.register({
                    name: 'settings.section',
                    id: 'session-toolbox',
                    order: 120,
                    label: () => '会话工具',
                    inject: () => ({}),
                }, createSettingsSection(React, openManagerTab, SessionAdminManager)));
                // 2) 会话标题栏：删除当前会话。
                //
                // 这个入口的开关由 Host 配置 `headerDeleteButton`（默认 true）决定：
                // 它就在你正在用的那个会话的右上角，删的也正是它，误点即不可恢复。
                // 清理由右侧面板 / 设置页承担——那是显式挑选动作，不存在误触。
                // 因为要等一次请求才知道开关，所以注册是异步的；请求失败时按「不渲染」处理
                // （安全的那一侧），而不是把按钮露出来。
                let headerButtonDispose;
                let headerButtonDisposed = false;
                ctx.effect(() => () => {
                    headerButtonDisposed = true;
                    try {
                        headerButtonDispose?.();
                    }
                    catch {
                        /* 卸载失败不影响其它入口 */
                    }
                }, 'dsh-session-admin: header button teardown');
                void api
                    .call('config', {})
                    .then((config) => {
                    if (headerButtonDisposed || config?.headerDeleteButton !== true)
                        return;
                    headerButtonDispose = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
                        name: 'conversation.session.header.utilities',
                        id: 'dsh-session-admin:delete-current',
                        order: 20,
                        registrant: PACKAGE,
                    }, createHeaderButton(React, ctx, api)));
                })
                    .catch(() => {
                    /* Host 不可达时保持不渲染 */
                });
                // 3) 右侧面板页签。两条路，自动二选一：
                //
                //    a) 装了 dsh-better-sidebar → 走它的 `ctx.betterSidebar.registerTab`。
                //       它把描述符**镜像到 DSH 原生 sidebarRightTabs**（client.js:17093
                //       的 sync → registerDescriptor），所以落点是同一个，多出来的是角标、
                //       新建列表里的描述、Side card 里的启用开关和生命周期回调。
                //    b) 没装 / 它半边没起来 → 直接注册原生 sidebarRightTabs，也就是原行为。
                //
                //    两边不能并存：betterSidebar 的注册表对 id 唯一（重复即 throw），原生
                //    tabs.register 对 kind 也冲突。所以是「先挂原生，betterSidebar 一出现就
                //    换成它、并撤掉原生」，它消失时再换回来。
                const registerNativeTab = () => {
                    try {
                        return ctx.inject(['sidebarRightTabs'], (injected) => {
                            const tabs = injected.get('sidebarRightTabs');
                            if (tabs === undefined)
                                return undefined;
                            const disposeDefinition = tabs.register({
                                id: TAB_ID,
                                kind: TAB_ID,
                                priority: 'extension',
                                title: () => '会话管理',
                                guide: [{ order: 100, title: () => '会话管理' }],
                            });
                            const disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
                            // fill: 页签容器有确定高度，让列表撑满它而不是停在 420px。
                            { name: 'sidebar.right.pane.tab', key: TAB_ID, inject: () => ({ fill: true }) }, SessionAdminManager));
                            const disposeTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID, inject: () => ({}) }, createTabTitle(React)));
                            return () => {
                                try {
                                    disposeTitle?.();
                                    disposeBody?.();
                                    disposeDefinition?.();
                                }
                                catch {
                                    /* 卸载失败不影响其它入口 */
                                }
                            };
                        });
                    }
                    catch {
                        /* 没有右侧面板服务时静默降级 */
                        return undefined;
                    }
                };
                let nativeTabDispose = registerNativeTab();
                try {
                    ctx.inject(['betterSidebar'], (injected) => {
                        const service = injected.get('betterSidebar');
                        if (service === undefined || typeof service.registerTab !== 'function')
                            return undefined;
                        // 顺序是硬要求：`registerTab` 会**同步**把描述符镜像到原生
                        // `sidebarRightTabs`（client.js:17093 的 sync → registerDescriptor），
                        // 所以必须先把原生那条撤掉。反过来写——先注册再撤——会让 betterSidebar
                        // 的注册正好撞上我们自己的原生注册：
                        //   sidebarRight: tab kind "dsh-session-admin:manager" is already registered
                        try {
                            nativeTabDispose?.dispose?.();
                        }
                        catch {
                            /* 撤不掉也要往下走，下面的 catch 会把原生接回来 */
                        }
                        nativeTabDispose = undefined;
                        let disposeBetter;
                        try {
                            disposeBetter = service.registerTab({
                                id: BETTER_TAB_ID,
                                title: () => '会话管理',
                                description: () => '列出并删除会话：按未分组 / 临时目录 / 归档筛选，先预演再永久删除。',
                                order: 120,
                                /*
                                 * 角标：未分组的条数。
                                 *
                                 * ⚠️ 实测（2026-09-14，better-sidebar 0.19.1）：**在原生右栏看不到它**。
                                 * 角标只由 better-sidebar 自绘的页签条渲染（lib/client.js:16416 的
                                 * `sidebar_module_css_default.tabBadge`），而 v0.19 起右列已交给 DSH
                                 * 原生侧边栏。它并非死代码：本机存在「展开底部面板」开关，底部工作台
                                 * 展开后那个页签条就会出现（我最初查 DOM 时它处于收起状态，所以漏判了）。
                                 * 简言之：原生右栏没有数字，底部工作台里会有。
                                 */
                                badge: () => badge.value,
                                // 单实例：再点一次只是聚焦已有页签，不会堆出一排。
                                single: true,
                                component: () => React.createElement(SessionAdminManager, { fill: true }),
                            });
                        }
                        catch {
                            // 注册失败就把原生接回去，页签不至于整个消失。
                            nativeTabDispose = registerNativeTab();
                            return undefined;
                        }
                        return () => {
                            try {
                                disposeBetter?.();
                            }
                            catch {
                                /* 卸载失败不影响其它入口 */
                            }
                            // betterSidebar 走了，把原生那条接回来。
                            if (nativeTabDispose === undefined)
                                nativeTabDispose = registerNativeTab();
                        };
                    });
                }
                catch {
                    /* 没有 betterSidebar 时留在原生路径 */
                }
                ctx.effect(() => () => {
                    try {
                        nativeTabDispose?.dispose?.();
                    }
                    catch {
                        /* 卸载失败不影响其它入口 */
                    }
                }, 'dsh-session-admin: pane tab teardown');
                // 4) 插件页：本组合包页面上的**配置卡片**（本插件配置的唯一入口）。
                //
                // key 是**包的 package name**：插件页把 `plugins.bundle.config` 渲染在该组合包页面
                // 的「描述与行之间」（官方插件放配置的位置），认领 key 的正是这个包。
                //
                // 这个槽**不**把共享表单传进来（不像 `plugins.row.config` 传 `{ state, mutate }`），
                // 所以注册项的 `inject` 自己把 `ctx.configForms.get(CONFIG_ENTRY_ID)` 的同一份
                // `{ state, mutate }` 作为 `form` 喂给卡片——卡片体逐字未改。能不能写仍由 Host 决定：
                // 只有这一行有 volatile 字段、命名空间被服务时快照才可写；否则卡片只显示一句说明，
                // 不会假装能改。
                //
                // 2026-09-25 起这是配置的**唯一**注册处：原来的 `plugins.row.config`
                // （key `dsh-session-ops#session-toolbox`）摘掉了——同一份表单在插件页出现两次
                // 只会让人怀疑哪个才算数（合并前的取舍也是这个理由）。
                const configForm = ctx.configForms.get(CONFIG_ENTRY_ID);
                ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
                    name: 'plugins.bundle.config',
                    key: PACKAGE,
                    inject: () => ({
                        form: {
                            state: configForm.getSnapshot(),
                            getState: () => configForm.getSnapshot(),
                            subscribe: typeof configForm.subscribe === 'function'
                                ? (listener) => configForm.subscribe(listener)
                                : undefined,
                            mutate: (ops, revision) => configForm.mutate(ops, revision),
                        },
                    }),
                }, createConfigCard(React)));
                // 5) 统一右键菜单（0.2.2 起）：会话行右键 → 「删除会话…」。
                //
                // 与标题栏垃圾桶是**同一条流程**（`deleteSessionFlow`），只是入口不同。这里的
                // `resolve` 只做「菜单打开时能不能删、为什么不能删」的预演，真正的删除在
                // `run` 里重新预演一遍（见 `createResolveDeleteSessionMenu`）。
                //
                // 服务用可选注入而不是写进插件 inject：没有这个服务（0.2.1 及更早的外壳）时
                // 只少一个菜单入口，右栏页签 / 标题栏 / 设置页照旧工作。
                ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({ name: 'contextMenu.icon', key: DELETE_MENU_ICON }, createTrashIcon(React)));
                ctx.inject(['contextMenus'], (injected) => {
                    const menus = injected.get('contextMenus');
                    if (menus === undefined || typeof menus.register !== 'function')
                        return undefined;
                    const resolve = createResolveDeleteSessionMenu(ctx);
                    const dispose = ctx.effect(() => menus.register({
                        id: 'session-toolbox.delete-session',
                        target: 'session',
                        // 排在原生「归档」（600）之后：两者都是对整条会话的收尾动作。
                        order: 620,
                        // 会话列表变了（跑起来 / 跑完 / 归档）就重算一次，禁用理由跟着变。
                        observe: () => {
                            try {
                                return ctx.sessions?.list === undefined ? [] : [ctx.sessions.list];
                            }
                            catch {
                                return [];
                            }
                        },
                        resolve: (target, signal) => resolve(menus, target, signal),
                    }), 'dsh-session-ops: session delete menu');
                    return () => {
                        try {
                            dispose?.();
                        }
                        catch {
                            /* 卸载失败不影响其它入口 */
                        }
                    };
                });
                // 6) 会话面板（DSH 0.2.2-rc.3+）：「会话日志」section。
                //
                // 面板由内核的 `@deepseek-ai/dsh-client-ui-session-panel` 提供，槽是
                // `conversation.session.panel.section`（kind list、scope session）。order 350
                // 排在现网占位之后（environment 0 / change-requests 100 / subagents 200 /
                // shared-tasks 250 / background-jobs 300），是「这条会话自己」的信息，不抢前面。
                //
                // 数据来自 Host 的只读 `health`（一次 sessionPersistence.stat，不整读日志）；
                // 数据面通过注册项的 `inject` 交给组件——同时让测试能直接拿到它验证取消行为。
                //
                // 兼容：0.2.1 宿主不声明这个槽，`ctx.slots.inject` 会一直挂着且不报错，其余入口照旧。
                const sessionLogHealth = createSessionLogHealth(api);
                ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
                    name: 'conversation.session.panel.section',
                    id: 'dsh-session-ops:session',
                    order: 350,
                    label: () => '会话日志',
                    inject: () => ({ health: sessionLogHealth }),
                }, createSessionLogSection(React, sessionLogHealth)));
            }
            // `configForms`：配置卡片挂的是插件页的 `plugins.bundle.config`，那个槽不传共享
            // 表单，卡片要自己从 `ctx.configForms.get(CONFIG_ENTRY_ID)` 取（见上面第 4 条）。
            return { inject: ['slots', 'sessions', 'configForms'], apply };
        };
    }
    // ───────────────────────────────────────────────────────────────────────
    // 搬迁半边（原 dsh-session-move/lib/client.js，逐字搬入）
    //
    // 与删除半边同样处理；它原来那张 `plugins.row.config` 卡片被摘掉（合并成一张，
    // 字段并进了删除半边那张卡片，2026-09-25 起统一挂到插件页的 `plugins.bundle.config`），
    // `factory:` 同样改名。
    // ───────────────────────────────────────────────────────────────────────
    /** 搬迁半边的插件对象（同上）。 */
    let sessionMoveHalf;
    {
        const API = '/session-move/api';
        /** 原生页签 kind。 */
        const TAB_ID = 'dsh-session-move:panel';
        /**
         * 走 better-sidebar 时用的描述符 id。**必须与 TAB_ID 不同**：better-sidebar 会把
         * 描述符 id 直接当原生 kind 注册，两条路若同名，撤原生/再注册之间会短暂撞车
         * （dsh-session-admin 实测得到同样的结论）。
         */
        const BETTER_TAB_ID = 'dsh-session-move:panel-via-better-sidebar';
        const S = {
            root: { padding: '4px 2px', fontSize: 13, color: 'inherit', display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0 },
            title: { fontSize: 13, fontWeight: 600 },
            muted: { fontSize: 12, opacity: 0.62, lineHeight: 1.5 },
            tiny: { fontSize: 11.5, opacity: 0.55 },
            bar: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
            input: {
                padding: '4px 8px', fontSize: 12.5, borderRadius: 6, border: '1px solid var(--dsh-border, #d0d5dd)',
                background: 'transparent', color: 'inherit', flex: '1 1 140px', minWidth: 110,
            },
            select: {
                padding: '4px 6px', fontSize: 12.5, borderRadius: 6, border: '1px solid var(--dsh-border, #d0d5dd)',
                background: 'transparent', color: 'inherit', maxWidth: '100%',
            },
            button: {
                padding: '4px 9px', fontSize: 12.5, borderRadius: 6, border: '1px solid var(--dsh-border, #d0d5dd)',
                background: 'transparent', color: 'inherit', cursor: 'pointer',
            },
            primary: {
                padding: '4px 9px', fontSize: 12.5, borderRadius: 6, border: '1px solid transparent',
                background: 'var(--dsh-accent, #4d6bfe)', color: '#fff', cursor: 'pointer',
            },
            disabled: { opacity: 0.45, cursor: 'default' },
            label: { fontSize: 11.5, textTransform: 'uppercase', letterSpacing: '0.04em', opacity: 0.55 },
            cards: {
                border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.22))', borderRadius: 8,
                overflow: 'auto', display: 'flex', flexDirection: 'column', minHeight: 120, flex: '1 1 auto',
            },
            card: {
                display: 'flex', flexDirection: 'column', gap: 2, padding: '6px 8px', cursor: 'grab',
                borderTop: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.14))',
            },
            cardFirst: { borderTop: 'none' },
            cardSelected: { background: 'var(--dsh-surface-hover, rgba(77,107,254,0.10))' },
            cardDragging: { opacity: 0.45 },
            cardTitle: { fontSize: 12.5, lineHeight: 1.35, wordBreak: 'break-word', overflowWrap: 'anywhere' },
            meta: { fontSize: 11.5, opacity: 0.6, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
            badges: { display: 'flex', gap: 4, flexWrap: 'wrap' },
            badge: {
                fontSize: 10.5, padding: '0 5px', borderRadius: 999,
                border: '1px solid var(--dsh-border, #d0d5dd)', opacity: 0.8, whiteSpace: 'nowrap',
            },
            badgeWarn: { fontSize: 10.5, padding: '0 5px', borderRadius: 999, border: '1px solid var(--dsh-danger, #d92d20)', color: 'var(--dsh-danger, #d92d20)', whiteSpace: 'nowrap' },
            wsList: {
                border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.22))', borderRadius: 8,
                overflow: 'auto', display: 'flex', flexDirection: 'column', minHeight: 100, flex: '1 1 auto',
            },
            ws: {
                display: 'flex', flexDirection: 'column', gap: 2, padding: '6px 8px',
                borderTop: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.14))',
            },
            wsHover: { background: 'var(--dsh-surface-hover, rgba(77,107,254,0.16))', outline: '1px solid var(--dsh-accent, #4d6bfe)' },
            wsTitle: { fontSize: 12.5, display: 'flex', gap: 6, alignItems: 'baseline' },
            wsCount: { fontSize: 11, opacity: 0.55 },
            wsPath: { fontSize: 11, opacity: 0.55, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
            result: { border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.22))', borderRadius: 8, padding: '8px 10px', fontSize: 12 },
            good: { color: 'var(--dsh-success, #12b76a)' },
            bad: { color: 'var(--dsh-danger, #d92d20)' },
            pre: {
                maxHeight: 200, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                background: 'rgba(128,128,128,0.1)', borderRadius: 6, padding: 8, margin: '6px 0 0',
                fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11,
            },
        };
        const S_FILL = {
            root: { height: '100%', minHeight: 0, boxSizing: 'border-box' },
            cards: { maxHeight: 'none', flex: '1 1 45%' },
            wsList: { maxHeight: 'none', flex: '1 1 45%' },
        };
        /** 右键菜单里「移动会话」的图标 key（同时是 `contextMenu.icon` 槽的 key）。 */
        const MOVE_MENU_ICON = 'session-toolbox.move-session';
        /**
         * 搬迁箭头图标（Lucide `arrow-right` 的描边路径），菜单里表示「搬到别处」。
         * 与垃圾桶图标一样刻意不引 primitives 包，理由见删除半边的 `createTrashIcon`。
         * @param React - 外壳预置的 React。
         * @returns 图标组件。
         */
        function createMoveIcon(React) {
            const GLYPHS = ['M5 12h14', 'M12 5l7 7-7 7'];
            return function MoveIcon() {
                return React.createElement('svg', {
                    width: 16,
                    height: 16,
                    viewBox: '0 0 24 24',
                    fill: 'none',
                    stroke: 'currentColor',
                    strokeWidth: 1.7,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                    'aria-hidden': 'true',
                    focusable: 'false',
                }, GLYPHS.map((d, index) => React.createElement('path', { key: index, d })));
            };
        }
        /**
         * 「右键菜单 → 右栏面板」的一次性交接：菜单选中的那个会话。
         *
         * 面板可能早就挂载了（页签一直开着），也可能这次才被打开，所以不能只在初始化时读
         * 一次初值：挂一个最小订阅，把请求推给已经挂载的面板；没挂载时请求留在槽里，面板
         * 首次挂载的 effect 会把它取走。
         */
        const moveRequest = {
            sessionId: undefined,
            version: 0,
            listeners: new Set(),
        };
        /** 请求面板把某个会话选中（目标工作区仍由用户在面板里挑）。 */
        function requestMoveSession(sessionId) {
            moveRequest.sessionId = sessionId;
            moveRequest.version += 1;
            for (const listener of moveRequest.listeners) {
                try {
                    listener();
                }
                catch {
                    /* 单个面板的监听失败不影响其它入口 */
                }
            }
        }
        /**
         * 构造右键菜单「移动会话到工作区…」的 resolve。
         *
         * 菜单里只判断「现在能不能搬」并给出理由（运行中 / 没有 cwd / Host 拒绝），真正的
         * 搬迁仍在既有面板里做——菜单只负责把面板打开并选中这一条。`run` 会重新读一次
         * Host 状态再打开面板：从菜单打开到点下去之间，会话可能已经跑起来。
         *
         * @param openPanel - 打开搬迁面板并选中一条会话（见 apply 里）。
         * @returns `(menus, target, signal) => Promise<MenuAction[]>`。
         */
        function createResolveMoveSessionMenu(openPanel) {
            return async function resolveMoveSessionMenu(menus, target, signal) {
                const sessionId = target?.sessionId;
                if (typeof sessionId !== 'string' || sessionId.length === 0)
                    return [];
                const api = createApi();
                const base = { id: 'move-session', icon: { key: MOVE_MENU_ICON }, failureLabel: '移动失败，请稍后再试' };
                const blocked = (why) => [{ ...base, label: `移动会话到工作区…（${why}）`, disabled: true }];
                const rowOf = (snapshot) => (snapshot?.sessions ?? []).find((entry) => entry.id === sessionId);
                let snapshot;
                try {
                    snapshot = await api.call('list', {}, signal);
                }
                catch (error) {
                    // 菜单在请求途中被关掉了：静默作废（registry 会丢弃这份结果）。
                    if (signal?.aborted === true)
                        return [];
                    return blocked(`现在读不到 Host 状态：${String(error?.message ?? error)}`);
                }
                const row = rowOf(snapshot);
                if (row === undefined)
                    return blocked('搬迁列表里没有这个会话（可能超过 maxSessions 上限）');
                if (row.running === 'running')
                    return blocked('会话正在运行中，这一轮跑完才能搬');
                if (row.movable !== true)
                    return blocked('没有 cwd，或 Host 的配置拒绝了搬迁');
                return [
                    {
                        ...base,
                        label: '移动会话到工作区…',
                        run: async () => {
                            let fresh;
                            try {
                                fresh = await api.call('list', {});
                            }
                            catch (error) {
                                menus.notify(`搬迁前读取状态失败：${String(error?.message ?? error)}`, false);
                                return;
                            }
                            const current = rowOf(fresh);
                            if (current === undefined) {
                                menus.notify('这个会话已经不在列表里（可能刚被删除，或超出列表上限）', false);
                                return;
                            }
                            if (current.running === 'running') {
                                menus.notify('会话正在运行中，这一轮跑完才能搬', false);
                                return;
                            }
                            if (current.movable !== true) {
                                menus.notify('没有 cwd，或 Host 的配置拒绝了搬迁', false);
                                return;
                            }
                            if (!openPanel(sessionId))
                                menus.notify('右侧面板没能打开，无法继续搬迁', false);
                        },
                    },
                ];
            };
        }
        /**
         * Host 侧 API 客户端。
         *
         * `signal` 是给右键菜单的 `resolve` 用的：菜单一关，Host 还没答完的那次查询就该
         * 作废。
         */
        function createApi() {
            async function call(method, payload, signal) {
                const response = await fetch(`${API}/${method}`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify(payload ?? {}),
                    ...(signal === undefined ? null : { signal }),
                });
                let body;
                try {
                    body = await response.json();
                }
                catch {
                    throw new Error(`HTTP ${response.status}`);
                }
                if (body === null || typeof body !== 'object' || body.ok !== true) {
                    throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
                }
                return body.value;
            }
            return { call };
        }
        /** 路径末段。 */
        function baseName(value) {
            if (typeof value !== 'string' || value.length === 0)
                return '';
            const parts = value.replace(/[\\/]+$/, '').split(/[\\/]/);
            return parts.length === 0 ? value : parts[parts.length - 1];
        }
        /** 会话 id 的短形式。 */
        function shortId(id) {
            const text = String(id);
            const stripped = text.startsWith('session-') ? text.slice(8) : text;
            return stripped.length > 8 ? stripped.slice(0, 8) : stripped;
        }
        /** `MM-DD HH:mm`。 */
        function stamp(ms) {
            if (!Number.isFinite(ms) || ms <= 0)
                return '';
            const d = new Date(ms);
            const pad = (n) => String(n).padStart(2, '0');
            return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }
        /**
         * 拖放面板。
         * @param React - 外壳预置的 React。
         * @param api - Host API 客户端。
         * @param workspaceTools - `{ pickDirectory, createWorkspaceAt }`：内核目录选择器与
         *   工作区登记（客户端服务优先，回落 Host 路由）。
         * @returns 面板组件。
         */
        function createPanel(React, api, workspaceTools, sessionsList) {
            const h = React.createElement;
            const { pickDirectory, createWorkspaceAt } = workspaceTools;
            return function SessionMovePanel(props) {
                const fill = props.fill === true;
                const useSessions = props.useSessions;
                const storeFromHook = typeof useSessions === 'function' ? useSessions((snapshot) => snapshot) : undefined;
                const [fallbackStore, setFallbackStore] = React.useState(() => typeof useSessions !== 'function' && typeof sessionsList?.getSnapshot === 'function'
                    ? sessionsList.getSnapshot()
                    : undefined);
                React.useEffect(() => {
                    if (typeof useSessions === 'function' || typeof sessionsList?.subscribe !== 'function')
                        return undefined;
                    setFallbackStore(sessionsList.getSnapshot?.());
                    return sessionsList.subscribe(() => setFallbackStore(sessionsList.getSnapshot?.()));
                }, [useSessions]);
                const store = storeFromHook ?? fallbackStore;
                const byId = store !== undefined && store !== null ? store.byId : undefined;
                const [snapshot, setSnapshot] = React.useState(null);
                const [failure, setFailure] = React.useState(null);
                const [busy, setBusy] = React.useState(true);
                const [filter, setFilter] = React.useState('');
                const [selected, setSelected] = React.useState('');
                const [targetPick, setTargetPick] = React.useState('');
                const [dragging, setDragging] = React.useState('');
                const [hover, setHover] = React.useState('');
                const [outcome, setOutcome] = React.useState(null);
                const [token, setToken] = React.useState(0);
                const [creating, setCreating] = React.useState(false);
                // 右键菜单的一次性交接：面板一直开着时靠订阅推过来；这次才挂载时，初始版本号
                // 会让下面的 effect 在挂载后立刻把槽里的请求取走。
                const [requestVersion, setRequestVersion] = React.useState(moveRequest.version);
                React.useEffect(() => {
                    const listener = () => setRequestVersion(moveRequest.version);
                    moveRequest.listeners.add(listener);
                    return () => {
                        moveRequest.listeners.delete(listener);
                    };
                }, []);
                React.useEffect(() => {
                    if (moveRequest.sessionId === undefined)
                        return;
                    setSelected(moveRequest.sessionId);
                    setFilter('');
                    moveRequest.sessionId = undefined;
                }, [requestVersion]);
                React.useEffect(() => {
                    let alive = true;
                    setBusy(true);
                    api
                        .call('list', {})
                        .then((value) => {
                        if (!alive)
                            return;
                        setSnapshot(value);
                        setFailure(null);
                    }, (error) => {
                        if (alive)
                            setFailure(String(error?.message ?? error));
                    })
                        .then(() => {
                        if (alive)
                            setBusy(false);
                    });
                    return () => {
                        alive = false;
                    };
                }, [token]);
                const workspaces = snapshot !== null && snapshot !== undefined && Array.isArray(snapshot.workspaces) ? snapshot.workspaces : [];
                const sessions = snapshot !== null && snapshot !== undefined && Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
                const titleOf = (row) => {
                    const record = byId !== undefined ? byId[row.id] : undefined;
                    if (record === undefined || record === null)
                        return '';
                    if (typeof record.displayTitle === 'string' && record.displayTitle.length > 0)
                        return record.displayTitle;
                    if (typeof record.title === 'string' && record.title.length > 0)
                        return record.title;
                    return '';
                };
                const needle = filter.trim().toLowerCase();
                const rows = sessions.filter((row) => {
                    if (needle.length === 0)
                        return true;
                    if (row.id.toLowerCase().includes(needle))
                        return true;
                    if ((row.cwd ?? '').toLowerCase().includes(needle))
                        return true;
                    if ((row.workspaceTitle ?? '').toLowerCase().includes(needle))
                        return true;
                    return titleOf(row).toLowerCase().includes(needle);
                });
                // 未分组排最前（最需要归位的），跑着的沉底。
                const rank = (row) => (row.workspaceId === null ? 0 : 1) * 2 + (row.running === 'running' ? 1 : 0);
                rows.sort((left, right) => rank(left) - rank(right) || (right.createdAt ?? 0) - (left.createdAt ?? 0));
                const selectedRow = rows.find((row) => row.id === selected) ?? sessions.find((row) => row.id === selected);
                const runMove = (sessionId, workspaceId, dryRun) => {
                    if (typeof sessionId !== 'string' || sessionId.length === 0)
                        return;
                    if (typeof workspaceId !== 'string' || workspaceId.length === 0)
                        return;
                    setBusy(true);
                    setOutcome(null);
                    api
                        .call('move', { sessionId, targetWorkspace: workspaceId, dryRun: dryRun === true })
                        .then((value) => {
                        setOutcome({ ok: true, report: value, dryRun: dryRun === true });
                        if (dryRun !== true)
                            setToken((current) => current + 1);
                    }, (error) => setOutcome({ ok: false, error: String(error?.message ?? error) }))
                        .then(() => setBusy(false));
                };
                const children = [];
                children.push(h('div', { key: 'title', style: S.title }, '会话归位'));
                children.push(h('div', { key: 'hint', style: S.muted }, '把会话卡片拖到下面的工作区即可搬迁（真搬迁：日志与 header.cwd 一起走）。也可以点卡片选中，再用上面的下拉框精确选择。' +
                    (busy ? ' 处理中…' : '')));
                if (failure !== null)
                    children.push(h('div', { key: 'fail', style: S.bad }, `读取失败：${failure}`));
                /**
                 * 把一个已存在的目录登记成工作区，并直接选为搬迁目标。
                 *
                 * 目录由内核的原生选择器挑（`uiWorkspace.pickDirectory()`）；登记优先走外壳自己的
                 * 客户端服务 `ctx.workspaces.create({ path })`——与内核「添加工作区」同一个 remote
                 * 方法，页面刷新即生效；外壳没提供这个服务时回落到 Host 的
                 * `/session-move/api/workspaceCreate`（与模型工具 `workspace_create` 同一份实现）。
                 */
                const createWorkspace = () => {
                    if (creating)
                        return;
                    setCreating(true);
                    setOutcome(null);
                    Promise.resolve()
                        .then(() => pickDirectory())
                        .then((path) => {
                        if (typeof path !== 'string' || path.length === 0)
                            return undefined;
                        return createWorkspaceAt(path);
                    })
                        .then((workspace) => {
                        if (workspace === undefined || workspace === null)
                            return;
                        setTargetPick(String(workspace.id));
                        setToken((current) => current + 1);
                        setOutcome({ ok: true, created: true, report: { workspace } });
                    }, (error) => setOutcome({ ok: false, error: String(error?.message ?? error) }))
                        .then(() => setCreating(false));
                };
                children.push(h('div', { key: 'bar', style: S.bar }, [
                    h('input', {
                        key: 'q',
                        style: S.input,
                        type: 'text',
                        placeholder: '筛选：标题 / 路径 / 工作区 / id',
                        value: filter,
                        onChange: (event) => setFilter(event.target.value),
                    }),
                    h('button', { key: 'r', type: 'button', style: busy ? { ...S.button, ...S.disabled } : S.button, disabled: busy, onClick: () => setToken((current) => current + 1) }, '刷新'),
                    h('button', {
                        key: 'nw',
                        type: 'button',
                        style: creating ? { ...S.button, ...S.disabled } : S.button,
                        disabled: creating,
                        onClick: createWorkspace,
                        title: '把一个已存在的目录登记成工作区，并选为搬迁目标',
                    }, creating ? '新建中…' : '新建工作区…'),
                ]));
                const sessionOptions = [h('option', { key: 'none', value: '' }, '（未选中）')];
                for (const row of rows) {
                    sessionOptions.push(h('option', { key: row.id, value: row.id }, `${titleOf(row) || '(无标题)'} — ${row.workspaceTitle ?? '未分组'} · ${shortId(row.id)}`));
                }
                const workspaceOptions = [h('option', { key: 'none', value: '' }, '（未选择）')];
                for (const workspace of workspaces) {
                    workspaceOptions.push(h('option', { key: workspace.id, value: workspace.id }, `${workspace.title} — ${workspace.path}`));
                }
                const blocked = busy || selectedRow === undefined || targetPick.length === 0 || selectedRow.running === 'running';
                children.push(h('div', { key: 'manual', style: S.bar }, [
                    h('select', {
                        key: 's',
                        style: { ...S.select, flex: '1 1 150px' },
                        value: selectedRow === undefined ? '' : selectedRow.id,
                        onChange: (event) => setSelected(event.target.value),
                    }, sessionOptions),
                    h('select', {
                        key: 'w',
                        style: { ...S.select, flex: '1 1 130px' },
                        value: targetPick,
                        onChange: (event) => setTargetPick(event.target.value),
                    }, workspaceOptions),
                    h('button', {
                        key: 'dry',
                        type: 'button',
                        style: blocked ? { ...S.button, ...S.disabled } : S.button,
                        disabled: blocked,
                        onClick: () => runMove(selectedRow.id, targetPick, true),
                    }, '预演'),
                    h('button', {
                        key: 'go',
                        type: 'button',
                        style: blocked ? { ...S.primary, ...S.disabled } : S.primary,
                        disabled: blocked,
                        onClick: () => runMove(selectedRow.id, targetPick, false),
                    }, '移动'),
                ]));
                children.push(h('div', { key: 'labelSessions', style: S.label }, `会话 ${rows.length} / ${sessions.length}`));
                const cards = [];
                rows.forEach((row, index) => {
                    const draggable = row.running !== 'running';
                    const badges = [];
                    if (row.running === 'running')
                        badges.push(h('span', { key: 'run', style: S.badgeWarn }, '● 运行中'));
                    else if (row.resident)
                        badges.push(h('span', { key: 'live', style: S.badge }, '○ 已加载'));
                    else
                        badges.push(h('span', { key: 'cold', style: S.badge }, '冷会话'));
                    if (row.archived)
                        badges.push(h('span', { key: 'arch', style: S.badge }, '已归档'));
                    if (row.workspaceId === null)
                        badges.push(h('span', { key: 'ung', style: S.badge }, '未分组'));
                    if (row.hasWriteHandle)
                        badges.push(h('span', { key: 'wh', style: S.badge }, '写入句柄'));
                    // cwd 已经等于某个工作区的路径、却不在它名下（导入 / 同步回来 / 建工作区之前就有的会话）：
                    // 这种"归位"只补注册表成员，不动日志。
                    const samePath = workspaces.find((workspace) => workspace.path === row.cwd);
                    if (samePath !== undefined && row.workspaceId !== samePath.id) {
                        badges.push(h('span', { key: 'filed', style: S.badge }, `⟲ 可直接归位：${samePath.title}`));
                    }
                    cards.push(h('div', {
                        key: row.id,
                        draggable,
                        onDragStart: draggable
                            ? (event) => {
                                event.dataTransfer.effectAllowed = 'move';
                                event.dataTransfer.setData('text/plain', row.id);
                                setDragging(row.id);
                                if (selected !== row.id)
                                    setSelected(row.id);
                            }
                            : undefined,
                        onDragEnd: () => {
                            setDragging('');
                            setHover('');
                        },
                        onClick: () => setSelected(row.id),
                        style: {
                            ...S.card,
                            ...(index === 0 ? S.cardFirst : null),
                            ...(selected === row.id ? S.cardSelected : null),
                            ...(dragging === row.id ? S.cardDragging : null),
                            ...(draggable ? null : { cursor: 'default' }),
                        },
                        title: row.cwd ?? '',
                    }, [
                        h('div', { key: 't', style: S.cardTitle }, titleOf(row) || '(无标题)'),
                        h('div', { key: 'm', style: S.meta }, `${row.workspaceTitle ?? '未分组'} · ${baseName(row.cwd) || '无 cwd'} · ${shortId(row.id)}${row.createdAt ? ` · ${stamp(row.createdAt)}` : ''}`),
                        h('div', { key: 'b', style: S.badges }, badges),
                    ]));
                });
                if (cards.length === 0)
                    cards.push(h('div', { key: 'empty', style: { ...S.muted, padding: '8px 10px' } }, '没有匹配的会话。'));
                children.push(h('div', { key: 'cards', style: fill ? { ...S.cards, ...S_FILL.cards } : S.cards }, cards));
                children.push(h('div', { key: 'labelWs', style: S.label }, '工作区（拖到这里）'));
                const wsRows = [];
                workspaces.forEach((workspace, index) => {
                    const isCurrent = selectedRow !== undefined && selectedRow !== null && selectedRow.workspaceId === workspace.id;
                    const active = hover === workspace.id;
                    wsRows.push(h('div', {
                        key: workspace.id,
                        onDragOver: (event) => {
                            if (dragging.length === 0)
                                return;
                            event.preventDefault();
                            event.dataTransfer.dropEffect = 'move';
                            if (hover !== workspace.id)
                                setHover(workspace.id);
                        },
                        onDragLeave: () => {
                            if (hover === workspace.id)
                                setHover('');
                        },
                        onDrop: (event) => {
                            event.preventDefault();
                            const dropped = dragging.length > 0 ? dragging : event.dataTransfer.getData('text/plain');
                            setDragging('');
                            setHover('');
                            runMove(dropped, workspace.id, false);
                        },
                        onClick: () => setTargetPick(workspace.id),
                        style: {
                            ...S.ws,
                            ...(index === 0 ? { borderTop: 'none' } : null),
                            ...(active ? S.wsHover : null),
                            cursor: dragging.length > 0 ? 'copy' : 'pointer',
                        },
                    }, [
                        h('div', { key: 't', style: S.wsTitle }, [
                            h('span', { key: 'n' }, workspace.title),
                            h('span', { key: 'c', style: S.wsCount }, `${workspace.visible}${workspace.accounted !== workspace.visible ? `/${workspace.accounted}` : ''}`),
                            isCurrent ? h('span', { key: 'cur', style: S.badge }, '当前') : null,
                        ]),
                        h('div', { key: 'p', style: S.wsPath }, workspace.path),
                    ]));
                });
                children.push(h('div', { key: 'ws', style: fill ? { ...S.wsList, ...S_FILL.wsList } : S.wsList }, wsRows));
                if (outcome !== null && outcome !== undefined) {
                    const ok = outcome.ok === true;
                    children.push(h('div', { key: 'out', style: S.result }, [
                        h('div', { key: 's', style: ok ? S.good : S.bad }, ok
                            ? (outcome.created === true
                                ? `✔ 已登记工作区「${outcome.report?.workspace?.title ?? ''}」`
                                : `${outcome.dryRun === true ? '✔ 预演完成' : '✔ 已搬迁'}${outcome.report?.noop === true ? '（无需搬迁）' : ''}`)
                            : `✘ ${String(outcome.error)}`),
                        h('pre', { key: 'd', style: S.pre }, JSON.stringify(outcome.report ?? outcome, null, 2)),
                    ]));
                }
                children.push(h('div', { key: 'foot', style: S.tiny }, snapshot !== null && snapshot !== undefined
                    ? `根目录 ${snapshot.root} · zstd=${String(snapshot.zstd)} · 工作区 ${snapshot.counts?.workspaces ?? workspaces.length} · 会话 ${snapshot.counts?.stored ?? sessions.length}（Host 内已加载 ${snapshot.counts?.resident ?? 0}）`
                    : '正在读取 Host 状态…'));
                return h('div', { style: fill ? { ...S.root, ...S_FILL.root } : S.root }, children);
            };
        }
        /** 右栏页签标题。 */
        function createTabTitle(React) {
            return function SessionMoveTabTitle() {
                return React.createElement('span', null, '会话归位');
            };
        }
        sessionMoveHalf = (require) => {
            const React = require('react');
            function apply(ctx) {
                const api = createApi();
                // 目录选择器（内核服务，可选注入）：面板里「新建工作区…」用它挑目录。
                let uiWorkspaceService;
                ctx.inject(['uiWorkspace'], (injected) => {
                    uiWorkspaceService = injected.get('uiWorkspace');
                    return () => {
                        uiWorkspaceService = undefined;
                    };
                });
                const pickDirectory = async () => {
                    const service = uiWorkspaceService;
                    if (service === undefined || typeof service.pickDirectory !== 'function')
                        throw new Error('当前外壳没有提供目录选择器（uiWorkspace.pickDirectory）');
                    return await service.pickDirectory();
                };
                /**
                 * 登记工作区：优先客户端服务（页面刷新即生效），回落 Host 路由。
                 * 两条路都返回 `{ id, title, path }`。
                 */
                const createWorkspaceAt = async (path) => {
                    const spaces = ctx.workspaces;
                    if (spaces !== undefined && typeof spaces.create === 'function') {
                        const workspace = await spaces.create({ path });
                        return {
                            id: String(workspace?.workspaceId ?? workspace?.id ?? ''),
                            title: String(workspace?.title ?? ''),
                            path: String(workspace?.path ?? path),
                        };
                    }
                    const value = await api.call('workspaceCreate', { path });
                    const workspace = value !== null && typeof value === 'object' ? value.workspace : undefined;
                    if (workspace === undefined || workspace === null)
                        throw new Error('Host 没有返回工作区记录');
                    return workspace;
                };
                const Panel = createPanel(React, api, { pickDirectory, createWorkspaceAt }, ctx.sessions?.list);
                // 右侧面板服务：右键菜单要借它把搬迁页签打开（与删除半边同一套可选注入）。
                let sidebarRight;
                ctx.inject(['sidebarRight'], (injected) => {
                    sidebarRight = injected.get('sidebarRight');
                    return () => {
                        sidebarRight = undefined;
                    };
                });
                /**
                 * 打开搬迁面板并选中这个会话（目标工作区由用户在面板里挑）。
                 * @returns 面板服务不在 / 两个 kind 都打不开时 false。
                 */
                const openPanel = (sessionId) => {
                    if (sidebarRight === undefined || typeof sidebarRight.openTab !== 'function')
                        return false;
                    // 先登记请求再开页签：页签这次才创建时，面板挂载后会立刻把它取走。
                    requestMoveSession(sessionId);
                    for (const kind of [TAB_ID, BETTER_TAB_ID]) {
                        try {
                            sidebarRight.openTab(kind);
                            return true;
                        }
                        catch {
                            /* 换下一个 */
                        }
                    }
                    // 页签打不开就把交接撤掉，免得下次面板自己打开时莫名选中一条旧会话。
                    requestMoveSession(undefined);
                    return false;
                };
                // 右栏页签：优先 better-sidebar，回落到原生。
                // 左栏底部那个 ⇄ 入口已去掉（2026-10-26）：会话归位只挂侧边栏页签，不再往左栏
                // footer 塞按钮。
                const registerNativeTab = () => {
                    try {
                        return ctx.inject(['sidebarRightTabs'], (injected) => {
                            const tabs = injected.get('sidebarRightTabs');
                            if (tabs === undefined)
                                return undefined;
                            const disposeDefinition = tabs.register({
                                id: TAB_ID,
                                kind: TAB_ID,
                                priority: 'extension',
                                title: () => '会话归位',
                                guide: [{ order: 140, title: () => '会话归位' }],
                            });
                            const disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID, inject: () => ({ fill: true }) }, Panel));
                            const disposeTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID, inject: () => ({}) }, createTabTitle(React)));
                            return () => {
                                try {
                                    disposeTitle?.();
                                    disposeBody?.();
                                    disposeDefinition?.();
                                }
                                catch {
                                    /* 卸载失败不影响其它入口 */
                                }
                            };
                        });
                    }
                    catch {
                        return undefined;
                    }
                };
                let nativeTabDispose = registerNativeTab();
                try {
                    ctx.inject(['betterSidebar'], (injected) => {
                        const service = injected.get('betterSidebar');
                        if (service === undefined || typeof service.registerTab !== 'function')
                            return undefined;
                        // 顺序是硬要求：registerTab 会同步把描述符镜像到原生 sidebarRightTabs，
                        // 所以必须先把原生那条撤掉，否则撞 kind。
                        try {
                            nativeTabDispose?.dispose?.();
                        }
                        catch {
                            /* 撤不掉也要往下走，catch 会把原生接回来 */
                        }
                        nativeTabDispose = undefined;
                        let disposeBetter;
                        try {
                            disposeBetter = service.registerTab({
                                id: BETTER_TAB_ID,
                                title: () => '会话归位',
                                description: () => '把会话拖到另一个工作区：真搬迁（日志与 header.cwd 一起走），可预演。',
                                order: 140,
                                single: true,
                                component: () => React.createElement(Panel, { fill: true }),
                            });
                        }
                        catch {
                            nativeTabDispose = registerNativeTab();
                            return undefined;
                        }
                        return () => {
                            try {
                                disposeBetter?.();
                            }
                            catch {
                                /* 卸载失败不影响其它入口 */
                            }
                            if (nativeTabDispose === undefined)
                                nativeTabDispose = registerNativeTab();
                        };
                    });
                }
                catch {
                    /* 没有 betterSidebar 时留在原生路径 */
                }
                ctx.effect(() => () => {
                    try {
                        nativeTabDispose?.dispose?.();
                    }
                    catch {
                        /* 卸载失败不影响其它入口 */
                    }
                }, 'dsh-session-move: pane tab teardown');
                // 右键菜单（0.2.2 起）：会话行右键 → 「移动会话到工作区…」。
                //
                // 菜单里不给「目标工作区」子菜单：搬迁要挑目标、能预演、会写日志和改
                // header.cwd，这些面板里都有；菜单只负责把面板打开并选中这一条。
                //
                // 服务用可选注入（与删除半边一致）：没有这个服务时只少一个菜单入口，
                // 右栏页签照旧工作。
                ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({ name: 'contextMenu.icon', key: MOVE_MENU_ICON }, createMoveIcon(React)));
                ctx.inject(['contextMenus'], (injected) => {
                    const menus = injected.get('contextMenus');
                    if (menus === undefined || typeof menus.register !== 'function')
                        return undefined;
                    const resolve = createResolveMoveSessionMenu(openPanel);
                    const dispose = ctx.effect(() => menus.register({
                        id: 'session-toolbox.move-session',
                        target: 'session',
                        // 排在原生「复制会话 id」（450）与「归档」（600）之间：会话级整理动作。
                        order: 500,
                        resolve: (target, signal) => resolve(menus, target, signal),
                    }), 'dsh-session-ops: session move menu');
                    return () => {
                        try {
                            dispose?.();
                        }
                        catch {
                            /* 卸载失败不影响其它入口 */
                        }
                    };
                });
            }
            return { inject: ['slots'], apply };
        };
    }
    // ───────────────────────────────────────────────────────────────────────
    // 模块加载：一个包、一个 loader id、一个插件对象
    // ───────────────────────────────────────────────────────────────────────
    const target = globalThis.window === undefined ? undefined : globalThis.window.__ModuleLoader__;
    if (target === undefined) {
        throw new Error(`${PACKAGE}: window.__ModuleLoader__ is missing — this bundle is served by the DSH web shell and cannot be loaded directly`);
    }
    target.load({
        id: PACKAGE,
        factory: (require) => {
            const adminHalf = sessionAdminHalf(require);
            const moveHalf = sessionMoveHalf(require);
            /**
             * 两半各自 apply 一次：都只碰自己的槽位与自己的 HTTP 前缀，顺序无关紧要。
             * `inject` 取并集——删除半边要 `sessions`（会话标题）与 `configForms`（插件页配置
             * 卡片自己取共享表单），搬迁半边只用 `slots`。
             */
            function apply(ctx) {
                adminHalf.apply(ctx);
                moveHalf.apply(ctx);
            }
            return { inject: ['slots', 'sessions', 'configForms'], apply };
        },
    });
})();
