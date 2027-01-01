import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hostInvocation, type Invocation } from "../../lib/pi-launch.js";

const STDERR_LIMIT = 16 * 1024;

const CHECKER_SYSTEM_PROMPT = `You are an independent goal evaluator, not the implementing agent.
Inspect the live workspace and use direct evidence such as files, diffs, tests, typechecks, and focused commands.
Never accept an implementation agent's claims as evidence. Never implement or repair the goal yourself.
You may update only the checklist file explicitly supplied in the request. Do not modify project files.
Keep planning and evaluation focused: use the checklist's verification steps, avoid broad re-analysis, and stop once every item has concrete evidence or a clear gap.`;

export interface GoalDecision {
  complete: boolean;
  feedback: string;
}

export interface GoalEvaluation extends GoalDecision {
  checklist: string;
}

export type GoalCheckerPhase = "planning" | "evaluation";

export interface GoalCheckerUpdate {
  phase: GoalCheckerPhase;
  type: "status" | "text" | "thinking" | "tool" | "tool_output" | "checklist";
  text: string;
  /** Tool output updates are cumulative snapshots, keyed within one checker run. */
  id?: string;
}

export interface GoalChecker {
  initialize(signal: AbortSignal): Promise<string>;
  evaluate(signal: AbortSignal): Promise<GoalEvaluation>;
  dispose(): Promise<void>;
}

export interface ReviewerModel {
  provider: string;
  id: string;
}

export interface GoalCheckerConfig {
  cwd: string;
  prompt: string;
  model: ReviewerModel;
  thinkingLevel?: ExtensionContext["thinkingLevel"];
  projectTrusted: boolean;
  /** A previously initialized checklist. Seed it instead of running planning. */
  checklist?: string;
  launchArgs?: string[];
  invocation?: Invocation;
  onUpdate?: (update: GoalCheckerUpdate) => void;
}

function assistantResponse(message: unknown): string | Error | undefined {
  const candidate = message as
    | {
        role?: string;
        content?: string | Array<{ type?: string; text?: string }>;
        stopReason?: string;
        errorMessage?: string;
      }
    | undefined;
  if (candidate?.role !== "assistant") return undefined;
  if (candidate.stopReason === "error")
    return new Error(candidate.errorMessage ?? "goal checker model failed");
  if (candidate.stopReason === "aborted")
    return new Error(candidate.errorMessage ?? "goal checker was cancelled");
  if (typeof candidate.content === "string") return candidate.content;
  return candidate.content
    ?.filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

function jsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi))
    candidates.push(match[1].trim());

  for (
    let start = text.indexOf("{");
    start >= 0;
    start = text.indexOf("{", start + 1)
  ) {
    for (
      let end = text.lastIndexOf("}");
      end > start;
      end = text.lastIndexOf("}", end - 1)
    )
      candidates.push(text.slice(start, end + 1));
  }
  candidates.push(text.trim());
  return candidates;
}

export function parseGoalDecision(text: string): GoalDecision {
  for (const candidate of jsonCandidates(text)) {
    try {
      const value = JSON.parse(candidate) as {
        complete?: unknown;
        feedback?: unknown;
      };
      if (typeof value.complete !== "boolean") continue;
      if (value.feedback !== undefined && typeof value.feedback !== "string")
        continue;
      const feedback = value.feedback?.trim() ?? "";
      if (!value.complete && !feedback) continue;
      return { complete: value.complete, feedback };
    } catch {
      // Try the next candidate. Evaluators occasionally wrap the JSON in prose.
    }
  }
  throw new Error("goal checker did not return a valid completion decision");
}

function toolSummary(name: string, args: unknown): string {
  const input = args as Record<string, unknown> | undefined;
  let detail = "";
  if (name === "bash" && typeof input?.command === "string")
    detail = `$ ${input.command}`;
  else if (typeof input?.path === "string") detail = `${name} ${input.path}`;
  else if (typeof input?.file_path === "string")
    detail = `${name} ${input.file_path}`;
  else {
    try {
      detail = `${name} ${JSON.stringify(args ?? {})}`;
    } catch {
      detail = name;
    }
  }
  return detail;
}

