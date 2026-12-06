import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const ENV = "PI_SESSION_MEMORY";
export type Override = "on" | "off" | "default";

export function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function key(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function checkoutStorage(agentDir: string, cwd: string): string {
  return join(agentDir, "session-memory", key(cwd));
}

export function indexPath(storage: string, sessionDir: string): string {
  return join(storage, `fts-v1-${key(sessionDir)}.sqlite`);
}

export function memorySetting(storage: string, env: string | undefined) {
  const environment = env === "1" ? "on" : "off";
  const environmentSource =
    env === undefined
      ? `${ENV} unset`
      : env === "0" || env === "1"
        ? `${ENV}=${env}`
        : `${ENV} invalid; expected 0 or 1`;
  try {
    const override = readFileSync(join(storage, "override"), "utf8").trim();
    if (override === "on" || override === "off") {
      return {
        enabled: override === "on",
        source: `checkout override: ${override}`,
        environmentSource,
      };
    }
    return {
      enabled: false,
      source: "invalid checkout override",
      environmentSource,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        enabled: false,
        source: "unreadable checkout override",
        environmentSource,
      };
    }
    return {
      enabled: environment === "on",
      source: environmentSource,
      environmentSource,
    };
  }
}

export function setOverride(storage: string, value: Override): void {
  const target = join(storage, "override");
  if (value === "default") {
    rmSync(target, { force: true });
    return;
  }
  mkdirSync(storage, { recursive: true, mode: 0o700 });
  chmodSync(storage, 0o700);
  const temp = join(storage, `.override-${randomUUID()}`);
  try {
    writeFileSync(temp, `${value}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}
