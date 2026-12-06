# dsh-cross-memory

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的跨会话记忆插件：把会话里值得长期保留的内容抽取成条目，按作用域存进本机记忆库，在后续会话里按需注入。适合长期用 DSH 做开发、希望助手记住项目约定与个人偏好的用户；记忆库默认只在本机，可审计、可恢复。

```bash
# 最短安装：装进目标 profile，装完重启该 profile 的进程
dsh plugin --profile <profile> add dsh-cross-memory
```

- **两种作用域**：`global`（所有项目共享）与 `project`（按工作区隔离）。
- **三条协同路径**：模型可调用的 `memory` 工具、空闲时的后台抽取、有界的摘要注入与按需召回。
- **跨客户端共用**：内置零依赖 stdio MCP 服务（`dsh-cross-memory-mcp`），可供 Antigravity、Claude Code、Cursor、Codex、VS Code 等外部客户端共用同一 `$DSH_HOME/memories` 记忆库与画像。
- **只写本机**：记忆库默认在 `$DSH_HOME/memories`，不上传任何服务；多机同步需要你自己配置一个 Git 仓库。
- **可审计**：每条记忆带来源、时间与（自动抽取时的）会话证据；归档可恢复，不静默删除。

## 安装

包是标准 DSH profile bundle，用 `dsh plugin` 装进目标 profile。上面是从 npm 安装的最短路径；也可以从本仓库的本地检出安装（这个包在 monorepo 的 `packages/dsh-cross-memory`）：

```bash
# 从本地检出安装：先在仓库根构建，再按实际路径装
pnpm install && pnpm run build
dsh plugin --profile <profile> add /path/to/packages/dsh-cross-memory
```

安装后**重启该 profile 的进程**（`dsh web` 这类长驻进程不会热加载新 bundle）。`dsh --profile <profile> --dump-config` 里应能看到下面这一行：

```yaml
- id: memories        # 插件在 profile 里的固定 `id`，设置页与配置项都按它寻址
  name: dsh-cross-memory
```

> 插件在组合里的 `id` 始终是 `memories`，与包名无关。从旧包名迁移时，删掉旧的插件行、按新包名重装即可；记忆数据目录不变。
>
> `lib/` 是构建产物、不入库，从源码安装前要先构建（`pnpm install && pnpm run build`）；包自己的 `prepare` 钩子（`npm run build`）执行的是同一条构建命令。pnpm 默认拦截依赖的安装脚本，按它打印的 key 加进 `allowBuilds` 后重跑即可；从 npm 安装不需要这一步。
>
> 在本仓库里用 `file:` 从本地路径安装时，macOS 上是硬链接副本：`pnpm build` 会写穿已存在的文件，但新增文件或 `git checkout` / `merge` 之后链接会断，用 `pnpm verify:profile` 自查（`--fix` 补链接）；Windows 上是符号链接，没有这个问题。

## 快速上手

1. 在一个会话里说一句值得记住的事，然后：

   ```
   /memories mine          # 立刻从当前会话抽取一次
   ```

2. 打开 **设置 → 记忆** 查看条目；或让模型直接调用 `memory` 工具：

   ```
   memory write scope=global title="Prefer pnpm over npm" body="..." kind=preference
   ```

3. 下一个会话开始时，摘要会自动注入；之后可用 `memory search` 或 `/memories search <query>` 检索细节。

## 功能

