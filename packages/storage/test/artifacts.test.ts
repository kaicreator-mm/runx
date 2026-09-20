import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ArtifactRefSchema, parseStorageRef } from "@ecf/contracts";
import {
  ArtifactManager,
  jobArtifactKey,
  jobEvidenceKey,
  jobLogKey,
  jobSourceKey,
} from "../src/artifacts.ts";
import { FsBackend } from "../src/fs.ts";
import { MemBackend } from "../src/mem.ts";
import { OssBackend } from "../src/oss.ts";
import type { OssClientLike } from "../src/oss.ts";

const FIXED_NOW = "2026-09-20T12:00:00Z";
const now = () => FIXED_NOW;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("artifact key layout", () => {
  it("uses the canonical layout", () => {
    expect(jobArtifactKey("j1", "out.bin")).toBe("jobs/j1/artifacts/out.bin");
    expect(jobLogKey("j1", "run.log")).toBe("jobs/j1/logs/run.log");
    expect(jobSourceKey("j1", "bundle.tar.gz")).toBe("jobs/j1/source/bundle.tar.gz");
    expect(jobEvidenceKey("j1", "placement.json")).toBe("evidence/j1/placement.json");
  });
});

describe("ArtifactManager on FsBackend", () => {
  let root: string;
  let backend: FsBackend;
  let manager: ArtifactManager;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "ecf-artifacts-"));
    backend = new FsBackend(root);
    manager = new ArtifactManager(backend, { now });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("putArtifact writes jobs/{id}/artifacts/{name} and returns a valid ArtifactRef", async () => {
    const bytes = Buffer.from("report-content");
    const ref = await manager.putArtifact("job-42", "report.txt", bytes, "text/plain");

    // Layout exactness: the object is on disk at the canonical path.
    const onDisk = await stat(path.join(root, "jobs", "job-42", "artifacts", "report.txt"));
    expect(onDisk.isFile()).toBe(true);

    expect(ref.job_id).toBe("job-42");
    expect(ref.kind).toBe("artifact");
    expect(ref.uri).toBe("fs://jobs/job-42/artifacts/report.txt");
    expect(ref.size_bytes).toBe(bytes.byteLength);
    expect(ref.sha256).toBe(sha256(bytes));
    expect(ref.content_type).toBe("text/plain");
    expect(ref.created_at).toBe(FIXED_NOW);
    expect(ref.id).toMatch(/^art-[0-9a-f]{32}$/);
    expect(() => ArtifactRefSchema.parse(ref)).not.toThrow();

    // The uri round-trips through contracts' parseStorageRef back to the key.
    expect(parseStorageRef(ref.uri)).toEqual({ scheme: "fs", bucket: "", key: "jobs/job-42/artifacts/report.txt" });
  });

  it("derives deterministic ids: same input -> same id, different name -> different id", async () => {
    const bytes = Buffer.from("same");
    const a = await manager.putArtifact("j1", "x.bin", bytes);
    const b = await manager.putArtifact("j1", "x.bin", bytes);
    const c = await manager.putArtifact("j1", "y.bin", bytes);
    expect(a.id).toBe(b.id);
    expect(a.id).not.toBe(c.id);
  });

  it("getArtifact/putLog/getLog/putSource/getSource/putEvidence/getEvidence roundtrip", async () => {
    await manager.putArtifact("j1", "a.bin", Buffer.from("A"));
    expect(Buffer.from((await manager.getArtifact("j1", "a.bin")) as Uint8Array).toString()).toBe("A");

    const logRef = await manager.putLog("j1", "run.log", Buffer.from("line1\nline2\n"));
    expect(logRef.kind).toBe("log");
    expect(logRef.uri).toBe("fs://jobs/j1/logs/run.log");
    expect(Buffer.from((await manager.getLog("j1", "run.log")) as Uint8Array).toString()).toBe(
      "line1\nline2\n",
    );

    const srcRef = await manager.putSource("j1", "bundle.tar.gz", Buffer.from("src"));
    expect(srcRef.kind).toBe("source");
    expect(srcRef.uri).toBe("fs://jobs/j1/source/bundle.tar.gz");
    expect(Buffer.from((await manager.getSource("j1", "bundle.tar.gz")) as Uint8Array).toString()).toBe("src");

    const evRef = await manager.putEvidence("j1", "placement.json", Buffer.from('{"ok":true}'));
    expect(evRef.kind).toBe("evidence");
    expect(evRef.uri).toBe("fs://evidence/j1/placement.json");
    expect(Buffer.from((await manager.getEvidence("j1", "placement.json")) as Uint8Array).toString()).toBe(
      '{"ok":true}',
    );

    expect(await manager.getArtifact("j1", "missing.bin")).toBeUndefined();
  });

  it("listJobArtifacts rebuilds refs from list + head (logs excluded)", async () => {
    const a = Buffer.from("aaa");
    const b = Buffer.from("bbbb");
    await manager.putArtifact("j7", "two.bin", b);
    await manager.putArtifact("j7", "one.bin", a);
    await manager.putLog("j7", "run.log", Buffer.from("noisy"));
    await manager.putArtifact("j8", "other-job.bin", Buffer.from("zzz"));

    const refs = await manager.listJobArtifacts("j7");
    expect(refs.map((r) => r.uri)).toEqual([
      "fs://jobs/j7/artifacts/one.bin",
      "fs://jobs/j7/artifacts/two.bin",
    ]);
    for (const ref of refs) {
      expect(ref.job_id).toBe("j7");
      expect(ref.kind).toBe("artifact");
      expect(() => ArtifactRefSchema.parse(ref)).not.toThrow();
    }
    expect(refs[0]?.sha256).toBe(sha256(a));
    expect(refs[0]?.size_bytes).toBe(a.byteLength);
    expect(refs[1]?.sha256).toBe(sha256(b));
    expect(refs[1]?.size_bytes).toBe(b.byteLength);

    expect(await manager.listJobArtifacts("nobody")).toEqual([]);
  });

  it("rejects traversal in job ids and artifact names", async () => {
    await expect(manager.putArtifact("../evil", "a", Buffer.from("x"))).rejects.toMatchObject({
      code: "validation",
    });
    await expect(manager.putArtifact("j1", "../../etc/passwd", Buffer.from("x"))).rejects.toMatchObject({
      code: "validation",
    });
    await expect(manager.putArtifact("j1", "a\\..\\b", Buffer.from("x"))).rejects.toMatchObject({
      code: "validation",
    });
    await expect(manager.listJobArtifacts("..")).rejects.toMatchObject({ code: "validation" });
  });
});

