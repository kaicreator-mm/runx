/**
 * A04 (#663) — Cell private capability layer + startup readiness stage with
 * FAKE network/mount probes (no real NFS/SSH/proxy/cloud). Real private-network
 * E3 is a separate lane. Covers: non-root NFS mount identity fences, private
 * endpoint fail-closed validation, per-capability READY projection, session-DB
 * restore from the private NFS snapshot (fake fs + real A02 manifest code),
 * and the ZCode+NFS-RW+SSH readiness stage ordering.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentStateContractError } from "@ecf/contracts";
import {
  CellBoundaryError,
  assertPrivateCellEndpoint,
  probeCellNfs,
  probeCellSsh,
  probeCellProxy,
  projectCellReadiness,
  restoreCellSessionDatabase,
  runCellRuntimeReadinessStage,
} from "../src/agent-state/cell-mount.ts";
import type { CellMountProbeDeps, CellSessionRestoreInput } from "../src/agent-state/cell-mount.ts";
import type { NfsMountCapability } from "@ecf/contracts";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

/** Fully-green fake probe surface; individual tests override pieces. */
function greenDeps(over?: Partial<CellMountProbeDeps>): CellMountProbeDeps {
  return {
    statMount: async () => ({ path: "/nfs", uid: 1000, gid: 1000, readonly: false, writable_by_uid: 1000 }),
    probeReadWrite: async () => {},
    processUid: () => 1000,
    probeSsh: async () => ({ ok: true, detail: "pinned host key verified on private endpoint" }),
    probeProxy: async () => ({ ok: true, detail: "private proxy reachable" }),
    probeZcode: async () => ({ ok: true, detail: "3.16.3 headless" }),
    ...over,
  };
}

describe("A04 — private endpoint boundary (no public IP/NFS/SSH port)", () => {
  it("accepts RFC1918/ULA/loopback endpoints and rejects public and malformed ones", () => {
    expect(() => assertPrivateCellEndpoint({ kind: "ssh", host: "172.30.0.9", port: 22 })).not.toThrow();
    expect(() => assertPrivateCellEndpoint({ kind: "nfs", host: "10.1.2.3", port: 2049 })).not.toThrow();
    expect(() => assertPrivateCellEndpoint({ kind: "proxy", host: "fd00::9", port: 3128 })).not.toThrow();
    expect(() => assertPrivateCellEndpoint({ kind: "proxy", host: "127.0.0.1", port: 3128 })).not.toThrow();
    for (const bad of [
      { kind: "ssh" as const, host: "47.79.240.83", port: 22 },
      { kind: "nfs" as const, host: "8.8.8.8", port: 2049 },
      { kind: "proxy" as const, host: "2001:4860::8888", port: 3128 },
      { kind: "ssh" as const, host: "172.30.0.9", port: 0 },
      { kind: "ssh" as const, host: "172.30.0.9", port: 70000 },
    ]) {
      expect(() => assertPrivateCellEndpoint(bad)).toThrow(CellBoundaryError);
    }
  });
});

describe("A04 — non-root NFS mount identity probes", () => {
  const capability = (over: Partial<NfsMountCapability>): NfsMountCapability => ({
    path: "/nfs", uid: 1000, gid: 1000, readonly: false, writable_by_uid: 1000, ...over,
  });

  it("ready when non-root, rw, uid matches the process and the probe write succeeds", async () => {
    const probe = await probeCellNfs("/nfs", greenDeps());
    expect(probe.ready).toBe(true);
    expect(probe.mount?.uid).toBe(1000);
    expect(probe.detail).toContain("probe write");
  });

  it("NOT ready on read-only, root-owned, uid-mismatch and probe-write failure — with the exact violation", async () => {
    const ro = await probeCellNfs("/nfs", greenDeps({ statMount: async () => capability({ readonly: true }) }));
    expect(ro.ready).toBe(false);
    expect(ro.detail).toContain("read-only");
    const rootOwned = await probeCellNfs("/nfs", greenDeps({ statMount: async () => capability({ uid: 0 }) }));
    expect(rootOwned.ready).toBe(false);
    expect(rootOwned.detail).toContain("uid=0");
    const mismatch = await probeCellNfs("/nfs", greenDeps({ processUid: () => 1234 }));
    expect(mismatch.ready).toBe(false);
    expect(mismatch.detail).toContain("expected uid 1234");
    const writeFail = await probeCellNfs("/nfs", greenDeps({ probeReadWrite: async () => { throw new Error("EROFS"); } }));
    expect(writeFail.ready).toBe(false);
    expect(writeFail.detail).toContain("probe write failed");
  });
});

