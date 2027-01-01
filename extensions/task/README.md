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
/task resume                                         # resume the last unfinished task in this workspace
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

Chat messages are delivered normally and **do not cancel the task**. Use `/task cancel` to cancel the active loop, abort any in-progress verifier or goal checker, and interrupt the main agent if it is running. Interrupting an individual agent run (for example with Escape) resumes the task unless evaluation is already requested or due. Switching session branches, reloading, or closing the session stops the active loop and its timers. A new task cannot start until the current task ends or is cancelled.

If Pi exhausts its retries on a transient provider error, `/task` waits for the next backoff delay and lets Pi retry the same turn with a fresh budget once per agent run. With Pi's defaults the delays are 2, 4, 8, 16, 2, 4, and 8 seconds. This also applies to goal reviewers that load the extension. Disabling Pi retries disables this fallback. If retries fail, use `/task resume` to retry the unfinished round.

## Resuming a task

Run `/task resume` after cancelling, or from a fresh session in the same working directory. It submits the last task prompt (including reviewer feedback if there was any) as a user message in the current session. It does not reopen the old chat. When the work settles, the same task loop evaluates it using the normal wait rules below.

Oracle tasks keep their verifier command; focus tasks keep their run limit and completed-round count. Goal tasks keep the reviewer model, thinking level, and latest successfully saved checklist. If planning never finished, resume runs planning before sending the prompt. An interrupted check is not counted or resumed mid-run: the next evaluation checks the workspace again against the saved checklist.

Pi stores one private checkpoint per working directory under `<agent-dir>/task-checkpoints/` (`~/.pi/agent/task-checkpoints/` by default). Starting a new task replaces that checkpoint. Verification success or reaching the focus limit clears it. Nothing resumes automatically.

## Waiting for background work

In TUI and RPC sessions, `/task` automatically waits for `watcher_await` jobs in the current session. It neither arms the wait timer nor evaluates while jobs or their completion notices are pending, even if evaluation was already requested or due. Watcher notices wake the agent; when that run settles, Task resumes its normal wait rules without renewing an existing deadline.

For async subagents and other background work, Task can't see what is pending, so it gives each work round a bounded wait:

- **Ready:** The agent calls `task_evaluate()` to request evaluation once Pi settles with no pending watcher work. This does not declare success.
- **Waiting:** On the first settle with neither an evaluation request nor pending watcher work, the timer starts. By default, `/task` wakes the agent with one reminder after **90 seconds**. If it's still waiting, the agent can call `task_extend()` once per reminder, before the deadline. The tool takes no arguments and starts a fresh fixed window from the time of the call.
- **Due:** At **1.5×** the window length (**135 seconds** by default), evaluation starts without needing a reply. When work resumes, `/task` disarms the timer without changing the deadline or renewal count. At the next settle it re-arms for the remaining time, or starts evaluation if already due. A reminder, background completion, or chat wake-up does not by itself renew the window.

| Environment variable     | Default | Meaning                                                                                            |
| ------------------------ | ------- | -------------------------------------------------------------------------------------------------- |
| `PI_TASK_WAIT_SECONDS`   | `90`    | Whole seconds from the start of each window to its reminder. Evaluation is due at 1.5× this value. |
| `PI_TASK_MAX_EXTENSIONS` | `5`     | Maximum renewals per work round. `0` disables renewals.                                            |

Invalid values fall back to the defaults. Evaluation starts at most once per round; if more work is needed, the continuation starts a new round with a fresh budget. The deadline is for **starting** evaluation, not for receiving a verdict. One-shot print and JSON modes evaluate on settle instead of waiting in the background.

```mermaid
stateDiagram-v2
    [*] --> Working
    Working --> Watching: settles with pending watcher work
    Watching --> Working: watcher notice or another wake-up
    Working --> Waiting: settles without an evaluation request
    Waiting --> Working: reminder or another wake-up
    Working --> Working: task_extend renews the wait
    Working --> EvaluationPending: task_evaluate or settles past deadline
    Waiting --> EvaluationPending: deadline expires
    EvaluationPending --> Evaluating: Pi is idle
    Evaluating --> Working: more work is needed (new round)
    Evaluating --> [*]: task ends
```

## Oracle (default)

An independent command decides whether the task is complete:

```text
send the original prompt
when evaluation starts:
  run bash -c <verify-command>
  exit 0     → complete
  non-zero   → send the original prompt again
```

Oracle tasks require `--verify`. They do not have a run limit; they continue until verification passes, verification times out, or the user stops them.

Unlike the previous implementation, failing command output is **not** sent to the agent. The exact initial prompt is repeated instead.

The verifier runs in the session cwd and times out after 10 minutes. Stopping the task aborts an in-progress verifier.

## Focus

Focus mode keeps the agent working after it tries to finish. Each continuation repeats the original prompt and appends:

> The current run is not exhausted. Be creative and try different approaches. Use any context-management tools available to you. Continue working instead of returning a final answer.

Focus has no automatic completion test. It runs until stopped, or until its optional `--limit` number of work rounds is reached. Reminder and other wake-up runs within the same round do not count toward the limit. `--limit` is valid only for focus tasks.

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

When evaluation starts, a fresh reviewer run reads that checklist and inspects the live workspace. It is explicitly instructed to:

- verify with files, diffs, tests, typechecks, and focused commands;
- distrust claims, summaries, and pre-checked boxes without reproducing evidence;
- update the checklist with evidence and remaining gaps;
- never implement fixes or modify project files;
- report complete only when every criterion is independently verified.

The implementing agent does not receive or author the checklist. If the goal is incomplete, it receives the original prompt plus the evaluator's concise, evidence-based gaps. The evaluator's temporary workspace is removed when it stops; the checklist is retained privately in the checkpoint while the task is unfinished.

Goal reviewers inherit the host's resource and security restrictions and project-trust decision. The task extension imposes **no timeout** on planning or evaluation. Use `/task cancel` to stop a reviewer. Provider and individual tool limits still apply.

## Status

The footer's `task` slot shows the active type and phase, for example:

- `↻ task oracle 2`
- `↻ task oracle verifying (2)`
- `↻ task focus 3/8`
- `↻ task focus compacting (64%)`
- `↻ task goal planning · Ctrl+Alt+R reviewer`
- `↻ task goal waiting (1) · Ctrl+Alt+R reviewer`
- `↻ task goal checking (2) · Ctrl+Alt+R reviewer`

Only one task can be active in a session at a time.
