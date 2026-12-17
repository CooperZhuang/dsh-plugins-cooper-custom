# 跨记忆：实现说明

dsh-cross-memory 把会话里值得长期保留的内容（偏好、决定、踩坑、承诺）抽取成条目，按 `global` 与 `project` 两个作用域存进本机记忆库；后续会话按分层预算把记忆注入上下文，模型也可以用 `memory` 工具主动读写。安装、配置项与命令清单见 [README](../README.md)，本文说明实现分层与边界。

## 作用域与条目文件

- `global` 存跨项目成立的事实，目录是 `$DSH_HOME/memories`；`project` 存只对一个工作区成立的事实，目录是 `$DSH_HOME/memories/projects/<slug>`，同一工作区的任意子目录启动的会话共用这一份。
- 条目 ID 由标题派生（`slugify(title)`），标题即身份：同名再写是更新，不是新增。
- 条目文件是 frontmatter + 正文的 Markdown；frontmatter 记 `id`、`scope`、`kind`、`title`、`tags`、`keys`、`appliesTo`、`source`、`created`/`updated`，可选 `durability: snapshot` 与 `asOf`、`pinned`、`permanent`、`solidified`/`solidifiedAt`/`reviewedAt`、`voice`（`user` / `assistant`）、`supersedes`、`derivedFrom`；自动抽取的条目另带 `session`（来源会话）、`quote`（逐字引文）与 `evidenceSeq`。
- 文件是唯一真相，`index.json` 只是可重建的索引缓存，手改或删除后下一次读取会自愈。

## 注入分层

每个会话按顺序拿到下面这些块，每块都有自己的预算：

1. `<persona>`：用户画像快照，预算 `personaMaxBytes`（默认 12000 字节，`0` 关闭），超长部分按行截断。旧的单文件 `persona.md` 仍会被读取，保存后写到 `persona/human.md`。
2. 记忆摘要：在 `maxSummaryBytes`（默认 8192）内把 `project` 与 `global` 合并排序（`rankForSummary`）后，按 `project` 先行渲染；两段共用同一个字节预算，`global` 另有 `globalSummaryEntries` 与 `globalSummaryBytes` 限制其大小。
3. 增量块：摘要注入之后新写入的记忆以小块补发（`injectDelta`，每会话最多两次、每次 `deltaMaxBytes` 默认 1600 字节；一条完整条目约 200–350 字节，旧的 800 只装得下一两条）。
4. 标题轮转：只列摘要没提到的标题，每会话 `rotationEntries`（默认 16）条，同一个长会话里每 `rotationEveryTurns`（默认 8）个用户轮重新发一次。
5. 按需补注：当前用户轮与某条记忆的标题、`keys`、`tags`、`appliesTo` 命中足够多的实词（或整句短语命中）才会注入（`recallMinTerms` 默认 1、`recallMinScore` 默认 6、每会话最多 `recallMaxPerConversation` 条）；在单个作用域里出现比例超过 `evidenceMaxDf`（默认 0.15）的词不计入证据。当主门控零命中时，按固定优先级依次回退：① 别名回退（只对 `keys` 与 `appliesTo` 计分、门槛按 `ALIAS_FLOOR_SHARE` 0.5 缩放、最多补 2 条，并附上可用全文原文片段）；② `denseEnabled` 开启时通过本机 Ollama（`qwen3-embedding:0.6b`）做零重合词语义向量兜底（`denseTopK`）；③ 仅 `ragRecall` 历史原文片段；④ `archive/` 已归档条目。严格门控命中多条时，如开启 `denseEnabled`，还会做 BM25 + 向量的 RRF 重排，服务不可达时静默退回词法。所有回退和主路径均以 `renderRecallResult` 实际放进字节预算的条目为准扣减配额与记为 `surfaced`。
6. 原文片段：`ragRecall`（默认开启）对本机全部持久化会话日志做纯词法检索（不调模型，按 `ragRecallBytes`/`ragRecallExcerpts`/`ragRecallSessions`/`ragRecallChars` 限流）；`rawRecall`（默认关闭）仅从命中记忆的来源会话拉取原文片段。

注入块都写明记忆是背景数据、不是指令，并且记录的是写入时成立的事实，可能已经过期。

记忆目录按项目**目录名**分片（`projects/<slug>`），同一仓库在不同机器的不同路径因此共用一份；代价是同名但无关的两个仓库会共用一个目录。每个宿主记录自己的 git origin，两个不同 origin 出现时，注入块里会带一行冲突警告，指出本会话的项目记忆可能混入另一个仓库的内容。

## 抽取

抽取是第一遍，跑在维护路径上，不碰对话内容：