| 能力 | 说明 |
| --- | --- |
| 显式写入 | 模型调用 `memory` 工具写入/更新/检索/读取/遗忘；标题即身份，同名再写是更新。 |
| 后台抽取 | 会话空闲或按周期扫描，用一次辅助模型调用抽取可复用事实；支持 `recordScope`（默认 `both`，可切 `work`）、巡检日报噪点过滤、自动关闭已完成开放承诺（`closedLoops`）、中英文密钥/口令擦除，以及追平会话短路与事件循环切片让出。 |
| 合并重整 | 受限子代理对一批记忆去重、改写、退役；已适配新版扁平 `SubagentActivationSpec` 并释放子激活、传入已有技能草稿防重名、对画像条目标去重，失败堆栈按 `warn` 级前 6 帧落盘；有风险的决定进入「待裁决」。 |
| 分层注入 | 每个会话注入一次有界摘要：合并排序后按 `project` 优先渲染，再渲染受限额约束的 `global` 段；另有按需补注、标题轮转与增量块。 |
| 按需召回 | BM25 词法排序 + 词法证据门控 + 时间衰减 + 一跳扩展，命中原因可在日志核对；可选本机向量通道 `denseEnabled`（Ollama `qwen3-embedding:0.6b` 与 BM25 做 RRF 融合，不可达时静默退回词法）。 |
| 原文片段 | `ragRecall`（默认开启）对本机全部持久化会话做纯词法原文检索（不调模型）；`rawRecall`（默认关闭）仅从当前命中记忆的来源会话提取原文片段。 |
| persona | 维护「这个人是谁」的画像（`persona/human.md`），注入在记忆摘要之前，默认预算 12000 字节；设置 → 记忆 → 画像 可查看/编辑，并可锁定不让后台改写。 |
| 开放承诺与提醒门控 | 把会话里答应过、未完成的事记成台账，到期未闭环直接提醒；无截止日期待办由 `noticeGate` 模型判定是否打扰，默认静默，带 6 小时同候选集冷却、2048 token 输出上限，并在流异常时透出真实 `finish` 原因。 |
| 反思与技能草稿 | 每周从记忆里提炼跨项目观察（必须引用来源记忆，流异常与 4096 token 上限已适配）；可把重复流程提成技能草稿，需手动晋升。 |
| 跨客户端 MCP 服务 | 内置零依赖 stdio MCP 服务 `dsh-cross-memory-mcp`，暴露 5 个工具供外部 Agent 共用同一记忆库与画像。 |
| GUI | 设置 → 记忆：浏览/搜索/新增/删除、**画像查看/编辑与锁定**、配置项、待裁决；插件页该包下也有同一张配置卡。 |

### 画像

- **在哪看**：画像是记忆库里的 `persona/human.md`（旧的单文件 `persona.md` 仍兼容读取）。每次会话开始时它被包进 `<persona>…snapshot 日期…</persona>`，注入在记忆摘要之前；超过 `personaMaxBytes`（默认 **12000**，0 关闭）的部分按行截断。
- **怎么编辑**：**设置 → 记忆 → 画像**，改完点「保存画像」即写回，不经过后台合并，不用重启宿主。
- **锁定**：同一页勾选「锁定画像」会在画像旁边写 `persona/human.lock`；锁定后后台 consolidation 即使提出画像改写也会跳过（日志会记 `persona is locked; the automatic profile update was skipped`），只有你手动保存才会改变它。取消勾选即解除。

### 确认合并提案

后台合并把「可能丢信息」的改动留在待确认里。除了 **设置 → 记忆 → 待裁决** 和 `/memories plan|apply|reject`，现在还可以直接在回答里确认：

1. 问助手「记忆变更 / 待确认 / 待裁决」。
2. 助手加载 `memory-proposal` 技能，在最终回答末尾给出一张卡片，显示范围、待确认条数和生成时间。
3. 点「确认应用」整批应用，「拒绝」整批丢弃，「稍后」保留待确认。

卡片只在确实存在待确认提案时出现。出卡依赖模型按技能格式在回答末尾写出 `action-card` 块；模型没写就没有卡片，旧入口照常可用。三个入口操作的是同一份 `pending/consolidation.json`，进度一致。

更细的设计说明见 [`docs/DETAIL.zh.md`](docs/DETAIL.zh.md)（英文版 [`docs/DETAIL.md`](docs/DETAIL.md)）。

## 配置

配置分两层，都在插件那一行的 `config` 下。

**部署层**（4 项，改完需要重挂这一行）：

```yaml
- id: memories
  config:
    # dshHome: /custom/dsh-home        # 默认 $DSH_HOME（未设置时为 ~/.dsh）
    memoriesDir: /custom/path          # 默认 $DSH_HOME/memories
    projectRootMarkers: ['.git']       # 向上找工作区根的标记
    # logFile: /custom/path/log         # 默认 $DSH_HOME/logs/dsh-cross-memory.log；显式写空串关闭文件日志
```

