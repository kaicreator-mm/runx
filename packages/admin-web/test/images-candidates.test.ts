/**
 * SEP05 (#732) P3 — behavior-level oracles for the image build candidate
 * projection (executed fixtures, not source greps).
 */
import { describe, expect, it } from "vitest";
import { filterImageBuildCandidates } from "../src/screens/images/candidates.js";
import type { ResourceLeaseRow } from "../src/screens/resources/screens.js";

function lease(overrides: Partial<ResourceLeaseRow>): ResourceLeaseRow {
  return {
    id: "l-1", state: "Active", provider: "aliyun", resourceClass: "elastic",
    region: "cn-hongkong", resourceId: "i-abc123", purpose: "任务",
    expiresAt: null, createdAt: "2026-11-08T00:00:00Z", offer: null, terminal: false,
    ...overrides,
  };
}

describe("filterImageBuildCandidates (image forms behavior)", () => {
  it("offers Bound and Active leases with safe ids and pipe-free regions", () => {
    const rows = [
      lease({ id: "l-bound", state: "Bound" }),
      lease({ id: "l-active", state: "Active", region: null }),
      lease({ id: "l-active2", state: "Active", region: "ap-southeast-1" }),
    ];
    expect(filterImageBuildCandidates(rows).map((r) => r.id)).toEqual(["l-bound", "l-active", "l-active2"]);
  });

  it("never offers terminal or foreign-shaped leases", () => {
    const rows = [
      lease({ id: "l-released", state: "Released" }),
      lease({ id: "l-failed", state: "Failed" }),
      lease({ id: "l-lost", state: "Lost" }),
    ];
    expect(filterImageBuildCandidates(rows)).toEqual([]);
  });

  it("rejects unsafe instance ids and provider names (zero offered)", () => {
    // Note: dotted ids like ".." pass this client-side offer filter by
    // contract; the server re-validates the instance identity BEFORE any
    // cloud side effect (single denial, zero existence oracle).
    const rows = [
      lease({ id: "l-pipe", resourceId: "i|evil" }),
      lease({ id: "l-empty", resourceId: "" }),
      lease({ id: "l-long", resourceId: "i-" + "x".repeat(200) }),
      lease({ id: "l-badprovider", provider: "Aliyun" }),
      lease({ id: "l-emptyprovider", provider: "" }),
    ];
    expect(filterImageBuildCandidates(rows)).toEqual([]);
  });

  it("rejects regions carrying the form-encoding pipe delimiter", () => {
    const rows = [
      lease({ id: "l-piperegion", region: "cn|foreign" }),
      lease({ id: "l-ok", region: "cn-hongkong" }),
    ];
    expect(filterImageBuildCandidates(rows).map((r) => r.id)).toEqual(["l-ok"]);
  });

  it("is pure: the input array is not mutated", () => {
    const rows = [lease({ id: "l-1" }), lease({ id: "l-2", state: "Released" })];
    const snapshot = JSON.parse(JSON.stringify(rows)) as unknown[];
    filterImageBuildCandidates(rows);
    expect(rows).toEqual(snapshot);
  });
});
