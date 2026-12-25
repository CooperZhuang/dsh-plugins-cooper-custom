/**
 * Clean 4-tab Memories settings page (`记忆` / `规则与画像` / `待办` / `配置`).
 */

const SECTION_COPY = {
  zh: {
    lang: 'zh',
    label: '记忆',
    title: '记忆',
    store: 'SQLite 路径',
    global: '全局',
    project: '项目',
    unit: '条',
    search: '搜索事实…',
    allScopes: '全部范围',
    allKinds: '全部类型',
    kindLabels: { preference: '偏好', failure: '失败', procedure: '流程', knowledge: '经验', fact: '事实' },
    empty: '暂无记录。',
    loading: '加载中…',
    forget: '删除',
    confirm: '确认删除这条记忆？',
    add: '新增事实',
    addRule: '新增规则',
    cancel: '取消',
    save: '保存',
    titlePlaceholder: '标题',
    bodyPlaceholder: '内容（1-4 句话）',
    tagsPlaceholder: '标签（逗号分隔，可选）',
    drafts: '技能草稿',
    promote: '安装为技能',
    discard: '丢弃',
    promoted: '已安装',
    tunables: '配置项',
    tabMemories: '事实',
    tabRules: '规则与画像',
    tabCommitments: '待办',
    tabConfig: '配置',
    solidifiedBadge: '永久',
    unavailable: '未连接到远程接口，仅可编辑配置项。',
    uses: '命中',
    updated: '更新于',
    saved: '已保存。',
    removed: '已删除。',
    personaLock: '锁定画像（后台不自动改写）',
    personaPlaceholder: '个人画像：工作习惯、偏好与硬边界…',
    personaSave: '保存画像',
    personaSaved: '画像已保存。',
    needTitle: '标题和内容都要填。',
    done: '完成',
    drop: '放弃',
  },
  en: {
    lang: 'en',
    label: 'Memories',
    title: 'Memories',
    store: 'SQLite',
    global: 'Global',
    project: 'Project',
    unit: 'items',
    search: 'Search facts…',
    allScopes: 'All scopes',
    allKinds: 'All kinds',
    kindLabels: { preference: 'Preference', failure: 'Failure', procedure: 'Procedure', knowledge: 'Knowledge', fact: 'Fact' },
    empty: 'No matching entries.',
    loading: 'Loading…',
    forget: 'Delete',
    confirm: 'Delete this entry?',
    add: 'New fact',
    addRule: 'New rule',
    cancel: 'Cancel',
    save: 'Save',
    titlePlaceholder: 'Title',
    bodyPlaceholder: 'Body (1-4 sentences)',
    tagsPlaceholder: 'Tags, comma separated',
    drafts: 'Skill drafts',
    promote: 'Promote skill',
    discard: 'Discard',
    promoted: 'Promoted',
    tunables: 'Tunables',
    tabMemories: 'Facts',
    tabRules: 'Rules & Persona',
    tabCommitments: 'Commitments',
    tabConfig: 'Config',
    solidifiedBadge: 'Permanent',
    unavailable: 'Remote API unavailable; only configuration can be edited.',
    uses: 'uses',
    updated: 'updated',
    saved: 'Saved.',
    removed: 'Deleted.',
    personaLock: 'Lock profile against background edits',
    personaPlaceholder: 'Working conventions, preferences, hard boundaries…',
    personaSave: 'Save persona',
    personaSaved: 'Persona saved.',
    needTitle: 'Title and body are required.',
    done: 'Done',
    drop: 'Drop',
  },
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function whenText(ms) {
  return ms > 0 ? new Date(ms).toLocaleString() : '—'
}

function createMemoriesSection(React, Card) {
  const h = React.createElement

  function EntryRow(props) {
    const copy = props.copy
    const entry = props.entry
    const badge = (text, extra = false) => h('span', { key: text, className: `dshm-badge${extra === true ? ' dshm-badge-global' : ''}` }, text)
    return h('li', { className: 'dshm-entry' }, [
      h('div', { key: 'head', className: 'dshm-entry-head' }, [
        h('h4', { key: 'title', className: 'dshm-entry-title' }, entry.title),
        badge(copy.kindLabels[entry.kind] ?? entry.kind),
        badge(entry.scope === 'global' ? copy.global : copy.project, entry.scope === 'global'),
        entry.solidified === true ? badge(copy.solidifiedBadge, true) : null,
      ]),
      h('p', { key: 'body', className: 'dshm-body' }, entry.body),
      h('div', { key: 'meta', className: 'dshm-meta' }, [
        h('span', { key: 'updated' }, `${copy.updated} ${whenText(entry.updatedAt)}`),
        h('span', { key: 'uses' }, `${copy.uses} ${entry.uses}`),
        entry.tags.length > 0 ? h('span', { key: 'tags' }, entry.tags.join(' · ')) : null,
      ]),
      h('div', { key: 'actions', className: 'dshm-actions' }, [
        h('button', {
          key: 'forget', type: 'button', className: 'dshm-btn', disabled: props.busy,
          onClick: () => props.onForget(entry),
        }, copy.forget),
      ]),
    ])
  }

  return function MemoriesSection(props) {
    const copy = props.copy
    const api = props.api
    const [overview, setOverview] = React.useState(null)
    const [error, setError] = React.useState(null)
    const [notice, setNotice] = React.useState(null)
    const [entries, setEntries] = React.useState([])
    const [total, setTotal] = React.useState(0)
    const [loading, setLoading] = React.useState(true)
    const [busy, setBusy] = React.useState(false)
    const [query, setQuery] = React.useState('')
    const [settledQuery, setSettledQuery] = React.useState('')
    const [scope, setScope] = React.useState('all')
    const [kind, setKind] = React.useState('')
    const [project, setProject] = React.useState('')
    const [formOpen, setFormOpen] = React.useState(false)
    const [tab, setTab] = React.useState('memories')
    const [draft, setDraft] = React.useState({ scope: 'global', kind: 'fact', title: '', body: '', tags: '' })
    const [personaDraft, setPersonaDraft] = React.useState('')
    const [personaLocked, setPersonaLocked] = React.useState(false)
    const [rulesList, setRulesList] = React.useState([])
    const [ruleDraft, setRuleDraft] = React.useState({ title: '', body: '', enforcement: 'soft' })
    const [commitmentsList, setCommitmentsList] = React.useState([])

    React.useEffect(() => {
      const t = setTimeout(() => setSettledQuery(query), 200)
      return () => clearTimeout(t)
    }, [query])

    const loadOverview = React.useCallback(async () => {
      if (!api) return
      try {
        const next = await api.overview()
        setOverview(next)
        setProject((prev) => (prev === '' && Array.isArray(next?.projects) && next.projects.length > 0 ? next.projects[0].slug : prev))
      } catch (e) { setError(errorText(e)) }
    }, [api])

    const loadEntries = React.useCallback(async () => {
      if (!api) return
      setLoading(true)
      try {
        const res = await api.list({ project, scope: scope === 'all' ? '' : scope, query: settledQuery, kind, limit: 100 })
        setEntries(res?.entries ?? [])
        setTotal(res?.total ?? 0)
        setError(null)
      } catch (e) { setError(errorText(e)) } finally { setLoading(false) }
    }, [api, project, scope, kind, settledQuery])

    const loadRulesAndPersona = React.useCallback(async () => {
      if (!api) return
      try {
        const [p, r] = await Promise.all([api.persona(), typeof api.rules === 'function' ? api.rules() : Promise.resolve({ rules: [] })])
        setPersonaDraft(p?.text ?? '')
        setPersonaLocked(p?.locked === true)
        setRulesList(r?.rules ?? [])
      } catch (e) { setError(errorText(e)) }
    }, [api])

    const loadCommitments = React.useCallback(async () => {
      if (!api || typeof api.commitments !== 'function') return
      try {
        const res = await api.commitments()
        setCommitmentsList(res?.commitments ?? [])
      } catch (e) { setError(errorText(e)) }
    }, [api])

    React.useEffect(() => { void loadOverview() }, [loadOverview])
    React.useEffect(() => { void loadEntries() }, [loadEntries])
    React.useEffect(() => {
      if (tab === 'rules') void loadRulesAndPersona()
      if (tab === 'commitments') void loadCommitments()
    }, [tab, loadRulesAndPersona, loadCommitments])

    const projects = overview?.projects ?? []
    const staged = overview?.drafts ?? []
    const kindOptions = (overview?.kinds ?? ['preference', 'failure', 'procedure', 'knowledge', 'fact']).map((v) =>
      h('option', { key: v, value: v }, copy.kindLabels[v] ?? v))

    const onForget = async (entry) => {
      if (!api) return
      if (typeof window !== 'undefined' && !window.confirm(copy.confirm)) return
      setBusy(true)
      try {
        await api.forget({ project, scope: entry.scope, id: entry.id })
        setNotice(copy.removed)
        await Promise.all([loadOverview(), loadEntries()])
      } catch (e) { setError(errorText(e)) } finally { setBusy(false) }
    }

    const onSubmitFact = async (e) => {
      e.preventDefault()
      if (!api) return
      if (!draft.title.trim() || !draft.body.trim()) { setError(copy.needTitle); return }
      setBusy(true)
      try {
        await api.add({ ...draft, project })
        setDraft({ scope: draft.scope, kind: draft.kind, title: '', body: '', tags: '' })
        setFormOpen(false)
        setNotice(copy.saved)
        await Promise.all([loadOverview(), loadEntries()])
      } catch (e2) { setError(errorText(e2)) } finally { setBusy(false) }
    }

    const tabList = h('div', { key: 'tabs', className: 'dshm-tabs', role: 'tablist' }, [
      h('button', { key: 'memories', type: 'button', role: 'tab', className: `dshm-tab${tab === 'memories' ? ' dshm-tab-active' : ''}`, onClick: () => setTab('memories') }, copy.tabMemories),
      h('button', { key: 'rules', type: 'button', role: 'tab', className: `dshm-tab${tab === 'rules' ? ' dshm-tab-active' : ''}`, onClick: () => setTab('rules') }, copy.tabRules),
      h('button', { key: 'commitments', type: 'button', role: 'tab', className: `dshm-tab${tab === 'commitments' ? ' dshm-tab-active' : ''}`, onClick: () => setTab('commitments') }, copy.tabCommitments),
      h('button', { key: 'config', type: 'button', role: 'tab', className: `dshm-tab${tab === 'config' ? ' dshm-tab-active' : ''}`, onClick: () => setTab('config') }, copy.tabConfig),
    ])

    const memoriesPanel = h('div', { key: 'panel-memories', className: 'dshm-panel' }, [
      api === undefined ? h('p', { key: 'unavail', className: 'dshm-status dshm-error' }, copy.unavailable) : null,
      overview !== null ? h('p', { key: 'stats', className: 'dshm-note' }, `${copy.global} ${overview.globalCount ?? 0} ${copy.unit} · ${projects.length} ${copy.project}`) : null,
      h('div', { key: 'toolbar', className: 'dshm-toolbar' }, [
        h('input', { key: 'search', className: 'dshm-input dshm-grow', type: 'search', value: query, placeholder: copy.search, disabled: !api, onChange: (e) => setQuery(e.target.value) }),
        h('select', { key: 'scope', className: 'dshm-select', value: scope, disabled: !api, onChange: (e) => setScope(e.target.value) }, [
          h('option', { key: 'all', value: 'all' }, copy.allScopes),
          h('option', { key: 'global', value: 'global' }, copy.global),
          h('option', { key: 'project', value: 'project' }, copy.project),
        ]),
        h('select', { key: 'kind', className: 'dshm-select', value: kind, disabled: !api, onChange: (e) => setKind(e.target.value) }, [h('option', { key: 'any', value: '' }, copy.allKinds), ...kindOptions]),
        h('select', { key: 'proj', className: 'dshm-select', value: project, disabled: !api || projects.length === 0, onChange: (e) => setProject(e.target.value) },
          projects.map((r) => h('option', { key: r.slug, value: r.slug }, `${r.name} (${r.count})`))),
        h('button', { key: 'add', type: 'button', className: 'dshm-btn dshm-btn-primary', disabled: !api, onClick: () => setFormOpen((o) => !o) }, copy.add),
      ]),
      formOpen ? h('form', { key: 'form', className: 'dshm-form', onSubmit: onSubmitFact }, [
        h('div', { key: 'row', className: 'dshm-form-row' }, [
          h('select', { key: 'sc', className: 'dshm-select', value: draft.scope, onChange: (e) => setDraft((d) => ({ ...d, scope: e.target.value })) }, [
            h('option', { key: 'g', value: 'global' }, copy.global),
            h('option', { key: 'p', value: 'project' }, copy.project),
          ]),
          h('select', { key: 'k', className: 'dshm-select', value: draft.kind, onChange: (e) => setDraft((d) => ({ ...d, kind: e.target.value })) }, kindOptions),
        ]),
        h('input', { key: 't', className: 'dshm-input', style: { width: '100%' }, value: draft.title, placeholder: copy.titlePlaceholder, onChange: (e) => setDraft((d) => ({ ...d, title: e.target.value })) }),
        h('textarea', { key: 'b', className: 'dshm-area', value: draft.body, placeholder: copy.bodyPlaceholder, onChange: (e) => setDraft((d) => ({ ...d, body: e.target.value })) }),
        h('input', { key: 'tags', className: 'dshm-input', style: { width: '100%' }, value: draft.tags, placeholder: copy.tagsPlaceholder, onChange: (e) => setDraft((d) => ({ ...d, tags: e.target.value })) }),
        h('div', { key: 'acts', className: 'dshm-actions' }, [
          h('button', { key: 'save', type: 'submit', className: 'dshm-btn dshm-btn-primary', disabled: busy }, copy.save),
          h('button', { key: 'cancel', type: 'button', className: 'dshm-btn', onClick: () => setFormOpen(false) }, copy.cancel),
        ]),
      ]) : null,
      h('p', { key: 'cnt', className: 'dshm-note' }, `${entries.length} / ${total} ${copy.unit}`),
      loading && entries.length === 0
        ? h('p', { key: 'load', className: 'dshm-empty' }, copy.loading)
        : entries.length === 0
          ? h('p', { key: 'empty', className: 'dshm-empty' }, copy.empty)
          : h('ul', { key: 'list', className: 'dshm-list' }, entries.map((entry) => h(EntryRow, { key: `${entry.scope}:${entry.id}`, entry, copy, busy, onForget }))),
      staged.length > 0 ? h('section', { key: 'drafts', className: 'dshm-card' }, staged.map((d) =>
        h('div', { key: d.name, className: 'dshm-entry-head' }, [
          h('span', { key: 'n', className: 'dshm-entry-title' }, d.name),
          d.promoted === true ? h('span', { key: 'badge', className: 'dshm-badge dshm-badge-global' }, copy.promoted) : null,
          h('button', { key: 'p', type: 'button', className: 'dshm-btn dshm-btn-primary', disabled: d.promoted === true, onClick: () => api.promoteSkill({ name: d.name }).then(loadOverview).catch((e) => setError(errorText(e))) }, copy.promote),
          h('button', { key: 'x', type: 'button', className: 'dshm-btn', onClick: () => api.discardSkill({ name: d.name }).then(loadOverview).catch((e) => setError(errorText(e))) }, copy.discard),
        ]))) : null,
    ])

    const rulesPanel = h('div', { key: 'panel-rules', className: 'dshm-panel' }, [
      h('textarea', { key: 'ptext', className: 'dshm-area', rows: 8, value: personaDraft, placeholder: copy.personaPlaceholder, onChange: (e) => setPersonaDraft(e.target.value) }),
      h('div', { key: 'pacts', className: 'dshm-actions' }, [
        h('label', { key: 'lock', className: 'dshm-inline' }, [
          h('input', { key: 'cb', className: 'dshm-check', type: 'checkbox', checked: personaLocked, onChange: (e) => setPersonaLocked(e.target.checked) }),
          copy.personaLock,
        ]),
        h('button', {
          key: 'psave', type: 'button', className: 'dshm-btn dshm-btn-primary', disabled: !api,
          onClick: async () => {
            if (!api) return
            try { await api.savePersona({ text: personaDraft, locked: personaLocked }); setNotice(copy.personaSaved); setError(null) }
            catch (e) { setError(errorText(e)) }
          },
        }, copy.personaSave),
      ]),
      h('form', {
        key: 'rform', className: 'dshm-form',
        onSubmit: async (e) => {
          e.preventDefault()
          if (!api || !ruleDraft.title.trim() || !ruleDraft.body.trim()) return
          try {
            await api.saveRule(ruleDraft)
            setRuleDraft({ title: '', body: '', enforcement: ruleDraft.enforcement })
            await loadRulesAndPersona()
          } catch (e2) { setError(errorText(e2)) }
        },
      }, [
        h('div', { key: 'rr', className: 'dshm-form-row' }, [
          h('select', { key: 'enf', className: 'dshm-select', value: ruleDraft.enforcement, onChange: (e) => setRuleDraft((r) => ({ ...r, enforcement: e.target.value })) }, [
            h('option', { key: 'soft', value: 'soft' }, 'soft'),
            h('option', { key: 'hard', value: 'hard' }, 'hard'),
          ]),
          h('input', { key: 'rt', className: 'dshm-input dshm-grow', value: ruleDraft.title, placeholder: copy.titlePlaceholder, onChange: (e) => setRuleDraft((r) => ({ ...r, title: e.target.value })) }),
        ]),
        h('textarea', { key: 'rb', className: 'dshm-area', value: ruleDraft.body, placeholder: copy.bodyPlaceholder, onChange: (e) => setRuleDraft((r) => ({ ...r, body: e.target.value })) }),
        h('div', { key: 'ra', className: 'dshm-actions' }, [
          h('button', { key: 'rsave', type: 'submit', className: 'dshm-btn dshm-btn-primary' }, copy.addRule),
        ]),
      ]),
      h('ul', { key: 'rlist', className: 'dshm-list' }, rulesList.map((r) =>
        h('li', { key: r.id, className: 'dshm-entry' }, [
          h('div', { key: 'h', className: 'dshm-entry-head' }, [
            h('h4', { key: 't', className: 'dshm-entry-title' }, r.title),
            h('span', { key: 'e', className: `dshm-badge${r.enforcement === 'hard' ? ' dshm-badge-global' : ''}` }, r.enforcement),
          ]),
          h('p', { key: 'b', className: 'dshm-body' }, r.body),
          h('div', { key: 'a', className: 'dshm-actions' }, [
            h('button', { key: 'd', type: 'button', className: 'dshm-btn', onClick: () => api.removeRule({ id: r.id }).then(loadRulesAndPersona).catch((e) => setError(errorText(e))) }, copy.forget),
          ]),
        ]))),
    ])

    const commitmentsPanel = h('div', { key: 'panel-commitments', className: 'dshm-panel' }, [
      commitmentsList.length === 0
        ? h('p', { key: 'empty', className: 'dshm-empty' }, copy.empty)
        : h('ul', { key: 'clist', className: 'dshm-list' }, commitmentsList.map((c) =>
          h('li', { key: c.id, className: 'dshm-entry' }, [
            h('div', { key: 'h', className: 'dshm-entry-head' }, [
              h('span', { key: 't', className: 'dshm-entry-title' }, c.text),
              h('span', { key: 's', className: `dshm-badge${c.status === 'open' ? ' dshm-badge-global' : ''}` }, c.status),
            ]),
            h('div', { key: 'a', className: 'dshm-actions' }, [
              c.status !== 'done' ? h('button', { key: 'done', type: 'button', className: 'dshm-btn dshm-btn-primary', onClick: () => api.setCommitmentStatus({ id: c.id, status: 'done' }).then(loadCommitments).catch((e) => setError(errorText(e))) }, copy.done) : null,
              c.status !== 'dropped' ? h('button', { key: 'drop', type: 'button', className: 'dshm-btn', onClick: () => api.setCommitmentStatus({ id: c.id, status: 'dropped' }).then(loadCommitments).catch((e) => setError(errorText(e))) }, copy.drop) : null,
            ]),
          ]))),
    ])

    const configPanel = h('div', { key: 'panel-config', className: 'dshm-panel' }, [
      h(Card, { key: 'tunables', scope: props.scope, useSnapshot: props.useSnapshot, title: copy.tunables, intro: false, lang: copy.lang }),
    ])

    return h('div', { className: 'dshm-page' }, [
      h('div', { key: 'head', className: 'dshm-head' }, [h('h2', { key: 'title', className: 'dshm-title' }, copy.title)]),
      overview !== null ? h('p', { key: 'store', className: 'dshm-path' }, `${copy.store}: ${overview.storePath}`) : null,
      tabList,
      error !== null ? h('p', { key: 'err', className: 'dshm-status dshm-error' }, error) : null,
      notice !== null ? h('p', { key: 'ok', className: 'dshm-status dshm-ok' }, notice) : null,
      tab === 'config' ? configPanel : tab === 'rules' ? rulesPanel : tab === 'commitments' ? commitmentsPanel : memoriesPanel,
    ])
  }
}
