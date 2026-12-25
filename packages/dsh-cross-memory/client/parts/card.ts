/**
 * Slim v1.0 tunables card embedded on the Memories page & Plugins page.
 * Kept concise (~18 essential knobs) in sync with `src/config.ts`.
 */

const NS = 'memories'

const CARD_COPY = {
  zh: {
    reset: '恢复默认',
    saved: '已保存。',
    unavailable: '未暴露可编辑的 memories 配置表单。',
    note: '改动写进 profile 配置并立即生效，无需重启。',
  },
  en: {
    reset: 'Reset',
    saved: 'Saved.',
    unavailable: 'Memories configuration form is unavailable.',
    note: 'Changes apply immediately without restart.',
  },
}

const FIELDS = [
  {
    field: 'rulesMaxBytes', kind: 'number', min: 0, step: 256,
    label: { zh: '规则推送上限（字节）', en: 'Rules push budget' },
    hint: { zh: '会话开头 <rules> 与画像注入字节上限，默认 8192；0 关闭。', en: 'Byte cap for session-start <rules> block.' },
  },
  {
    field: 'personaMaxBytes', kind: 'number', min: 0, step: 500,
    label: { zh: '画像预算（字节）', en: 'Persona budget' },
    hint: { zh: '个人画像文本占用的最大字节数，默认 12000。', en: 'Byte cap for persona profile inside <rules>.' },
  },
  {
    field: 'commitmentsMaxBytes', kind: 'number', min: 0, step: 200,
    label: { zh: '待办推送上限（字节）', en: 'Commitments push budget' },
    hint: { zh: '未闭环待办 <open-commitments> 推送上限，默认 1600。', en: 'Byte cap for <open-commitments>.' },
  },
  {
    field: 'recallMode', kind: 'select',
    options: [
      { value: 'on-demand', label: { zh: '按需补注', en: 'On demand' } },
      { value: 'once', label: { zh: '仅开场规则', en: 'Once' } },
      { value: 'off', label: { zh: '关闭注入', en: 'Off' } },
    ],
    label: { zh: '注入策略', en: 'Injection mode' },
    hint: { zh: 'on-demand 在高置信命中时按需补注；once 仅开场推规则；off 全靠工具。', en: 'How memory enters context.' },
  },
  {
    field: 'recallMinScore', kind: 'number', min: 0, step: 1,
    label: { zh: '补注相关性下限', en: 'Recall BM25 floor' },
    hint: { zh: '按需补注需达到的 BM25 相关性下限（默认 4）。', en: 'Minimum BM25 score for auto-recall.' },
  },
  {
    field: 'recallMinTerms', kind: 'number', min: 1, step: 1,
    label: { zh: '补注命中词数下限', en: 'Min matched terms' },
    hint: { zh: '标题/别名/标签需命中的不同词数（默认 1）。', en: 'Distinct strong terms required.' },
  },
  {
    field: 'recallMaxBytes', kind: 'number', min: 0, step: 200,
    label: { zh: '单次补注字节上限', en: 'Recall byte budget' },
    hint: { zh: '单轮 <recall> 事实块字节上限（默认 2400）。', en: 'Byte budget per auto-recall.' },
  },
  {
    field: 'ragRecall', kind: 'boolean',
    label: { zh: '检索 L3 历史对话', en: 'Include L3 episodes' },
    hint: { zh: '按需补注同时检索历史原始对话回合（默认开启）。', en: 'Search L3 turn logs during auto-recall.' },
  },
  {
    field: 'denseEnabled', kind: 'boolean',
    label: { zh: '本地向量语义通道', en: 'Dense vector channel' },
    hint: { zh: '开启本地 Ollama qwen3-embedding:0.6b 与 FTS5+实体做 RRF 融合。', en: 'Enable local Float32 cosine RRF.' },
  },
  {
    field: 'autoExtract', kind: 'boolean',
    label: { zh: '空闲自动抽取', en: 'Idle extraction' },
    hint: { zh: '会话空闲后增量抽取实体事实/规则/待办。', en: 'Extract L1/L2/L4 records when idle.' },
  },
  {
    field: 'extractIntervalMinutes', kind: 'number', min: 0, step: 5,
    label: { zh: '定期抽取间隔（分钟）', en: 'Periodic extract (min)' },
    hint: { zh: '周期性空闲与积压扫描间隔（分钟），0 关闭。', en: 'Periodic idle & backlog extraction scan interval (min).' },
  },
  {
    field: 'recordScope', kind: 'select',
    options: [
      { value: 'both', label: { zh: '工作 + 生活', en: 'Work + personal' } },
      { value: 'work', label: { zh: '仅工作', en: 'Work only' } },
    ],
    label: { zh: '抽取范围', en: 'Extraction scope' },
    hint: { zh: '控制后台抽取保留的事实范围。', en: 'What background extraction keeps.' },
  },
  {
    field: 'peakHours', kind: 'text',
    label: { zh: '避峰时段', en: 'Peak hours' },
    hint: { zh: '例如 Mon-Fri 09:00-12:00, Mon-Fri 14:00-18:00。', en: 'Windows avoided by background LLM passes.' },
  },
  {
    field: 'noticesEnabled', kind: 'boolean',
    label: { zh: 'Bark 到期推送', en: 'Bark due notices' },
    hint: { zh: '到期待办通过 Bark 推送到手机。', en: 'Notify due commitments via Bark.' },
  },
  {
    field: 'noticeQuietHours', kind: 'text',
    label: { zh: '免打扰时段', en: 'Quiet hours' },
    hint: { zh: '如 22:00-08:00。', en: 'Suppress Bark notifications during window.' },
  },
  {
    field: 'syncRemote', kind: 'text',
    label: { zh: 'Git 同步远端', en: 'Git remote (ops/)' },
    hint: { zh: '多机同步仓库地址，仅同步无冲突 append-only ops/。', en: 'Shared remote for conflict-free ops/.' },
  },
  {
    field: 'syncClock', kind: 'text',
    label: { zh: '定时同步时刻', en: 'Sync clock' },
    hint: { zh: '本地时间 HH:MM 逗号分隔（默认 12:05,18:05）。', en: 'Comma-separated HH:MM.' },
  },
  {
    field: 'enableTool', kind: 'boolean',
    label: { zh: 'memory 工具', en: 'Memory tool' },
    hint: { zh: '注册面向模型的 memory 工具。', en: 'Register model memory tool.' },
  },
  {
    field: 'enableCommand', kind: 'boolean',
    label: { zh: '/memories 命令', en: 'Slash command' },
    hint: { zh: '注册 /memories 斜杠命令。', en: 'Register /memories command.' },
  },
  {
    field: 'logLevel', kind: 'select',
    options: [
      { value: 'off', label: { zh: '关闭', en: 'Off' } },
      { value: 'error', label: { zh: '错误', en: 'Error' } },
      { value: 'warn', label: { zh: '警告', en: 'Warn' } },
      { value: 'info', label: { zh: '摘要（默认）', en: 'Info' } },
      { value: 'debug', label: { zh: '详细', en: 'Debug' } },
    ],
    label: { zh: '日志级别', en: 'Log level' },
    hint: { zh: '日志文件输出详略度。', en: 'Log verbosity.' },
  },
]

