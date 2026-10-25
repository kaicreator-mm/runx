/**
 * Runtime tests: ProcessRuntime uses only trivial real processes (`node -e`);
 * CLI runtimes use injected fake spawns — docker/nerdctl never really run.
 */
import os from "node:os";
import { describe, expect, it } from "vitest";
import { ContainerdRuntime, DockerRuntime, ProcessRuntime } from "../src/runtime.ts";
import { DIGEST, scriptedSpawn } from "./helpers.ts";
import type { RunOptions } from "../src/runtime.ts";

function baseOpts(overrides: Partial<RunOptions> = {}): RunOptions {
  return {
    command: ["node", "-e", "console.log('hi')"],
    env: { FOO: "bar" },
    workdir: os.tmpdir(),
    scratchDir: os.tmpdir(),
    timeoutSeconds: 20,
    onStdout: () => {},
    onStderr: () => {},
    ...overrides,
  };
}

describe("ProcessRuntime", () => {
  it("captures stdout and exit code (real node -e)", async () => {
    const rt = new ProcessRuntime();
    const out: string[] = [];
    const res = await rt.run(
      baseOpts({
        command: ["node", "-e", "console.log('hi'); process.exit(2)"],
        onStdout: (c) => out.push(c),
      }),
    );
    expect(out.join("")).toContain("hi");
    expect(res.exitCode).toBe(2);
    expect(res.timedOut).toBe(false);
    expect(res.aborted).toBe(false);
  });

  it("materialize is a no-op with cacheHit=false", async () => {
    const rt = new ProcessRuntime();
    await expect(rt.materialize({ image: "node", digest: DIGEST })).resolves.toEqual({ cacheHit: false });
  });

  it("does not leak the agent environment into the child (§16.1)", async () => {
    process.env.ECF_AGENT_TOKEN = "super-secret-token-value";
    process.env.ECF_STORAGE_SECRET = "cloud-cred-value";
    try {
      const rt = new ProcessRuntime();
      const out: string[] = [];
      await rt.run(
        baseOpts({
          command: ["node", "-e", "console.log(JSON.stringify(process.env))"],
          onStdout: (c) => out.push(c),
        }),
      );
      const text = out.join("");
      expect(text).not.toContain("super-secret-token-value");
      expect(text).not.toContain("cloud-cred-value");
      expect(text).not.toContain("ECF_AGENT_TOKEN");
      // Safe allowlist still passes essentials through.
      expect(text).toContain("PATH");
    } finally {
      delete process.env.ECF_AGENT_TOKEN;
      delete process.env.ECF_STORAGE_SECRET;
    }
  });

  it("kills on timeout (SIGTERM → timedOut)", async () => {
    const rt = new ProcessRuntime({ killGraceMs: 500 });
    const res = await rt.run(
      baseOpts({
        command: ["node", "-e", "setTimeout(() => {}, 30000)"],
        timeoutSeconds: 1,
      }),
    );
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).not.toBe(0);
  }, 15_000);

  it("kills on abort signal (reaper path §17.4)", async () => {
    const rt = new ProcessRuntime({ killGraceMs: 500 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const res = await rt.run(
      baseOpts({
        command: ["node", "-e", "setTimeout(() => {}, 30000)"],
        timeoutSeconds: 30,
        abortSignal: ac.signal,
      }),
    );
    expect(res.aborted).toBe(true);
    expect(res.timedOut).toBe(false);
  }, 15_000);

  it("rejects empty command", async () => {
    const rt = new ProcessRuntime();
    await expect(rt.run(baseOpts({ command: [] }))).rejects.toThrow(/empty command/);
  });
});

describe("DockerRuntime (injected spawn)", () => {
  it("materialize reports cacheHit when image inspect succeeds (§12.3)", async () => {
    const { spawnFn, calls } = scriptedSpawn((cmd, args) =>
      args[0] === "image" ? { code: 0 } : { code: 1, stderr: "unexpected" },
    );
    const rt = new DockerRuntime({ spawnFn });
    await expect(rt.materialize({ image: "node", digest: DIGEST })).resolves.toEqual({ cacheHit: true });
    expect(calls[0]).toEqual({ cmd: "docker", args: ["image", "inspect", `node@${DIGEST}`] });
    expect(calls).toHaveLength(1); // no pull on cache hit
  });

  it("materialize pulls by digest on cache miss", async () => {
    const { spawnFn, calls } = scriptedSpawn((cmd, args) =>
      args[0] === "image" ? { code: 1, stderr: "no such image" } : { code: 0 },
    );
    const rt = new DockerRuntime({ spawnFn });
    await expect(rt.materialize({ image: "node", digest: DIGEST })).resolves.toEqual({ cacheHit: false });
    expect(calls.map((c) => c.args)).toEqual([
      ["image", "inspect", `node@${DIGEST}`],
      ["pull", `node@${DIGEST}`],
    ]);
  });

  it("materialize throws a clear error when pull fails", async () => {
    const { spawnFn } = scriptedSpawn((cmd, args) =>
      args[0] === "image" ? { code: 1 } : { code: 1, stderr: "denied: requested access denied" },
    );
    const rt = new DockerRuntime({ spawnFn });
    await expect(rt.materialize({ image: "node", digest: DIGEST })).rejects.toThrow(/pull .* failed/);
  });

  it("run builds the documented docker argv and streams logs", async () => {
    const { spawnFn, calls } = scriptedSpawn(() => ({ code: 0, stdout: "container-out" }));
    const rt = new DockerRuntime({ spawnFn });
    await rt.materialize({ image: "node", digest: DIGEST });
    const out: string[] = [];
    const res = await rt.run(
      baseOpts({
        command: ["echo", "x"],
        env: { A: "1" },
        workdir: "/w",
        scratchDir: "/s",
        jobId: "job-9",
        timeoutSeconds: 5,
        onStdout: (c) => out.push(c),
      }),
    );
    const args = calls[calls.length - 1]?.args ?? [];
    expect(args[0]).toBe("run");
    expect(args).toContain("--rm");
    expect(args.slice(args.indexOf("--network"))).toEqual(expect.arrayContaining(["--network", "bridge"]));
    expect(args).toContain("-v");
    expect(args).toContain("/s:/scratch");
    expect(args.slice(args.indexOf("-w"))).toEqual(expect.arrayContaining(["-w", "/w"]));
    expect(args).toContain("ecf-job-id=job-9");
    expect(args).toContain("A=1");
    expect(args).toContain(`node@${DIGEST}`);
    expect(args.slice(-2)).toEqual(["echo", "x"]);
    expect(out.join("")).toContain("container-out");
    expect(res.exitCode).toBe(0);
  });

  it("run rejects before materialize (no image)", async () => {
    const { spawnFn } = scriptedSpawn(() => ({ code: 0 }));
    const rt = new DockerRuntime({ spawnFn });
    await expect(rt.run(baseOpts())).rejects.toThrow(/materialize/);
  });

  // T08 F-D06: cleanup is scoped to the EXACT execution identity — the bare
  // `label=ecf-job-id` sweep (which could delete another job's containers)
  // is forbidden, and a call without an identity performs NO daemon calls.
  it("cleanup removes only the current execution identity's leftover containers", async () => {
    const { spawnFn, calls } = scriptedSpawn((cmd, args) =>
      args[0] === "ps" ? { code: 0, stdout: "abc123\ndef456\n" } : { code: 0 },
    );
    const rt = new DockerRuntime({ spawnFn });
    await rt.cleanup({ jobId: "job-9" });
    expect(calls[0]?.args).toEqual(["ps", "-q", "--filter", "label=ecf-job-id=job-9"]);
    expect(calls.slice(1).map((c) => c.args)).toEqual([
      ["rm", "-f", "abc123"],
      ["rm", "-f", "def456"],
    ]);
  });

  it("cleanup without an execution identity touches nothing (unscoped cleanup forbidden)", async () => {
    const { spawnFn, calls } = scriptedSpawn(() => ({ code: 0, stdout: "abc123\n" }));
    const rt = new DockerRuntime({ spawnFn });
    await rt.cleanup();
    await rt.cleanup({});
    await rt.cleanup({ jobId: null });
    expect(calls).toEqual([]);
  });

  it("cleanup swallows CLI failures (degrades gracefully on Windows dev)", async () => {
    const { spawnFn } = scriptedSpawn(() => ({ code: 1, stderr: "daemon not running" }));
    const rt = new DockerRuntime({ spawnFn });
    await expect(rt.cleanup({ jobId: "job-9" })).resolves.toBeUndefined();
  });
});

describe("ContainerdRuntime", () => {
  it("uses nerdctl (documented node-image assumption)", async () => {
    const { spawnFn, calls } = scriptedSpawn((cmd, args) => (args[0] === "image" ? { code: 0 } : { code: 0 }));
    const rt = new ContainerdRuntime({ spawnFn });
    await rt.materialize({ image: "node", digest: DIGEST });
    expect(calls[0]?.cmd).toBe("nerdctl");
  });
});
