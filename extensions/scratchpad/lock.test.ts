import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureScratchpadDirectory, scratchpadDirectory } from "./directory.js";
import scratchpad from "./index.js";

const tmpfiles = "/usr/bin/systemd-tmpfiles";
describe.skipIf(
  process.platform !== "linux" ||
    !existsSync("/usr/bin/flock") ||
    !existsSync(tmpfiles),
)("scratchpad tmpfiles protection", () => {
  let root: string;
  let directory: string;
  let file: string;
  beforeEach(async () => {
    root = await mkdtemp("/tmp/pi-tmpfiles-test-");
    directory = await ensureScratchpadDirectory("test", root);
    file = join(directory, "artifact");
    await writeFile(file, "42");
    vi.stubEnv("PI_SCRATCHPAD_TMPFILES", "1");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  function sweep() {
    // Pass exactly one rule on stdin. Never clean the host's configured paths.
    execFileSync(tmpfiles, ["--user", "--clean", "-"], {
      input: `e ${dirname(directory)} - - - 0 -\n`,
    });
  }

  function runtime() {
    type Hook = (event: object, ctx: ExtensionContext) => unknown;
    const hooks = new Map<string, Hook>();
    const ctx = {
      sessionManager: {
        getSessionId: () => "test",
        buildSessionProjection: () => ({ messages: [] }),
        getBranch: () => [],
      },
    } as unknown as ExtensionContext;
    scratchpad(
      {
        on: (event: string, handler: Hook) => hooks.set(event, handler),
        sendMessage: vi.fn(),
      } as unknown as ExtensionAPI,
      { tempDir: root },
    );
    return (event: string) =>
      hooks.get(event)!({ type: event, messages: [] }, ctx);
  }

  it("protects only live directories until the last runtime closes", async () => {
    const a = runtime();
    const b = runtime();
    await a("session_start");
    await b("session_start");
    await ensureScratchpadDirectory("orphan", root);
    await a("session_shutdown");
    await a("session_shutdown");
    sweep();
    expect(existsSync(file)).toBe(true);
    expect(existsSync(scratchpadDirectory("orphan", root))).toBe(false);
    await b("session_shutdown");
    expect(existsSync(file)).toBe(true);
    sweep();
    expect(existsSync(file)).toBe(false);
  });

  it("locks a replacement directory on context repair", async () => {
    const session = runtime();
    await session("session_start");
    await rm(directory, { recursive: true });
    await session("context_with_system");
    await writeFile(file, "replacement");
    sweep();
    expect(existsSync(file)).toBe(true);
    await session("session_shutdown");
    sweep();
    expect(existsSync(file)).toBe(false);
  });

  it("does not lock by default", async () => {
    vi.stubEnv("PI_SCRATCHPAD_TMPFILES", undefined);
    const session = runtime();
    await session("session_start");
    sweep();
    expect(existsSync(file)).toBe(false);
    await session("session_shutdown");
  });

  it("allows cleanup after SIGKILL without running a shutdown hook", async () => {
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `import { lockScratchpad } from './lock.ts';
       globalThis.lock = await lockScratchpad(process.argv[1]);
       process.on('message', () => {});
       process.send('ready');`,
        directory,
      ],
      {
        cwd: import.meta.dirname,
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    const exit = once(child, "exit");
    try {
      const [message] = await Promise.race([once(child, "message"), exit]);
      expect(message).toBe("ready");
      sweep();
      expect(existsSync(file)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      expect(await exit).toEqual([null, "SIGKILL"]);
    }
    sweep();
    expect(existsSync(file)).toBe(false);
  });
});
