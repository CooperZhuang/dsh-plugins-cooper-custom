# Cross-memory: implementation notes

dsh-cross-memory extracts whatever is worth keeping from a session (preferences, decisions, pitfalls, promises) into scoped memory entries, stores them in a local memory store under `global` and `project` scopes, and injects the relevant ones into later sessions within a layered budget. The model can also read and write entries through the `memory` tool. Installation, configuration keys and the command list live in [README](../README.md); this document covers the implementation layers and their limits.

## Scopes and entry files

- `global` holds facts that apply across projects, under `$DSH_HOME/memories`. `project` holds facts that apply to one workspace, under `$DSH_HOME/memories/projects/<slug>`; every session started anywhere inside that workspace shares the same directory.
- An entry id is derived from its title (`slugify(title)`): the title is the identity, so writing the same title again updates the entry instead of adding a new one.
- An entry file is Markdown: a frontmatter block plus the body. The frontmatter records `id`, `scope`, `kind`, `title`, `tags`, `keys`, `appliesTo`, `source`, `created`/`updated`, and optionally `durability: snapshot` with `asOf`, `pinned`, `permanent`, `solidified`/`solidifiedAt`/`reviewedAt`, `voice` (`user` / `assistant`), `supersedes`, `derivedFrom`; extracted entries also carry `session`, `quote` and `evidenceSeq`.
- Files are the source of truth. `index.json` is a rebuildable cache and self-heals on the next read after being edited or deleted by hand.

## Injection layers

Each conversation receives the following blocks in order, each with its own budget:

1. `<persona>`: a snapshot of the user profile, bounded by `personaMaxBytes` (default 12000 bytes, `0` disables it) and truncated at a line boundary. A legacy single-file `persona.md` is still read; saving writes `persona/human.md`.
2. Memory summary: within `maxSummaryBytes` (default 8192), `project` and `global` entries are ranked together (`rankForSummary`) and `project` renders first; both scopes share one byte budget, and `global` also has `globalSummaryEntries` and `globalSummaryBytes` caps of its own.
3. Delta block: memories written after the summary was injected are announced in small blocks (`injectDelta`, at most twice per conversation, `deltaMaxBytes` default 1600 each; one complete entry costs 200-350 bytes, so the former 800 admitted one or two).
4. Title rotation: titles the summary had no room for, `rotationEntries` (default 16) per conversation, re-emitted every `rotationEveryTurns` (default 8) user turns in a long session.
5. On-demand recall: injected only when the current user turn lands enough distinct terms in an entry's title, `keys`, `tags` or `appliesTo` (or matches a whole phrase) (`recallMinTerms` default 1, `recallMinScore` default 6, at most `recallMaxPerConversation` per conversation). A term appearing in more than `evidenceMaxDf` (default 0.15) of one scope does not count as evidence. When the strict gate admits nothing, fallbacks run in strict priority order: (1) alias fallback (`keys` and `appliesTo` only, floor scaled by `ALIAS_FLOOR_SHARE` = 0.5, at most 2 entries, carrying any matched raw excerpts); (2) semantic fallback (`denseTopK` via local Ollama `qwen3-embedding:0.6b` when `denseEnabled` is on); (3) `ragRecall` raw transcript excerpts alone; (4) `archive/` entries. When the strict gate finds multiple candidates and `denseEnabled` is on, BM25 and dense ranks are fused with RRF, falling back silently to lexical ranking when unreachable. Both primary and fallback paths use `renderRecallResult` as the single authority for `recallCounts`, `surfaced`, and injection dedupe so entries truncated by the byte budget are never dropped silently.
6. Raw excerpts: `ragRecall` (on by default) performs local-only lexical search across all persisted session logs (`ragRecallBytes` / `ragRecallExcerpts` / `ragRecallSessions` / `ragRecallChars`, no model call); `rawRecall` (off by default) attaches excerpts only from the recalled memories' source sessions.

Every injected block says that memories are background data rather than instructions, and that an entry records what was true when it was written, not necessarily now.

Project memory directories are keyed by the project's **directory name** (`projects/<slug>`), which is what lets one repository checked out at different paths on different machines share one directory. The accepted cost is that two unrelated repositories with the same name share one directory; each host records its own git origin, and when two different origins appear for one slug the injected block carries a one-line conflict warning saying that its project memories may contain the other repository's content.

## Extraction

Extraction is the first pass. It runs on the maintenance path and never touches the conversation:

