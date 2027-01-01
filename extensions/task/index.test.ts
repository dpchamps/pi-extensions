import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import taskExtension from "./index.js";
import type { GoalChecker, GoalEvaluation } from "./goal-checker.js";
import { getKeybindings, type Component } from "@earendil-works/pi-tui";

type EventHandler = (event: any, ctx: ExtensionContext) => unknown;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const INITIAL_CHECKLIST = "# Checklist\n- [ ] Run integration tests\n";
const UPDATED_CHECKLIST = "# Checklist\n- [x] Run integration tests\n";

function fakeChecker(): GoalChecker {
  return {
    initialize: vi.fn(async () => INITIAL_CHECKLIST),
    evaluate: vi.fn(async () => ({
      complete: false,
      feedback: "Keep working.",
      checklist: UPDATED_CHECKLIST,
    })),
    dispose: vi.fn(async () => {}),
  };
}

function createHarness(options: Parameters<typeof taskExtension>[1] = {}) {
  const handlers = new Map<string, EventHandler[]>();
  let command:
    | {
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      }
    | undefined;
  const shortcuts = new Map<string, (ctx: ExtensionContext) => unknown>();
  const sendUserMessage = vi.fn();
  const sendMessage = vi.fn();
  const exec = vi.fn();
  const tools = new Map<string, ToolDefinition>();
  const pendingWatcherWork = vi.fn(() => false);

  const pi = {
    getSettings: () => ({ retry: { baseDelayMs: 1 } }),
    events: {
      emit: (name: string, reply: (pending: boolean) => void) => {
        if (name === "watcher-await:has-pending-work" && pendingWatcherWork())
          reply(true);
      },
    },
    on: (name: string, handler: EventHandler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      return () => {};
    },
    registerCommand: (_name: string, registered: typeof command) => {
      command = registered;
    },
    registerShortcut: (
      key: string,
      { handler }: { handler: (ctx: ExtensionContext) => unknown },
    ) => shortcuts.set(key, handler),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    sendUserMessage,
    sendMessage,
    exec,
  } as unknown as ExtensionAPI;

  taskExtension(pi, options);

  const notify = vi.fn();
  const setStatus = vi.fn();
  let overlay: Component | undefined;
  const requestRender = vi.fn();
  const theme = { fg: (_color: string, text: string) => text };
  const setWidget = vi.fn();
  const custom = vi.fn(
    (factory) =>
      new Promise((resolve) => {
        overlay = factory(
          { terminal: { rows: 30 }, requestRender },
          theme,
          getKeybindings(),
          (result: unknown) => {
            overlay = undefined;
            resolve(result);
          },
        );
      }),
  );
  const select = vi.fn();
  const input = vi.fn();
  const editor = vi.fn();
  const confirm = vi.fn();
  const model = { provider: "test", id: "model", reasoning: true };
  const getAvailable = vi.fn(() => [
    model,
    {
      provider: "another",
      id: "reviewer",
      reasoning: true,
      thinkingLevelMap: { low: null, xhigh: "xhigh" },
    },
  ]);
  const isIdle = vi.fn(() => true);
  const abort = vi.fn();
  const compact = vi.fn((compactOptions: { onComplete?: () => void }) =>
    compactOptions.onComplete?.(),
  );
  const context = {
    cwd: "/workspace",
    hasUI: true,
    mode: "tui",
    model,
    thinkingLevel: "medium",
    modelRegistry: { getAvailable },
    ui: {
      notify,
      setStatus,
      setWidget,
      custom,
      select,
      input,
      editor,
      confirm,
      theme,
    },
    getContextUsage: () => ({ tokens: 60, contextWindow: 100, percent: 60 }),
    compact,
    isIdle,
    abort,
    isProjectTrusted: () => true,
  } as unknown as ExtensionContext;

  const emit = async (name: string, event: unknown = {}) => {
    let result;
    for (const handler of handlers.get(name) ?? [])
      result = await handler(event, context);
    return result;
  };

  const callTool = (name: string) =>
    tools
      .get(name)!
      .execute(
        "call",
        {},
        undefined,
        undefined,
        context as Parameters<ToolDefinition["execute"]>[4],
      );

  return {
    command: (args: string) => command!.handler(args, context),
    emit,
    callTool,
    pendingWatcherWork,
    async completeRun() {
      await callTool("task_evaluate");
      await emit("agent_settled", { aborted: false });
    },
    context,
    sendUserMessage,
    sendMessage,
    exec,
    compact,
    notify,
    setStatus,
    setWidget,
    isIdle,
    abort,
    custom,
    select,
    input,
    editor,
    confirm,
    getAvailable,
    key: (data: string) => overlay?.handleInput?.(data),
    shortcut: (key: string) => shortcuts.get(key)?.(context),
    renderOverlay: () => overlay?.render(100).join("\n") ?? "",
  };
}

