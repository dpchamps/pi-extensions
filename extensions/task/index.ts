/**
 * /task runs one of three event-driven autonomous loops:
 * - oracle: an external command decides whether work is complete
 * - focus: repeatedly asks the agent to keep exploring
 * - goal: an independent reviewer verifies a private checklist
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { parseTaskArgs, type TaskKind } from "./arguments.js";
import { configureTask, modelLabel, type TaskRequest } from "./configure.js";
import {
  createGoalChecker,
  type GoalChecker,
  type GoalCheckerConfig,
} from "./goal-checker.js";
import {
  createGoalStreamDisplay,
  REVIEWER_KEY_HINT,
  REVIEWER_SHORTCUT,
  type GoalStreamDisplay,
} from "./goal-output.js";
import { inheritedArgs } from "../background-command/launch.js";

const VERIFY_TIMEOUT_MS = 10 * 60 * 1000;
const STALL_RECOVERY = "Stall recovery.";
const FOCUS_COMPACT_PERCENT = 60;
const MAX_FEEDBACK_LENGTH = 8000;

const USAGE = [
  "Task usage:",
  "  /task [configure]                                    # configure and start a task",
  '  /task --verify "<command>" <prompt>                    # oracle (default)',
  "  /task --focus [--limit <runs>] <prompt>",
  "  /task --goal <prompt>",
  "  --detect-stall=15m                                  # opt in with a duration (d, m, or s)",
  `  /task reviewer                                       # open reviewer output (${REVIEWER_KEY_HINT})`,
  "  /task cancel                                         # cancel the active task",
].join("\n");

interface BaseTask {
  kind: TaskKind;
  prompt: string;
  runs: number;
  settling: boolean;
  pendingPrompt?: string;
  readonly stallTimeout: TaskRequest["stallTimeout"];
  controller: AbortController;
}

interface OracleTask extends BaseTask {
  kind: "oracle";
  verify: string;
}

interface FocusTask extends BaseTask {
  kind: "focus";
  limit?: number;
}

interface GoalTask extends BaseTask {
  kind: "goal";
  phase: "planning" | "working" | "checking";
  checker?: GoalChecker;
  display?: GoalStreamDisplay;
}

type ActiveTask = OracleTask | FocusTask | GoalTask;

export interface TaskOptions {
  goalCheckerFactory?: (
    config: GoalCheckerConfig,
  ) => GoalChecker | Promise<GoalChecker>;
  /** SDK hosts can explicitly provide the child process resource flags. */
  launchArgs?: string[];
}

function keepTail(text: string, max: number): string {
  if (text.length <= max) return text;
  return `… [truncated ${text.length - max} chars from start]\n${text.slice(-max)}`;
}

function focusContinuation(prompt: string): string {
  return [
    prompt,
    "",
    "The current run is not exhausted. Be creative and try different approaches. Use any context-management tools available to you. Continue working instead of returning a final answer.",
  ].join("\n");
}

function goalContinuation(prompt: string, feedback: string): string {
  return [
    prompt,
    "",
    "The independent goal evaluator determined that the goal is not complete.",
    "",
    keepTail(feedback, MAX_FEEDBACK_LENGTH),
    "",
    "Continue working on the goal. Address the evidence-based gaps, then verify your work before returning.",
  ].join("\n");
}

function makeTask(parsed: TaskRequest): ActiveTask {
  const base = {
    prompt: parsed.prompt,
    runs: 0,
    settling: false,
    stallTimeout: parsed.stallTimeout,
    controller: new AbortController(),
  };
  if (parsed.kind === "oracle")
    return { ...base, kind: "oracle", verify: parsed.verify! };
  if (parsed.kind === "focus")
    return { ...base, kind: "focus", limit: parsed.limit };
  return { ...base, kind: "goal", phase: "planning" };
}

function runLabel(task: ActiveTask, run: number): string {
  if (task.kind === "focus" && task.limit) return `${run}/${task.limit}`;
  return String(run);
}

type StallRun =
  | { kind: "idle" }
  | { kind: "dispatched"; task: ActiveTask; prompt: string }
  | { kind: "starting" | "running"; task: ActiveTask };

type StallState =
  | StallRun
  | { kind: "paused"; run: StallRun }
  | {
      kind: "monitoring";
      task: ActiveTask;
      timeout: ReturnType<typeof setTimeout>;
      signal: AbortSignal | undefined;
    };

class StallWatcher {
  private state: StallState = { kind: "idle" };
  private discardedRecovery: string | null = null;