- A session is mined after it has been idle for `autoExtractIdleMs` (default 300000 ms); `extractIntervalMinutes` (default 30) additionally checks every open session on a timer. `minIdleHours` (default 6) and `maxAgeDays` (default 10) decide whether a session is still eligible, and one pass mines at most `maxSessionsPerPass` (default 2) sessions.
- One extraction reads the most recent `extractWindowMessages` (default 60) messages, taking only user and assistant prose: tool results and plugin-injected context are dropped so memory never feeds on its own summaries.
- A window never steps over messages: when more messages are unmined than fit one window, the pass takes the OLDEST contiguous segment (`collectExtractionWindow`) and the watermark advances one segment at a time. Taking the newest segment would leave everything in the middle permanently below the watermark — measured, one 400-message gap left 340 messages never mined.
- The known titles shown to the extractor are ranked by token overlap with the window and then cut at 80 (`selectKnownTitles`), not cut in time order: on a store larger than the cap, a time-ordered cut hides existing entries from the extractor, which then records the same fact a second time under a new title.
- A candidate whose quote fails the verbatim check is reported with its title and quote fragment (`no-quote` / `quote-too-short` / `not-in-transcript`), so the reason is visible and not only the count.
- `recordScope` controls extraction breadth (`both` by default for work + personal facts, or `work` only); the prompt filters out routine patrol readings/daily check counts and closes completed open loops via `closedLoops`.
- Every candidate must carry a verbatim quote that actually occurs in the window, or it is dropped. Before anything is written, both English and Chinese credential-shaped text is redacted (`sk-…`, `ghp_…`, `AKIA…`, JWT, private-key blocks, `api_key=…`, `Bearer …`, Chinese password/secret phrases, etc.).
- Background model calls are cost- and quota-guarded: `peakHours` can defer them out of peak windows (empty by default), and `pauseOnQuotaError` (on by default) pauses them after a rate-limit or exhausted-quota error, with a cooldown that starts at `quotaCooldownMinutes` (default 30), doubles per consecutive refusal, and is capped by `quotaCooldownMaxMinutes` (default 480).

## Consolidation, autonomous adjudication, and solidification

Consolidation is the second pass. It resolves contradictions and fragments across sessions:

- Recent memories go to a restricted sub-agent that owns no tools (preset `memories-consolidator`), started via the flattened `SubagentActivationSpec` and disposed in a `finally` block; it must answer with strict JSON. The plugin applies that JSON itself, after taking a snapshot, so a failed plan can be rolled back. A deployment without a preset registry falls back to one plain model call that also owns no tools.
- Reversible edits are applied unattended: merging duplicates, sharpening wording, retiring entries nothing ever read. Rewrites and retirements that could lose information (entries written by a person, pinned/permanent/solidified entries, retirements of previously read entries, rewrites that drop cited file paths or halve the body, or conflict pairs) are adjudicated autonomously by an AI reviewer rather than staged in a manual queue; standard disputes require `autoDecideMinConfidence` (default 0.7), while protected (`hard: true`) disputes require `>= 0.9`. Unanswered or rejected items stay unchanged.
- An existing entry never changes scope; only new memories are placed as `global` or `project` by this pass.
- Auto-solidification and periodic review (`solidifyEnabled`): once a day, eligible `global` entries (`uses >= solidifyMinUses` default 5, `age >= solidifyMinAgeDays` default 7, capped at `solidifyMaxEntries` default 60) are evaluated by AI and universal rules are marked `solidified: true` (exempt from age-out and cap eviction). Rejected or demoted entries enter a 30-day cooldown (`solidify:rejected` / `reviewedAt`) so they do not starve remaining candidates. Solidified entries are re-audited every `solidifyReviewIntervalDays` (default 14) with `keep` / `demote` / `retire`.
- When two memories contradict each other, the sub-agent reports the pair as a conflict, and the autonomous adjudicator verifies whether the change can safely be applied.
- Consolidation maintains and deduplicates the persona profile unless `persona/human.lock` exists, receives existing skill draft names to prevent synonymous drafts, and turns repeatable procedures into skill drafts (at most 2 per pass). A draft lands in `memories/skills/<name>/SKILL.md`; `/memories promote` copies it to `$DSH_HOME/skills/<name>/SKILL.md`, and re-promotion is refused when the promoted copy is newer than the draft. Consolidation failure stacks (top 6 frames) are logged at `warn` level.
- `noticeGate` and weekly `reflectionEnabled` use `resolveLlmRoute` (falling back to the session route whenever `extractProvider`/`extractModel` are empty strings), inspect `assembler.finish.kind` to surface stream errors, and allocate `2048` / `8192` maxTokens respectively; `noticeGate` also applies a 6-hour same-candidate cooldown (`noticeGate:lastAt` / `noticeGate:lastFingerprint`).

