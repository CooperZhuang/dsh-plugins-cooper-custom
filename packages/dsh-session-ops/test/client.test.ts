/**
 * 浏览器半边的接线测试：在 Node 里模拟 `window.__ModuleLoader__` 把合并后的 bundle 跑一遍。
 *
 * 这个文件是 `dsh-session-move/test/client.test.mjs` 的加强版——合并后一个 bundle 里同时
 * 住着两个半边，所以原来只断言"搬迁半边那两张脸"的用例，扩成对**两半**的页签、入口、
 * 垃圾桶、数据面前缀与那张合并配置卡片的断言（合并前 admin 那边没有客户端测试）。
 *
 * 只碰"注册"，不渲染组件（除了最后一条卡片用例：它用一个极简 React 桩把卡片渲染成
 * 元素树，只为数清 7 个旋钮）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

/** 当前这轮 `fetch` 收到的 URL（数据面断言用）。 */
let fetched = []
/** 当前这轮 `fetch` 收到的请求明细（方法名 / AbortSignal，取消用例用）。 */
let requests = []
/** 当前这轮 `config` 接口的应答（垃圾桶用例用）。 */
let configReply = { headerDeleteButton: true }
/**
 * 按方法名定制的应答（右键菜单/日志 section 用例用）：key 是 URL 末段的方法名
 * （`delete` / `list` / `health`…），没配的方法回落到 `configReply`。值是对象时原样
 * 返回，是函数时以 `fetch` 的 init 调用它（可以返回挂起/拒绝的 Promise，用来测取消）。
 */
let apiReplies = {}

// bundle 是写给浏览器外壳的：挂载时它 `setInterval(…, 120_000)` 起角标轮询，并发
// `fetch('/session-admin/api/count')` 这类**相对 URL**。在 Node 里这两件事都必须换掉：
// 真定时器会重复触发、让本进程永不退出；相对 URL 的 fetch 会直接抛。测试只关心"注册了
// 什么、请求打到哪"，所以进程级替换掉这两个全局即可。
globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}
globalThis.fetch = async (url, init) => {
  const target = String(url)
  fetched.push(target)
  const method = target.replace(/\/+$/, '').split('/').pop()
  requests.push({ url: target, method, signal: init?.signal, body: init?.body })
  let value = Object.hasOwn(apiReplies, method) ? apiReplies[method] : configReply
  if (typeof value === 'function') value = await value(init)
  return { status: 200, json: async () => ({ ok: true, value }) }
}

/**
 * 极简 React 桩。
 *
 * `useState` 必须**吃掉初值**：卡片组件会 `Object.hasOwn(drafts, key)`，返回 `undefined`
 * 会直接抛。`createElement` 产出的树下面用 `flatten` 摊平后数控件。
 */
const ReactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
}

/** 把 `React.createElement` 产出的树摊平成元素数组（字符串/数字子节点忽略）。 */
function flatten(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) flatten(item, out)
    return out
  }
  if (node === null || node === undefined || typeof node !== 'object') return out
  out.push(node)
  flatten(node.children, out)
  return out
}

/** 把 bundle 当经典脚本"加载"一遍，返回它的插件对象。 */
function loadBundle() {
  let plugin
  const window = {
    __ModuleLoader__: {
      load({ id, factory }) {
        assert.equal(id, 'dsh-session-ops', '合并后只有一个 loader id')
        plugin = factory((name) => {
          if (name === 'react') return ReactStub
          throw new Error(`unexpected require(${name})`)
        })
      },
    },
  }
  const source = globalThis.__bundleSource
  const run = new Function('window', 'globalThis', `globalThis.window = window;\n${source}\nreturn undefined`)
  run(window, { window })
  return plugin
}

