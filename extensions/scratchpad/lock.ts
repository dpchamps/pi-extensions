import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";

// systemd-tmpfiles skips a locked directory and everything below it. On
// Linux the helper's fd 3 shares our open file description, so the lock
// survives the helper and disappears when the last holder exits, even on KILL.
export async function lockScratchpad(directory: string): Promise<FileHandle> {
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    execFileSync("/usr/bin/flock", ["--shared", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "pipe", handle.fd],
      timeout: 1000,
    });
    // A concurrent sweep could have removed the directory before flock.
    const held = await handle.stat();
    const current = await lstat(directory);
    if (held.dev !== current.dev || held.ino !== current.ino) {
      throw new Error("Scratchpad directory changed during locking");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
