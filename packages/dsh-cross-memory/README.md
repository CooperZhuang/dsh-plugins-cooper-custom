# dsh-cross-memory

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的跨会话记忆引擎（v1.0）：以单份本地 SQLite（WAL + FTS5 + Float32 向量）为唯一真相源，通过四层认知结构与双时态演化为智能体提供长期记忆与无冲突多机同步。

```bash
# 从 npm 安装进目标 profile
dsh plugin --profile <profile> add dsh-cross-memory
```

## 核心架构（v1.0）

- **单库唯一真相源**：`$DSH_HOME/memories/memory.db`（Node 内置 `node:sqlite` WAL + FTS5 + Float32 BLOB），彻底消除多文件/多索引分裂；Markdown（`export/`）只作为单向只读视图按需导出。
- **四层认知结构（L1–L4）**：
  - **L1 · Rules & Persona**：`rules` 表与用户画像，全量注入会话开头 `<rules>` 块（无可变计数器，前缀缓存 100% 稳定）。
  - **L2 · Bi-Temporal Entity Facts**：`entities` / `entity_aliases` / `facts` / `edges` 带 `valid_from`、`valid_to`、`superseded_by` 与 `source_turn_id` 外键，变更自动取代并保留完整时间线。
  - **L3 · Episodic Log**：`turns` + `turns_fts` 对原始对话零 LLM 成本实时逐轮入库（及历史 `.jsonl.zstd` 离线回填），直接支持原始证据与历史检索。
  - **L4 · Commitments**：`commitments` 状态机（`open` → `waiting` → `done` / `dropped`），到期后通过 Bark 推送（`~/.config/bark/bark.json`）。
- **不可变主键与规范作用域**：记录统一使用单调递增 26 位 **ULID**；项目作用域按规范化 `git origin` SHA-256（`proj:<hash>`）隔离，同名不同仓库不再冲突，同一仓库在 Mac/Windows 自动对齐。
- **统一三路 Hybrid RRF 检索**：FTS5 BM25（CJK 二元组 + Latin 技术词）+ 实体别名与一跳图谱 + 本地 Ollama（`qwen3-embedding:0.6b`，不可用时静默退回词法），DSH 宿主、MCP 服务、`/memories` 与基准测试共用同一套检索核。
- **零冲突多机同步**：每台机器仅追加写入 `ops/<host>-YYYY-MM.jsonl`，`git pull --rebase` 按 `(ts, opId)` 幂等重放进本地 `memory.db`，结构上消除多机合并冲突。
- **跨客户端 MCP**：内置零依赖 stdio MCP 服务 `dsh-cross-memory-mcp`，兼容 `memory_persona`、`memory_search`、`memory_read`、`memory_write`、`memory_projects`，并新增 `memory_timeline`、`memory_episodes`、`memory_commitments`。

## 安装与从 v0.2 无损迁移

从本地检出安装：

```bash
pnpm install && pnpm run build
dsh plugin --profile <profile> add /path/to/packages/dsh-cross-memory
```

升级到 v1.0 后首次启动插件或 MCP 服务时，若检测到旧版 `entries/`、`projects/`、`persona/human.md`、`loops.json`、`dense.db` 且 `memory.db` 为空，会自动备份原文件（生成 `manifest.sha256.json`）并无损导入全部数据与历史向量，**不删除任何旧版文件**。可用 `/memories backfill --apply` 把历史 `.jsonl.zstd` 会话日志零成本写入 L3 `turns`。

详细设计与接口说明见 [`docs/DETAIL.zh.md`](docs/DETAIL.zh.md)（英文版 [`docs/DETAIL.md`](docs/DETAIL.md)）。

## 常用配置项（`.volatile()` 热生效）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `rulesMaxBytes` | `8192` | 会话开头 `<rules>` 与画像预算 |
| `personaMaxBytes` | `12000` | `<rules>` 内个人画像预算 |
| `commitmentsMaxBytes` | `1600` | `<open-commitments>` 预算 |
| `recallMode` | `on-demand` | `on-demand` / `once` / `off` |
| `recallMinScore` | `4` | 自动补注 BM25 相关性下限 |
| `recallMinTerms` | `1` | 强字段最小命中词数 |
| `recallMaxBytes` | `2400` | 单次自动补注字节上限（严格整条装入，不截断半行） |
| `ragRecall` | `true` | 同时检索 L3 历史对话回合 |
| `denseEnabled` | `true` | 本地 Ollama Float32 向量通道 |
| `autoExtract` | `true` | 空闲后按实体局部抽取 `ADD/SUPERSEDE/NOOP` |
| `noticesEnabled` | `true` | 到期待办通过 Bark 推送 |
| `syncRemote` | `""` | 多机同步 Git 远端（只同步 `ops/`） |