/** 记录注册动作的假客户端 ctx（与源仓库同形，另存下槽位组件）。 */
function fakeClientCtx({ betterSidebar } = {}) {
  const state = {
    registered: [],
    injected: [],
    effects: [],
    configFormIds: [],
    mutations: [],
    /** 右键菜单贡献（`ctx.contextMenus.register` 的入参）。 */
    menus: [],
    /** `ctx.contextMenus.notify` 发出的提示。 */
    notifications: [],
    /** `sidebarRight.openTab` 收到的 kind。 */
    openTabs: [],
  }
  const tabs = {
    register: (definition) => (state.registered.push({ surface: 'sidebarRightTabs', definition }), () => {}),
  }
  const slots = {
    inject(key, callback) {
      state.injected.push(key)
      callback()
      return { dispose() {} }
    },
    register(options, component) {
      state.registered.push({ surface: options.name, options, component })
      return { dispose() {} }
    },
  }
  // 共享配置表单：与 `ConfigFormController` 同形（`getSnapshot` / `subscribe` / `mutate`）。
  // 卡片自己 `ctx.configForms.get('session-toolbox')` 取它，注册项的 `inject` 再把它
  // 转成卡片认识的 `{ state, mutate }`。
  const configForm = {
    getSnapshot: () => ({ status: 'ready', value: {}, user: {}, revision: 4, writable: true }),
    subscribe: () => () => {},
    mutate: (ops, revision) => {
      state.mutations.push({ ops, revision })
      return Promise.resolve()
    },
  }
  const configForms = {
    get(entryId) {
      state.configFormIds.push(entryId)
      return configForm
    },
  }
  // 右键菜单服务：只实现本插件用到的 register / notify（打开弹窗的渲染不归这里管）。
  const menus = {
    register(contribution) {
      state.menus.push(contribution)
      return () => {}
    },
    notify(text, success) {
      state.notifications.push({ text, success })
    },
  }
  const injectedStub = {
    get(name) {
      if (name === 'sidebarRightTabs') return tabs
      if (name === 'sidebarRight') return { openTab: (kind) => state.openTabs.push(kind) }
      if (name === 'betterSidebar') return betterSidebar
      if (name === 'contextMenus') return menus
      return undefined
    },
  }
  const ctx = {
    slots,
    configForms,
    inject(_services, callback) {
      callback(injectedStub)
      return undefined
    },
    effect(fn, label) {
      state.effects.push(label)
      fn()
      return () => {}
    },
    get() {
      return undefined
    },
  }
  return { ctx, state }
}

/** 读 bundle 源码并把它放进 `globalThis.__bundleSource`，跑一遍加载并 apply。 */
async function mount({ betterSidebar } = {}) {
  const source = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'))
  globalThis.__bundleSource = source
  let plugin
  try {
    plugin = loadBundle()
  } finally {
    delete globalThis.__bundleSource
  }
  const { ctx, state } = fakeClientCtx({ betterSidebar })
  plugin.apply(ctx)
  // 垃圾桶那次 `config` 请求是异步的，给它一个 microtask/宏任务的机会。
  await new Promise((resolve) => setTimeout(resolve, 10))
  return { plugin, ctx, state }
}

/** 注册表里所有 `sidebar.right.pane.tab` 的 key。 */
const paneTabKeys = (state) =>
  state.registered.filter((entry) => entry.options?.name === 'sidebar.right.pane.tab').map((entry) => entry.options.key)

test('两半的右栏页签、设置页 section 与插件页配置槽都注册上，左栏入口已移除（原生路径）', async () => {
  fetched = []
  configReply = { headerDeleteButton: true }
  const { plugin, state } = await mount()
  assert.deepEqual(plugin.inject, ['slots', 'sessions', 'configForms'], 'inject 是两半的并集（+ 配置卡片要的 configForms）')

  const surfaces = state.registered.map((entry) => entry.surface ?? entry.definition?.kind)
  // 2026-10-26 起左栏底部的 ⇄ 入口不再注册：会话归位只保留右栏页签（回归护栏）。
  assert.ok(!surfaces.includes('sidebar.footer.action'), `footer entry should be gone: ${surfaces.join(',')}`)
  assert.ok(surfaces.includes('sidebar.right.pane.tab'), `missing pane body: ${surfaces.join(',')}`)
  assert.ok(surfaces.includes('sidebar.right.pane.tab.title'), `missing pane title: ${surfaces.join(',')}`)
  // 设置页那一项是**清理面板页**（不是配置菜单），因此保留。
  assert.ok(surfaces.includes('settings.section'), `missing settings section: ${surfaces.join(',')}`)
  // 配置卡片在插件页的组合包页面槽里。
  assert.ok(surfaces.includes('plugins.bundle.config'), `missing bundle config: ${surfaces.join(',')}`)

  // 两条原生页签：kind/id 与合并前逐字一致（浏览器半边按 kind 打开页签）。
  const definitions = state.registered.filter((entry) => entry.surface === 'sidebarRightTabs').map((entry) => entry.definition)
  assert.deepEqual(definitions.map((definition) => definition.kind).sort(), ['dsh-session-admin:manager', 'dsh-session-move:panel'])
  assert.deepEqual(definitions.map((definition) => definition.title()).sort(), ['会话归位', '会话管理'])
  // 页签 body 用同一个 kind 作为 key。
  assert.deepEqual(paneTabKeys(state).sort(), ['dsh-session-admin:manager', 'dsh-session-move:panel'])
  assert.deepEqual(
    state.registered.filter((entry) => entry.options?.name === 'sidebar.right.pane.tab.title').map((entry) => entry.options.key).sort(),
    ['dsh-session-admin:manager', 'dsh-session-move:panel'],
  )
})

