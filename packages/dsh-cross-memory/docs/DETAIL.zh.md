# 跨记忆 v1.0：架构与实现说明

`dsh-cross-memory` v1.0 将存储、检索、抽取与同步收敛为单一 SQLite 引擎（`MemoryEngine`），DSH 插件、MCP 服务、Typert UI 与 benchmark 共用同一套核心模块（`src/core/`）。

## 核心模块与存储结构

所有数据统一写入 `$DSH_HOME/memories/memory.db`（WAL 模式 + FTS5 + Float32 向量 BLOB），主键统一为单调 26 位 ULID（`src/core/ulid.ts`）：

1. **`scopes`**：项目作用域优先使用规范化 `git origin` 的 SHA-256 前缀（`proj:<16位hex>`），无远端目录退回规范化绝对路径哈希（`proj:path:<16位hex>`），`$DSH_HOME` 与无工作区会话落入 `global`。
2. **L1 · `rules` & `meta(persona_text)`**：高信噪比工作规则与用户画像；只在会话开始推送进 `<rules>`，不含易变计数或时间戳，前缀缓存严格稳定。
3. **L2 · `entities` / `entity_aliases` / `facts` / `edges` + `facts_fts`**：
   - `facts` 携带 `valid_from`、`valid_to`、`superseded_by` 与 `source_turn_id`。
   - 新事实与同实体旧事实冲突时自动 `SUPERSEDE`（关闭旧记录的 `valid_to` 并写入新记录），保留完整双时态演化链。
   - 默认检索仅返回 `valid_to IS NULL AND archived = 0`；询问历史/演变（如「以前/之前/timeline」）或传 `includeHistory=true` 时自动解锁历史链。
4. **L3 · `turns` + `turns_fts`**：对话空闲或退出时零 LLM 成本脱敏入库；`/memories backfill --apply` 可批量解码 `.jsonl.zstd` 历史日志建索引，直接支撑 `episodes` 与 `evidence` 原文溯源。
5. **L4 · `commitments`**：状态机 `open` → `waiting` → `done` / `dropped`；在静默窗口之外、满足冷却时间时仅通过 Bark POST JSON 推送（`code === 200` 判据），不调用系统 `osascript`。

## 检索与推送

- **三路 Hybrid RRF（`src/core/retrieve.ts`）**：FTS5 BM25 粗召回加精确 Okapi BM25（`title`/`keys` 双倍权重） + `entity_aliases` 精确命中及一跳 `edges` 图谱扩展 + `vectors` 表 Float32 余弦相似度（Ollama 不可达时静默退回词法）。
- **少推强拉**：会话开头仅推送 `<rules>` 与 `<open-commitments>`；`agent/pre-step` 严格 append-only；短句/确认语（如「好」「继续」「附件」）直接跳过自动补注，命中事实按精确整条字节预算装入。

## 多机无冲突同步（`ops/`）

每次写入向本机分片文件 `$DSH_HOME/memories/ops/<host>-YYYY-MM.jsonl` 追加一条 `{ opId, ts, host, type, payload }`；`MemorySync` 只把 `ops/` 与 `.gitignore` 提交到 Git 仓库。拉取远端更新后，`replayOplogs` 按 `(ts, opId)` 顺序幂等重放尚未执行过的 `opId` 到本地 `memory.db`。`exportMarkdownView` 可随时在 `export/` 下生成只读 Markdown 视图。