## Retention and archival

- A memory that has not been read or surfaced, and is not newly written, for `maxUnusedDays` (default `0`, disabled) is archived when enabled. Archiving is not deletion: `/memories restore` brings it back.
- An entry with `durability=snapshot` is also archived once it is `snapshotMaxAgeDays` (default `0`, disabled) past the moment it was measured when enabled; reading a stale reading does not make it fresh.
- `maxEntriesPerScope` (default `0`, unlimited) caps each scope when set; past it, the least recently read or surfaced entries are archived. `pinned`, `permanent` and `source=user` entries are never retired automatically, so a scope can stay slightly above its cap.
- Each scope's `archive/` keeps the newest 500 files; older archives are cleaned up.
- Evidence notes under `sessions/` keep the newest 200; older ones are removed. When a note is gone, `evidence` says so explicitly instead of inventing a summary.
- `forget` (the `memory` tool and `/memories forget`) is a physical delete, with no restore.

## Storage, logs and multi-machine sync

- Entries, evidence notes, the persona, reflections and skill drafts are ordinary files. Watermarks, job leases and usage counters live in `state.db` (Node's built-in `node:sqlite`). Without `node:sqlite`, watermarks survive only in-process, so a restart may re-mine sessions that were already processed.
- The plugin log defaults to `$DSH_HOME/logs/dsh-cross-memory.log`, rotated once at 2 MB by renaming the old file to `<path>.1`; exactly one rotated generation is kept. `npm run report` is a read-only digest of the log and `state.db`.
- The memory store is a Git working copy: writes only commit locally (bursts folded by `syncDebounceSeconds`, default 2), while fetch/rebase/push run on a background timer (`syncClock` defaults to `12:05,18:05`; empty falls back to `syncIntervalMinutes`, default 10; `0` stops the timer). No failure on the sync path may fail a memory write or leave the repository mid-rebase.
- The store's `.gitignore` keeps per-machine state out: `state.db`, `state.db-shm`, `state.db-wal`, `index.json`, `**/index.json`, `**/project.json`, `pending/`, `*.log`, `.DS_Store`.
- Conflicts: safely mergeable changes merge automatically; changes that could lose information are decided by the autonomous AI adjudicator. Without a usable model route the newer `updated` stamp wins and the older text stays in Git history. A conflict on an archived entry takes the newer revision directly.

## Browser API and settings page

- The plugin exposes a `memories` namespace to the browser through Typert, with 8 methods: `overview`, `list`, `add`, `forget`, `promoteSkill`, `discardSkill`, `persona`, `savePersona`.
- The Memories settings page has three tabs: Memories, Persona, Configuration; the same config card also appears on the Plugins page under this package.
- A deployment without a gateway (headless, tui) has no settings page; the model tool, `/memories`, and the background maintenance passes work unchanged.

## Limits

- Recall is lexical by default (title, `keys`, `tags`, `appliesTo`, body) with time decay and a one-hop expansion along shared `keys`/`tags`; the on-demand gate counts only title, `keys`, `tags` and `appliesTo`. Chinese is handled as character bigrams: a shared run of two characters counts as one strong term. Optional `denseEnabled` fuses local Ollama embeddings (`qwen3-embedding:0.6b`) with BM25 via RRF. A search that finds nothing does not simply answer "none": the tool lists the `keys`/`tags` vocabulary that shares characters with the query so the model can retry in the store's own words (`suggestAliases`; a vocabulary hint, never a match).
- A standalone zero-dependency stdio MCP server (`dsh-cross-memory-mcp` / `./mcp`) exposes `memory_persona`, `memory_search`, `memory_read`, `memory_write`, and `memory_projects` so external clients can share the same `$DSH_HOME/memories` store.
- An injected memory is what was concluded when it was written, not current truth; use `memory` action=evidence to open the source conversation when it matters.
- A `snapshot` value expires from when it was measured; do not use one in place of a reading that changes on its own.
- Extraction and consolidation are quota- and peak-hour aware; neither is guaranteed to have run at any particular moment.
