/**
 * JobRunner lifecycle tests. Real processes are limited to trivial `node -e`
 * commands; storage is MemStorage, control plane is the in-package fake.
 */
import { createHash } from "node:crypto";
import { mkdtemp, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { NetworkAccountant } from "../src/accounting.ts";
import { JobRunner, sanitizeJobEnv } from "../src/runner.ts";
import { ProcessRuntime } from "../src/runtime.ts";
import {
  FakeControlPlaneClient,
  MemStorage,
  OrderRuntime,
  makeAssignment,
  makeConfig,
  makeSpec,
} from "./helpers.ts";
import type { AgentConfig } from "../src/config.ts";
import type { ContainerRuntime } from "../src/runtime.ts";

let workDir: string;
beforeAll(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), "ecf-runner-test-"));
});

function setup(opts: { runtime?: ContainerRuntime; config?: Partial<AgentConfig> } = {}) {
  const client = new FakeControlPlaneClient();
  const storage = new MemStorage();
  const runtime = opts.runtime ?? new ProcessRuntime({ killGraceMs: 500 });
  const accountant = new NetworkAccountant({
    counterSource: async () => undefined, // non-Linux dev → noted-traffic mode
    warn: () => {},
  });
  const config = makeConfig({
    work_dir: workDir,
    log_flush_ms: 20,
    ...opts.config,
  });
  const runner = new JobRunner(client, runtime, storage, accountant, config, {
    networkReportIntervalMs: 60_000,
    warn: () => {},
  });
  return { client, storage, runtime, accountant, config, runner };
}

const node = process.execPath;

describe("JobRunner happy path", () => {
  it("runs the full lifecycle: Preparing → Running(cacheHit) → Collecting → Completed", async () => {
    const { client, storage, runner, config } = setup();
    storage.seed("src/input.txt", "SOURCE-DATA");
    const assignment = makeAssignment({
      job_id: "job-happy",
      artifact_prefix: "jobs/job-happy/",
      spec: makeSpec({
        source_ref: "mem://src/input.txt",
        command: [
          node,
          "-e",
          [
            "const fs = require('fs');",
            "console.log('src=' + fs.readFileSync('source', 'utf8'));",
            "fs.mkdirSync(process.env.ECF_ARTIFACT_DIR, { recursive: true });",
            "fs.writeFileSync(process.env.ECF_ARTIFACT_DIR + '/hello.txt', 'hi-artifact');",
            "console.log('done');",
          ].join(""),
        ],
      }),
    });

    await runner.execute(assignment);

    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Completed"]);
    const running = client.statuses.find((s) => s.phase === "Running");
    expect(running?.runtime_cache_hit).toBe(false); // ProcessRuntime never caches
    const completed = client.statuses.find((s) => s.phase === "Completed");
    expect(completed?.exit_code).toBe(0);

    // Source was downloaded into scratch and readable by the job (cwd=scratch).
    expect(client.logText()).toContain("src=SOURCE-DATA");
    expect(client.logText()).toContain("done");

    // Artifact uploaded under artifact_prefix + artifacts/ + relpath, with sha256+size.
    const key = "jobs/job-happy/artifacts/hello.txt";
    expect(storage.text(key)).toBe("hi-artifact");
    expect(client.artifacts).toHaveLength(1);
    const art = client.artifacts[0];
    expect(art?.uri).toBe(key);
    expect(art?.job_id).toBe("job-happy");
    expect(art?.size_bytes).toBe(Buffer.byteLength("hi-artifact"));
    expect(art?.sha256).toBe(createHash("sha256").update(Buffer.from("hi-artifact")).digest("hex"));

    // Network report emitted at least once (final report, §10.2).
    expect(client.networkReports.length).toBeGreaterThanOrEqual(1);
    expect(client.networkReports[0]?.job_id).toBe("job-happy");

    // §11 scratch cleanup: job scratch dir removed.
    await expect(stat(path.join(config.work_dir, "jobs", "job-happy"))).rejects.toThrow();
    expect(runner.busy).toBe(false);
  });

  it("copies artifacts to spec.storage.artifact_ref when set", async () => {
    const { client, storage, runner } = setup();
    const assignment = makeAssignment({
      job_id: "job-copy",
      artifact_prefix: "jobs/job-copy/",
      spec: makeSpec({
        artifact_ref: "mem://copy-target",
        command: [
          node,
          "-e",
          "const fs=require('fs');fs.mkdirSync(process.env.ECF_ARTIFACT_DIR,{recursive:true});fs.writeFileSync(process.env.ECF_ARTIFACT_DIR+'/a.txt','A');",
        ],
      }),
    });
    await runner.execute(assignment);
    expect(client.phases.at(-1)).toBe("Completed");
    expect(storage.text("jobs/job-copy/artifacts/a.txt")).toBe("A");
    expect(storage.text("copy-target/a.txt")).toBe("A");
  });
});