function isOverridden(snapshot, field) {
  const user = snapshot.user
  return typeof user === 'object' && user !== null && Object.prototype.hasOwnProperty.call(user, field)
}

function fieldText(field, lang) {
  return {
    label: field.label[lang] ?? field.label.zh,
    hint: field.hint[lang] ?? field.hint.zh,
  }
}

function renderRow(React, field, snapshot, draft, onEdit, lang, copy) {
  const text = fieldText(field, lang)
  const current = draft !== undefined ? draft : snapshot.value === undefined ? undefined : snapshot.value[field.field]
  const disabled = snapshot.writable !== true || snapshot.status !== 'ready'
  const controls = []
  if (field.kind === 'boolean') {
    controls.push(React.createElement('input', {
      key: 'input', className: 'dshm-check', type: 'checkbox', checked: current === true, disabled,
      onChange: (event) => onEdit(field.field, event.target.checked),
    }))
  } else if (field.kind === 'select') {
    controls.push(React.createElement('select', {
      key: 'input', className: 'dshm-input', value: current === undefined || current === null ? '' : String(current), disabled,
      onChange: (event) => onEdit(field.field, event.target.value),
    }, (field.options ?? []).map((option) => React.createElement('option', {
      key: option.value, value: option.value,
    }, option.label[lang] ?? option.label.zh))))
  } else {
    controls.push(React.createElement('input', {
      key: 'input', className: 'dshm-input', type: field.kind === 'number' ? 'number' : 'text',
      value: current === undefined || current === null ? '' : String(current),
      min: field.min, step: field.step, disabled,
      onChange: (event) => {
        const raw = event.target.value
        if (field.kind === 'number') {
          if (raw.trim() === '') {
            onEdit(field.field, undefined)
            return
          }
          const num = Number(raw)
          if (Number.isFinite(num)) onEdit(field.field, num)
          return
        }
        onEdit(field.field, raw)
      },
    }))
  }
  if (!disabled && isOverridden(snapshot, field.field)) {
    controls.push(React.createElement('button', {
      key: 'reset', className: 'dshm-reset', type: 'button', title: copy.reset,
      onClick: () => onEdit(field.field, undefined),
    }, copy.reset))
  }
  return React.createElement('div', { key: field.field, className: 'dshm-row' }, [
    React.createElement('div', { key: 'label', className: 'dshm-label' }, [
      React.createElement('span', { key: 'name' }, text.label),
      React.createElement('span', { key: 'hint', className: 'dshm-hint' }, text.hint),
    ]),
    React.createElement('div', { key: 'control', className: 'dshm-control' }, controls),
  ])
}