test('装了 better-sidebar 时两半都改走它的 registerTab', async () => {
  fetched = []
  configReply = { headerDeleteButton: true }
  const calls = []
  const betterSidebar = {
    registerTab(definition) {
      calls.push(definition)
      return () => {}
    },
  }
  const { state } = await mount({ betterSidebar })

  // 两半各注册一次（合并前是两个插件各一次）；id 互不相同，否则 betterSidebar 的注册表会撞。
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map((entry) => entry.id).sort(), [
    'dsh-session-admin:manager-via-better-sidebar',
    'dsh-session-move:panel-via-better-sidebar',
  ])
  for (const definition of calls) {
    assert.equal(definition.single, true)
    assert.equal(typeof definition.component, 'function')
    assert.equal(typeof definition.title(), 'string')
  }
  // better-sidebar 在场时两半都撤掉原生那条：原生页签注册过、又被 dispose，只剩 2 次注册记录。
  const nativeDefinitions = state.registered.filter((entry) => entry.surface === 'sidebarRightTabs')
  assert.equal(nativeDefinitions.length, 2, 'native tabs should be registered then disposed')
})

test('标题栏垃圾桶：Host 说不显示就不注册；说显示才注册（id 保持原样）', async () => {
  configReply = { headerDeleteButton: false }
  const off = await mount()
  assert.equal(
    off.state.registered.some((entry) => entry.surface === 'conversation.session.header.utilities'),
    false,
    'headerDeleteButton=false 时不该露出垃圾桶',
  )

  configReply = { headerDeleteButton: true }
  const on = await mount()
  const header = on.state.registered.find((entry) => entry.surface === 'conversation.session.header.utilities')
  assert.equal(header?.options.id, 'dsh-session-admin:delete-current')
  assert.equal(header?.options.registrant, 'dsh-session-ops')
  assert.equal(typeof header?.component, 'function')
})

test('数据面：两个半边各打各的前缀', async () => {
  fetched = []
  configReply = { headerDeleteButton: true }
  await mount()
  // 这一次挂载打出去的两个请求都在删除半边的前缀下：角标的 `count` 与垃圾桶开关的 `config`。
  assert.deepEqual(fetched.slice().sort(), ['/session-admin/api/config', '/session-admin/api/count'])
  assert.ok(
    fetched.every((url) => url.startsWith('/session-admin/api')),
    `搬迁半边不该在自己的挂载期打请求，更不该打到别的半边的前缀：${fetched.join(',')}`,
  )
})

test('合并后的配置卡片：只注册一张（插件页 plugins.bundle.config，key = 包名），7 个旋钮都在', async () => {
  fetched = []
  configReply = { headerDeleteButton: true }
  const { state } = await mount()

  // 配置的**唯一**注册处：插件页本组合包页面的配置槽，key 是包的 package name。
  // 原来那处 `plugins.row.config`（key `dsh-session-ops#session-toolbox`）已摘掉。
  const cards = state.registered.filter((entry) => entry.surface === 'plugins.bundle.config')
  assert.equal(cards.length, 1, '两半的卡片必须合并成一张，且只注册一处')
  assert.equal(cards[0].options.key, 'dsh-session-ops')
  assert.equal(
    state.registered.filter((entry) => entry.surface === 'plugins.row.config').length,
    0,
    '同一份表单不该在插件页出现两次：row.config 那处已摘',
  )

  // 这个槽不传共享表单，注册项的 `inject` 自己把它取出来喂给卡片。
  assert.deepEqual(state.configFormIds, ['session-toolbox'], '卡片读的是本行 entry 的共享表单')
  const injected = cards[0].options.inject()
  assert.deepEqual(injected.form.state, {
    status: 'ready', value: {}, user: {}, revision: 4, writable: true,
  })
  await injected.form.mutate([{ op: 'set', path: ['maxSessions'], value: 5 }], 4)
  assert.deepEqual(state.mutations, [
    { ops: [{ op: 'set', path: ['maxSessions'], value: 5 }], revision: 4 },
  ])

  // summary 分支是合并时留下的（这个槽只以 view:'page' 渲染，用不到它），仍在。
  const summary = cards[0].component({ view: 'summary' })
  const summaryText = flatten(summary).map((node) => (Array.isArray(node.children) ? node.children.join('') : '')).join(' ')
  assert.match(summaryText, /会话工具箱/)

  // 表单视图：注册项的 `inject` 给的同一份 `{ state, mutate }` 喂给卡片。
  const tree = flatten(cards[0].component(injected))
  const labels = tree.filter((node) => node.type === 'span' && node.props?.style?.fontWeight === 500).map((node) => node.children.join(''))
  assert.deepEqual(labels, [
    '标题栏删除图标',
    '允许删除正在运行的会话',
    '允许删除工作区会话',
    '单次最多删除',
    '拒绝搬迁正在跑的会话',
    '归位列表一次最多返回',
    '项目记忆跟随',
  ])
  // 控件形态：4 个布尔 + 2 个数字 + 1 个枚举（搬迁半边的 enum 控件并进来了）。
  const checkboxes = tree.filter((node) => node.type === 'input' && node.props?.type === 'checkbox')
  const numbers = tree.filter((node) => node.type === 'input' && node.props?.type === 'number')
  const selects = tree.filter((node) => node.type === 'select')
  assert.equal(checkboxes.length, 4)
  assert.equal(numbers.length, 2)
  assert.equal(selects.length, 1)
  // 枚举的三个取值都在（off / copy / move）。
  const options = tree.filter((node) => node.type === 'option').map((node) => node.props.value)
  assert.deepEqual(options, ['off', 'copy', 'move'])
})

