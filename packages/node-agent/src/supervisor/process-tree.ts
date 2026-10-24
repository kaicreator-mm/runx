/**
 * T08 F-D04 descendant-process cleanup: timeout/abort kills the WHOLE process
 * tree, not just the direct child.
 *
 * - POSIX: lane children are spawned detached (their own process group), so
 *   the group signal `process.kill(-pid)` reaches every descendant; the
 *   direct-child fallback covers an already-dissolved group.
 * - Windows: there are no process groups — `taskkill /PID <pid> /T /F`
 *   terminates the tree; the direct-child kill runs first for the graceful
 *   signal semantics.
 */
import { spawn } from "node:child_process";

export type TreeKillSignal = "SIGTERM" | "SIGKILL";

/** Kill pid's whole tree; `fallback` kills the direct child only. */
export function killProcessTree(
  pid: number | undefined,
  signal: TreeKillSignal,
  fallback: () => void,
): void {
  if (pid == null || !Number.isInteger(pid) || pid < 1) {
    fallback();
    return;
  }
  if (process.platform === "win32") {
    fallback();
    try {
      const taskkill = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        shell: false,
      });
      taskkill.on("error", () => undefined);
    } catch {
      /* best-effort: the direct child is already signalled */
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // No such process group (child already exited / never detached).
    fallback();
  }
}