  constructor(
    pi: ExtensionAPI,
    private readonly onStall: (ctx: ExtensionContext, task: ActiveTask) => void,
  ) {
    // Pi can deliver unrelated chat before a prompt sent during settlement.
    pi.on("input", (event) => {
      if (event.streamingBehavior !== undefined) return;
      const run = this.run;
      if (run.kind === "starting") this.setRun({ kind: "idle" });
      if (event.source !== "extension") return;

      if (run.kind === "dispatched" && event.text === run.prompt) {
        // Pi has received the prompt Task sent. before_agent_start claims the run.
        this.setRun({ kind: "starting", task: run.task });
      } else if (event.text === this.discardedRecovery) {
        // /task cancel can leave a recovery prompt in Pi's queue.
        // Drop that exact prompt once, before it starts a new run.
        this.discardedRecovery = null;
        return { action: "handled" };
      }
    });
    pi.on("before_agent_start", (event) => {
      const run = this.run;
      if (event.messageType === "user" && run.kind === "starting")
        this.setRun({ kind: "running", task: run.task });
      else if (run.kind !== "dispatched") this.setRun({ kind: "idle" });
    });
    pi.on("agent_start", (_event, ctx) => this.startTimer(ctx));
    pi.on("message_end", this.progress);
    pi.on("message_update", ({ assistantMessageEvent }) => {
      if ("delta" in assistantMessageEvent && assistantMessageEvent.delta)
        this.progress();
    });
    pi.on("tool_execution_update", ({ partialResult }) => {
      if (partialResult?.content?.length) this.progress();
    });
    pi.on("tool_execution_end", this.progress);
    pi.on("ui_prompt_start", () => {
      const run = this.run;
      this.transition({
        kind: "paused",
        run:
          run.kind === "monitoring" ? { kind: "running", task: run.task } : run,
      });
    });
    pi.on("ui_prompt_end", (_event, ctx) => {
      if (this.state.kind === "paused") this.transition(this.state.run);
      this.startTimer(ctx);
    });
    pi.on("session_shutdown", () => {
      this.reset();
      if (this.state.kind === "paused") this.transition({ kind: "idle" });
    });
  }

  trackDispatch(task: ActiveTask, prompt: string) {
    if (!task.stallTimeout) return;
    this.setRun({ kind: "dispatched", task, prompt });
  }

  get recoveryQueued(): boolean {
    const run = this.run;
    return run.kind === "dispatched" && run.prompt.startsWith(STALL_RECOVERY);
  }

  reset() {
    const run = this.run;
    if (run.kind === "dispatched" && run.prompt.startsWith(STALL_RECOVERY))
      this.discardedRecovery = run.prompt;
    this.setRun({ kind: "idle" });
  }

  settle() {
    const run = this.run;
    if (run.kind === "running" || run.kind === "monitoring")
      this.setRun({ kind: "idle" });
  }

  private get run() {
    return this.state.kind === "paused" ? this.state.run : this.state;
  }

  private setRun(run: StallRun) {
    this.transition(
      this.state.kind === "paused" ? { kind: "paused", run } : run,
    );
  }

  private transition(next: StallState) {
    if (this.state.kind === "monitoring") {
      clearTimeout(this.state.timeout);
      this.state.signal?.removeEventListener("abort", this.disarm);
    }
    this.state = next;
  }

  private startTimer(ctx: ExtensionContext) {
    const state = this.state;
    if (state.kind !== "running" && state.kind !== "monitoring") return;
    const { task } = state;
    if (!task.stallTimeout || task.pendingPrompt) return;
    const signal = ctx.signal;
    if (signal?.aborted) {
      this.disarm();
      return;
    }
    const timeout = setTimeout(() => {
      if (this.state.kind !== "monitoring" || this.state.timeout !== timeout)
        return;
      this.disarm();
      if (!ctx.isIdle()) this.onStall(ctx, task);
    }, task.stallTimeout.ms).unref();
    this.transition({ kind: "monitoring", task, timeout, signal });
    signal?.addEventListener("abort", this.disarm, { once: true });
  }

  private progress = () => {
    if (this.state.kind === "monitoring") this.state.timeout.refresh();
  };

  private disarm = () => {
    if (this.state.kind === "monitoring")
      this.setRun({ kind: "running", task: this.state.task });
  };
}