// ─────────────────────────────────────────────────────────────────────────────
// 统一右键菜单（DSH 0.2.2 起）：target = 'session' 的两项贡献
//
// 只验证「注册了什么、resolve 给出什么」：菜单弹窗的渲染由 context-menu 包负责，
// 这里用假的 `contextMenus` 服务收注册项，再直接调 resolve。
// ─────────────────────────────────────────────────────────────────────────────

/** 右键捕获的会话（原生 ContextMenuTargetMap.session 的形状）。 */
const sessionTarget = { sessionId: 'session-abc12345', displayTitle: '示例会话' }

/** 一个空闲、可搬的会话行（`/session-move/api/list` 的形状）。 */
const moveListReply = (overrides = {}) => ({
  root: '/tmp/dsh',
  zstd: 'ok',
  counts: { stored: 1, resident: 0, workspaces: 0 },
  workspaces: [],
  sessions: [
    {
      id: sessionTarget.sessionId,
      cwd: '/home/user/code/demo',
      workspaceId: null,
      workspaceTitle: null,
      resident: false,
      running: null,
      movable: true,
      createdAt: 1,
      ...overrides,
    },
  ],
})

/** 单条预演的应答（`/session-admin/api/probe` 的形状）：菜单 resolve 用它，毫秒级。 */
const probeReply = (overrides = {}) => ({
  sessionId: sessionTarget.sessionId,
  removable: true,
  ...overrides,
})

/** 真删的应答（`/session-admin/api/delete` 的形状）。 */
const deleteReply = (overrides = {}) => ({
  dryRun: false,
  removed: 1,
  reclaimed: 0,
  pruned: [],
  results: [{ id: sessionTarget.sessionId, status: 'removed', bytes: 0 }],
  ...overrides,
})

/** 把两个贡献的 resolve 结果合起来：这就是菜单里会出现的动作。 */
async function resolveSessionMenu(menus) {
  const signal = new AbortController().signal
  const actions = []
  for (const contribution of menus) actions.push(...(await contribution.resolve(sessionTarget, signal)))
  return actions
}

test('右键菜单：两半各注册一个 target=session 的贡献，resolve 合起来两项（移动 / 删除）', async () => {
  apiReplies = { probe: probeReply(), list: moveListReply() }
  configReply = { headerDeleteButton: false }
  const { state } = await mount()

  // register 被调了两次，都挂在 session 目标上（同一 target 家族里 id 唯一）。
  assert.equal(state.menus.length, 2, '两半各注册一个会话菜单贡献')
  assert.deepEqual(state.menus.map((entry) => entry.target), ['session', 'session'])
  assert.deepEqual(state.menus.map((entry) => entry.id).sort(), [
    'session-toolbox.delete-session',
    'session-toolbox.move-session',
  ])

  const actions = await resolveSessionMenu(state.menus)
  assert.deepEqual(actions.map((action) => action.id).sort(), ['delete-session', 'move-session'], '菜单里是两项')
  // 可删可搬时两项都可用；删除那项是 danger + footer（与原生「归档」同区）。
  assert.ok(actions.every((action) => action.disabled !== true), '可删可搬时不该有 disabled')
  const remove = actions.find((action) => action.id === 'delete-session')
  assert.equal(remove.danger, true)
  assert.equal(remove.afterContent, true)
  // 图标走 contextMenu.icon 的 keyed slot，两个 key 都注册了。
  const iconKeys = state.registered
    .filter((entry) => entry.surface === 'contextMenu.icon')
    .map((entry) => entry.options.key)
    .sort()
  assert.deepEqual(iconKeys, ['session-toolbox.delete-session', 'session-toolbox.move-session'])
})