let agentDir: string;
beforeEach(() => {
  vi.restoreAllMocks();
  agentDir = mkdtempSync(join(tmpdir(), "pi-task-test-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(agentDir, { recursive: true, force: true });
});

const choose = (value: string) => (_title: string, options: string[]) =>
  options.find(
    (option) => option === value || option.startsWith(`${value} — `),
  );

describe("/task configure", () => {
  it("explains each task type when invoked with no arguments", async () => {
    const harness = createHarness();
    await harness.command("");
    expect(harness.select).toHaveBeenCalledExactlyOnceWith("Task type", [
      "oracle — Keep working until a command passes (e.g. npm test)",
      "focus — Keep exploring and iterating until you stop it or it reaches a run limit",
      "goal — Keep working until a separate reviewer verifies the result",
    ]);
    expect(harness.sendUserMessage).not.toHaveBeenCalled();
  });
  it("searches reviewer models and only starts after confirming the multiline prompt", async () => {
    const goalCheckerFactory = vi.fn(() => fakeChecker());
    const harness = createHarness({ launchArgs: [], goalCheckerFactory });
    const prompt =
      "Fix the parser's escaping.\nKeep literal `\\n` and --flags intact.";
    const approval = deferred<boolean>();
    harness.select
      .mockImplementationOnce(choose("goal"))
      .mockImplementationOnce(choose("xhigh"));
    harness.editor.mockResolvedValue(prompt);
    harness.confirm.mockReturnValue(approval.promise);

    const configuring = harness.command("configure");
    await vi.waitFor(() =>
      expect(harness.renderOverlay()).toContain("Goal reviewer model"),
    );
    expect(harness.renderOverlay()).toContain("Same as session (test/model)");
    for (const key of "reviewer") harness.key(key);
    expect(harness.renderOverlay()).not.toContain("Same as session");
    expect(harness.renderOverlay()).toContain("another/reviewer");
    harness.key("\r");
    await vi.waitFor(() =>
      expect(harness.select).toHaveBeenLastCalledWith(
        "Goal reviewer thinking level",
        [
          "medium — Moderate reasoning",
          "off — No reasoning",
          "minimal — Very brief reasoning",
          "high — Deep reasoning",
          "xhigh — Extra-high reasoning",
        ],
      ),
    );
    await vi.waitFor(() =>
      expect(harness.confirm).toHaveBeenCalledWith(
        "Start this task?",
        `Type: goal\nReviewer: another/reviewer\nThinking level: xhigh\n\n${prompt}`,
      ),
    );
    expect(goalCheckerFactory).not.toHaveBeenCalled();
    expect(harness.sendUserMessage).not.toHaveBeenCalled();
    approval.resolve(true);
    await configuring;
    await vi.waitFor(() =>
      expect(harness.sendUserMessage).toHaveBeenCalledWith(prompt),
    );
    expect(goalCheckerFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { provider: "another", id: "reviewer" },
        thinkingLevel: "xhigh",
        prompt,
      }),
    );
    expect(harness.context.model).toMatchObject({
      provider: "test",
      id: "model",
    });
    expect(harness.context.thinkingLevel).toBe("medium");
    await harness.command("cancel");
  });

  it.each([
    ["oracle", "configure"],
    ["focus", ""],
  ])(
    "confirms a configured %s task and skips model selection (/task %s)",
    async (kind, args) => {
      const harness = createHarness({ launchArgs: [] });
      const verifier = 'printf "%s" "it\'s quoted"';
      harness.select.mockImplementationOnce(choose(kind));
      harness.input.mockResolvedValue(kind === "oracle" ? verifier : "1");
      harness.editor.mockResolvedValue("Baseline prompt");
      harness.confirm.mockResolvedValue(true);
      harness.exec.mockResolvedValue({ code: 0, killed: false });
      await harness.command(args);
      expect(harness.getAvailable).not.toHaveBeenCalled();
      expect(harness.sendUserMessage).toHaveBeenCalledWith("Baseline prompt");
      await harness.completeRun();
      if (kind === "oracle")
        expect(harness.exec).toHaveBeenCalledWith(
          "bash",
          ["-c", verifier],
          expect.anything(),
        );
      else
        expect(harness.notify).toHaveBeenLastCalledWith(
          "Task focus: reached the limit of 1 run(s)",
          "info",
        );
    },
  );

  it("does not start a task when confirmation is declined", async () => {
    const harness = createHarness();
    harness.select.mockImplementationOnce(choose("focus"));
    harness.input.mockResolvedValue("");
    harness.editor.mockResolvedValue("Don't execute");
    harness.confirm.mockResolvedValue(false);
    await harness.command("configure");
    expect(harness.sendUserMessage).not.toHaveBeenCalled();
    await harness.command("--focus another prompt");
    expect(harness.sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      "another prompt",
    );
  });

  it("keeps the session model available in the RPC picker", async () => {
    const goalCheckerFactory = vi.fn(() => fakeChecker());
    const harness = createHarness({ launchArgs: [], goalCheckerFactory });
    Object.assign(harness.context, { mode: "rpc" });
    harness.select
      .mockImplementationOnce(choose("goal"))
      .mockResolvedValueOnce("Same as session (test/model)")
      .mockImplementationOnce(choose("low"));
    harness.input.mockResolvedValue("Goal prompt");
    harness.confirm.mockResolvedValue(true);
    await harness.command("configure");
    expect(harness.select).toHaveBeenNthCalledWith(2, "Goal reviewer model", [
      "Same as session (test/model)",
      "another/reviewer",
    ]);
    expect(goalCheckerFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { provider: "test", id: "model" },
        thinkingLevel: "low",
      }),
    );
    expect(harness.custom).not.toHaveBeenCalled();
    await harness.command("cancel");
  });

  it("offers only off for a non-reasoning reviewer and exits if the choice is cancelled", async () => {
    const goalCheckerFactory = vi.fn(() => fakeChecker());
    const harness = createHarness({ launchArgs: [], goalCheckerFactory });
    Object.assign(harness.context, { mode: "rpc" });
    harness.getAvailable.mockReturnValue([
      { provider: "another", id: "reviewer", reasoning: false },
    ]);
    harness.select
      .mockImplementationOnce(choose("goal"))
      .mockResolvedValueOnce("another/reviewer");
    await harness.command("configure");
    expect(harness.select).toHaveBeenLastCalledWith(
      "Goal reviewer thinking level",
      ["off — No reasoning"],
    );
    expect(harness.input).not.toHaveBeenCalled();
    expect(goalCheckerFactory).not.toHaveBeenCalled();
  });
});

