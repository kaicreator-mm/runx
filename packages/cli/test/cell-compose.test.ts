/** C05 immutable effective Cell authority / local same-config composition gates. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { buildSystem } from "../src/compose.ts";
import { configuredCellClocks, resolveEffectiveCell } from "../src/cell-compose.ts";

const digest = "a".repeat(64);
const imageRef = `woodpeckerci/woodpecker-agent:v3.18.1@sha256:${digest}`;
const cell = {
  cellId: "cell-a",
  provider: "fake",
  topology: { region: "fake-east", publicIp: false },
  workers: {
    imageRef,
    resources: { cpuCount: 2, memoryGib: 4 },
    labels: { backend: "local", cell: "cell-a", "managed-by": "runx" },
  },
  runtime: {
    grpcEndpoint: "cell-gateway.internal:9000",
    agentImageRef: imageRef,
    agentSecretRef: { kind: "env", ref: "ECF_AGENT_CREDENTIALS" },
  },
  scaling: { minAgents: 0, maxAgents: 2, idleTimeoutSeconds: 300, scaleIntervalMs: 15000, leaseTtlSeconds: 900 },
  env: { ECF_PUBLIC_MIRROR: "mirror.internal" },
};
function config(overrides: Record<string, unknown> = {}) {
  return loadConfig("", {}, {
    deployment: "cell-test",
    tenant: "tenant-a",
    providers: { fake: true },
    storage: { scheme: "mem" },
    cell,
    ...overrides,
  }).config;
}

describe("#830 agent-boot producer composition (config file → serving CP)", () => {
  it("an agentBoot block in the config file reaches the composed CP publisher; absent = disabled", () => {
    const withBoot = buildSystem(config({
      agentBoot: { root: "/export/cell", defaultKind: "zcode-llm-agent", cellProxyEndpoint: "172.30.0.10:3128" },
    }), { inertCpMemoryStore: true });
    expect(withBoot.cp.agentBoot).not.toBeNull();
    expect(withBoot.cp.agentBoot?.root).toBe("/export/cell");
    expect(withBoot.cp.agentBoot?.kindForLease("worker")).toBe("zcode-llm-agent");
    withBoot.dispose();

    const withoutBoot = buildSystem(config(), { inertCpMemoryStore: true });
    expect(withoutBoot.cp.agentBoot).toBeNull();
    withoutBoot.dispose();
  });
});

describe("C05 Cell composition", () => {
  it("captures one stable revision, redacts effective diagnostics and freezes the launch snapshot", () => {
    const authority = resolveEffectiveCell(config())!;
    const a = authority.forNewLease("lease-a");
    const b = authority.forNewLease("lease-b");
    expect(a.configRevision).toBe(authority.configRevision);
    expect(b.configRevision).toBe(authority.configRevision);
    expect(a.planRevision).not.toBe(b.planRevision);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.resources)).toBe(true);
    expect(Object.isFrozen(authority.profile)).toBe(true);
    expect(authority.diagnostics.env).toEqual({ ECF_PUBLIC_MIRROR: "[redacted]" });
    expect(JSON.stringify(authority.diagnostics)).not.toContain("mirror.internal");
    expect(JSON.stringify(authority.diagnostics)).not.toContain("ECF_AGENT_CREDENTIALS=");
    expect(configuredCellClocks(authority)).toEqual({
      leaseTtlSeconds: 900, idleTimeoutSeconds: 300, scaleIntervalMs: 15000,
    });
  });

  it("changing the Cell config only changes new leases, not a prior persisted plan object", () => {
    const first = resolveEffectiveCell(config())!;
    const saved = first.forNewLease("old-lease");
    const second = resolveEffectiveCell(config({
      cell: { ...cell, scaling: { ...cell.scaling, maxAgents: 3 } },
    }))!;
    expect(first.configRevision).not.toBe(second.configRevision);
    expect(saved.configRevision).toBe(first.configRevision);
    expect(saved.leaseId).toBe("old-lease");
    expect(second.forNewLease("new-lease").configRevision).toBe(second.configRevision);
  });

  it("refuses mismatched legacy network, lease TTL, or disabled Cell provider", () => {
    expect(() => resolveEffectiveCell(config({
      cell: { ...cell, topology: { ...cell.topology, publicIp: true } },
    }))).toThrow(/publicIp/);
    expect(() => resolveEffectiveCell(config({
      tuning: { leaseTtlSeconds: 3600 },
    }))).toThrow(/leaseTtlSeconds/);
    expect(() => resolveEffectiveCell(config({
      providers: { fake: false },
    }))).toThrow(/providers.fake/);
    const authority = resolveEffectiveCell(config())!;
    expect(() => authority.forNewLease("")).toThrow(/lease ID/);
  });

  it("runs two same-config CP/standalone-Admin compositions without a second file-store authority", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "runx-c05-"));
    const cpDb = path.join(dir, "cp.sqlite");
    const shared = config({ dbPath: cpDb });
    let cp: ReturnType<typeof buildSystem> | null = null;
    let admin: ReturnType<typeof buildSystem> | null = null;
    try {
      cp = buildSystem(shared, { env: {} });
      admin = buildSystem(shared, { env: {}, inertCpMemoryStore: true });
      const newLease = cp.cp.leases.createWriteAhead({ provider: "fake" });
      expect(newLease.cell_id).toBe("cell-a");
      expect(newLease.worker_launch_plan?.leaseId).toBe(newLease.lease_id);
      expect(cp.cp.store.getLease(newLease.lease_id)?.worker_launch_plan).toEqual(newLease.worker_launch_plan);
      expect(cp.effectiveCell?.configRevision).toBe(admin.effectiveCell?.configRevision);
      expect(cp.cp.config.dbPath).toBe(cpDb);
      expect(admin.cp.config.dbPath).toBe(":memory:");
      expect(admin.effectiveCell?.forNewLease("lease-a").configRevision)
        .toBe(cp.effectiveCell?.configRevision);
    } finally {
      await admin?.dispose();
      await cp?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
