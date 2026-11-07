import { describe, expect, it } from "vitest";
import { mapLegacyAdminPath } from "../src/legacy-route-map.js";

describe("Admin-Web legacy deep-link mapping", () => {
  it.each([
    ["/login", "/"],
    ["/workloads/new", "/jobs/new"],
    ["/jobs/job-123", "/jobs?id=job-123"],
    ["/environments/env-1", "/environments?id=env-1"],
    ["/environments/env-1/executions", "/executions?id=env-1"],
    ["/environments/env-1/executions/exec-1", "/executions?id=env-1&execution=exec-1"],
    ["/environments/env-1/operations/op-1", "/environments?id=env-1&operation=op-1"],
    ["/environments/builds/build-1", "/environments?build=build-1"],
    ["/images/rev-1", "/images?revision=rev-1"],
    ["/instances/lease-1", "/resources?instance=lease-1"],
    ["/reports/report-1.json", "/integrations?report=report-1.json"],
    ["/leases", "/resources"],
    ["/nodes", "/resources"],
    ["/network", "/resources"],
    ["/storage", "/resources"],
    ["/topo", "/resources"],
    ["/woodpecker", "/integrations"],
    ["/reports", "/integrations"],
    ["/v06", "/capabilities"],
    ["/market", "/integrations?panel=market"],
    ["/selftest", "/integrations?panel=selftest"],
  ])("maps %s to %s", (source, expected) => {
    expect(mapLegacyAdminPath(source)).toBe(expected);
  });

  it("rejects unsafe or malformed dynamic segments and leaves unknown paths unmapped", () => {
    expect(mapLegacyAdminPath("/jobs/%2e%2e")).toBeNull();
    expect(mapLegacyAdminPath("/images/%2Fetc")).toBeNull();
    expect(mapLegacyAdminPath("/environments/%2e%2e/executions/exec-1")).toBeNull();
    expect(mapLegacyAdminPath("/environments/env-1/operations/%2Fetc")).toBeNull();
    expect(mapLegacyAdminPath("/environments/builds/%2e%2e")).toBeNull();
    expect(mapLegacyAdminPath("/unknown")).toBeNull();
    expect(mapLegacyAdminPath("/jobs")).toBeNull();
  });
});