describe("task wait protocol", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.stubEnv("PI_TASK_WAIT_SECONDS", undefined);
    vi.stubEnv("PI_TASK_MAX_EXTENSIONS", undefined);
  });

  const settle = (harness: ReturnType<typeof createHarness>) =>
    harness.emit("agent_settled", { aborted: false });

  async function waitingOracle() {
    const harness = createHarness();
    harness.exec.mockResolvedValue({ code: 0, killed: false });
    await harness.command('--verify "true" deploy');
    await settle(harness);
    return harness;
  }

  it("reminds at 90s and evaluates at 135s even if the reminder never wakes a run", async () => {
    const harness = await waitingOracle();
    await vi.advanceTimersByTimeAsync(89_999);
    expect(harness.sendMessage).not.toHaveBeenCalled();
    expect(harness.exec).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        customType: "task-reminder",
        content: expect.stringContaining("5 remaining this round"),
      }),
      { triggerTurn: true },
    );
    await vi.advanceTimersByTimeAsync(44_999);
    expect(harness.exec).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.exec).toHaveBeenCalledOnce();
    expect(harness.notify).toHaveBeenLastCalledWith(
      "Task oracle: verification passed after 1 run(s)",
      "info",
    );
  });

  it("starts the bounded wait only after watcher work and its wake settle", async () => {
    const harness = createHarness();
    harness.exec.mockResolvedValue({ code: 0, killed: false });
    harness.pendingWatcherWork.mockReturnValue(true);
    await harness.command('--verify "true" deploy');
    await settle(harness);
    expect(harness.setStatus).toHaveBeenLastCalledWith(
      "task",
      "↻ task oracle waiting for watcher jobs",
    );
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(harness.sendMessage).not.toHaveBeenCalled();
    expect(harness.exec).not.toHaveBeenCalled();

    await harness.emit("agent_start");
    harness.pendingWatcherWork.mockReturnValue(false);
    await settle(harness);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(harness.sendMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.sendMessage).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(harness.exec).toHaveBeenCalledOnce();
  });

  it.each(["requested", "due"])(
    "defers %s evaluation while watchers are pending",
    async (reason) => {
      const harness = await waitingOracle();
      await harness.emit("agent_start");
      if (reason === "requested") await harness.callTool("task_evaluate");
      else await vi.advanceTimersByTimeAsync(135_000);
      harness.pendingWatcherWork.mockReturnValue(true);
      await settle(harness);
      expect(vi.getTimerCount()).toBe(0);
      expect(harness.exec).not.toHaveBeenCalled();

      harness.pendingWatcherWork.mockReturnValue(false);
      await settle(harness);
      expect(harness.exec).toHaveBeenCalledOnce();
      expect(harness.sendMessage).not.toHaveBeenCalled();
    },
  );

  it("does not wake or evaluate from a timer when watcher work is pending", async () => {
    const harness = await waitingOracle();
    harness.pendingWatcherWork.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(135_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(harness.sendMessage).not.toHaveBeenCalled();
    expect(harness.exec).not.toHaveBeenCalled();

    harness.pendingWatcherWork.mockReturnValue(false);
    await settle(harness);
    expect(harness.exec).toHaveBeenCalledOnce();
  });

  it("disarms during work and reuses the original deadline on the next settle", async () => {
    const harness = await waitingOracle();
    await vi.advanceTimersByTimeAsync(80_000);
    harness.isIdle.mockReturnValue(false);
    await harness.emit("agent_start");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(harness.sendMessage).not.toHaveBeenCalled();
    harness.isIdle.mockReturnValue(true);
    await settle(harness);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.sendMessage).toHaveBeenCalledOnce();

    // The reminder's own run also disarms the timer, but doesn't reset it.
    harness.isIdle.mockReturnValue(false);
    await harness.emit("agent_start");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(harness.exec).not.toHaveBeenCalled();
    harness.isIdle.mockReturnValue(true);
    await settle(harness);
    expect(harness.exec).toHaveBeenCalledOnce();
    expect(harness.sendMessage).toHaveBeenCalledOnce();
  });

  it("renews one fixed window per reminder until the configured budget is spent", async () => {
    vi.stubEnv("PI_TASK_WAIT_SECONDS", "4");
    vi.stubEnv("PI_TASK_MAX_EXTENSIONS", "1");
    const harness = await waitingOracle();
    await expect(harness.callTool("task_extend")).rejects.toThrow(
      /after a task reminder/,
    );
    await vi.advanceTimersByTimeAsync(4000);
    await harness.emit("agent_start");
    await vi.advanceTimersByTimeAsync(1000);
    await expect(harness.callTool("task_extend")).resolves.toMatchObject({
      content: [{ text: expect.stringContaining("6s") }],
    });
    await expect(harness.callTool("task_extend")).rejects.toThrow(
      /No wait extensions/,
    );
    await settle(harness);
    await vi.advanceTimersByTimeAsync(3999);
    expect(harness.sendMessage).toHaveBeenCalledOnce();
    expect(harness.exec).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.sendMessage).toHaveBeenCalledTimes(2);
    expect(harness.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("No wait extensions remain"),
      }),
      expect.anything(),
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(harness.exec).toHaveBeenCalledOnce();
  });

  it("won't stack a renewal or accept it after the hard deadline with timers disarmed", async () => {
    const harness = await waitingOracle();
    await vi.advanceTimersByTimeAsync(90_000);
    await harness.emit("agent_start");
    await harness.callTool("task_extend");
    await expect(harness.callTool("task_extend")).rejects.toThrow(
      /after a task reminder/,
    );
    await settle(harness);
    await vi.advanceTimersByTimeAsync(90_000);
    await harness.emit("agent_start");
    await vi.advanceTimersByTimeAsync(45_000);
    await expect(harness.callTool("task_extend")).rejects.toThrow(
      /before its deadline/,
    );
    await settle(harness);
    expect(harness.exec).toHaveBeenCalledOnce();
  });

  it("ignores a stale hard timeout even after an explicit check opens a new round", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const harness = await waitingOracle();
    harness.exec.mockResolvedValueOnce({ code: 1, killed: false });
    await vi.advanceTimersByTimeAsync(90_000);
    const hardTimeout = timer.mock.calls.find(
      ([, delay]) => delay === 45_000,
    )?.[0];
    expect(hardTimeout).toBeTypeOf("function");
    await harness.emit("agent_start");
    await harness.callTool("task_evaluate");
    await harness.callTool("task_evaluate");
    expect(harness.exec).not.toHaveBeenCalled();
    await settle(harness);
    expect(harness.exec).toHaveBeenCalledOnce();
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
    await settle(harness);
    hardTimeout?.();
    await vi.advanceTimersByTimeAsync(89_999);
    expect(harness.sendMessage).toHaveBeenCalledOnce();
    expect(harness.exec).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(45_001);
    expect(harness.exec).toHaveBeenCalledTimes(2);
  });

  it("rechecks idle after expiry during compaction, which needn't emit agent_settled", async () => {
    const harness = await waitingOracle();
    harness.isIdle.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(135_000);
    expect(harness.exec).not.toHaveBeenCalled();
    expect(harness.sendMessage).not.toHaveBeenCalled();
    harness.isIdle.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(harness.exec).toHaveBeenCalledOnce();
  });

  it.each(["cancel", "session_shutdown", "session_tree"])(
    "discards the wait on %s",
    async (action) => {
      const harness = await waitingOracle();
      if (action === "cancel") await harness.command(action);
      else await harness.emit(action);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(200_000);
      expect(harness.sendMessage).not.toHaveBeenCalled();
      expect(harness.exec).not.toHaveBeenCalled();
    },
  );

  it("keeps immediate settlement in one-shot modes", async () => {
    const harness = createHarness();
    Object.assign(harness.context, { mode: "print", hasUI: false });
    harness.exec.mockResolvedValue({ code: 0, killed: false });
    await harness.command('--verify "true" deploy');
    await settle(harness);
    expect(harness.exec).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("/task resume", () => {
  it("restores the latest goal prompt, checklist and reviewer after session loss", async () => {
    const firstChecker = fakeChecker();
    const original = createHarness({
      launchArgs: [],
      goalCheckerFactory: () => firstChecker,
    });
    await original.command("--goal implement checkout");
    await vi.waitFor(() =>
      expect(original.sendUserMessage).toHaveBeenCalledOnce(),
    );
    await original.completeRun();
    await vi.waitFor(() =>
      expect(original.sendUserMessage).toHaveBeenCalledTimes(2),
    );
    const lastPrompt = original.sendUserMessage.mock.lastCall![0];
    expect(lastPrompt).toContain("Keep working.");
    expect(lastPrompt).not.toContain(UPDATED_CHECKLIST);
    // Drop the first runtime without giving it a shutdown event.
    const restoredChecker = fakeChecker();
    vi.mocked(restoredChecker.evaluate).mockResolvedValue({
      complete: true,
      feedback: "Verified",
      checklist: UPDATED_CHECKLIST,
    });
    const factory = vi.fn(() => restoredChecker);
    const fresh = createHarness({
      launchArgs: ["--no-mcp"],
      goalCheckerFactory: factory,
    });
    Object.assign(fresh.context, {
      model: { provider: "next", id: "different" },
      thinkingLevel: "low",
      isProjectTrusted: () => false,
    });
    await fresh.emit("session_start", { reason: "startup" });
    expect(factory).not.toHaveBeenCalled();
    await fresh.command("resume");
    expect(factory).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        prompt: "implement checkout",
        model: { provider: "test", id: "model" },
        thinkingLevel: "medium",
        checklist: UPDATED_CHECKLIST,
        projectTrusted: false,
        launchArgs: ["--no-mcp"],
      }),
    );
    expect(restoredChecker.initialize).not.toHaveBeenCalled();
    expect(restoredChecker.evaluate).not.toHaveBeenCalled();
    expect(fresh.sendUserMessage).toHaveBeenCalledExactlyOnceWith(lastPrompt);

    const viewing = fresh.command("reviewer");
    expect(fresh.renderOverlay()).toContain("- [x] Run integration tests");
    fresh.key("\x1b");
    await viewing;
    await fresh.completeRun();
    expect(restoredChecker.evaluate).toHaveBeenCalledOnce();
    expect(fresh.notify).toHaveBeenLastCalledWith(
      "Task goal: independently verified after 2 run(s)",
      "info",
    );
    await fresh.command("resume");
    expect(fresh.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("no unfinished task"),
      "warning",
    );
    expect(fresh.sendUserMessage).toHaveBeenCalledOnce();
    await original.emit("session_shutdown");
  });

  it("keeps the accepted checklist when a cancelled check returns late", async () => {
    const cancelled = deferred<GoalEvaluation>();
    const oldChecker = fakeChecker();
    vi.mocked(oldChecker.evaluate).mockReturnValue(cancelled.promise);
    const restoredChecker = fakeChecker();
    const factory = vi
      .fn()
      .mockReturnValueOnce(oldChecker)
      .mockReturnValueOnce(restoredChecker);
    const harness = createHarness({
      launchArgs: [],
      goalCheckerFactory: factory,
    });
    await harness.command("--goal original prompt");
    await vi.waitFor(() =>
      expect(harness.sendUserMessage).toHaveBeenCalledOnce(),
    );
    await harness.completeRun();
    const signal = vi.mocked(oldChecker.evaluate).mock.calls[0][0];
    await harness.command("cancel");
    expect(signal.aborted).toBe(true);
    expect(oldChecker.dispose).toHaveBeenCalledOnce();
    await harness.command("resume");
    cancelled.resolve({
      complete: false,
      feedback: "Late gaps",
      checklist: UPDATED_CHECKLIST,
    });
    expect(factory).toHaveBeenLastCalledWith(
      expect.objectContaining({ checklist: INITIAL_CHECKLIST }),
    );
    expect(restoredChecker.initialize).not.toHaveBeenCalled();
    expect(harness.sendUserMessage.mock.calls).toEqual([
      ["original prompt"],
      ["original prompt"],
    ]);
    await harness.completeRun();
    expect(restoredChecker.evaluate).toHaveBeenCalledOnce();
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("Keep working."),
    );
    await harness.command("cancel");
  });

  it("restarts interrupted planning before replaying the goal prompt", async () => {
    const blocked = deferred<string>();
    const oldChecker = fakeChecker();
    vi.mocked(oldChecker.initialize).mockReturnValue(blocked.promise);
    const factory = vi.fn(() => fakeChecker()).mockReturnValueOnce(oldChecker);
    const original = createHarness({
      launchArgs: [],
      goalCheckerFactory: factory,
    });
    await original.command("--goal original prompt");
    await original.emit("session_shutdown");
    blocked.resolve(INITIAL_CHECKLIST);
    expect(original.sendUserMessage).not.toHaveBeenCalled();
    const fresh = createHarness({
      launchArgs: [],
      goalCheckerFactory: factory,
    });
    await fresh.command("resume");
    expect(factory).toHaveBeenLastCalledWith(
      expect.objectContaining({ checklist: undefined }),
    );
    expect(factory.mock.results[1].value.initialize).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(fresh.sendUserMessage).toHaveBeenCalledExactlyOnceWith(
        "original prompt",
      ),
    );
    await fresh.command("cancel");
  });

  it("restores a focus continuation and its remaining run budget", async () => {
    const harness = createHarness();
    await harness.command("--focus --limit 2 find alternatives");
    await harness.completeRun();
    const continuation = harness.sendUserMessage.mock.lastCall![0];
    expect(continuation).toContain("Be creative");
    await harness.command("cancel");
    await harness.command("resume");
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith(continuation);
    await harness.completeRun();
    expect(harness.notify).toHaveBeenLastCalledWith(
      "Task focus: reached the limit of 2 run(s)",
      "info",
    );
    await harness.command("resume");
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(3);
  });

  it("does not discard a newer task when an older session completes", async () => {
    const older = createHarness();
    older.exec.mockResolvedValue({ code: 0, killed: false });
    await older.command('--verify "npm test" older task');
    const newer = createHarness();
    await newer.command("--focus newer task");
    await newer.emit("session_shutdown");
    await older.completeRun();
    await older.command("resume");
    expect(older.sendUserMessage).toHaveBeenLastCalledWith("newer task");
    await older.command("cancel");
  });

  it("restores the oracle in the same workspace only", async () => {
    const original = createHarness();
    await original.command('--verify "npm test" fix the tests');
    await original.emit("session_tree");
    const unrelated = createHarness();
    Object.assign(unrelated.context, { cwd: "/other-workspace" });
    await unrelated.command("resume");
    expect(unrelated.sendUserMessage).not.toHaveBeenCalled();
    const fresh = createHarness();
    await fresh.command("resume");
    expect(fresh.sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      "fix the tests",
    );
    await fresh.command("resume");
    expect(fresh.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("already running"),
      "warning",
    );
    fresh.exec.mockResolvedValue({ code: 0, killed: false });
    await fresh.completeRun();
    expect(fresh.exec).toHaveBeenCalledExactlyOnceWith(
      "bash",
      ["-c", "npm test"],
      expect.objectContaining({ cwd: "/workspace" }),
    );
    await fresh.command("resume");
    expect(fresh.sendUserMessage).toHaveBeenCalledOnce();
  });
});