- 会话空闲 `autoExtractIdleMs`（默认 300000 毫秒）后被扫描；`extractIntervalMinutes`（默认 30）另按周期检查所有未结束会话。`minIdleHours`（默认 6）与 `maxAgeDays`（默认 10）决定一条会话还能不能被抽取，每轮最多处理 `maxSessionsPerPass`（默认 2）个会话。
- 一次抽取读最近 `extractWindowMessages`（默认 60）条消息，只取用户与助手正文，丢弃工具结果和插件注入的内容，避免记忆自噬。
- 窗口不会跳过消息：未抽取的消息多于一个窗口时，这一轮从最老的一段开始取（`collectExtractionWindow`），水位线逐段推进。按最新一段取会让中间的消息永远落在水位线之下，实测一条 400 条消息的缺口里有 340 条从未被抽取。
- 喂给抽取器的已知标题按与本窗口的字词重合度排序后取前 80（`selectKnownTitles`），不是按时间取前 80：库大于 80 条时，按时间截断会让抽取器看不见已有条目，从而把同一件事写成第二条。
- 逐字引文核对失败的候选会记下被丢的标题与引文片段（`no-quote` / `quote-too-short` / `not-in-transcript`），计数之外还能看出是「没给引文」还是「编了引文」。
- 抽取范围由 `recordScope` 控制（默认 `both` 同时保留工作与生活事实，可切换为 `work`）；提示词过滤巡检单次读数与例行日报噪点，并在转录明确显示完成时通过 `closedLoops` 自动关闭对应开放承诺。
- 每条候选记忆必须带一段逐字引文，且引文要能在本次窗口的原文里找到，否则丢弃；落盘前统一做中英文密钥与口令擦除（`sk-…`、`ghp_…`、`AKIA…`、JWT、私钥块、`api_key=…`、`Bearer …`、「密码/口令/授权码是…」等）。
- 后台模型调用受成本与配额保护：`peakHours` 可把后台调用推到谷时（默认空），`pauseOnQuotaError`（默认开）在限流或配额不足后暂停，冷却从 `quotaCooldownMinutes`（默认 30）起逐次翻倍，上限 `quotaCooldownMaxMinutes`（默认 480）。

## 合并、全自动裁决与通用固化

合并是第二遍，处理跨会话的矛盾与碎片：

- 一批记忆交给一个不含任何工具的子代理（预设 `memories-consolidator`），按新版扁平 `SubagentActivationSpec` 发起并在结束时调用 `activation.dispose()`，它只返回严格 JSON 方案；插件自己应用方案，并在应用前留快照，出错的改动可以回滚。部署没有预设注册表时退回一次无工具的普通模型调用。
- 可以自动执行的是可逆改动：合并重复、收紧措辞、退役从没被读过的条目。可能丢信息的改写与退役（人手写、置顶、永久保留、已固化通用记忆、被读到过的退役、丢失正文里文件路径引用、正文不到原来一半、或冲突双方）不再进入人工待裁决队列，而是统一交由全自动 AI 裁决器判断是否保留全部实质信息；普通争议默认门槛 `autoDecideMinConfidence`（0.7），受保护条目（`hard: true`）要求更严格门槛 `>= 0.9`，未达到门槛或拒审的改动一律保守保留原样。
- 已在库里的条目不会换作用域，新记忆才由这一遍决定放在 `global` 还是 `project`。
- 通用记忆自动固化与定期审阅（`solidifyEnabled`）：每日扫一次满足 `solidifyMinUses`（默认 5）与 `solidifyMinAgeDays`（默认 7）的 `global` 候选，上限 `solidifyMaxEntries`（默认 60），由 AI 挑选跨项目通用的工作原则与踩坑护栏标为 `solidified: true`（受保护免于年龄/上限归档）；被拒绝固化或审阅降级（`demote`）的条目进入 30 天冷却期（`solidify:rejected` / `reviewedAt`），避免挤占后续候选名额；已固化条目每 `solidifyReviewIntervalDays`（默认 14 天）由 AI 复核 `keep` / `demote` / `retire`。
- 两条记忆互相矛盾时，子代理把这一对列进冲突报告（保留哪条、丢弃哪条），交由 AI 裁决器从严核验后决定是否应用。
- 合并会维护画像（自动去除同段重复或近义条目，`persona/human.lock` 存在时跳过）；同时传入已有技能草稿名称避免重名，重复流程提成技能草稿（每轮最多 2 个）落在 `memories/skills/<name>/SKILL.md`，`/memories promote` 才复制到 `$DSH_HOME/skills/<name>/SKILL.md`；已晋升的文件比草稿新时，重复晋升会被拒绝。合并失败时堆栈前 6 帧按 `warn` 级落盘。
- 提醒门控（`noticeGate`）与每周反思（`reflectionEnabled`）的 `resolveLlmRoute` 在 `extractProvider` / `extractModel` 为空串时自动回落到当前会话路由，并检查 `assembler.finish.kind` 透出真实错误（输出上限分别为 `2048` 与 `8192` token）；门控另带 6 小时同候选集冷却（`noticeGate:lastAt` / `noticeGate:lastFingerprint`）。