test('菜单打开时给出 disabled 理由：运行中的会话既不能搬也不能删', async () => {
  apiReplies = {
    probe: probeReply({ removable: false, reason: 'running-session' }),
    list: moveListReply({ running: 'running', movable: false }),
  }
  configReply = { headerDeleteButton: false }
  const { state } = await mount()

  const actions = await resolveSessionMenu(state.menus)
  assert.equal(actions.length, 2, '被禁用的项仍出现在菜单里（带理由），不是默默消失')
  for (const action of actions) {
    assert.equal(action.disabled, true, `${action.id} 应当禁用`)
    assert.equal(action.run, undefined, '禁用项不该带可执行回调')
  }
  const move = actions.find((action) => action.id === 'move-session')
  const remove = actions.find((action) => action.id === 'delete-session')
  assert.match(move.label, /运行中/)
  assert.match(remove.label, /运行中/)
})

test('删除动作的 run 重新预演：打开菜单时能删、点下去时已跑起来，就不再删', async () => {
  apiReplies = { probe: probeReply(), list: moveListReply() }
  configReply = { headerDeleteButton: false }
  const { state } = await mount()
  const remove = (await resolveSessionMenu(state.menus)).find((action) => action.id === 'delete-session')
  assert.equal(typeof remove.run, 'function')

  // 菜单开着的时候会话跑起来了：run 里的预演必须把它拦下来（不弹确认框、不发真删除）。
  apiReplies = { probe: probeReply({ removable: false, reason: 'running-session' }) }
  fetched = []
  await remove.run()
  assert.equal(state.notifications.length, 1)
  assert.equal(state.notifications[0].success, false)
  assert.match(state.notifications[0].text, /运行中/)
  assert.deepEqual(fetched, ['/session-admin/api/probe'], '只发了一次单条预演就停手')
})

test('移动动作的 run 重新读状态后打开既有搬迁面板（不重写搬迁逻辑）', async () => {
  apiReplies = { probe: probeReply(), list: moveListReply() }
  configReply = { headerDeleteButton: false }
  const { state } = await mount()
  const move = (await resolveSessionMenu(state.menus)).find((action) => action.id === 'move-session')
  assert.equal(move.disabled, undefined)
  assert.equal(state.openTabs.length, 0)

  fetched = []
  await move.run()
  assert.deepEqual(fetched, ['/session-move/api/list'], 'run 里重新读一次状态')
  assert.deepEqual(state.openTabs, ['dsh-session-move:panel'], '打开的是既有搬迁页签')
  assert.equal(state.notifications.length, 0)
})

test('移动动作的 run 也重校验：菜单打开后会话跑起来了就只提示、不打开面板', async () => {
  apiReplies = { probe: probeReply(), list: moveListReply() }
  configReply = { headerDeleteButton: false }
  const { state } = await mount()
  const move = (await resolveSessionMenu(state.menus)).find((action) => action.id === 'move-session')

  apiReplies = { list: moveListReply({ running: 'running', movable: false }) }
  await move.run()
  assert.equal(state.openTabs.length, 0, '运行中的会话不打开面板')
  assert.equal(state.notifications.length, 1)
  assert.match(state.notifications[0].text, /运行中/)
})


// ─────────────────────────────────────────────────────────────────────────────
// 删除确认卡片（0.2.6 修）：Electron 里 `window.prompt` 不受支持，确认必须自己画
//
// 旧实现是 `window.confirm` + `window.prompt` 两步确认。DSH Desktop 跑在 Electron 里，
// `window.prompt` 直接抛 `prompt() is not supported.`，于是删除永远停在确认那一步，
// 界面上只剩一句「删除失败：prompt() is not supported.」。下面用最小 DOM 桩把新卡片
// 跑一遍，并守住「不再调用宿主对话框」这条线。
// ─────────────────────────────────────────────────────────────────────────────