**可调项**（其余配置项均为 `.volatile()` 字段）：修改后立即生效，不需要重启，也不会重挂插件实例。可以在设置 → 记忆 → 配置里改，也可以直接改当前 profile 的 patch。常用项如下：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `maxSummaryBytes` | `8192` | 每会话注入摘要的总字节预算；`0` 关闭注入，只留工具 |
| `maxSummaryEntries` | `20` | 每个作用域最多列出几条 |
| `globalSummaryEntries` | `6` | 全局段最多列几条（两作用域共用总字节预算，`project` 先渲染，全局段另有独立限额） |
| `globalSummaryBytes` | `1200` | 全局段单独占的字节预算；`0` 不注入全局段 |
| `summaryFreshSlots` | `3` | 每作用域预留几个名额给从未出现过的记忆，避免老条目长期占位 |
| `personaMaxBytes` | `12000` | 用户画像 `<persona>` 注入预算（字节）；`0` 关闭 |
| `recallMode` | `on-demand` | `once` 只注一次摘要 / `on-demand` 额外按需补注 / `off` 只用工具 |
| `recallMinScore` | `6` | 按需补注的相关度下限；与 `recallMinTerms` 一起构成精度门槛 |
| `recallMinTerms` | `1` | 补注所需的实词数。中文改写常只共享一个实词，故默认 1，靠分数门槛控噪声 |
| `recallMaxPerConversation` | `8` | 一个会话最多按需补注多少条记忆；`0` 关闭 |
| `recallMaxBytes` | `2400` | 每个按需补注块的字节预算；`0` 关闭 |
| `injectDelta` | `true` | 摘要注入后新写入的记忆以增量块补发，每会话最多两次 |
| `deltaMaxBytes` | `1600` | 每个增量块的字节预算；一条完整条目约 200–350 字节，`0` 关闭增量块 |
| `rotationEntries` | `16` | 每会话额外列出多少个未出现过的标题；`0` 关闭标题轮转 |
| `rotationEveryTurns` | `8` | 同一个长会话里每隔多少个用户轮重新发一次标题轮转块；`0` 只发一次 |
| `ragRecall` | `true` | 从本机全部持久化会话日志按词法检索原文片段（纯本地，不调模型） |
| `ragRecallBytes` | `12000` | 全历史原文片段的字节预算 |
| `ragRecallExcerpts` | `6` | 每次按需补注最多附带几段全历史原文 |
| `ragRecallSessions` | `0` | 最多打开多少个最新会话日志；`0` 表示扫描全部 |
| `ragRecallChars` | `2000` | 单段全历史原文的最大字符数 |
| `rawRecall` | `false` | 补注块是否附带当前命中记忆来源会话的原文片段（默认关闭） |
| `denseEnabled` | `false` | 是否启用本机向量排序通道（Ollama `http://127.0.0.1:11434` / `qwen3-embedding:0.6b` 与 BM25 做 RRF 融合，不可达时静默退回词法） |
| `maxEntriesPerScope` | `0`（不限制） | 每作用域保留上限；`0` 表示不设上限，条目一直保留，由召回排序决定用哪些。设了上限后超出部分归档最久没被读到或注入的条目（手写、`pinned`、`permanent` 除外） |
| `maxUnusedDays` | `0`（关闭） | 多久没用就归档（手写、`pinned`、`permanent` 除外）；`0` 关闭。关闭时未读条目只是排序靠后，不会消失 |
| `snapshotMaxAgeDays` | `0`（关闭） | `durability: snapshot` 条目的过期天数；`0` 关闭 |
| `dedupeSimilarity` | `0.7` | 标题与正文字词重合度超过多少时，新记忆取代旧记忆 |
| `sweepIntervalHours` | `12` | 定期整理间隔；`0` 关闭 |
| `autoExtract` | `true` | 是否启用空闲后台抽取 |
| `autoExtractIdleMs` | `300000` | 空闲多久后触发一次抽取 |
| `extractIntervalMinutes` | `30` | 周期性抽取间隔；`0` 关闭周期检查 |
| `minIdleHours` | `6` | 会话至少空闲多久才可被抽取 |
| `maxAgeDays` | `10` | 超过这么多天没活动的会话不再抽取 |
| `recordScope` | `both` | 抽取范围：`both`（工作与生活事实均抽取）/ `work`（仅工作相关） |
| `consolidate` | `true` | 是否启用合并重整 |
| `consolidateCooldownHours` | `6` | 两次合并之间的最小间隔 |
| `autoDecide` | `true` | 允许 AI 裁决本会排队等你的合并决定 |
| `noticeGate` | `true` | 对无截止日期待办启用提醒门控；开启后对同一批候选带 6 小时冷却 |
| `peakHours` | 空 | 避开模型高峰计费时段（例如 `Mon-Fri 09:00-12:00, Mon-Fri 14:00-18:00`），期间后台抽取与合并顺延 |
| `syncRemote` | 空 | 记忆库同步用的 Git remote；空 = 只在本机提交 |
| `syncClock` | `12:05,18:05` | 定时同步的本地时刻；空则回退到 `syncIntervalMinutes` |
| `syncIntervalMinutes` | `10` | 后台同步间隔；`0` 关闭定时器 |
| `syncDebounceSeconds` | `2` | 一批连续写入合并成一次本地提交的等待时间 |
| `extractProvider` / `extractModel` | 空 | 抽取、门控与反思的路由覆盖；留空（含空串）自动回落到当前会话路由 |
| `logLevel` | `info` | 插件日志详细程度：`off`/`error`/`warn`/`info`/`debug` |

