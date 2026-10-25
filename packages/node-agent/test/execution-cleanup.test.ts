/**
 * T08 F-D04/F-D06 execution-cleanup regressions:
 *  - process timeout/abort reaps DESCENDANT processes (process-tree test with
 *    real node processes on every supported platform);
 *  - Docker/containerd cleanup is scoped to the current execution identity —
 *    a foreign job's container SURVIVES a scoped cleanup (negative);
 *  - cleanup without an execution identity touches nothing (unscoped sweeps
 *    are forbidden);
 *  - Environment drain/abort negatives live with the monitoring regressions
 *    in environment-monitor.test.ts (they share the same fixtures).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { DockerRuntime, ProcessRuntime } from "../src/runtime.ts";
import { scriptedSpawn } from "./helpers.ts";

describe("descendant-process cleanup (F-D04, process-tree test)", () => {
  it("timeout reaps the whole process tree: child AND spawned grandchild are gone", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ecf-tree-test-"));
    const pidFile = path.join(dir, "grandchild.pid");
    const fixture = fileURLToPath(new URL("./fixtures/spawns-descendant.mjs", import.meta.url));
    const rt = new ProcessRuntime({ killGraceMs: 300 });
    const result = await rt.run({
      command: [process.execPath, fixture, pidFile],
      env: {},
      workdir: dir,
      scratchDir: dir,
      timeoutSeconds: 1,
      onStdout: () => {},
      onStderr: () => {},
    });
    expect(result.timedOut).toBe(true);
    const grandchildPid = await waitForGrandchildPid(pidFile);

    // Give the reaper's tree kill a moment, then prove the grandchild is gone.
    await new Promise((r) => setTimeout(r, 500));
    expect(alive(grandchildPid)).toBe(false);
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it("abort signal reaps the whole process tree (reaper path)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ecf-tree-abort-"));
    const pidFile = path.join(dir, "grandchild.pid");
    const fixture = fileURLToPath(new URL("./fixtures/spawns-descendant.mjs", import.meta.url));
    const rt = new ProcessRuntime({ killGraceMs: 300 });
    const abort = new AbortController();
    const settled = rt.run({
      command: [process.execPath, fixture, pidFile],
      env: {},
      workdir: dir,
      scratchDir: dir,
      timeoutSeconds: 60,
      abortSignal: abort.signal,
      onStdout: () => {},
      onStderr: () => {},
    });
    const grandchildPid = await waitForGrandchildPid(pidFile);
    abort.abort(new Error("test abort"));
    const result = await settled;
    expect(result.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    expect(alive(grandchildPid)).toBe(false);
    await rm(dir, { recursive: true, force: true });
  }, 20_000);
});

async function waitForGrandchildPid(pidFile: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    let pid = 0;
    try {
      pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
    } catch {
      pid = 0;
    }
    if (Number.isInteger(pid) && pid > 0) return pid;
    if (Date.now() > deadline) throw new Error("grandchild never recorded its pid");
    await new Promise((r) => setTimeout(r, 50));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("scoped docker cleanup (F-D06 negative: foreign container survives)", () => {
  it("cleanup({jobId}) removes ONLY the current execution identity's containers", async () => {
    const { spawnFn, calls } = scriptedSpawn((cmd, args) =>
      args[0] === "ps" ? { code: 0, stdout: "mine123\n" } : { code: 0 },
    );
    const rt = new DockerRuntime({ spawnFn });
    await rt.cleanup({ jobId: "job-1" });
    // The ps filter is EXACT: label=ecf-job-id=job-1 — never the bare label.
    expect(calls[0]?.args).toEqual(["ps", "-q", "--filter", "label=ecf-job-id=job-1"]);
    expect(calls.slice(1).map((c) => c.args)).toEqual([["rm", "-f", "mine123"]]);
  });

  it("cleanup negative: a foreign job's container is never listed, never removed", async () => {
    // The daemon would return both containers to a bare-label query; with the
    // exact identity filter the foreign id is simply never observed for removal.
    const { spawnFn, calls } = scriptedSpawn((cmd, args) => {
      if (args[0] === "ps") {
        const filter = args.find((a) => a.startsWith("label=ecf-job-id="));
        if (filter === "label=ecf-job-id=job-1") return { code: 0, stdout: "mine123\n" };
        return { code: 0, stdout: "mine123\nforeign456\n" };
      }
      return { code: 0 };
    });
    const rt = new DockerRuntime({ spawnFn });
    await rt.cleanup({ jobId: "job-1" });
    const removed = calls.filter((c) => c.args[0] === "rm").map((c) => c.args[2]);
    expect(removed).toEqual(["mine123"]);
    expect(removed).not.toContain("foreign456");
  });

  it("cleanup without an execution identity performs NO docker calls (unscoped cleanup forbidden)", async () => {
    const { spawnFn, calls } = scriptedSpawn(() => ({ code: 0, stdout: "abc123\n" }));
    const rt = new DockerRuntime({ spawnFn });
    await rt.cleanup();
    await rt.cleanup({});
    await rt.cleanup({ jobId: null });
    expect(calls).toEqual([]);
  });
});