/** 最小 DOM 桩：只实现确认卡片用到的那几个原生能力（没有 jsdom 依赖）。 */
function fakeDocument() {
  function element(tag) {
    const el = {
      tag,
      style: {},
      attributes: {},
      children: [],
      parentNode: null,
      listeners: {},
      textContent: '',
      value: '',
      type: '',
      placeholder: '',
      autocomplete: '',
      disabled: false,
      setAttribute(name, value) {
        el.attributes[name] = value
      },
      appendChild(child) {
        el.children.push(child)
        child.parentNode = el
        return child
      },
      removeChild(child) {
        el.children = el.children.filter((item) => item !== child)
        child.parentNode = null
      },
      addEventListener(type, listener) {
        ;(el.listeners[type] ??= []).push(listener)
      },
      removeEventListener(type, listener) {
        el.listeners[type] = (el.listeners[type] ?? []).filter((item) => item !== listener)
      },
      focus() {},
      dispatch(type, event = {}) {
        for (const listener of [...(el.listeners[type] ?? [])]) {
          listener({ target: el, preventDefault() {}, ...event })
        }
      },
    }
    return el
  }
  const body = element('body')
  const doc = { body, createElement: element, listeners: {} }
  doc.addEventListener = (type, listener) => {
    ;(doc.listeners[type] ??= []).push(listener)
  }
  doc.removeEventListener = (type, listener) => {
    doc.listeners[type] = (doc.listeners[type] ?? []).filter((item) => item !== listener)
  }
  doc.dispatch = (type, event = {}) => {
    for (const listener of [...(doc.listeners[type] ?? [])]) listener({ preventDefault() {}, ...event })
  }
  return doc
}

/** 深度收集某个 tag 的所有后代（文档序）。 */
function collect(node, tag, out = []) {
  for (const child of node.children ?? []) {
    if (child.tag === tag) out.push(child)
    collect(child, tag, out)
  }
  return out
}

/** 删除流程的两段应答：单条预演「可删」，真删「removed」。 */
const deleteReplies = () => ({
  probe: probeReply(),
  delete: deleteReply(),
  list: moveListReply(),
})

test('老宿主没有 probe：菜单预演退回整表 dryRun，而不是整项消失', async () => {
  fetched = []
  requests = []
  apiReplies = {
    probe: () => {
      throw new Error('unknown method probe')
    },
    delete: {
      dryRun: true,
      removed: 1,
      reclaimed: 0,
      pruned: [],
      results: [{ id: sessionTarget.sessionId, status: 'would-remove', bytes: 0 }],
    },
    list: moveListReply(),
  }
  configReply = { headerDeleteButton: false }
  const { state } = await mount()

  const actions = await resolveSessionMenu(state.menus)
  const remove = actions.find((action) => action.id === 'delete-session')
  assert.ok(remove, '退路可用，删除项不该从菜单里消失')
  assert.equal(remove.disabled, undefined)
  assert.equal(remove.label, '删除会话…')
  assert.deepEqual(
    fetched.filter((url) => url.endsWith('/probe') || url.endsWith('/delete')).sort(),
    ['/session-admin/api/delete', '/session-admin/api/probe'],
    '先问 probe，失败后退回 delete dryRun',
  )
})

test('浏览器半边不再调用 window.prompt / window.confirm（Electron 不支持宿主对话框）', async () => {
  const fs = await import('node:fs')
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /window\.(prompt|confirm)\s*\(/, '确认不能再走宿主对话框，否则删除在桌面端必挂')
  assert.match(source, /alertdialog/, '确认卡片是页面里自己画的')
})

test('删除确认卡片：弹出来点一次「删除」就删掉，不用输入确认词', async () => {
  const previous = globalThis.document
  const doc = fakeDocument()
  globalThis.document = doc
  try {
    apiReplies = deleteReplies()
    configReply = { headerDeleteButton: false }
    const { state } = await mount()
    const remove = (await resolveSessionMenu(state.menus)).find((action) => action.id === 'delete-session')

    const running = remove.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(collect(doc.body, 'input').length, 0, '确认卡片不再要输入确认词')
    const accept = () => collect(doc.body, 'button').find((button) => button.textContent === '删除')
    const dismiss = () => collect(doc.body, 'button').find((button) => button.textContent === '取消')
    assert.ok(accept(), '确认卡片要有删除按钮')
    assert.ok(dismiss(), '确认卡片要有取消按钮')
    assert.equal(accept().disabled, false, '删除按钮直接可点，不用先打字')

    requests = []
    accept().dispatch('click')
    await running
    assert.equal(state.notifications.length, 1, `应当只发出一条通知：${JSON.stringify(state.notifications)}`)
    assert.equal(state.notifications[0].success, true)
    assert.equal(doc.body.children.length, 0, '卡片用完自己退出，不残留')
    assert.equal(requests.filter((entry) => entry.method === 'delete').length, 1, '真删只发一次')
  } finally {
    globalThis.document = previous
  }
})