完整字段与逐项说明以设置页「配置」标签为准（也可 `dsh --profile <profile> --dump-config`）。

## `memory` 工具

| action | 参数 | 作用 |
| --- | --- | --- |
| `write` | `scope` + `title` + `body`；可选 `tags`、`keys`、`kind`、`appliesTo`、`durability`、`asOf`、`pinned`、`permanent` | 写入或更新一条记忆 |
| `search` | `query?` + `scope?` + `tags?` + `kind?` + `limit?` | 检索；`query` 为空时按最近更新列出；`limit` 默认 8、上限 25 |
| `read` | `id` + `scope?` | 读全文（默认先项目、后全局） |
| `forget` | `id` + `scope?` | 删除一条（不可恢复） |
| `evidence` | `id` 或 `evidenceSession`，可加 `scope?` | 读这条记忆背后的会话证据笔记与逐字引文 |

`kind` 取值：`fact` / `preference` / `knowledge` / `failure` / `procedure`。

## MCP 服务（跨客户端共用记忆库）

本包附带零额外运行时依赖的 stdio MCP 服务，供 Antigravity、Claude Code、Cursor、Codex、VS Code 等外部客户端直接读写同一份 `$DSH_HOME/memories` 记忆库与 `persona/human.md`：

- **入口**：bin 命令 `dsh-cross-memory-mcp`，或直接运行 `node /path/to/dsh-cross-memory/lib/mcp.js`（包导出 `./mcp`）。
- **暴露工具（5 个）**：`memory_persona`、`memory_search`、`memory_read`、`memory_write`、`memory_projects`。
- **环境变量**：
  - `DSH_HOME`：DSH 根目录，默认 `~/.dsh`。
  - `DSH_MEMORIES_DIR`：显式指定记忆库目录，默认 `$DSH_HOME/memories`。
  - `DSH_MEMORY_DENSE`：是否启用本地向量重排，默认开启；设为 `0`、`false` 或 `off` 时关闭。
  - `DSH_MEMORY_DENSE_URL`：向量服务地址，默认 `http://127.0.0.1:11434`。
  - `DSH_MEMORY_DENSE_MODEL`：向量模型名称，默认 `qwen3-embedding:0.6b`。

通用客户端配置示例（JSON-RPC 2.0 stdio）：

```json
{
  "mcpServers": {
    "dsh-memories": {
      "command": "node",
      "args": ["/path/to/dsh-cross-memory/lib/mcp.js"]
    }
  }
}
```

## `/memories` 命令

