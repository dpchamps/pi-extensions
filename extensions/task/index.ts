/**
 * /task runs one of three event-driven autonomous loops:
 * - oracle: an external command decides whether work is complete
 * - focus: repeatedly asks the agent to keep exploring
 * - goal: an independent reviewer verifies a private checklist
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import * as ai from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseTaskArgs, type TaskKind } from "./arguments.js";
import { TaskCheckpointStore, type TaskCheckpoint } from "./checkpoint.js";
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
import { inheritedArgs } from "../../lib/pi-launch.js";

const VERIFY_TIMEOUT_MS = 10 * 60 * 1000;
const FOCUS_COMPACT_PERCENT = 60;
const MAX_FEEDBACK_LENGTH = 8000;
const IDLE_RECHECK_MS = 1000;
const EVALUATE_TOOL = "task_evaluate";
const EXTEND_TOOL = "task_extend";
const REMINDER_TYPE = "task-reminder";
const NO_PARAMETERS = Type.Object({}, { additionalProperties: false });

function envInteger(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name]?.trim();
  const value = Number(raw);
  return raw && /^\d+$/.test(raw) && value >= min && value <= max
    ? value
    : fallback;
}

interface WaitWindow {
  remindAt: number;
  dueAt: number;
  reminded: boolean;
}

interface WorkRound {
  agentFailed?: boolean;
  evaluation: "open" | "requested" | "started";
  extensions: number;
  window?: WaitWindow;
  timer?: NodeJS.Timeout;
}

function disarm(round?: WorkRound) {
  if (!round) return;
  clearTimeout(round.timer);
  round.timer = undefined;
}

function canWait(ctx: ExtensionContext) {
  // One-shot print/JSON modes don't keep a live session around after idle.
  return ctx.mode === "tui" || ctx.mode === "rpc";
}

const USAGE = [
  "Task usage:",
  "  /task [configure]                                    # configure and start a task",
  '  /task --verify "<command>" <prompt>                    # oracle (default)',
  "  /task --focus [--limit <runs>] <prompt>",
  "  /task --goal <prompt>",
  `  /task reviewer                                       # open reviewer output (${REVIEWER_KEY_HINT})`,
  "  /task cancel                                         # cancel the active task",
  "  /task resume                                         # resume the last unfinished task in this workspace",
].join("\n");

interface BaseTask {
  kind: TaskKind;
  prompt: string;
  runs: number;
  round?: WorkRound;
  pendingPrompt?: string;
  controller: AbortController;
  checkpoint: TaskCheckpoint;
  store: TaskCheckpointStore;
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
  reviewer: NonNullable<TaskRequest["reviewer"]>;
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

function makeTask(
  checkpoint: TaskCheckpoint,
  store: TaskCheckpointStore,
): ActiveTask {
  const { request } = checkpoint;
  const base = {
    prompt: request.prompt,
    runs: checkpoint.runs,
    controller: new AbortController(),
    checkpoint,
    store,
  };
  if (request.kind === "oracle")
    return { ...base, kind: "oracle", verify: request.verify };
  if (request.kind === "focus")
    return { ...base, kind: "focus", limit: request.limit };
  return {
    ...base,
    kind: "goal",
    phase: "planning",
    reviewer: request.reviewer,
  };
}

function runLabel(task: ActiveTask, run: number): string {
  if (task.kind === "focus" && task.limit) return `${run}/${task.limit}`;
  return String(run);
}

export default function taskExtension(
  pi: ExtensionAPI,
  options: TaskOptions = {},
): void {
  const isReviewer = process.env.PI_TASK_GOAL_CHILD === "1";
  let task: ActiveTask | null = null;
  let renewed = false;

  // After Pi exhausts its retries, let it retry the same turn with one fresh
  // budget. Omit only the failed response, as Pi does for its own retries.
  pi.on("agent_before_settle", async (event, ctx) => {
    const round = task?.round;
    if (!isReviewer && (!round || round.evaluation === "started")) return;
    if (round) round.agentFailed = event.outcome === "error";
    if (event.outcome !== "error" || renewed || event.continue) return;
    const entry = event.context.contextEntries.at(-1);
    if (!entry) return;
    const message = entry.messages.at(-1);
    if (message?.role !== "assistant" || ai.isContextOverflow(message)) return;
    if (!ai.isRetryableAssistantError(message)) return;
    const settings = SettingsManager.inMemory(pi.getSettings());
    const policy = settings.getRetrySettings();
    if (!policy.enabled || policy.maxRetries < 1) return;
    renewed = true;
    const signal = task?.controller.signal ?? ctx.signal;
    const delay = ai.retryDelayMs(policy, policy.maxRetries + 1);
    await sleep(delay, undefined, { signal }).catch(() => {});
    if (signal?.aborted) return;
    const targetId = entry.sourceEntry.id;
    return {
      entries: [
        ...event.entries,
        { type: "context_edit", targetId, replacement: null },
      ],
      continue: true,
    };
  });
  if (isReviewer) return;

  const launchCwd = process.cwd();
  const launchArgv = process.argv.slice(2);
  const goalCheckerFactory = options.goalCheckerFactory ?? createGoalChecker;
  // Node clamps oversized timeouts to 1 ms; validate against the hard deadline.
  const waitMs =
    envInteger("PI_TASK_WAIT_SECONDS", 90, 1, Math.floor(0x7fffffff / 1500)) *
    1000;
  const maxExtensions = envInteger(
    "PI_TASK_MAX_EXTENSIONS",
    5,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const newWindow = (now = performance.now()): WaitWindow => ({
    remindAt: now + waitMs,
    dueAt: now + 1.5 * waitMs,
    reminded: false,
  });
  let startupProvider: string | undefined;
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
    disarm(active.round);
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

  const finish = (
    ctx: ExtensionContext,
    active: ActiveTask,
    message: string,
  ) => {
    active.store.clear(active.checkpoint.id);
    stop(ctx, active, message);
  };

  const saveProgress = (
    active: ActiveTask,
    progress: Partial<
      Pick<TaskCheckpoint, "runs" | "lastPrompt" | "checklist">
    >,
  ) => {
    const checkpoint = { ...active.checkpoint, ...progress };
    active.store.update(checkpoint);
    active.checkpoint = checkpoint;
  };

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
    active.round ??= { evaluation: "open", extensions: 0 };
    pi.sendUserMessage(prompt);
  };

  const continueTask = (
    ctx: ExtensionContext,
    active: ActiveTask,
    prompt: string,
    checklist = active.checkpoint.checklist,
  ) => {
    // Only commit completed rounds. An interrupted evaluation is retried from
    // the last prompt and checklist, never from a partially updated checklist.
    saveProgress(active, { runs: active.runs, lastPrompt: prompt, checklist });
    active.round = undefined;
    setWorkingStatus(ctx, active, active.runs + 1);
    sendPrompt(ctx, active, prompt);
  };

  const evaluateTask = async (ctx: ExtensionContext, active: ActiveTask) => {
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
        finish(
          ctx,
          active,
          `Task oracle: verification passed after ${active.runs} run(s)`,
        );
        return;
      }

      // The oracle's output is deliberately not fed to the implementing agent.
      // Repeating the original task keeps the loop focused on the user's goal.
      continueTask(ctx, active, active.prompt);
      return;
    }

    if (active.kind === "focus") {
      if (active.limit !== undefined && active.runs >= active.limit) {
        finish(
          ctx,
          active,
          `Task focus: reached the limit of ${active.limit} run(s)`,
        );
        return;
      }
      if (!(await compactFocus(ctx, active)) || task !== active) return;
      continueTask(ctx, active, focusContinuation(active.prompt));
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
        finish(
          ctx,
          active,
          `Task goal: independently verified after ${active.runs} run(s)`,
        );
        return;
      }
      active.phase = "working";
      continueTask(
        ctx,
        active,
        goalContinuation(active.prompt, decision.feedback),
        decision.checklist,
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

  const ownsRound = (active: ActiveTask, round: WorkRound) =>
    task === active && active.round === round && round.evaluation !== "started";

  const waitForWatchers = (ctx: ExtensionContext, active: ActiveTask) => {
    if (!canWait(ctx)) return false;
    let pending = false;
    // The watcher replies synchronously if it is loaded in this session.
    pi.events.emit("watcher-await:has-pending-work", (reply: boolean) => {
      pending ||= reply;
    });
    if (!pending) return false;
    // Watcher notices wake Pi. Let that run settle before checking again; do
    // not start a window or renew any already-established deadline here.
    disarm(active.round);
    const phase = "waiting for watcher jobs";
    if (active.kind === "goal") reviewerStatus(ctx, phase);
    else setStatus(ctx, `↻ task ${active.kind} ${phase}`);
    return true;
  };

  const requestEvaluation = (round: WorkRound) => {
    round.evaluation = "requested";
    disarm(round);
  };

  const failTask = (
    ctx: ExtensionContext,
    active: ActiveTask,
    error: unknown,
  ) => {
    try {
      stop(
        ctx,
        active,
        `Task ${active.kind}: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } catch {
      // A bare SDK session can invalidate the UI context without a shutdown event.
      // stop() has already discarded the task and disposed its resources.
    }
  };

  function arm(
    ctx: ExtensionContext,
    active: ActiveTask,
    round: WorkRound,
    delay: number,
  ) {
    disarm(round);
    const timer = setTimeout(
      () => {
        // The handle distinguishes successive schedules in the same round.
        if (!ownsRound(active, round) || round.timer !== timer) return;
        round.timer = undefined;
        try {
          void onWaitTimer(ctx, active, round);
        } catch (error) {
          failTask(ctx, active, error);
        }
      },
      Math.max(0, Math.ceil(delay)),
    ).unref();
    round.timer = timer;
  }

  function startEvaluation(
    ctx: ExtensionContext,
    active: ActiveTask,
    round: WorkRound,
  ) {
    if (!ownsRound(active, round)) return;
    requestEvaluation(round);
    if (!ctx.isIdle()) {
      // A run will settle; manual compaction and failed preflight may not emit
      // agent_settled, so also recheck idle without moving the deadline.
      arm(ctx, active, round, IDLE_RECHECK_MS);
      return;
    }
    // Claim synchronously before the verifier/compaction/reviewer can yield.
    round.evaluation = "started";
    const evaluation = evaluateTask(ctx, active).catch((error) =>
      failTask(ctx, active, error),
    );
    // Don't hold up Pi's input and /task cancel during an interactive goal review.
    if (active.kind === "goal" && ctx.hasUI) return;
    return evaluation;
  }

  function onWaitTimer(
    ctx: ExtensionContext,
    active: ActiveTask,
    round: WorkRound,
  ) {
    if (waitForWatchers(ctx, active)) return;
    const window = round.window;
    const now = performance.now();
    if (round.evaluation === "requested" || (window && now >= window.dueAt))
      return startEvaluation(ctx, active, round);
    if (!window) return;
    if (!ctx.isIdle()) {
      arm(ctx, active, round, Math.min(IDLE_RECHECK_MS, window.dueAt - now));
      return;
    }
    if (!window.reminded && now >= window.remindAt) {
      window.reminded = true;
      // Arm the fallback before asking Pi to wake. A failed delivery or a
      // reminder with no response must still lead to evaluation.
      arm(ctx, active, round, window.dueAt - now);
      const remaining = maxExtensions - round.extensions;
      pi.sendMessage(
        {
          customType: REMINDER_TYPE,
          display: true,
          content: [
            `The active /task is waiting. Evaluation is due in ${Math.ceil((window.dueAt - now) / 1000)}s.`,
            "If ready for evaluation, call task_evaluate().",
            remaining > 0
              ? `If you're still waiting on background work, call task_extend() once to renew the wait (${remaining} remaining this round).`
              : "No wait extensions remain this round.",
          ].join(" "),
        },
        { triggerTurn: true },
      );
      return;
    }
    arm(
      ctx,
      active,
      round,
      (window.reminded ? window.dueAt : window.remindAt) - now,
    );
  }

  pi.registerTool({
    name: EVALUATE_TOOL,
    label: "Evaluate task",
    exposure: "model-only",
    description:
      "Request evaluation of the active /task at idle, after any pending watcher jobs and their results have been handled. This does not declare the task complete.",
    parameters: NO_PARAMETERS,
    async execute() {
      const round = task?.round;
      if (!round || round.evaluation === "started")
        throw new Error("There is no active task work round to evaluate.");
      requestEvaluation(round);
      return {
        content: [
          {
            type: "text",
            text: "Evaluation requested for when Pi settles without pending watcher work.",
          },
        ],
        details: undefined,
      };
    },
  });

  pi.registerTool({
    name: EXTEND_TOOL,
    label: "Extend task wait",
    exposure: "model-only",
    description:
      "Renew the active /task's fixed wait window once after a task reminder if background work is still pending. Takes no arguments.",
    parameters: NO_PARAMETERS,
    async execute() {
      const round = task?.round;
      const now = performance.now();
      if (!round || round.evaluation !== "open")
        throw new Error("There is no active task wait to extend.");
      if (round.extensions >= maxExtensions)
        throw new Error("No wait extensions remain this round.");
      if (!round.window?.reminded || now >= round.window.dueAt)
        throw new Error(
          "Extend only after a task reminder and before its deadline.",
        );
      round.extensions += 1;
      disarm(round);
      round.window = newWindow(now);
      return {
        content: [
          {
            type: "text",
            text: `Wait renewed for ${(1.5 * waitMs) / 1000}s. ${maxExtensions - round.extensions} extension(s) remaining this round.`,
          },
        ],
        details: undefined,
      };
    },
  });

  pi.on("before_agent_start", (event, ctx) => {
    const tools = event.systemPromptOptions.selectedTools.filter(
      (name) => name !== EVALUATE_TOOL && name !== EXTEND_TOOL,
    );
    const round = task?.round;
    if (canWait(ctx) && round?.evaluation === "open") {
      tools.push(EVALUATE_TOOL);
      if (round.extensions < maxExtensions) tools.push(EXTEND_TOOL);
      event.systemPromptOptions.sections.task =
        "An active /task has an independent outcome check. Call task_evaluate when your work is ready for that check. If background work is still pending, end your run without calling task_evaluate so completion can wake you. Task automatically waits for watcher_await jobs and their results. If a task reminder arrives and you're still waiting on other background work, use task_extend if available.";
    }
    event.systemPromptOptions.selectedTools = tools;
  });

  pi.on("agent_start", (_event, ctx) => {
    const active = task;
    const round = active?.round;
    if (!active || !round || !ownsRound(active, round)) return;
    // Keep the timestamps (and extension budget) across all wake-ups, including
    // the reminder's own run. agent_settled checks them before rearming.
    disarm(round);
    setWorkingStatus(ctx, active, active.runs + 1);
  });

  pi.on("agent_settled", (event, ctx) => {
    renewed = false;
    const active = task;
    if (!active || (active.kind === "goal" && active.phase === "planning"))
      return;
    const round = active.round;
    if (round?.evaluation === "started" || waitForWatchers(ctx, active)) return;
    if (!event.aborted && round?.agentFailed)
      return failTask(
        ctx,
        active,
        "agent run failed. Use /task resume to retry.",
      );
    if (
      round &&
      (round.evaluation === "requested" ||
        (round.window && performance.now() >= round.window.dueAt))
    )
      return startEvaluation(ctx, active, round);
    if (event.aborted) {
      // A run interruption is not task cancellation. Resume without checking
      // partial work unless a request/deadline already committed us to check.
      notify(
        ctx,
        `Task ${active.kind}: agent run interrupted; resuming. Use /task cancel to cancel the task.`,
        "warning",
      );
      setWorkingStatus(ctx, active, active.runs + 1);
      sendPrompt(
        ctx,
        active,
        active.pendingPrompt ?? active.checkpoint.lastPrompt,
      );
      return;
    }
    if (active.pendingPrompt !== undefined) {
      sendPrompt(ctx, active, active.pendingPrompt);
      return;
    }
    if (!round) return;
    if (!canWait(ctx)) return startEvaluation(ctx, active, round);

    const window = (round.window ??= newWindow());
    const phase = `waiting (${runLabel(active, active.runs + 1)})`;
    if (active.kind === "goal") reviewerStatus(ctx, phase);
    else setStatus(ctx, `↻ task ${active.kind} ${phase}`);
    arm(
      ctx,
      active,
      round,
      (window.reminded ? window.dueAt : window.remindAt) - performance.now(),
    );
  });

  pi.on("session_tree", (_event, ctx) => {
    configuration = undefined;
    if (task)
      stop(
        ctx,
        task,
        `Task ${task.kind}: cancelled because the session branch changed`,
        "warning",
      );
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

  const startTask = (ctx: ExtensionContext, request?: TaskRequest) => {
    const store = new TaskCheckpointStore(ctx.cwd);
    const resuming = request === undefined;
    let checkpoint: TaskCheckpoint;
    try {
      if (request === undefined) {
        const saved = store.read();
        if (!saved) {
          notify(
            ctx,
            "Task: no unfinished task to resume in this workspace.",
            "warning",
          );
          return;
        }
        checkpoint = { ...saved, id: randomUUID() };
      } else {
        const { kind, prompt } = request;
        let savedRequest: TaskCheckpoint["request"];
        if (kind === "goal") {
          const model = request.reviewer?.model ?? ctx.model;
          if (!model) {
            notify(ctx, "Task goal: no active model is available", "error");
            return;
          }
          savedRequest = {
            kind,
            prompt,
            reviewer: {
              model: { provider: model.provider, id: model.id },
              thinkingLevel: request.reviewer
                ? request.reviewer.thinkingLevel
                : ctx.thinkingLevel,
            },
          };
        } else if (kind === "oracle") {
          savedRequest = { kind, prompt, verify: request.verify! };
        } else {
          savedRequest = { kind, prompt, limit: request.limit };
        }
        checkpoint = {
          version: 1,
          id: randomUUID(),
          request: savedRequest,
          runs: 0,
          lastPrompt: prompt,
        };
      }
      // Save even before goal planning or prompt delivery: either can be interrupted.
      store.save(checkpoint);
    } catch (error) {
      notify(
        ctx,
        `Task: could not ${resuming ? "load or claim" : "save"} the task checkpoint — ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      return;
    }

    const active = makeTask(checkpoint, store);
    task = active;
    if (resuming)
      notify(ctx, `Task ${active.kind}: resuming. Use /task cancel to cancel.`);

    if (active.kind !== "goal") {
      if (!resuming) {
        const detail =
          active.kind === "oracle"
            ? ` (verify: ${active.verify})`
            : active.limit
              ? ` (limit ${active.limit} runs)`
              : "";
        notify(
          ctx,
          `Task ${active.kind}: starting${detail}. Use /task cancel to cancel.`,
        );
      }
      setWorkingStatus(ctx, active, active.runs + 1);
      sendPrompt(ctx, active, checkpoint.lastPrompt);
      return;
    }

    const { reviewer } = active;
    if (!checkpoint.checklist)
      notify(
        ctx,
        `Task goal: ${modelLabel(reviewer.model)} will create an independent verification checklist before implementation starts. Use /task cancel to cancel.`,
      );
    reviewerStatus(ctx, checkpoint.checklist ? "restoring" : "planning");
    active.display = createGoalStreamDisplay(ctx);
    const setup = startReviewer(ctx, active);
    // Keep interactive input available while the reviewer is being prepared.
    if (!ctx.hasUI) return setup;
    void setup;
  };

  const startReviewer = async (ctx: ExtensionContext, active: GoalTask) => {
    const { model, thinkingLevel } = active.reviewer;
    try {
      const launchArgs =
        options.launchArgs ??
        inheritedArgs(launchArgv, launchCwd, model.provider, startupProvider);
      const { checklist, lastPrompt } = active.checkpoint;
      const checker = await goalCheckerFactory({
        cwd: ctx.cwd,
        prompt: active.prompt,
        model: { provider: model.provider, id: model.id },
        thinkingLevel,
        projectTrusted: ctx.isProjectTrusted(),
        checklist,
        launchArgs,
        onUpdate: (update) => active.display?.update(update),
      });
      if (task !== active) {
        await checker.dispose();
        return;
      }
      active.checker = checker;
      if (checklist === undefined) {
        const initialized = await checker.initialize(active.controller.signal);
        if (task !== active) return;
        saveProgress(active, { checklist: initialized });
      } else {
        active.display?.update({
          phase: "evaluation",
          type: "checklist",
          text: checklist.trim(),
        });
      }
      active.phase = "working";
      setWorkingStatus(ctx, active, active.runs + 1);
      sendPrompt(ctx, active, lastPrompt);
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
        {
          value: "resume",
          description: "Resume the last unfinished task in this workspace",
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
        stop(
          ctx,
          active,
          `Task ${active.kind}: cancelled. Use /task resume to continue.`,
        );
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
      if (command === "resume") return startTask(ctx);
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
        if (request) await startTask(ctx, request);
        return;
      }

      const parsed = parseTaskArgs(args);
      if (!parsed.ok) {
        notify(ctx, `Task: ${parsed.error}\n\n${USAGE}`, "warning");
        return;
      }
      await startTask(ctx, parsed.value);
    },
  });
}