test('删除确认卡片：点「取消」一个会话都不删', async () => {
  const previous = globalThis.document
  const doc = fakeDocument()
  globalThis.document = doc
  try {
    apiReplies = deleteReplies()
    configReply = { headerDeleteButton: false }
    const { state } = await mount()
    const remove = (await resolveSessionMenu(state.menus)).find((action) => action.id === 'delete-session')

    requests = []
    const running = remove.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const dismiss = collect(doc.body, 'button').find((button) => button.textContent === '取消')
    dismiss.dispatch('click')
    await running
    assert.equal(state.notifications.length, 0, '取消不弹提示')
    assert.equal(requests.filter((entry) => entry.method === 'delete').length, 0, '没发真删')
    assert.equal(doc.body.children.length, 0, '卡片关掉了')
  } finally {
    globalThis.document = previous
  }
})

test('删除确认卡片：Esc 取消后一个会话都不删', async () => {
  const previous = globalThis.document
  const doc = fakeDocument()
  globalThis.document = doc
  try {
    apiReplies = deleteReplies()
    configReply = { headerDeleteButton: false }
    const { state } = await mount()
    const remove = (await resolveSessionMenu(state.menus)).find((action) => action.id === 'delete-session')

    requests = []
    const running = remove.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    doc.dispatch('keydown', { key: 'Escape' })
    await running
    assert.equal(state.notifications.length, 0, '取消不弹提示')
    assert.equal(requests.filter((entry) => entry.method === 'delete').length, 0, '没发真删')
    assert.equal(doc.body.children.length, 0, '卡片关掉了')
  } finally {
    globalThis.document = previous
  }
})


// ─────────────────────────────────────────────────────────────────────────────
// 会话面板 section（DSH 0.2.2-rc.3+）：`conversation.session.panel.section`
//
// 面板渲染由内核的 ui-session-panel 负责，这里只验证本插件注册了什么、数据面
// 的取消/缓存行为，以及组件在这两种 presentation 下渲染出哪些事实。
// ─────────────────────────────────────────────────────────────────────────────

/** 把元素树里的文本节点摊平成一串。 */
function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node !== 'object') return ''
  return textOf(node.children)
}

/** 找到「会话日志」section 的注册项。 */
function sessionLogRegistration(state) {
  const entry = state.registered.find((item) => item.surface === 'conversation.session.panel.section')
  assert.ok(entry, `missing session panel section: ${state.registered.map((item) => item.surface).join(',')}`)
  return entry
}

test('会话面板 section：注册「会话日志」（name/id/order/label），加载中也有占位', async () => {
  fetched = []
  requests = []
  apiReplies = {}
  configReply = { headerDeleteButton: false }
  const { state } = await mount()

  const section = sessionLogRegistration(state)
  assert.equal(section.options.name, 'conversation.session.panel.section')
  assert.equal(section.options.id, 'dsh-session-ops:session')
  assert.equal(section.options.order, 350, '排在现网占位之后（environment 0 / … / background-jobs 300）')
  assert.equal(typeof section.options.label, 'function')
  assert.equal(section.options.label(), '会话日志')
  assert.equal(typeof section.component, 'function')

  // 数据面通过注册项的 inject 交给组件（测试也靠它验证取消）。
  const injected = section.options.inject()
  assert.equal(typeof injected.health.load, 'function')
  assert.equal(typeof injected.health.refresh, 'function')
  assert.equal(typeof injected.health.openDir, 'function', '按钮要能打开日志目录')

  // 加载中必须渲染占位：这个槽内容为空时连 section 标题都不画。
  const docked = textOf(section.component({ sessionId: 'session-x', presentation: 'docked', health: injected.health }))
  assert.match(docked, /读取中/)
  const overlay = textOf(section.component({ sessionId: 'session-x', presentation: 'overlay', health: injected.health }))
  assert.match(overlay, /读取中/)
})

test('会话日志数据面：切 sessionId 会 abort 旧请求，同一会话命中缓存，手动刷新绕缓存', async () => {
  fetched = []
  requests = []
  apiReplies = {}
  configReply = { headerDeleteButton: false }
  const { state } = await mount()
  const health = sessionLogRegistration(state).options.inject().health
  const healthCalls = () => requests.filter((entry) => entry.method === 'health')

  // a 的请求一直挂着（直到被 abort 才 reject）；b 的立即答。
  apiReplies.health = (init) =>
    new Promise((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })
  const first = health.load('session-a')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(healthCalls().length, 1, '先给 a 发一次请求')
  const signalA = healthCalls()[0].signal
  assert.equal(signalA.aborted, false)

  apiReplies.health = {
    id: 'session-b',
    found: true,
    path: '/tmp/b/session.v3.jsonl.zstd',
    sizeBytes: 2048,
    compression: 'zstd',
    formatStatus: 'current',
    workspaceId: null,
    resident: false,
    running: false,
  }
  const second = await health.load('session-b')
  assert.equal(second.state, 'ready')
  assert.equal(second.value.path, '/tmp/b/session.v3.jsonl.zstd')
  assert.equal(signalA.aborted, true, '切会话必须 abort 上一条在途请求')
  assert.equal(health.entryOf('session-a'), undefined, '被取消的请求不该留下错误态')
  await first

  // 缓存：同一会话再要一次不再打 Host。
  const before = healthCalls().length
  await health.load('session-b')
  assert.equal(healthCalls().length, before, '命中缓存不该再打 Host')

  // 手动刷新：绕过缓存。
  apiReplies.health = {
    id: 'session-b',
    found: true,
    path: '/tmp/b/session.v4.jsonl.zstd',
    sizeBytes: 4096,
    compression: 'zstd',
    formatStatus: 'current',
    workspaceId: null,
    resident: false,
    running: false,
  }
  const refreshed = await health.refresh('session-b')
  assert.equal(healthCalls().length, before + 1)
  assert.equal(refreshed.value.path, '/tmp/b/session.v4.jsonl.zstd')
  assert.equal(refreshed.value.sizeBytes, 4096)
})