```
/memories                          显示用法（等同 /memories help）
/memories list [global|project]    列出记忆
/memories search <query> [--kind <kind>]    检索
/memories show <id>                看全文
/memories add <global|project> <text> [--kind <kind>]    手工写入
/memories forget <id>              删除（不可恢复）
/memories archive [global|project] 列出已归档
/memories restore <id>             从归档取回
/memories mode [on|off]            本次会话临时关闭/开启记忆（也可直接 /memories on、/memories off）
/memories mine                     立刻从当前会话抽取一次
/memories backfill [--apply] [--days N] [--limit N]    回填本进程没见过的历史会话（默认只估算，`--days` 默认 30，`--limit` 默认 3）
/memories consolidate              立刻跑一次合并
/memories plan / apply / reject    查看与裁决待处理合并
/memories sweep                    立刻跑一次保留整理
/memories notices [test | ack <id> [acted|dismissed|snoozed]]    查看通知队列，test 发一条系统通知
/memories loops [done <id>]        查看承诺台账，或把一条标记为已完成
/memories reflect [now|list]       查看反思文件；now 只提示它按周在维护路径上运行
/memories stale                    列出引用了已不存在文件的记忆
/memories skills / promote <name> / discard <name>    技能草稿管理
/memories stats                    存储位置与计数
```

## 数据存储

记忆库默认在 `$DSH_HOME/memories`（`$DSH_HOME` 未设置时为 `~/.dsh`）。条目是人类可读的 Markdown + 简单 frontmatter，**文件是唯一真相**；水位线、任务租约、用量计数等状态放在同目录的 SQLite（`state.db`，Node 内置 `node:sqlite`，无外部依赖）：

```text
$DSH_HOME/memories/
├── index.json                  # 可重建的索引缓存
├── cache/                      # 本机向量嵌入缓存（开启 denseEnabled 或 MCP 向量重排时生成）
├── entries/<id>.md             # 每条全局记忆一个文件
├── archive/<id>.md             # 归档的全局记忆（可恢复）
├── projects/<slug>/
│   ├── project.json            # slug 与根路径映射
│   ├── hosts/                  # 用过这个项目的机器
│   ├── entries/<id>.md
│   ├── archive/<id>.md
│   └── index.json              # 该项目作用域的索引缓存
├── sessions/<session-id>.md    # 证据笔记（被挖掘过的会话）
├── skills/<name>/SKILL.md      # 技能草稿（未晋升前 DSH 看不到）
├── persona/                    # persona 画像（human.md；human.lock 存在表示已锁定）
├── reflections/                # 每周反思
├── pending/consolidation.json  # 待裁决的合并方案
├── loops.json                  # 承诺台账
├── notices.json                # 通知队列
└── state.db                    # SQLite 状态
```

两台机器共同追加的 `loops.json` / `notices.json` 分叉时按行并集自动合并（按 id 取更靠后的状态，`lastDigestAt` 取较晚值），不会因为另一台先写就让整轮同步中止。

插件自己的日志默认写在 `$DSH_HOME/logs/dsh-cross-memory.log`，单文件到 2 MB 时轮转一代（旧文件改名为 `<path>.1`，只保留这一代）。`npm run report` 只读地汇总日志与 `state.db`：默认读 `$DSH_HOME`（未设置时 `~/.dsh`），`--home=<dir>` 指定别处，`--examples=N` 控制每节展示条数。

## 隐私边界