describe("ArtifactManager uri schemes per backend", () => {
  it("builds oss://{bucket}/{key} uris", async () => {
    const oss = new OssBackend({
      bucket: "ecf-prod-bucket",
      region: "cn-hangzhou",
      internal: true,
      credentials: { accessKeyId: "ak", accessKeySecret: "sk" },
      clientFactory: () => {
        // Minimal in-memory stand-in; put must succeed for the ref test.
        const store = new Map<string, Buffer>();
        return {
          put: async (name: string, data: Buffer) => {
            store.set(name, Buffer.from(data));
            return { name, url: `https://x/${name}`, res: { status: 200, headers: {} } };
          },
          get: async (name: string) => ({ content: store.get(name) ?? Buffer.alloc(0), res: { status: 200, headers: {} } }),
          head: async (name: string) => ({
            status: 200,
            meta: null,
            res: { status: 200, headers: { "content-length": String(store.get(name)?.byteLength ?? 0) } },
          }),
          delete: async () => ({ res: { status: 204, headers: {} } }),
          listV2: async () => ({ objects: [...store.keys()].map((n) => ({ name: n })), isTruncated: false }),
          signatureUrl: () => "unused",
        } satisfies OssClientLike;
      },
    });
    const manager = new ArtifactManager(oss, { now });
    expect(manager.uriFor("jobs/j1/artifacts/a.bin")).toBe("oss://ecf-prod-bucket/jobs/j1/artifacts/a.bin");
    const ref = await manager.putArtifact("j1", "a.bin", Buffer.from("payload"));
    expect(ref.uri).toBe("oss://ecf-prod-bucket/jobs/j1/artifacts/a.bin");
    expect(parseStorageRef(ref.uri)).toEqual({
      scheme: "oss",
      bucket: "ecf-prod-bucket",
      key: "jobs/j1/artifacts/a.bin",
    });
  });

  it("builds mem://{key} uris", async () => {
    const manager = new ArtifactManager(new MemBackend({ now }), { now });
    const ref = await manager.putLog("j2", "run.log", Buffer.from("l"));
    expect(ref.uri).toBe("mem://jobs/j2/logs/run.log");
    expect(parseStorageRef(ref.uri).key).toBe("jobs/j2/logs/run.log");
  });
});