test('会话日志 section 渲染：docked 显示大小/格式/压缩/路径/运行/驻留，overlay 降密度', async () => {
  fetched = []
  requests = []
  apiReplies = {
    health: {
      id: 'session-b',
      found: true,
      path: '/very/long/path/--proj--/session-b/session.v3.jsonl.zstd',
      sizeBytes: 12 * 1024 * 1024,
      compression: 'zstd',
      formatStatus: 'current',
      workspaceId: 'ws-1',
      resident: true,
      running: true,
    },
  }
  configReply = { headerDeleteButton: false }
  const { state } = await mount()
  const section = sessionLogRegistration(state)
  const health = section.options.inject().health
  const loaded = await health.load('session-b')
  assert.equal(loaded.state, 'ready')

  const docked = textOf(section.component({ sessionId: 'session-b', presentation: 'docked' }))
  assert.match(docked, /12\.0 MB/)
  assert.match(docked, /格式正常/)
  assert.match(docked, / zstd /, '压缩格式徽章在 docked 里出现')
  assert.match(docked, /运行中/)
  assert.match(docked, /驻留/)
  assert.ok(docked.includes('/very/long/path/'), 'docked 要显示日志路径')

  // overlay 只保留异常提示：正常格式/压缩不再占位，其余事实仍在。
  const overlay = textOf(section.component({ sessionId: 'session-b', presentation: 'overlay' }))
  assert.match(overlay, /12\.0 MB/)
  assert.doesNotMatch(overlay, /格式正常/)
  assert.doesNotMatch(overlay, / zstd /, 'overlay 不再单列压缩格式徽章（路径里的 .zstd 不算）')
  assert.match(overlay, /运行中/)
  assert.ok(overlay.includes('/very/long/path/'), 'overlay 也要显示路径（单行省略）')
})


test('会话日志 section：目录本身就是入口，点它只把 sessionId 交给 Host', async () => {
  fetched = []
  requests = []
  const dir = '/very/long/path/--proj--/session-b'
  apiReplies = {
    health: {
      id: 'session-b',
      found: true,
      path: `${dir}/session.v3.jsonl.zstd`,
      dir,
      sizeBytes: 1024,
      compression: 'zstd',
      formatStatus: 'current',
      workspaceId: 'ws-1',
      resident: true,
      running: false,
    },
  }
  configReply = { headerDeleteButton: false }
  const { state } = await mount()
  const section = sessionLogRegistration(state)
  const health = section.options.inject().health
  await health.load('session-b')

  const tree = section.component({ sessionId: 'session-b', presentation: 'docked' })
  const docked = textOf(tree)
  assert.ok(docked.includes(dir), '界面显示的是目录，不是整条文件路径')
  assert.doesNotMatch(docked, /session\.v3\.jsonl\.zstd/, '文件路径放进 title，不再占一行')
  assert.doesNotMatch(docked, /打开目录/, '不再单独画一颗「打开目录」按钮')
  assert.doesNotMatch(docked, /刷新/, '只读面板不再有「刷新」按钮')

  // 点目录：走 Host 的 openDir，载荷只有 sessionId（路径由 Host 推导）。
  const dirButton = flatten(tree).find((node) => node.type === 'button' && textOf(node.children) === dir)
  assert.ok(dirButton, '目录本身要可点')
  assert.match(String(dirButton.props.title), /打开此目录/, '悬停提示说明点它会发生什么')
  dirButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const opens = requests.filter((entry) => entry.method === 'openDir')
  assert.equal(opens.length, 1)
  assert.deepEqual(JSON.parse(opens[0].body), { sessionId: 'session-b' })
})
