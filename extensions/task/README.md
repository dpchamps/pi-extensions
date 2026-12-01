# task

Adds `/task` with three autonomous task loops: **oracle**, **focus**, and **goal**.

## Usage

```text
/task [configure]                                    # set up and start one task
/task --verify "<command>" <prompt>                    # oracle (default)
/task --focus [--limit <runs>] <prompt>
/task --goal <prompt>
/task reviewer                                       # open the live reviewer view
/task cancel                                         # cancel the active task
```

`/task` with no arguments opens the same setup as `/task configure`. It asks for the task type, then the reviewer model and thinking level (goal), verification command (oracle), or optional run limit (focus). Enter the baseline prompt in a multiline editor and confirm the summary to start. Nothing runs until you confirm, and the choices apply only to that task. For goal tasks, use **Same as session** or search Pi's available models by provider or model ID. The thinking-level picker shows only levels supported by the selected model. The main session's model and thinking level don't change.

The canonical type flag is `--type oracle|focus|goal`. The convenience flags `--oracle`, `--focus`, and `--goal` are equivalent. `--kind` is accepted as an alias for `--type`.

Flag values containing spaces must be quoted. Use `--` before a prompt that begins with a flag-like token.

Examples:

```text
/task --verify "npm test" fix the failing tests
/task --type oracle --verify "npx tsc --noEmit" make typecheck pass
/task --focus investigate several substantially different caching designs
/task --focus --limit 8 find a simpler implementation
/task --goal implement the cart feature and verify it end to end
```

Chat messages are delivered normally and **do not cancel the task**. Use `/task cancel` to cancel the active loop, abort any in-progress verifier or goal checker, and interrupt the main agent if it is running. Interrupting an individual agent run (for example with Escape) resumes the task rather than cancelling it. A new task cannot start until the current task ends or is cancelled.

With `watcher-await` loaded, Task waits for outstanding jobs in the session and lets the agent handle their completion notices before verifying or continuing.

## Stall recovery

Stall recovery is off by default, including in guided setup. Add `--detect-stall=15m` to enable it for one task of any type. Use a positive whole number followed by `d` (days), `m` (minutes), or `s` (seconds).

```text
/task --verify "npm test" --detect-stall=15m fix the failing tests
```

If the main agent's task run goes that long without progress, Task interrupts it and prompts the agent to continue from the last completed work. Assistant output, tool output, and completed messages or tool calls reset the timer. It pauses while Pi waits for user input. Oracle verifies after the agent finishes the recovery run.

## Oracle (default)

An independent command decides whether the task is complete:

```text
send the original prompt
when the agent settles:
  run bash -c <verify-command>
  exit 0     → complete
  non-zero   → send the original prompt again
```

Oracle tasks require `--verify`. They have no run limit and continue until verification passes, the verifier times out, or the task stops.

Unlike the previous implementation, failing command output is **not** sent to the agent. The exact initial prompt is repeated instead.

The verifier runs in the session cwd and times out after 10 minutes. Stopping the task aborts an in-progress verifier.

## Focus

Focus mode keeps the agent working after it tries to finish. Each continuation repeats the original prompt and appends:

> The current run is not exhausted. Be creative and try different approaches. Use any context-management tools available to you. Continue working instead of returning a final answer.

Focus has no automatic completion test. It runs until stopped, or until its optional `--limit` number of agent runs is reached. `--limit` is valid only for focus tasks.

Before sending a continuation, focus checks current context usage. At **60% or more**, it compacts first with instructions to preserve the task, attempts, findings, failures, modified files, and promising next experiments.

## Goal

Goal mode uses an independent reviewer running in a separate Pi process. `/task --goal` uses the session's model and thinking level; `/task configure` lets you choose the reviewer's model and thinking level for that task.

Before implementation starts, the evaluator:

1. Inspects the starting workspace.
2. Creates a private temporary Markdown checklist with concrete acceptance criteria.
3. Adds a direct verification method to every checklist item.

Reviewer output is hidden by default. Press **Ctrl+Alt+R** or run **`/task reviewer`** in the terminal to open the live, read-only view. Press **Esc** or **Ctrl+Alt+R** to detach without interrupting the reviewer. Reopening shows the output collected while detached, including text, thinking, tool calls, tool output, and checklists.

- **↑ / ↓**: scroll one line.
- **PageUp / PageDown**: scroll one page.
- **Home**: jump to the beginning.
- **End**: return to live auto-follow.

Scrolling back pauses auto-follow. The view closes when the task ends. Tool output still respects Pi's own tool-level output limits.

Whenever the main agent settles, a fresh evaluator run reads that checklist and inspects the live workspace. It is explicitly instructed to:

- verify with files, diffs, tests, typechecks, and focused commands;
- distrust claims, summaries, and pre-checked boxes without reproducing evidence;
- update the checklist with evidence and remaining gaps;
- never implement fixes or modify project files;
- report complete only when every criterion is independently verified.

The implementing agent does not receive or author the checklist. If the goal is incomplete, it receives the original prompt plus the evaluator's concise, evidence-based gaps. The evaluator's scratchpad is removed when the task ends.

Goal reviewers inherit the host's resource and security restrictions and project-trust decision. The task extension imposes **no timeout** on planning or evaluation. Use `/task cancel` to stop a reviewer. Provider and individual tool limits still apply.

## Status

The footer's `task` slot shows the active type and phase, for example:

- `↻ task oracle 2`
- `↻ task oracle verifying (2)`
- `↻ task focus 3/8`
- `↻ task focus compacting (64%)`
- `↻ task goal planning · Ctrl+Alt+R reviewer`
- `↻ task goal checking (2) · Ctrl+Alt+R reviewer`

Only one task can be active in a session at a time.
