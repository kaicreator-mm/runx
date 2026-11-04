import { describe, expect, it } from "vitest";
import {
  leaseActionHints,
  leaseTableRow,
  nodeTableRow,
  planeView,
  topologyProvenance,
  topologySummary,
  UNKNOWN,
} from "../src/screens/resources/screens.js";
import type {
  ResourceLeaseRow,
  ResourceNodeRow,
  ResourcePlaneEvidence,
  ResourceTopology,
} from "../src/screens/resources/screens.js";

function lease(seed: Partial<ResourceLeaseRow> = {}): ResourceLeaseRow {
  return {
    id: "lease-1", state: "Bound", provider: "aliyun", resourceClass: "ecs",
    region: null, resourceId: null, purpose: null, expiresAt: null, createdAt: null,
    offer: null, terminal: false, ...seed,
  };
}

describe("resource screen projections stay truthful about unknown/partial data", () => {
  it("maps null lease fields to 未知 and formats offer prices only from real evidence", () => {
    const row = leaseTableRow(lease());
    expect(row.region).toBe(UNKNOWN);
    expect(row.resourceId).toBe(UNKNOWN);
    expect(row.purpose).toBe(UNKNOWN);
    expect(row.expiresAt).toBe(UNKNOWN);
    expect(row.price).toBe(UNKNOWN);
    const priced = leaseTableRow(lease({
      region: "cn-hongkong", resourceId: "i-1", purpose: "jobs",
      offer: { instanceType: "ecs.g6.large", pricePerHour: 0.35, currency: "CNY" },
    }));
    expect(priced.price).toBe("0.3500 CNY/h");
    expect(priced.region).toBe("cn-hongkong");
  });

  it("gates actions by role and lease truth; terminal/ownerless-instance leases expose nothing", () => {
    const live = lease({ region: "cn-hongkong", resourceId: "i-1" });
    expect(leaseActionHints(live, "viewer"))
      .toEqual({ canRelease: false, canWebSsh: false, canSshOpen: false, canSshClose: false });
    expect(leaseActionHints(live, "operator"))
      .toEqual({ canRelease: true, canWebSsh: true, canSshOpen: false, canSshClose: false });
    expect(leaseActionHints(live, "admin"))
      .toEqual({ canRelease: true, canWebSsh: true, canSshOpen: true, canSshClose: true });
    const noInstance = lease({ region: "cn-hongkong", resourceId: null });
    expect(leaseActionHints(noInstance, "admin").canWebSsh).toBe(false);
    expect(leaseActionHints(noInstance, "admin").canSshOpen).toBe(false);
    expect(leaseActionHints(noInstance, "admin").canSshClose).toBe(false);
    // Terminal leases stay fully blocked for release/open, but a row that
    // still carries durable region+instance identity offers safe cleanup.
    const terminal = lease({ region: "cn-hongkong", resourceId: "i-1", state: "Released", terminal: true });
    expect(leaseActionHints(terminal, "admin"))
      .toEqual({ canRelease: false, canWebSsh: false, canSshOpen: false, canSshClose: true });
    expect(leaseActionHints(terminal, "operator").canSshClose).toBe(false);
    // Missing identity (no region and/or no instance) → no cleanup action.
    const terminalNoRegion = lease({ region: null, resourceId: "i-1", state: "Failed", terminal: true });
    expect(leaseActionHints(terminalNoRegion, "admin").canSshClose).toBe(false);
    const terminalNoInstance = lease({ region: "cn-hongkong", resourceId: null, state: "Lost", terminal: true });
    expect(leaseActionHints(terminalNoInstance, "admin").canSshClose).toBe(false);
  });

  it("projects node inventory without inventing heartbeats or architecture", () => {
    const node: ResourceNodeRow = {
      id: "pool-1", status: "online", cpuTotal: 8, cpuAllocated: 2,
      memoryGiB: 16, memoryAllocatedGiB: 4, arch: null, region: null, lastHeartbeat: null,
    };
    expect(nodeTableRow(node)).toEqual({
      id: "pool-1", status: "online", cpu: "2/8", memoryGiB: "4/16",
      arch: UNKNOWN, region: UNKNOWN, lastHeartbeat: UNKNOWN,
    });
  });

  it("summarizes topology from evidence and keeps empty maps as 无记录, not zero-healthy", () => {
    const topology: ResourceTopology = {
      generatedAt: "2026-11-03T00:00:00Z",
      provenance: [
        { source: "control_plane_leases", tenantPinned: true, at: "2026-11-03T00:00:00Z" },
        { source: "control_plane_pool_nodes", tenantPinned: false, at: "2026-11-03T00:00:00Z" },
      ],
      leases: { total: 2, active: 1, terminal: 1, byState: { Bound: 1, Released: 1 }, byProvider: { aliyun: 2 }, woodpeckerExecutors: 0 },
      poolNodes: { total: 0, byStatus: {} },
    };
    const summary = topologySummary(topology);
    expect(summary.find((e) => e.label === "按状态")?.value).toBe("Bound: 1 · Released: 1");
    expect(summary.find((e) => e.label === "节点按状态")?.value).toBe("无记录");
    expect(topologyProvenance(topology)).toContain("control_plane_leases（租户钉死）");
    expect(topologyProvenance(topology)).toContain("control_plane_pool_nodes（部署级）");
  });

  it("renders network/storage planes as unknown — no healthy/zero branch exists", () => {
    const plane: ResourcePlaneEvidence = {
      plane: "network", status: "unknown", evidence: null,
      note: "没有权威数据源", at: "2026-11-03T00:00:00Z",
    };
    const view = planeView(plane);
    expect(view.status).toContain("未知");
    expect(view.status).not.toContain("健康");
    expect(view.detail).toBe("没有权威数据源");
    expect(planeView({ ...plane, plane: "storage" }).title).toBe("存储");
  });
});
