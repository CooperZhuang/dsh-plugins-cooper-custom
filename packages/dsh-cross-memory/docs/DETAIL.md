# Cross-memory v1.0: architecture and implementation

`dsh-cross-memory` v1.0 consolidates storage, retrieval, ingestion, commitments, and multi-machine sync into a single core engine (`MemoryEngine`) shared by the DSH plugin, stdio MCP server (`dsh-cross-memory-mcp`), Typert UI remote service, and benchmarks.

## Storage & Cognitive Layers (`$DSH_HOME/memories/memory.db`)

All records use monotonic 26-char Crockford Base32 ULIDs in a single SQLite WAL database (`node:sqlite` + FTS5 + Float32 BLOBs):

1. **Canonical `scopes`**: projects are keyed by normalized `git origin` SHA-256 (`proj:<16hex>`), falling back to normalized path hash (`proj:path:<16hex>`) for local-only directories and `global` for `$DSH_HOME` or workspace-less sessions.
2. **L1 · `rules` & `meta(persona_text)`**: curated hard/soft constraints and persona pushed once at session start inside a prompt-cache-stable `<rules>` block (zero mutable hit counters or rotating slots).
3. **L2 · `entities`, `entity_aliases`, `facts`, `edges` (`facts_fts`)**: bi-temporal facts with `valid_from`, `valid_to`, `superseded_by`, and `source_turn_id` foreign-key provenance. Updating or contradicting an entity fact supersedes the prior row (`valid_to = now`) while preserving full historical timeline chains.
4. **L3 · `turns` (`turns_fts`)**: lossless zero-LLM per-turn secret-scrubbed indexing on idle/exit and `.jsonl.zstd` session backfill, powering raw `episodes` retrieval and `evidence` inspection.
5. **L4 · `commitments`**: `open` -> `waiting` -> `done` / `dropped` state machine with quiet-hours-aware Bark push notifications (`POST` JSON checking HTTP 2xx + `code === 200`).

## Retrieval & Sync

- **Unified 3-way Hybrid RRF (`src/core/retrieve.ts`)**: FTS5 + Okapi BM25 (`k1=1.2, b=0.75`), exact entity alias + 1-hop graph expansion, and optional local Float32 cosine (`qwen3-embedding:0.6b` via Ollama, silent lexical fallback).
- **Conflict-free append-only sync (`ops/<host>-YYYY-MM.jsonl`)**: each host appends immutable operations exclusively to its own file, eliminating Git merge conflicts across Mac and Windows. Replaying unseen ops ordered by `(ts, opId)` yields deterministic state convergence.
- **Lossless v0.2 auto-migration**: preserves all legacy Markdown/JSON files untouched, creates a SHA-256 pre-migration backup manifest, imports legacy `dense.db` vectors by document hash, and tracks migration idempotency in `meta`.
