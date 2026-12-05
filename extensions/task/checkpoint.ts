import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const Text = Type.String({ pattern: "\\S" });
const RunCount = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const Checkpoint = Type.Object({
  version: Type.Literal(1),
  id: Text,
  runs: RunCount,
  lastPrompt: Text,
  checklist: Type.Optional(Text),
  request: Type.Union([
    Type.Object({
      kind: Type.Literal("oracle"),
      prompt: Text,
      verify: Type.String({ minLength: 1 }),
    }),
    Type.Object({
      kind: Type.Literal("focus"),
      prompt: Text,
      limit: Type.Optional(
        Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      ),
    }),
    Type.Object({
      kind: Type.Literal("goal"),
      prompt: Text,
      reviewer: Type.Object({
        model: Type.Object({ provider: Text, id: Text }),
        thinkingLevel: Type.Optional(
          Type.Enum([
            "off",
            "minimal",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
          ]),
        ),
      }),
    }),
  ]),
});
export type TaskCheckpoint = Static<typeof Checkpoint>;

/** One private, opt-in resume slot per working directory, independent of Pi's sessions. */
export class TaskCheckpointStore {
  private readonly path: string;

  constructor(cwd: string) {
    const key = createHash("sha256").update(resolve(cwd)).digest("hex");
    this.path = join(getAgentDir(), "task-checkpoints", `${key}.json`);
  }

  read(): TaskCheckpoint | undefined {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const value: unknown = JSON.parse(text);
    if (!Value.Check(Checkpoint, value))
      throw new Error("invalid saved task checkpoint");
    return value;
  }

  save(checkpoint: TaskCheckpoint): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(checkpoint), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  update(checkpoint: TaskCheckpoint): void {
    // Another session may have started or resumed a more recent task.
    if (this.read()?.id === checkpoint.id) this.save(checkpoint);
  }

  clear(id: string): void {
    if (this.read()?.id === id) rmSync(this.path, { force: true });
  }
}