describe("A04 — SSH / proxy capability probes stay private-first", () => {
  it("a public SSH endpoint is rejected BEFORE any network probe", async () => {
    let probed = false;
    const probe = await probeCellSsh({ kind: "ssh", host: "47.79.240.83", port: 22 }, greenDeps({
      probeSsh: async () => { probed = true; return { ok: true, detail: "x" }; },
    }));
    expect(probe.ready).toBe(false);
    expect(probe.detail).toContain("not a private cell address");
    expect(probed).toBe(false);
  });

  it("private proxy endpoint probes liveness; failure projects not-ready", async () => {
    const ok = await probeCellProxy({ kind: "proxy", host: "172.30.0.4", port: 3128 }, greenDeps());
    expect(ok.ready).toBe(true);
    const down = await probeCellProxy({ kind: "proxy", host: "172.30.0.4", port: 3128 }, greenDeps({
      probeProxy: async () => ({ ok: false, detail: "connection refused" }),
    }));
    expect(down.ready).toBe(false);
    expect(down.detail).toContain("refused");
  });
});

describe("A04 — per-capability ready projection", () => {
  it("mandatory capabilities gate readiness; unconfigured proxy is not silently required", () => {
    const caps = [
      { capability: "zcode" as const, ready: true, detail: "ok" },
      { capability: "nfs" as const, ready: true, detail: "ok" },
      { capability: "ssh" as const, ready: false, detail: "down" },
    ];
    const withSshDown = projectCellReadiness(caps);
    expect(withSshDown.ready).toBe(false);
    expect(withSshDown.notReady).toEqual(["ssh"]);
    const allGreen = projectCellReadiness(caps.map(c => ({ ...c, ready: true })));
    expect(allGreen.ready).toBe(true);
    const noProxy = projectCellReadiness(caps.map(c => ({ ...c, ready: true })), { proxyConfigured: false });
    expect(noProxy.ready).toBe(true);
    const proxyDown = projectCellReadiness([...caps.map(c => ({ ...c, ready: true })), { capability: "proxy" as const, ready: false, detail: "down" }]);
    expect(proxyDown.ready).toBe(false);
    expect(proxyDown.notReady).toEqual(["proxy"]);
  });
});

function mkdirLocal(dir: string): string {
  const localDir = join(dir, "local");
  mkdirSync(localDir, { recursive: true });
  return localDir;
}

describe("A04 — session DB restore from the private NFS snapshot (fake fs)", () => {
  function snapshotFixture(): { root: string; input: CellSessionRestoreInput } {
    const dir = mkdtempSync(join(tmpdir(), "runx-a04-"));
    temps.push(dir);
    const root = join(dir, "nfs");
    mkdirSync(join(root, "snapshots"), { recursive: true });
    const db = Buffer.from("SQLite-format-3 fake live bytes");
    const sha = createHash("sha256").update(db).digest("hex");
    writeFileSync(join(root, "snapshots", "snap-0001.db"), db);
    writeFileSync(
      join(root, "manifest.ndjson"),
      `${JSON.stringify({ kind: "snapshot", snapshot_id: "snap-0001", session_id: "sess-1", sequence: 2, status: "COMPLETE", artifact_path: "snapshots/snap-0001.db", artifact_sha256: sha, artifact_bytes: db.byteLength, started_at: "2026-11-09T09:59:00Z", completed_at: "2026-11-09T10:00:00Z", writer_id: "agent-a" })}\n`,
    );
    const localDir = join(dir, "local");
    mkdirSync(localDir, { recursive: true });
    return {
      root,
      input: {
        nfsRoot: root,
        manifestPath: join(root, "manifest.ndjson"),
        writerId: "agent-a",
        targetDbPath: join(localDir, "session.db"),
      },
    };
  }

  it("restores the last CONSISTENT snapshot to the local DB path with byte verification", async () => {
    const { input } = snapshotFixture();
    const outcome = await restoreCellSessionDatabase(input, { snapshot: "expected" });
    expect(outcome.restored).toBe(true);
    expect(outcome.snapshotId).toBe("snap-0001");
    expect(outcome.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
    mkdirSync(dirname(input.targetDbPath), { recursive: true });
  });

  it("first boot (snapshot optional) reports nothing-to-restore instead of failing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-a04-empty-"));
    temps.push(dir);
    const outcome = await restoreCellSessionDatabase(
      { nfsRoot: dir, manifestPath: join(dir, "missing.ndjson"), writerId: "agent-a", targetDbPath: join(mkdirLocal(dir), "s.db") },
      { snapshot: "optional" },
    );
    expect(outcome.restored).toBe(false);
    expect(outcome.detail).toContain("no CONSISTENT snapshot");
  });

  it("resume boot (snapshot expected) with no manifest fails closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-a04-none-"));
    temps.push(dir);
    await expect(restoreCellSessionDatabase(
      { nfsRoot: dir, manifestPath: join(dir, "missing.ndjson"), writerId: "agent-a", targetDbPath: join(mkdirLocal(dir), "s.db") },
      { snapshot: "expected" },
    )).rejects.toThrow(AgentStateContractError);
  });
});

