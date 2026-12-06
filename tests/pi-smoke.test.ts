import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  JsonAgentSessionEvent,
  SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { hostInvocation } from "../lib/pi-launch.js";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const provider = fileURLToPath(
  new URL("./fixtures/faux-smoke-provider.mjs", import.meta.url),
);

it("starts the Pi CLI with the harness package and completes an offline tool round trip", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-harness-smoke-"));
  try {
    const agentDir = join(cwd, "agent");
    await mkdir(agentDir);
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: [root], retry: { enabled: false } }),
    );

    const { command, args } = hostInvocation();
    const run = exec(
      command,
      [
        ...args,
        "--mode",
        "json",
        "--offline",
        "--no-approve",
        "--no-mcp",
        "--no-context-files",
        "--no-session",
        "--extension",
        provider,
        "--provider",
        "faux",
        "--model",
        "faux-1",
        "Fetch the smoke-test fixture.",
      ],
      {
        cwd,
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          TMPDIR: cwd,
          TMP: cwd,
          TEMP: cwd,
        },
        timeout: 15_000,
        killSignal: "SIGKILL",
      },
    );
    // Pi reads piped stdin before processing the positional prompt.
    run.child.stdin?.end();
    const { stdout, stderr } = await run;

    expect(stderr).toBe("");
    const events = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as SessionHeader | JsonAgentSessionEvent);
    const tool = events.find(
      (event) =>
        event.type === "tool_execution_end" && event.toolName === "web_fetch",
    );
    expect(tool).toMatchObject({
      isError: false,
      result: { content: [{ type: "text", text: "Harness smoke fixture" }] },
    });
    const reply = events
      .filter(
        (event) =>
          event.type === "message_end" && event.message.role === "assistant",
      )
      .at(-1);
    expect(reply).toMatchObject({
      message: {
        provider: "faux",
        model: "faux-1",
        stopReason: "stop",
        content: [{ type: "text", text: "Read: Harness smoke fixture" }],
      },
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "agent_settled", aborted: false }),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 20_000);