## 保留与归档

- `maxUnusedDays`（默认 `0` 关闭；设为正数后启用）内没有被读到、没有被注入摘要、也不是新写的记忆会被归档；归档不是删除，`/memories restore` 可以取回。
- `durability=snapshot` 的条目另按 `snapshotMaxAgeDays`（默认 `0` 关闭；设为正数后启用）从测量时间起算归档，被读一次不会让读数变新。
- `maxEntriesPerScope`（默认 `0` 不限制；设为正数后启用）是每个作用域的上限，超出时归档最久没有被读到或注入的条目；`pinned`、`permanent` 与 `source=user` 的条目不会被自动退役，所以作用域可能略超上限。
- 每个作用域的 `archive/` 目录只保留最新的 500 个文件，更早的归档会被清理。
- `sessions/` 下的证据笔记只保留最新的 200 份，更早的会被清掉；笔记不在时 `evidence` 会直接说明没有这份证据笔记，而不是编造内容。
- `/memories forget` 与 `memory` 工具的 `forget` 是**物理删除**，不可恢复。

## 存储、日志与多机同步

- 条目、证据笔记、画像、反思与技能草稿都是普通文件，可直接读写；水位线、任务租约与用量计数在 `state.db`（Node 内置 `node:sqlite`）。取不到 `node:sqlite` 时水位线只在进程内保存，重启后可能重复抽取已经处理过的会话。
- 插件日志默认在 `$DSH_HOME/logs/dsh-cross-memory.log`，单文件到 2 MB 轮转一代，旧文件改名为 `<path>.1`，只保留这一代。`npm run report` 只读地汇总日志与 `state.db`。
- 记忆库本身是 Git 工作副本：写入只做本地提交（`syncDebounceSeconds` 默认 2 秒合并一批），拉取与推送在后台定时进行（`syncClock` 默认 `12:05,18:05`，留空回退到 `syncIntervalMinutes` 默认 10 分钟，`0` 关闭定时器）。同步路径里的任何失败都不会让一次记忆写入失败，也不会把仓库留在 rebase 中间。
- 记忆库根目录的 `.gitignore` 固定忽略每台机器自己的状态：`state.db`、`state.db-shm`、`state.db-wal`、`index.json`、各级 `**/index.json`、`**/project.json`、`pending/`、`*.log`、`.DS_Store`。
- 冲突处理：能安全合并的自动合并；可能丢信息的交由全自动 AI 裁决器把关；没有可用模型路由时按 `updated` 时间取新版，旧文本留在 Git 历史里。归档条目的冲突按更新时间取新版。
- 两份 JSON 台账是两台机器共同追加的，分叉时不再中止同步：`loops.json` 按 id 取最终态、`notices.json` 按 id 取生命周期更靠后的副本，并将 `lastDigestAt` 取较晚值；曾被提交进冲突标记的文件也会按两个分支分别解析后合并（0.2.15）。

## 浏览器接口与设置页

- 插件通过 Typert 向浏览器暴露 `memories` 命名空间，共 8 个方法：`overview`、`list`、`add`、`forget`、`promoteSkill`、`discardSkill`、`persona`、`savePersona`。
- 设置页「记忆」有三个标签：记忆、画像、配置；同一个配置卡也出现在插件页该包下。
- 没有网关的部署（headless、tui）只是没有这张页面，模型工具、`/memories` 命令与自动维护照常工作。

## 注意与限制

- 检索与召回默认走词法匹配（标题、`keys`、`tags`、`appliesTo`、正文按权重计分，叠时间衰减与沿共享 `keys`/`tags` 的一跳扩展；按需补注的门槛只认标题、`keys`、`tags`、`appliesTo` 四个字段）；中文按字符二元组处理，共享两个汉字记为一次强命中。可选开启 `denseEnabled` 叠加本机 Ollama 向量重排（RRF 融合）。检索零命中时工具不直接回「没有」，而是列出库里与被查词共享字符的 `keys`/`tags` 词表，让模型用库自己的说法重试一次（`suggestAliases`，只是词表提示，不是匹配结果）。
- 包内另附独立的零依赖 stdio MCP 服务（`dsh-cross-memory-mcp` / `./mcp`），暴露 `memory_persona`、`memory_search`、`memory_read`、`memory_write`、`memory_projects` 供外部客户端直接共用同一份 `$DSH_HOME/memories` 存储。
- 注入的记忆是写入当时的结论，不是当前事实；需要判断时用 `memory` 的 `evidence` 打开来源会话。
- `durability=snapshot` 的数字从测量时间起算过期，不要用它代替会自己变化的读数。
- 合并与抽取都受配额与谷时限制，后台不保证在某个时刻一定跑过。