describe("A04 — startup readiness stage (ZCode + NFS RW + SSH, resume-first)", () => {
  function stageFixture(over?: Partial<CellMountProbeDeps>) {
    const dir = mkdtempSync(join(tmpdir(), "runx-a04-stage-"));
    temps.push(dir);
    const root = join(dir, "nfs");
    mkdirSync(join(root, "snapshots"), { recursive: true });
    const db = Buffer.from("live-bytes");
    const sha = createHash("sha256").update(db).digest("hex");
    writeFileSync(join(root, "snapshots", "snap-1.db"), db);
    writeFileSync(join(root, "manifest.ndjson"), `${JSON.stringify({ kind: "snapshot", snapshot_id: "snap-1", session_id: "sess-1", sequence: 1, status: "COMPLETE", artifact_path: "snapshots/snap-1.db", artifact_sha256: sha, artifact_bytes: db.byteLength, started_at: "2026-11-09T09:59:00Z", completed_at: "2026-11-09T10:00:00Z", writer_id: "agent-w" })}\n`);
    return {
      options: {
        nfs: { root, endpoint: { kind: "nfs" as const, host: "172.30.0.20", port: 2049 } },
        ssh: { kind: "ssh" as const, host: "172.30.0.9", port: 22 },
        zcode: { expectVersionPrefix: "3.16" },
        sessionRestore: {
          nfsRoot: root,
          manifestPath: join(root, "manifest.ndjson"),
          writerId: "agent-w",
          targetDbPath: join(mkdirLocal(dir), "session.db"),
          snapshot: "expected" as const,
        },
        deps: greenDeps(over),
      },
    };
  }

  it("READY projects all capabilities green after a successful snapshot restore", async () => {
    const { options } = stageFixture();
    const readiness = await runCellRuntimeReadinessStage(options);
    expect(readiness.ready).toBe(true);
    expect(readiness.sessionRestore.restored).toBe(true);
    expect(readiness.capabilities.map(c => c.capability).sort()).toEqual(["nfs", "ssh", "zcode"]);
  });

  it("a public endpoint in the stage plan fails closed before any probe or restore", async () => {
    const { options } = stageFixture();
    let restoreHappened = false;
    (options as { deps: CellMountProbeDeps }).deps = greenDeps({
      probeZcode: async () => { restoreHappened = true; return { ok: true, detail: "x" }; },
    });
    const bad = { ...options, ssh: { kind: "ssh" as const, host: "8.8.8.8", port: 22 } };
    await expect(runCellRuntimeReadinessStage(bad)).rejects.toThrow(CellBoundaryError);
    expect(restoreHappened).toBe(false);
  });

  it("NFS not-ready keeps the runtime NOT ready with the capability named", async () => {
    const { options } = stageFixture({ statMount: async () => ({ path: "/nfs", uid: 0, gid: 0, readonly: false, writable_by_uid: 0 }) });
    const readiness = await runCellRuntimeReadinessStage(options);
    expect(readiness.ready).toBe(false);
    expect(readiness.notReady).toContain("nfs");
  });

  it("zcode version prefix mismatch downgrades the zcode capability (not the whole stage silently)", async () => {
    const { options } = stageFixture({ probeZcode: async () => ({ ok: true, detail: "9.9.9 headless" }) });
    const readiness = await runCellRuntimeReadinessStage(options);
    expect(readiness.ready).toBe(false);
    expect(readiness.notReady).toEqual(["zcode"]);
    const zc = readiness.capabilities.find(c => c.capability === "zcode");
    expect(zc?.detail).toContain("expected prefix 3.16");
  });
});