export default function taskExtension(
  pi: ExtensionAPI,
  options: TaskOptions = {},
): void {
  // Goal evaluators may inherit the package's extension paths. They should not
  // expose /task recursively inside the checker process.
  if (process.env.PI_TASK_GOAL_CHILD === "1") return;

  const launchCwd = process.cwd();
  const launchArgv = process.argv.slice(2);
  const goalCheckerFactory = options.goalCheckerFactory ?? createGoalChecker;
  let startupProvider: string | undefined;
  let task: ActiveTask | null = null;
  let configuration: object | undefined;

  const notify = (
    ctx: ExtensionContext,
    message: string,
    type: "info" | "warning" | "error" = "info",
  ) => {
    if (ctx.hasUI) ctx.ui.notify(message, type);
  };

  const setStatus = (ctx: ExtensionContext, text?: string) => {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(
      "task",
      text === undefined ? undefined : ctx.ui.theme.fg("accent", text),
    );
  };

  const reviewerStatus = (ctx: ExtensionContext, phase: string) =>
    setStatus(
      ctx,
      `↻ task goal ${phase}${ctx.mode === "tui" ? ` · ${REVIEWER_KEY_HINT} reviewer` : ""}`,
    );

  const dispose = (active: ActiveTask) => {
    watcher.reset();
    active.controller.abort();
    if (active.kind === "goal") {
      active.display?.clear();
      if (active.checker) void active.checker.dispose().catch(() => {});
    }
  };

  const stop = (
    ctx: ExtensionContext,
    active: ActiveTask,
    message: string,
    type: "info" | "warning" | "error" = "info",
  ) => {
    if (task !== active) return;
    task = null;
    dispose(active);
    notify(ctx, message, type);
    setStatus(ctx);
  };

  const watcher = new StallWatcher(pi, (ctx, active) => {
    if (task !== active || !active.stallTimeout) return;
    const { label } = active.stallTimeout;
    active.pendingPrompt = `${STALL_RECOVERY} The task made no progress for ${label}, so Pi interrupted the run. Check what completed and continue from there. If a tool was stuck, try a bounded alternative or give it an explicit timeout.`;
    notify(
      ctx,
      `Task ${active.kind}: no progress for ${label}. Interrupting to recover.`,
      "warning",
    );
    ctx.abort();
  });

  const setWorkingStatus = (
    ctx: ExtensionContext,
    active: ActiveTask,
    run: number,
  ) => {
    if (active.kind === "goal") reviewerStatus(ctx, runLabel(active, run));
    else setStatus(ctx, `↻ task ${active.kind} ${runLabel(active, run)}`);
  };

  const compactFocus = async (
    ctx: ExtensionContext,
    active: FocusTask,
  ): Promise<boolean> => {
    const usage = ctx.getContextUsage();
    if (usage?.percent === null || usage?.percent === undefined) return true;
    if (usage.percent < FOCUS_COMPACT_PERCENT) return true;

    setStatus(ctx, `↻ task focus compacting (${Math.round(usage.percent)}%)`);
    try {
      await new Promise<void>((resolve, reject) => {
        ctx.compact({
          customInstructions:
            "Preserve the active focus task exactly, plus all attempted approaches, concrete findings, constraints, modified files, failures, and promising next experiments so creative work can continue after compaction.",
          onComplete: () => resolve(),
          onError: reject,
        });
      });
      return task === active;
    } catch (error) {
      if (task === active)
        stop(
          ctx,
          active,
          `Task focus: compaction failed — ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      return false;
    }
  };

  pi.on("session_start", (event, ctx) => {
    if (event.reason === "startup") startupProvider ??= ctx.model?.provider;
  });

  // Chat may start another run while a verifier is still running. Hold task
  // prompts locally until idle so /task cancel can discard pending work too.
  const sendPrompt = (
    ctx: ExtensionContext,
    active: ActiveTask,
    prompt: string,
  ) => {
    if (!ctx.isIdle()) {
      active.pendingPrompt = prompt;
      return;
    }
    active.pendingPrompt = undefined;
    watcher.trackDispatch(active, prompt);
    pi.sendUserMessage(prompt);
  };

  const settleTask = async (
    ctx: ExtensionContext,
    active: ActiveTask,
    aborted: boolean,
  ) => {
    if (aborted) {
      if (
        !active.stallTimeout ||
        !active.pendingPrompt?.startsWith(STALL_RECOVERY)
      )
        notify(
          ctx,
          `Task ${active.kind}: agent run interrupted; resuming. Use /task cancel to cancel the task.`,
          "warning",
        );
      setWorkingStatus(ctx, active, active.runs + 1);
      sendPrompt(ctx, active, active.pendingPrompt ?? active.prompt);
      return;
    }

    active.runs += 1;

    if (active.kind === "oracle") {
      setStatus(
        ctx,
        `↻ task oracle verifying (${runLabel(active, active.runs)})`,
      );
      const result = await pi.exec("bash", ["-c", active.verify], {
        cwd: ctx.cwd,
        timeout: VERIFY_TIMEOUT_MS,
        signal: active.controller.signal,
      });
      if (task !== active) return;
      if (result.killed) {
        stop(
          ctx,
          active,
          `Task oracle: verification timed out after ${VERIFY_TIMEOUT_MS / 1000}s`,
          "error",
        );
        return;
      }
      if (result.code === 0) {
        stop(
          ctx,
          active,
          `Task oracle: verification passed after ${active.runs} run(s)`,
        );
        return;
      }

      setWorkingStatus(ctx, active, active.runs + 1);
      // The oracle's output is deliberately not fed to the implementing agent.
      // Repeating the original task keeps the loop focused on the user's goal.
      sendPrompt(ctx, active, active.prompt);
      return;
    }

    if (active.kind === "focus") {
      if (active.limit !== undefined && active.runs >= active.limit) {
        stop(
          ctx,
          active,
          `Task focus: reached the limit of ${active.limit} run(s)`,
        );
        return;
      }
      if (!(await compactFocus(ctx, active)) || task !== active) return;
      setWorkingStatus(ctx, active, active.runs + 1);
      sendPrompt(ctx, active, focusContinuation(active.prompt));
      return;
    }

    if (!active.checker) {
      stop(ctx, active, "Task goal: checker is unavailable", "error");
      return;
    }
    active.phase = "checking";
    reviewerStatus(ctx, `checking (${active.runs})`);
    try {
      const decision = await active.checker.evaluate(active.controller.signal);
      if (task !== active) return;
      if (decision.complete) {
        stop(
          ctx,
          active,
          `Task goal: independently verified after ${active.runs} run(s)`,
        );
        return;
      }
      active.phase = "working";
      setWorkingStatus(ctx, active, active.runs + 1);
      sendPrompt(
        ctx,
        active,
        goalContinuation(active.prompt, decision.feedback),
      );
    } catch (error) {
      if (task === active)
        stop(
          ctx,
          active,
          `Task goal: checker failed — ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
    }
  };

  pi.on("agent_settled", (event, ctx) => {
    watcher.settle();
    const active = task;
    // Ignore incidental chat runs during planning and serialize verification
    // across runs, including when chat finishes during a checker operation.
    if (
      !active ||
      active.settling ||
      watcher.recoveryQueued ||
      (active.kind === "goal" && active.phase === "planning")
    )
      return;
    let watcherPending = false;
    pi.events.emit("watcher-await:has-pending-work", (pending: boolean) => {
      watcherPending ||= pending;
    });
    if (watcherPending) {
      setStatus(ctx, `↻ task ${active.kind} waiting for watcher jobs`);
      return;
    }
    if (!event.aborted && active.pendingPrompt !== undefined) {
      sendPrompt(ctx, active, active.pendingPrompt);
      return;
    }
    active.settling = true;
    const settling = settleTask(ctx, active, event.aborted).finally(() => {
      active.settling = false;
    });
    // Pi defers prompt/command input until agent_settled handlers finish. Let
    // interactive/RPC sessions accept chat and /task cancel during review.
    if (active.kind === "goal" && ctx.hasUI) {
      void settling.catch((error) => {
        stop(ctx, active, `Task goal: ${String(error)}`, "error");
      });
      return;
    }
    return settling;
  });

  pi.on("session_shutdown", () => {
    configuration = undefined;
    const active = task;
    task = null;
    if (active) dispose(active);
  });

  const showReviewer = async (ctx: ExtensionContext, warn = false) => {
    if (!ctx.hasUI || ctx.mode !== "tui") {
      if (warn)
        notify(ctx, "Task: the reviewer view needs a terminal UI.", "warning");
      return;
    }
    if (task?.kind !== "goal" || !task.display) {
      if (warn) notify(ctx, "Task: no goal reviewer is active.", "warning");
      return;
    }
    await task.display.toggle();
  };

  pi.registerShortcut(REVIEWER_SHORTCUT, {
    description: "Attach to or detach from goal reviewer output",
    handler: (ctx) => showReviewer(ctx),
  });

  const startTask = (request: TaskRequest, ctx: ExtensionContext) => {
    const active = makeTask(request);
    task = active;

    if (active.kind === "oracle") {
      notify(
        ctx,
        `Task oracle: starting (verify: ${active.verify}). Use /task cancel to cancel.`,
      );
      setWorkingStatus(ctx, active, 1);
      sendPrompt(ctx, active, active.prompt);
      return;
    }

    if (active.kind === "focus") {
      notify(
        ctx,
        `Task focus: starting${active.limit ? ` (limit ${active.limit} runs)` : ""}. Use /task cancel to cancel.`,
      );
      setWorkingStatus(ctx, active, 1);
      sendPrompt(ctx, active, active.prompt);
      return;
    }

    if (!ctx.model) {
      stop(ctx, active, "Task goal: no active model is available", "error");
      return;
    }

    const reviewer = request.reviewer ?? {
      model: ctx.model,
      thinkingLevel: ctx.thinkingLevel,
    };
    notify(
      ctx,
      `Task goal: ${modelLabel(reviewer.model)} will create an independent verification checklist before implementation starts. Use /task cancel to cancel.`,
    );
    reviewerStatus(ctx, "planning");
    active.display = createGoalStreamDisplay(ctx);
    const planning = startReviewer(ctx, active, reviewer);
    // Return control to the interactive input loop immediately. In
    // non-interactive modes keep the caller alive while planning runs.
    if (!ctx.hasUI) return planning;
    void planning;
  };

  const startReviewer = async (
    ctx: ExtensionContext,
    active: GoalTask,
    { model, thinkingLevel }: NonNullable<TaskRequest["reviewer"]>,
  ) => {
    try {
      const launchArgs =
        options.launchArgs ??
        inheritedArgs(launchArgv, launchCwd, model.provider, startupProvider);
      const checker = await goalCheckerFactory({
        cwd: ctx.cwd,
        prompt: active.prompt,
        model: { provider: model.provider, id: model.id },
        thinkingLevel,
        projectTrusted: ctx.isProjectTrusted(),
        launchArgs,
        onUpdate: (update) => active.display?.update(update),
      });
      if (task !== active) {
        await checker.dispose();
        return;
      }
      active.checker = checker;
      await checker.initialize(active.controller.signal);
      if (task !== active) return;
      active.phase = "working";
      setWorkingStatus(ctx, active, 1);
      sendPrompt(ctx, active, active.prompt);
    } catch (error) {
      if (task === active)
        stop(
          ctx,
          active,
          `Task goal: could not initialize checker — ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
    }
  };

  pi.registerCommand("task", {
    description:
      "Run an oracle, focus, or independently reviewed goal task. Omit arguments for guided setup.",
    getArgumentCompletions: (prefix) =>
      [
        { value: "configure", description: "Open guided task setup" },
        {
          value: "reviewer",
          description: "Open the live goal reviewer output",
        },
        {
          value: "cancel",
          description: "Cancel the active task and its reviewer or verifier",
        },
        { value: "--help", description: "Show task usage and flags" },
      ]
        .filter(({ value }) => value.startsWith(prefix))
        .map((item) => ({ ...item, label: item.value })),
    handler: async (args, ctx) => {
      const command = args.trim();
      if (command === "reviewer") return showReviewer(ctx, true);
      if (command === "cancel") {
        if (!task) {
          notify(ctx, "Task: no task is running.", "warning");
          return;
        }
        const active = task;
        stop(ctx, active, `Task ${active.kind}: cancelled`);
        if (!ctx.isIdle()) ctx.abort();
        return;
      }
      if (command === "--help") {
        notify(ctx, USAGE);
        return;
      }
      if (task) {
        notify(
          ctx,
          "Task: a task is already running. Use /task cancel to cancel it first.",
          "warning",
        );
        return;
      }
      if (configuration) {
        notify(ctx, "Task: configuration is already open.", "warning");
        return;
      }
      if (!command || command === "configure") {
        if (!ctx.hasUI) return;
        const wizard = (configuration = {});
        let request: TaskRequest | undefined;
        try {
          request = await configureTask(ctx);
          if (configuration !== wizard) return;
        } finally {
          if (configuration === wizard) configuration = undefined;
        }
        if (request) await startTask(request, ctx);
        return;
      }

      const parsed = parseTaskArgs(args);
      if (!parsed.ok) {
        notify(ctx, `Task: ${parsed.error}\n\n${USAGE}`, "warning");
        return;
      }
      await startTask(parsed.value, ctx);
    },
  });
}
