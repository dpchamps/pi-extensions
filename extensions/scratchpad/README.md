# scratchpad

Gives each session a private directory under Node's `os.tmpdir()` for disposable calculations, exploratory scripts, and intermediate files. No model-callable tool or slash command is added; the agent uses its existing file and shell tools.

## Lifecycle

- `session_start` creates `<os.tmpdir()>/pi-scratchpad-<uid>/<sha256(session-id)>/` with `0700` permissions on POSIX. Session IDs are hashed so custom IDs cannot escape the temp namespace. Managed directory symlinks and foreign owners are rejected.
- The same session reuses its directory across reloads, resumes, model changes, and tree navigation. New/forked sessions get a different path. Ephemeral (`--no-session`) sessions work too.
- Files are **not deleted on shutdown**, because reloads and session switches also shut down extension runtimes. OS/manual cleanup may remove them; keep durable work in the project.
- The directory is recreated on session start or context repair if it has disappeared. It is not a sandbox or durable storage.

## Optional Linux cleanup with systemd-tmpfiles

`os.tmpdir()` picks a location, not a lifetime. On a tmpfs, named files can occupy RAM or swap until someone deletes them. A shutdown hook alone would miss crashes and could discard work on reload.

1. With util-linux `/usr/bin/flock` available, set `PI_SCRATCHPAD_TMPFILES=1` in **every** Pi host using this scratchpad root. Restart or reload existing runtimes with the environment set before enabling a cleanup policy. Check for extension errors: old versions, disabled hosts and failed locks do not protect their files.
2. For the default `/tmp` location, an example **user** rule in `~/.config/user-tmpfiles.d/pi-scratchpad.conf` is:

   ```text
   e /tmp/pi-scratchpad-%U - - - 2d -
   ```

   Adjust the path for a different temp root. Check `systemctl --user list-timers systemd-tmpfiles-clean.timer`. On recent systemd, preview just this rule with `systemd-tmpfiles --user --clean --dry-run ~/.config/user-tmpfiles.d/pi-scratchpad.conf`. The extension does not install a policy or delete anything.

The runtime holds one shared BSD lock on the session directory. `systemd-tmpfiles` skips that whole subtree during aging. The helper exits immediately; Linux releases the lock when the last runtime closes its descriptor or dies, even after `SIGKILL`. A future sweep can then remove eligible files. The age applies to **individual file timestamps**, not time since exit. Old files can expire on the first sweep after unloading a session, even between shutdown and resume. A daemon that keeps idle runtimes loaded also keeps their locks. Detached jobs that outlive Pi need their own lock or a different working directory. This is not protection against manual deletion, other cleaners or reboot.

## Context invariant

One short, hidden custom message introduces the scratchpad. Hidden means absent from the normal TUI display, not hidden from the model.

`lib/ensure-context.ts` checks the outgoing context after ordinary `context` transformations. If the full declaration is present, nothing is added: ordinary user prompts and tool continuations do not accumulate reminders. A verbatim declaration in a summary also counts.

If compaction, branching, or another context manager removes the declaration, the extension:

1. restores it in the **current request**, before the model responds;
2. persists one replacement custom message without triggering another response.

Persistence uses Pi's safe end-of-turn queue during a run, avoiding insertion between a tool call and its results. Repeated context preparation while that notice is pending reuses it instead of queueing duplicates. Repairs append new history; they never modify a context manager's anchored prefix or private state. Old scratchpad notices inherited by forks and duplicate notices re-admitted by projection resets are filtered from requests.

This does not rely on native compaction events or a particular context manager. A manager that removes the declaration on every request will necessarily cause repair on every request. Pi runs `context_with_system` handlers in load order: load scratchpad after extensions that also rewrite that later phase. All ordinary `context` handlers run before the invariant regardless of load order.

## Reusable helper

Other harness extensions can import `ensureContext` from `../../lib/ensure-context.js`:

```ts
ensureContext(pi, {
  present: (messages, ctx) => containsRequiredGuidance(messages, ctx),
  restore: async (messages, ctx) => [...messages, await makeGuidance(ctx)],
});
```

Both callbacks are awaited. `restore` returns repaired messages and must preserve the leading system message. The helper verifies the invariant after repair and returns an unsubscribe function. Consumers own persistence and deduplication; the helper itself neither sends messages nor starts model runs.