describe("task loops", () => {
  it("renews Pi's retries once, then preserves the failed round for resume", async () => {
    const harness = createHarness();
    await harness.command("--focus --limit 1 inspect the workspace");
    await harness.callTool("task_evaluate");
    const message = {
      role: "assistant",
      stopReason: "error",
      errorMessage: "503",
    };
    const failed = { sourceEntry: { id: "failed" }, messages: [message] };
    const event = {
      outcome: "error",
      entries: [],
      context: { contextEntries: [failed] },
    };
    const fail = () => harness.emit("agent_before_settle", event);
    expect(await fail()).toMatchObject({ continue: true });
    expect(await fail()).toBeUndefined();
    await harness.emit("agent_settled", { aborted: false });
    await harness.command("resume");
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it("repeats the exact oracle prompt after a non-zero verifier exit", async () => {
    const harness = createHarness({ launchArgs: [] });
    harness.exec
      .mockResolvedValueOnce({
        stdout: "failure details",
        stderr: "",
        code: 1,
        killed: false,
      })
      .mockResolvedValueOnce({
        stdout: "",
        stderr: "",
        code: 0,
        killed: false,
      });

    await harness.command('--verify "npm test" fix the tests');
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith("fix the tests");

    await harness.completeRun();
    expect(harness.exec).toHaveBeenCalledWith(
      "bash",
      ["-c", "npm test"],
      expect.objectContaining({
        cwd: "/workspace",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith("fix the tests");
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);

    await harness.completeRun();
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(harness.notify).toHaveBeenLastCalledWith(
      "Task oracle: verification passed after 2 run(s)",
      "info",
    );
  });

  it("compacts focus at 60 percent before sending the continuation", async () => {
    const order: string[] = [];
    const harness = createHarness({ launchArgs: [] });
    harness.compact.mockImplementation(
      (options: { onComplete?: () => void }) => {
        order.push("compact");
        options.onComplete?.();
      },
    );
    harness.sendUserMessage.mockImplementation(() => order.push("send"));

    await harness.command("--focus --limit 2 explore alternatives");
    order.length = 0;
    await harness.completeRun();

    expect(order).toEqual(["compact", "send"]);
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
      expect.stringContaining(
        "The current run is not exhausted. Be creative and try different approaches.",
      ),
    );
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("explore alternatives"),
    );

    await harness.completeRun();
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(harness.notify).toHaveBeenLastCalledWith(
      "Task focus: reached the limit of 2 run(s)",
      "info",
    );
  });

  it("initializes a goal checker before starting and uses its independent decision", async () => {
    const order: string[] = [];
    let streamUpdate: ((update: any) => void) | undefined;
    const checker: GoalChecker = {
      initialize: vi.fn(async () => {
        order.push("initialize");
        streamUpdate?.({
          phase: "planning",
          type: "text",
          text: "Inspecting the repository…",
        });
        streamUpdate?.({
          phase: "planning",
          type: "checklist",
          text: INITIAL_CHECKLIST,
        });
        return INITIAL_CHECKLIST;
      }),
      evaluate: vi
        .fn()
        .mockImplementationOnce(async () => {
          order.push("evaluate-incomplete");
          return {
            complete: false,
            feedback: "The integration test still fails.",
            checklist: UPDATED_CHECKLIST,
          };
        })
        .mockImplementationOnce(async () => {
          order.push("evaluate-complete");
          return {
            complete: true,
            feedback: "All checks pass.",
            checklist: UPDATED_CHECKLIST,
          };
        }),
      dispose: vi.fn(async () => {
        order.push("dispose");
      }),
    };
    const harness = createHarness({
      launchArgs: [],
      goalCheckerFactory: async (config) => {
        streamUpdate = config.onUpdate;
        return checker;
      },
    });
    harness.sendUserMessage.mockImplementation(() => order.push("send"));

    await harness.command("--goal implement checkout");
    await vi.waitFor(() =>
      expect(order.slice(0, 2)).toEqual(["initialize", "send"]),
    );
    expect(harness.setWidget).not.toHaveBeenCalled();
    expect(harness.custom).not.toHaveBeenCalled();
    expect(harness.setStatus).toHaveBeenLastCalledWith(
      "task",
      expect.stringContaining("Ctrl+Alt+R reviewer"),
    );
    const viewing = harness.command("reviewer");
    expect(harness.renderOverlay()).toContain("Goal planner (following)");
    expect(harness.renderOverlay()).toContain("- [ ] Run integration tests");
    harness.key("\x1b");
    await viewing;

    await harness.completeRun();
    expect(order).toContain("evaluate-incomplete");
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("The integration test still fails."),
    );

    await harness.completeRun();
    await vi.waitFor(() => expect(checker.dispose).toHaveBeenCalledOnce());
    expect(order).toContain("evaluate-complete");
    expect(harness.notify).toHaveBeenLastCalledWith(
      "Task goal: independently verified after 2 run(s)",
      "info",
    );
  });

  it("keeps verification alive through chat and aborts it only on /task cancel", async () => {
    const harness = createHarness({ launchArgs: [] });
    harness.exec.mockImplementation(
      async (_command, _args, options: { signal: AbortSignal }) =>
        await new Promise((resolve) => {
          options.signal.addEventListener(
            "abort",
            () => resolve({ stdout: "", stderr: "", code: 1, killed: true }),
            { once: true },
          );
        }),
    );

    await harness.command('--verify "sleep 10" keep going');
    await harness.callTool("task_evaluate");
    const settling = harness.emit("agent_settled", { aborted: false });
    const signal = harness.exec.mock.calls[0][2].signal as AbortSignal;
    await harness.emit("input", { source: "interactive" });
    await harness.emit("input", { source: "rpc" });
    expect(signal.aborted).toBe(false);
    await harness.emit("agent_settled", { aborted: false });
    expect(harness.exec).toHaveBeenCalledOnce();

    await harness.command("cancel");
    await settling;

    expect(signal.aborted).toBe(true);
    expect(harness.notify).toHaveBeenCalledWith(
      "Task oracle: cancelled. Use /task resume to continue.",
      "info",
    );
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    '--verify "false" original goal',
    "--focus original goal",
    "--goal original goal",
  ])("keeps %s active when ordinary chat is submitted", async (args) => {
    const checker = fakeChecker();
    const harness = createHarness({
      launchArgs: [],
      goalCheckerFactory: () => checker,
    });
    harness.exec.mockResolvedValue({ code: 1, killed: false });
    await harness.command(args);
    await harness.emit("input", {
      source: "interactive",
      text: "Here is more context",
    });
    await harness.command("--focus another task");
    expect(harness.notify).toHaveBeenLastCalledWith(
      "Task: a task is already running. Use /task cancel to cancel it first.",
      "warning",
    );
    await harness.completeRun();
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(checker.dispose).not.toHaveBeenCalled();
    await harness.command("cancel");
  });

  it.each([
    '--verify "false" original goal',
    "--focus original goal",
    "--goal original goal",
  ])(
    "resumes %s after a run interruption instead of cancelling it",
    async (args) => {
      const checker = fakeChecker();
      const harness = createHarness({
        launchArgs: [],
        goalCheckerFactory: () => checker,
      });
      await harness.command(args);
      await harness.emit("agent_settled", { aborted: true });
      expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
      expect(harness.sendUserMessage).toHaveBeenLastCalledWith("original goal");
      expect(checker.dispose).not.toHaveBeenCalled();
      expect(checker.evaluate).not.toHaveBeenCalled();
      expect(harness.exec).not.toHaveBeenCalled();
      await harness.command("--focus another task");
      expect(harness.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("already running"),
        "warning",
      );
      await harness.command("cancel");
    },
  );

  it("cancels a working task, aborts the main run, and allows a new task", async () => {
    const harness = createHarness({ launchArgs: [] });
    await harness.command("--focus keep working");
    harness.isIdle.mockReturnValue(false);
    await harness.command(" cancel ");
    expect(harness.abort).toHaveBeenCalledOnce();
    expect(harness.setStatus).toHaveBeenLastCalledWith("task", undefined);
    await harness.emit("agent_settled", { aborted: true });
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(1);
    harness.isIdle.mockReturnValue(true);
    await harness.command("--focus new goal");
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith("new goal");
    await harness.command("cancel");
  });

  it("reports cancellation without an active task without aborting chat", async () => {
    const harness = createHarness();
    harness.isIdle.mockReturnValue(false);
    await harness.command("cancel");
    expect(harness.notify).toHaveBeenLastCalledWith(
      "Task: no task is running.",
      "warning",
    );
    expect(harness.abort).not.toHaveBeenCalled();
    await harness.command("--help");
    expect(harness.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("/task cancel"),
      "info",
    );
  });

  it("allows chat during goal planning and queues implementation after the active chat run", async () => {
    const initialized = deferred<string>();
    const checker = fakeChecker();
    vi.mocked(checker.initialize).mockReturnValue(initialized.promise);
    const harness = createHarness({
      launchArgs: [],
      goalCheckerFactory: () => checker,
    });
    await harness.command("--goal original goal");
    expect(checker.initialize).toHaveBeenCalledOnce();
    await harness.emit("input", { source: "interactive" });
    await harness.emit("agent_settled", { aborted: false });
    expect(checker.evaluate).not.toHaveBeenCalled();
    expect(checker.dispose).not.toHaveBeenCalled();
    harness.isIdle.mockReturnValue(false);
    initialized.resolve(INITIAL_CHECKLIST);
    await vi.waitFor(() =>
      expect(harness.setStatus).toHaveBeenLastCalledWith(
        "task",
        expect.stringContaining("task goal 1"),
      ),
    );
    expect(harness.sendUserMessage).not.toHaveBeenCalled();
    harness.isIdle.mockReturnValue(true);
    await harness.emit("agent_settled", { aborted: false });
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith("original goal");
    expect(checker.evaluate).not.toHaveBeenCalled();
    await harness.command("cancel");
  });

  it.each(["planning", "checking"])(
    "cancels a goal during %s without a late continuation",
    async (phase) => {
      const operation = deferred<any>();
      const checker = fakeChecker();
      let signal: AbortSignal | undefined;
      const block = vi.fn((operationSignal: AbortSignal) => {
        signal = operationSignal;
        return operation.promise;
      });
      if (phase === "planning") checker.initialize = block;
      else checker.evaluate = block;
      const harness = createHarness({
        launchArgs: [],
        goalCheckerFactory: () => checker,
      });
      await harness.command("--goal implement feature");
      if (phase === "checking") {
        await vi.waitFor(() =>
          expect(harness.sendUserMessage).toHaveBeenCalledOnce(),
        );
        await harness.completeRun();
      }
      expect(block).toHaveBeenCalledOnce();
      const sent = harness.sendUserMessage.mock.calls.length;
      const viewing = harness.shortcut("ctrl+alt+r");
      expect(harness.renderOverlay()).not.toBe("");
      await harness.command("cancel");
      await viewing;
      expect(signal?.aborted).toBe(true);
      expect(checker.dispose).toHaveBeenCalledOnce();
      expect(harness.renderOverlay()).toBe("");
      operation.resolve({ complete: false, feedback: "Late result" });
      await harness.emit("agent_settled", { aborted: false });
      expect(harness.sendUserMessage).toHaveBeenCalledTimes(sent);
    },
  );

  it("serializes goal evaluation when another chat run settles while it is checking", async () => {
    const evaluated = deferred<GoalEvaluation>();
    const checker = fakeChecker();
    vi.mocked(checker.evaluate).mockReturnValue(evaluated.promise);
    const harness = createHarness({
      launchArgs: [],
      goalCheckerFactory: () => checker,
    });
    await harness.command("--goal original goal");
    await vi.waitFor(() =>
      expect(harness.sendUserMessage).toHaveBeenCalledOnce(),
    );
    await harness.completeRun();
    await harness.emit("input", { source: "interactive" });
    await harness.emit("agent_settled", { aborted: false });
    expect(checker.evaluate).toHaveBeenCalledOnce();
    harness.isIdle.mockReturnValue(false);
    evaluated.resolve({
      complete: false,
      feedback: "Gap to address",
      checklist: UPDATED_CHECKLIST,
    });
    await vi.waitFor(() =>
      expect(harness.setStatus).toHaveBeenLastCalledWith(
        "task",
        expect.stringContaining("task goal 2"),
      ),
    );
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(1);
    harness.isIdle.mockReturnValue(true);
    await harness.emit("agent_settled", { aborted: false });
    expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("Gap to address"),
    );
    expect(checker.evaluate).toHaveBeenCalledOnce();
    await harness.command("cancel");
  });

  it("discards pending task prompts on cancellation without leaving them in Pi's queue", async () => {
    const harness = createHarness({ launchArgs: [] });
    harness.isIdle.mockReturnValue(false);
    await harness.command("--focus pending task");
    expect(harness.sendUserMessage).not.toHaveBeenCalled();
    await harness.command("cancel");
    harness.isIdle.mockReturnValue(true);
    await harness.emit("agent_settled", { aborted: false });
    expect(harness.sendUserMessage).not.toHaveBeenCalled();
  });

  it("shuts down a goal checker and its output pane", async () => {
    const checker = fakeChecker();
    const harness = createHarness({
      launchArgs: [],
      goalCheckerFactory: () => checker,
    });
    await harness.command("--goal implement feature");
    const viewing = harness.command("reviewer");
    expect(harness.renderOverlay()).not.toBe("");
    await harness.emit("session_shutdown");
    await harness.emit("session_shutdown");
    await viewing;
    expect(checker.dispose).toHaveBeenCalledOnce();
    expect(harness.renderOverlay()).toBe("");
  });
});
