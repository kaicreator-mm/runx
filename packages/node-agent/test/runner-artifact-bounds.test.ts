/**
 * T08 F-D05 runner-side regression: artifact collection enforces the explicit
 * bounds and fails the job with a TYPED oversize error (never a silent
 * truncation, never an unbounded read).
 */
import { createHash } from "node:crypto";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { ArtifactBounds } from "@ecf/storage";
import { NetworkAccountant } from "../src/accounting.ts";
import { JobRunner } from "../src/runner.ts";
import { ProcessRuntime } from "../src/runtime.ts";
import { FakeControlPlaneClient, MemStorage, makeAssignment, makeConfig, makeSpec } from "./helpers.ts";

let workDir: string;
beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "ecf-runner-bounds-"));
});

function setup(bounds: ArtifactBounds) {
  const client = new FakeControlPlaneClient();
  const storage = new MemStorage();
  const runtime = new ProcessRuntime({ killGraceMs: 500 });
  const accountant = new NetworkAccountant({ counterSource: async () => undefined, warn: () => {} });
  const config = makeConfig({ work_dir: workDir, log_flush_ms: 20 });
  const runner = new JobRunner(client, runtime, storage, accountant, config, {
    networkReportIntervalMs: 60_000,
    warn: () => {},
    // T08: explicit artifact bounds, enforced by collection.
    artifactBounds: bounds,
  });
  return { client, storage, runner, config };
}

const node = process.execPath;

function writeArtifactsCommand(files: Array<[string, number]>): string[] {
  const body = [
    "const fs=require('fs');",
    "const dir=process.env.ECF_ARTIFACT_DIR;",
    "fs.mkdirSync(dir,{recursive:true});",
    ...files.map(([name, size]) => `fs.writeFileSync(dir + '/${name}', Buffer.alloc(${size}, 0x61));`),
  ].join("");
  return [node, "-e", body];
}

describe("JobRunner artifact bounds (F-D05)", () => {
  it("oversize artifact → job Failed with the typed ARTIFACT_LIMIT_OBJECT_BYTES error", async () => {
    const { client, storage, runner } = setup({ maxObjects: 10, maxObjectBytes: 64 * 1024, maxTotalBytes: 1024 * 1024 });
    await runner.execute(
      makeAssignment({
        job_id: "job-oversize",
        artifact_prefix: "jobs/job-oversize/",
        spec: makeSpec({ command: writeArtifactsCommand([["big.bin", 128 * 1024]]) }),
      }),
    );
    expect(client.phases.at(-1)).toBe("Failed");
    const failed = client.statuses.at(-1);
    expect(failed?.message).toContain("ARTIFACT_LIMIT_OBJECT_BYTES");
    expect(storage.text("jobs/job-oversize/artifacts/big.bin")).toBeUndefined();
    await expect(stat(path.join(workDir, "jobs", "job-oversize"))).rejects.toThrow();
  }, 20_000);

  it("artifact-count limit → typed ARTIFACT_LIMIT_OBJECTS failure", async () => {
    const { client, storage, runner } = setup({ maxObjects: 1, maxObjectBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024 });
    await runner.execute(
      makeAssignment({
        job_id: "job-count",
        artifact_prefix: "jobs/job-count/",
        spec: makeSpec({ command: writeArtifactsCommand([["a.txt", 10], ["b.txt", 10]]) }),
      }),
    );
    expect(client.phases.at(-1)).toBe("Failed");
    expect(client.statuses.at(-1)?.message).toContain("ARTIFACT_LIMIT_OBJECTS");
    // The first object was legitimately collected before the refusal.
    expect(storage.text("jobs/job-count/artifacts/a.txt")).toBe("a".repeat(10));
    expect(storage.text("jobs/job-count/artifacts/b.txt")).toBeUndefined();
    expect(client.artifacts).toHaveLength(1);
  }, 20_000);

  it("within-bounds artifacts still collect with streaming-verified sha256", async () => {
    const { client, storage, runner } = setup({ maxObjects: 10, maxObjectBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024 });
    await runner.execute(
      makeAssignment({
        job_id: "job-ok",
        artifact_prefix: "jobs/job-ok/",
        spec: makeSpec({ command: writeArtifactsCommand([["ok.txt", 2048]]) }),
      }),
    );
    expect(client.phases.at(-1)).toBe("Completed");
    const stored = await storage.objects.get("jobs/job-ok/artifacts/ok.txt");
    expect(stored?.byteLength).toBe(2048);
    expect(client.artifacts[0]?.sha256).toBe(createHash("sha256").update(Buffer.alloc(2048, 0x61)).digest("hex"));
    expect(client.artifacts[0]?.size_bytes).toBe(2048);
  }, 20_000);
});
