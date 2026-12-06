# dpchamps-pi-harness

Custom [skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) and [extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) for the [pi coding agent](https://github.com/earendil-works/pi/tree/main/packages/coding-agent).

## Development

Extensions target **Pi 1.3.0** using the `@earendil-works` packages and Pi's host-provided TypeBox.

```bash
npm install --ignore-scripts
npm run typecheck
npm test
```

The compatibility tests load every active extension through Pi. The [CLI smoke test](./tests/pi-smoke.test.ts) starts Pi with the whole harness package and uses a fake model to call a harness tool offline. Scratchpad tests cover native compaction, generic context projections, reload/resume, and repair deduplication. The reusable [`ensureContext`](./lib/ensure-context.ts) helper checks outgoing context and repairs missing guidance without adding per-prompt reminders.

## Contents

| Name | Type | Description |
|------|------|-------------|
| [autocompact](./extensions/autocompact/) | Extension (command) | `/autocompact on\|off\|status` — opt-in idle compaction before the prompt cache expires, preferring CLM |
| [clear-command](./extensions/clear-command/) | Extension (command) | `/clear` — wipe conversation context (keeps session & costs) |
| [file-command](./extensions/file-command/) | Extension (command) | `/file [path]` — open a file or configured editor explorer in `$VISUAL`/`$EDITOR` |
| [listen](./extensions/listen/) | Extension (command) | `/listen`, `/listen status`, `/listen stop` — recoverable session handoffs over a private Unix socket |
| [pi-listen](./skills/pi-listen/) | Skill | Send handoffs from any harness, wait for replies, and recover after timeouts; copied into each listener directory |
| [scratchpad](./extensions/scratchpad/) | Extension | Session-scoped temporary files; restores guidance only when missing from outgoing context |
| [session-memory](./extensions/session-memory/) | Extension (tools) | Opt-in checkout-scoped search and recall over Pi's existing session logs; inspired by [Hatchery's memory article](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) and its [benchmarks](https://github.com/clavia-labs/agent-memory-benchmarks) |
| [shell-command](./extensions/shell-command/) | Extension (command) | `/shell` — fresh interactive shell; exit silently back to Pi |
| [task](./extensions/task/) | Extension (command) | `/task` — oracle, focus, and independently reviewed goal loops with interactive setup and an on-demand reviewer view |
| [watcher-await](./extensions/watcher-await/) | Extension (tool) | Agent-launched background shell jobs with completion notices and a keyboard job picker |
| [web-fetch-tool](./extensions/web-fetch-tool/) | Extension (tool) | Fetch URLs and extract structured content from webpages and supported domains |
| [worktree-command](./extensions/worktree-command/) | Extension (command) | `/worktree` — fork branch into `.worktrees/`, switch/merge/cleanup, with autocomplete |

## Installing

```bash
pi install git:github.com/dpchamps/dpchamps-pi-harness
```