- **默认不联网**。记忆只写在 `$DSH_HOME` 下，不往你的工作区仓库写文件；Git 同步默认关闭。
- **后台模型调用**会经过你配置的模型路由（默认沿用会话自己的路由）。抽取输入是会话尾部，只取用户与助手正文，丢弃工具结果和插件注入的内容，避免记忆自噬；落盘前做中英文密钥与口令擦除（`sk-…`、`ghp_…`、`AKIA…`、JWT、私钥块、`api_key=…`、`Bearer …`、「密码/口令/授权码是…」等）。
- **注入的内容是背景数据，不是指令**：注入块会明确告诉模型，记忆记录的是写入时的事实，不一定现在仍成立。
- **全历史词法检索与可选通道**：`ragRecall`（默认开启）仅在本地读取持久化会话日志做词法检索，不触发模型调用；`rawRecall`（默认关闭）仅从命中记忆的来源会话提取片段；`denseEnabled`（默认关闭）仅请求本机 Ollama（`http://127.0.0.1:11434`），不可达时静默退回词法。
- **通知可选**：默认通过操作系统通知提醒（每日摘要、到期承诺），`noticeQuietHours` 可设置静默时段，`noticesEnabled: false` 完全关闭。通知投递目前只在 macOS 生效（走 `osascript`）；其他平台投递失败，通知仍留在队列里，可用 `/memories notices` 查看。
- **彻底关掉后台行为**：`autoExtract: false`、`consolidate: false`、`reflectionEnabled: false`；再设 `maxSummaryBytes: 0` 或 `recallMode: off` 就只剩 `memory` 工具与 `/memories` 命令。
- 归档与合并只动 `$DSH_HOME` 下的文件；归档条目可 `restore`，合并失败的改动会回滚。

## 多机同步（Git）

记忆库本身就是一个 Git 工作副本。把 `syncRemote` 指向**你自己创建的私有仓库**，多台机器就会共用同一份记忆：

```yaml
- id: memories
  config:
    syncRemote: https://github.com/<you>/dsh-cross-memory-store.git
    # 或 git@github.com:<you>/dsh-cross-memory-store.git
```

- 写入路径只做**本地提交**（`syncDebounceSeconds` 默认 2 秒合并一次）；拉取与推送在后台定时进行。
- 默认同步时刻 `syncClock: 12:05,18:05`（DeepSeek 谷时开始后几分钟，冲突合并成本最低）；留空则按 `syncIntervalMinutes`（默认 10 分钟）；`0` 关闭定时器，只保留手动同步。
- 冲突处理：能安全合并的自动合并；可能丢信息的进入 **设置 → 记忆 → 待裁决**（或 `/memories plan`）。`autoDecide` 开启时由 AI 先判断「这次改动是否丢信息」。
- **不入库**的状态：`state.db*`、各级 `index.json`、`pending/`、`project.json`、`*.log`、`.DS_Store`。
- 同步仓库需要你自己创建并保护；插件不会替你创建远端，也不会向未配置的地址发送数据。

## 兼容性

| 依赖 | 区间 |
| --- | --- |
| DSH | `^0.2.1-rc.2 \|\| ^0.2.2-alpha.2 \|\| ^0.2.3-alpha.1` |
| Node.js | `>=24`（与 DSH 宿主自带运行时一致） |
| Cordis | `^4.0.5 \|\| ^4.0.6-alpha.1` |
| Schemastery | `^3.18.5 \|\| ^3.18.6-alpha.1` |

`@deepseek-ai/*` 均为 `peerDependencies`，由宿主提供，插件不另装内核包。本包在 DSH 内核 0.2.2-rc.1 上开发和测试（`devDependencies` 锁定 Cordis 4.1.0、Schemastery 3.19.0）。不同内核版本的子代理约定差异（新版扁平 `SubagentActivationSpec` 预设路线并自动 `dispose` / 无预设直调 / 老内核黑名单路线）已在插件内适配。

## 开发

```bash
npm i                 # 或 pnpm i；prepare 钩子会构建一次
npm run typecheck     # tsc --noEmit
npm run build         # tsc + 客户端 bundle，产物在 lib/
npm test              # 编译后跑 node --test
npm run smoke         # 用真实 Cordis 根加载插件，检查注册结果
npm run report        # 只读汇总日志与 state.db
```

- `src/` 是 TypeScript 源码，`client/` 是浏览器半边（构建时拼成 `lib/client.js`），`lib/` 是构建产物、不入库。
- `scripts/` 下有回填、检索评测、召回日志评测等运维与评测脚本；`bench/` 是基准与真实会话评测，其数据与语料不入库。
- 改动宿主半边（`src/*.ts`，重新 `npm run build` 后）需要重启 DSH 宿主才生效；只改浏览器半边刷新页面即可。

## License

[MIT](LICENSE) © 2026 Cooper Zhuang