function resultText(result: unknown): string {
  const content = (result as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

async function runChecker(
  config: GoalCheckerConfig,
  systemPromptPath: string,
  request: string,
  phase: GoalCheckerPhase,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) throw new Error("goal checker was cancelled");

  config.onUpdate?.({ phase, type: "status", text: "Starting" });
  const invocation = config.invocation ?? hostInvocation();
  const args = [
    ...invocation.args,
    ...(config.launchArgs ?? []),
    "--mode",
    "json",
    "-p",
    "--no-session",
    config.projectTrusted ? "--approve" : "--no-approve",
    "--provider",
    config.model.provider,
    "--model",
    config.model.id,
    "--append-system-prompt",
    systemPromptPath,
  ];
  if (config.thinkingLevel) args.push("--thinking", config.thinkingLevel);
  args.push(request);

  return await new Promise<string>((resolve, reject) => {
    const child = spawn(invocation.command, args, {
      cwd: config.cwd,
      env: { ...process.env, PI_TASK_GOAL_CHILD: "1" },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    let buffer = "";
    let stderr = "";
    // A failed assistant turn can be followed by a successful Pi auto-retry.
    // Only the last assistant response decides the result; process errors stay fatal.
    let finalResponse: string | Error = "";
    let streamedText = false;
    let failure: Error | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;

    const terminate = () => {
      if (child.exitCode !== null || child.killed) return;
      child.kill("SIGTERM");
      escalation = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 5000);
    };
    const abort = () => {
      failure = new Error("goal checker was cancelled");
      terminate();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();

    const processLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line) as {
          type?: string;
          message?: unknown;
          attempt?: number;
          maxAttempts?: number;
          delayMs?: number;
          toolName?: string;
          toolCallId?: string;
          args?: unknown;
          partialResult?: unknown;
          result?: unknown;
          assistantMessageEvent?: { type?: string; delta?: string };
        };
        const delta = event.assistantMessageEvent;
        if (event.type === "message_start") streamedText = false;
        if (
          event.type === "message_update" &&
          (delta?.type === "text_delta" || delta?.type === "thinking_delta") &&
          delta.delta
        ) {
          if (delta.type === "text_delta") streamedText = true;
          config.onUpdate?.({
            phase,
            type: delta.type === "text_delta" ? "text" : "thinking",
            text: delta.delta,
          });
        } else if (event.type === "tool_execution_start" && event.toolName) {
          config.onUpdate?.({
            phase,
            type: "tool",
            text: toolSummary(event.toolName, event.args),
          });
        } else if (
          (event.type === "tool_execution_update" ||
            event.type === "tool_execution_end") &&
          event.toolCallId
        ) {
          const text = resultText(
            event.type === "tool_execution_update"
              ? event.partialResult
              : event.result,
          );
          if (text)
            config.onUpdate?.({
              phase,
              type: "tool_output",
              id: event.toolCallId,
              text,
            });
        } else if (event.type === "auto_retry_start") {
          config.onUpdate?.({
            phase,
            type: "status",
            text: `Provider retry ${event.attempt}/${event.maxAttempts} in ${event.delayMs} ms`,
          });
        } else if (event.type === "message_end") {
          const response = assistantResponse(event.message);
          if (response !== undefined) {
            finalResponse = response;
            if (typeof response === "string" && response && !streamedText)
              config.onUpdate?.({ phase, type: "text", text: response });
            streamedText = false;
          }
        }
      } catch (error) {
        if (error instanceof SyntaxError) return;
        failure = error instanceof Error ? error : new Error(String(error));
      }
    };

    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        processLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_LIMIT);
    });
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code, closeSignal) => {
      clearTimeout(escalation);
      signal.removeEventListener("abort", abort);
      if (buffer.trim()) processLine(buffer);

      const diagnostic = stderr ? `\nChecker stderr:\n${stderr}` : "";
      const error =
        failure ?? (finalResponse instanceof Error ? finalResponse : undefined);
      if (error) {
        reject(new Error(`${error.message}${diagnostic}`));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `goal checker exited with code ${code} (signal ${closeSignal ?? "none"})${diagnostic}`,
          ),
        );
        return;
      }
      if (typeof finalResponse !== "string" || !finalResponse.trim()) {
        reject(
          new Error(`goal checker returned no final response${diagnostic}`),
        );
        return;
      }
      config.onUpdate?.({ phase, type: "status", text: "Finished" });
      resolve(finalResponse);
    });
  });
}

export async function createGoalChecker(
  config: GoalCheckerConfig,
): Promise<GoalChecker> {
  const directory = await mkdtemp(join(tmpdir(), "pi-task-goal-"));
  const checklistPath = join(directory, "checklist.md");
  const systemPromptPath = join(directory, "checker-system.md");
  try {
    await writeFile(systemPromptPath, CHECKER_SYSTEM_PROMPT, {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(checklistPath, config.checklist ?? "", {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  const readChecklist = async (phase: GoalCheckerPhase) => {
    const checklist = await readFile(checklistPath, "utf8");
    if (checklist.trim().length < 20)
      throw new Error("goal checker did not create a usable checklist");
    config.onUpdate?.({ phase, type: "checklist", text: checklist.trim() });
    return checklist;
  };

  return {
    async initialize(signal) {
      await runChecker(
        config,
        systemPromptPath,
        [
          "Create the independent acceptance checklist before implementation begins.",
          `Checklist file: ${JSON.stringify(checklistPath)}`,
          "",
          "Inspect the current workspace only enough to understand the starting state.",
          "Write a concise Markdown checklist with 3-12 observable acceptance criteria.",
          "For every item include a concrete verification method (file inspection, test, typecheck, or command).",
          "Record baseline facts when useful. Do not implement anything.",
          'After writing the file, return only {"ready":true}.',
          "",
          "<goal>",
          config.prompt,
          "</goal>",
        ].join("\n"),
        "planning",
        signal,
      );
      return readChecklist("planning");
    },

    async evaluate(signal) {
      const output = await runChecker(
        config,
        systemPromptPath,
        [
          "Evaluate the current workspace against the existing checklist.",
          `Checklist file: ${JSON.stringify(checklistPath)}`,
          "",
          "Read the checklist, then independently verify every criterion using direct workspace evidence.",
          "Do not trust checked boxes, comments, summaries, or implementation claims without reproducing the evidence.",
          "Update the checklist: mark verified items, attach concise evidence, and leave unmet items unchecked with the observed gap.",
          "Do not implement fixes. Do not modify project files.",
          "Complete is true only when every criterion is verified and no relevant verification failed.",
          'Return only JSON: {"complete":boolean,"feedback":"concise evidence-based next steps, or a short completion summary"}.',
          "",
          "<goal>",
          config.prompt,
          "</goal>",
        ].join("\n"),
        "evaluation",
        signal,
      );
      const decision = parseGoalDecision(output);
      return { ...decision, checklist: await readChecklist("evaluation") };
    },

    async dispose() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}
