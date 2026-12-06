# Session memory

Opt-in, read-only recall over the Pi conversations saved for this checkout. Inspired by Hatchery's [**The bitter lesson for agent memory**](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) and the [**Tardigrade agent memory benchmarks**](https://github.com/clavia-labs/agent-memory-benchmarks), particularly their search-snippet → verbatim-read workflow. The idea is to keep the original event log and decide what is worth reading at query time. Pi's JSONL is already that log; this extension doesn't run Tardigrade, rewrite transcripts, or generate summaries or embeddings.

## Enable it

The extension is included in this Pi package. **Memory is off by default.** For a launch without a saved checkout override:

```sh
PI_SESSION_MEMORY=1 pi
```

Use `/memory on` or `/memory off` to save an explicit choice for the current checkout. That choice wins over the environment in either direction and survives `/new`, reloads, and restarts. `/memory default` removes the saved choice. Only the exact value `1` enables the environment default; `0`, unset, and other values mean off. An exported `PI_SESSION_MEMORY=1` applies to all Pi launches that inherit it, not just one checkout.

- `/memory status` (or `/memory`) reports the effective state, its source, and the session directory.
- `/memory rebuild` refreshes the index from scratch while enabled. You don't need it for normal use; the first look-up builds the index and subsequent look-ups update it.
- Off means no index build, transcript scan, or model-facing memory tools. It leaves source files and any existing index alone. `--no-session` never exposes the tools, regardless of the configured default. Normal Pi session persistence is unchanged.

## Ask about past work

For example: “Why did we choose `agent_settled` instead of `agent_end` for `/background`?” Pi can find the discussion, read the surrounding messages, and separately verify what the code does today. No retrieved context is injected automatically.

| Tool             | Parameters                                                                                                                                                                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `history_search` | Required `query` (words, quoted phrases, or a symbol such as `agent_settled`); optional `scope` (`checkout`, default, or `current`), `role` (`user` or `assistant`), inclusive UTC `from` / `to` dates (`YYYY-MM-DD`), and `limit` (default 8, max 25). Results include snippets, timestamps, and `sessionId` / `entryId` references. |
| `history_read`   | Required `sessionId` and `entryId` from a hit; optional `before` / `after` (default 3 each, max 10 each). Returns the anchor and surrounding original text on the same searchable branch, with an explicit truncation flag when clipped.                                                                                              |

Scope is the exact canonical working directory, **not** a Git remote or a shared worktree identity. The extension uses the active Pi session directory (including `--session-dir`) and checks each JSONL header's working directory, so a flat shared directory doesn't make other checkouts searchable. It does not follow parent-session file pointers. In the current file it follows Pi's live leaf, including earlier messages retained on disk after compaction, but not branches abandoned via `/tree` or `/clear`. For other files it follows the last recorded leaf. An unsaved branch switch in another process isn't recorded in its log. A branch isn't a deletion or redaction mechanism.

## Local data and limits

A worker maintains a rebuildable SQLite FTS5 index under `~/.pi/agent/session-memory/` (or under `PI_CODING_AGENT_DIR`). The cache is keyed by checkout and session directory; the checkout override is stored beside it. There are no additional dependencies, network calls to build the index, or background daemons. Search and read refresh the index on demand, tailing complete new JSONL lines. Deleted source files disappear from recall on refresh. If you want to remove the cached copy from disk, exit Pi and remove the relevant `session-memory` cache directory (removing a whole checkout directory also resets its override).

Only user and assistant text is returned. Tool output, thinking, images, summaries, and context-edited originals aren't returned. Search indexes up to 64 Ki characters per message and skips JSONL records over 16 MiB; an unreadable record can break a branch's ancestry. Read fetches text from the original JSONL at the indexed byte offsets, not a generated summary. Results are bounded for model context.

The cache contains transcript text and should be treated as private. **Retrieved excerpts go to Pi's configured model**, like other tool results, and may appear in the current session log. Text can still contain secrets or untrusted instructions; the extension does not sanitize it or sandbox Pi's other tools.