describe("JobRunner failures", () => {
  it("non-zero exit → Failed with exit_code", async () => {
    const { client, runner } = setup();
    await runner.execute(
      makeAssignment({
        job_id: "job-exit3",
        spec: makeSpec({ command: [node, "-e", "process.exit(3)"] }),
      }),
    );
    expect(client.phases.at(-1)).toBe("Failed");
    const failed = client.statuses.at(-1);
    expect(failed?.exit_code).toBe(3);
    expect(failed?.message).toContain("code 3");
  });

  it("timeout → Failed with message 'timeout'", async () => {
    const { client, runner } = setup();
    await runner.execute(
      makeAssignment({
        job_id: "job-timeout",
        spec: makeSpec({
          command: [node, "-e", "setTimeout(() => {}, 30000)"],
          timeout_seconds: 1,
        }),
      }),
    );
    expect(client.phases.at(-1)).toBe("Failed");
    expect(client.statuses.at(-1)?.message).toBe("timeout");
  }, 20_000);

  it("missing source_ref → Failed with a clear message", async () => {
    const { client, runner, runtime } = setup();
    const spy = { ran: false };
    const origRun = runtime.run.bind(runtime);
    runtime.run = async (opts) => {
      spy.ran = true;
      return origRun(opts);
    };
    await runner.execute(
      makeAssignment({
        job_id: "job-nosource",
        spec: makeSpec({ source_ref: "mem://does/not-exist" }),
      }),
    );
    expect(client.phases).toEqual(["Preparing", "Failed"]);
    expect(client.statuses.at(-1)?.message).toContain("not found");
    expect(spy.ran).toBe(false); // never reached Running
  });

  it("agent token and credential-shaped env never reach the child (§16.1, P9)", async () => {
    process.env.ECF_AGENT_TOKEN = "super-secret-token-value";
    try {
      const { client, runner } = setup();
      await runner.execute(
        makeAssignment({
          job_id: "job-env",
          spec: makeSpec({
            env: { NORMAL_VAR: "ok", MY_TOKEN: "leaky", AWS_ACCESS_KEY_ID: "AKIA-FAKE" },
            command: [node, "-e", "console.log(JSON.stringify(process.env))"],
          }),
        }),
      );
      const text = client.logText();
      expect(text).not.toContain("super-secret-token-value");
      expect(text).not.toContain("leaky");
      expect(text).not.toContain("AKIA-FAKE");
      expect(text).toContain("NORMAL_VAR");
      expect(text).toContain('"ECF_JOB_ID":"job-env"');
    } finally {
      delete process.env.ECF_AGENT_TOKEN;
    }
  });

  it("agent-side errors become Failed status, runner stays usable", async () => {
    const { client, runner } = setup({
      runtime: {
        materialize: async () => {
          throw new Error("runtime exploded");
        },
        run: async () => ({ exitCode: 0, timedOut: false }),
        cleanup: async () => {},
      } satisfies ContainerRuntime,
    });
    await runner.execute(makeAssignment({ job_id: "job-boom" }));
    expect(client.phases).toEqual(["Preparing", "Failed"]);
    expect(client.statuses.at(-1)?.message).toContain("runtime exploded");
    expect(runner.busy).toBe(false); // loop never crashes (§11)
  });

  it("rejects assignments with a stale epoch (§17.3)", async () => {
    const { client, runner } = setup({ config: { epoch: 5 } });
    const rt = new OrderRuntime();
    const r2 = new JobRunner(client, rt, new MemStorage(), null, makeConfig({ work_dir: workDir, epoch: 5 }), {
      warn: () => {},
    });
    await r2.execute(makeAssignment({ job_id: "job-stale", epoch: 3 }));
    expect(client.phases.at(-1)).toBe("Failed");
    expect(client.statuses.at(-1)?.message).toContain("stale epoch");
    expect(rt.events).toEqual([]); // runtime never touched
    expect(runner.busy).toBe(false);
  });
});

describe("JobRunner single concurrency (§14: one workflow per agent)", () => {
  it("queues extra assignments and runs them strictly in order", async () => {
    const rt = new OrderRuntime(15);
    const { client, runner } = setup({ runtime: rt });
    // Distinct assignment_ids (control-plane format `job_id:a{attempt}`): two
    // deliveries sharing one assignment_id are an E001 integrity conflict,
    // not queueable work.
    const p1 = runner.execute(makeAssignment({ assignment_id: "job-a:a1", job_id: "job-a" }));
    const p2 = runner.execute(makeAssignment({ assignment_id: "job-b:a1", job_id: "job-b" }));
    expect(runner.busy).toBe(true);
    expect(runner.queuedCount).toBe(1);
    await Promise.all([p1, p2]);
    const startsEnds = rt.events.filter((e) => e.startsWith("start:") || e.startsWith("end:"));
    expect(startsEnds).toEqual(["start:job-a", "end:job-a", "start:job-b", "end:job-b"]);
    expect(runner.busy).toBe(false);
    // Both jobs reported their own lifecycles.
    expect(client.statuses.filter((s) => s.job_id === "job-a" && s.phase === "Completed")).toHaveLength(1);
    expect(client.statuses.filter((s) => s.job_id === "job-b" && s.phase === "Completed")).toHaveLength(1);
  });

  it("abortCurrent kills the running job (reaper path) → Interrupted", async () => {
    const { client, runner } = setup();
    const p = runner.execute(
      makeAssignment({
        job_id: "job-abort",
        spec: makeSpec({ command: [node, "-e", "setTimeout(() => {}, 30000)"], timeout_seconds: 60 }),
      }),
    );
    await new Promise((r) => setTimeout(r, 400)); // let it reach Running
    runner.abortCurrent("reaper test");
    await p;
    expect(client.phases.at(-1)).toBe("Interrupted");
    expect(client.statuses.at(-1)?.message).toContain("aborted");
  }, 20_000);
});

describe("sanitizeJobEnv", () => {
  it("filters credential-shaped keys, keeps the rest", () => {
    const out = sanitizeJobEnv({
      PATH_LIKE: "keep",
      ECF_AGENT_TOKEN: "drop",
      npm_secret: "drop",
      MY_PASSWORD: "drop",
      SIGNING_PRIVATE_KEY: "drop",
      ACCESS_KEY_ID: "drop",
      BUILD_MODE: "keep2",
    });
    expect(out).toEqual({ PATH_LIKE: "keep", BUILD_MODE: "keep2" });
  });
});