function createMemoriesCard(React) {
  return function MemoriesCard(props) {
    const scope = props.scope
    const snapshot = props.useSnapshot((value) => value)
    const lang = props.lang ?? 'zh'
    const copy = props.copy ?? CARD_COPY[lang]
    const [error, setError] = React.useState(null)
    const [saved, setSaved] = React.useState(false)
    const [pending, setPending] = React.useState({})

    const settle = (field) => {
      setPending((previous) => {
        const next = { ...previous }
        delete next[field]
        return next
      })
    }

    const onEdit = (field, value) => {
      setError(null)
      setSaved(false)
      setPending((previous) => ({ ...previous, [field]: value }))
      const operation = value === undefined ? scope.unset(field) : scope.set(field, value)
      Promise.resolve(operation).then(
        () => { settle(field); setSaved(true) },
        (failure) => { settle(field); setError(failure instanceof Error ? failure.message : String(failure)) },
      )
    }

    const statusLine = error !== null
      ? React.createElement('p', { key: 'status', className: 'dshm-status dshm-error' }, error)
      : saved
        ? React.createElement('p', { key: 'status', className: 'dshm-status dshm-ok' }, copy.saved)
        : null

    const children = [
      React.createElement('div', { key: 'head', className: 'dshm-head' }, [
        React.createElement('h3', { key: 'title', className: 'dshm-title' }, props.title ?? NS),
        React.createElement('span', { key: 'ns', className: 'dshm-ns' }, NS),
      ]),
    ]
    if (snapshot.status === 'unavailable') {
      children.push(React.createElement('p', { key: 'unavailable', className: 'dshm-status dshm-error' }, copy.unavailable))
    }
    for (const field of FIELDS) children.push(renderRow(React, field, snapshot, pending[field.field], onEdit, lang, copy))
    if (statusLine !== null) children.push(statusLine)
    children.push(React.createElement('p', { key: 'note', className: 'dshm-note' }, copy.note))
    return React.createElement('section', { className: 'dshm-card' }, children)
  }
}
