/**
 * GC support tests (§17.5): tag-filtered listing, ManagedResource mapping,
 * region isolation.
 */
import { describe, expect, it } from "vitest";
import { instanceToManagedResource, listManagedAcrossRegions, listManagedInRegion } from "../src/gc.ts";
import { makeMockClient, RUNNING_INSTANCE, sdkError } from "./helpers.ts";

describe("listManagedInRegion", () => {
  it("queries by ecf tag filters and maps tags → labels", async () => {
    const client = makeMockClient();
    const resources = await listManagedInRegion(async () => client, "dep-1", "ap-guangzhou");

    const params = client.DescribeInstances.mock.calls[0]?.[0] as {
      Filters?: { Name: string; Values: string[] }[];
    };
    expect(params.Filters).toContainEqual({ Name: "tag:ecf:managed", Values: ["true"] });
    expect(params.Filters).toContainEqual({ Name: "tag:ecf:deployment", Values: ["dep-1"] });

    expect(resources).toHaveLength(1);
    const r = resources[0];
    expect(r?.resource_id).toBe("ins-1");
    expect(r?.provider).toBe("tencent");
    expect(r?.region).toBe("ap-guangzhou");
    expect(r?.state).toBe("RUNNING");
    expect(r?.created_at).toBe("2026-09-20T09:50:00Z");
    expect(r?.labels).toEqual({
      "ecf:managed": "true",
      "ecf:deployment": "dep-1",
      "ecf:lease": "lease-1",
      "ecf:expires_at": "2026-09-20T12:00:00Z",
    });
    expect(r?.expires_at_hint).toBe("2026-09-20T12:00:00Z");
  });

  it("paginates until TotalCount is reached", async () => {
    const client = makeMockClient();
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ ...RUNNING_INSTANCE, InstanceId: `ins-${from + i}` }));
    client.DescribeInstances
      .mockResolvedValueOnce({ TotalCount: 120, InstanceSet: page(0, 100) })
      .mockResolvedValueOnce({ TotalCount: 120, InstanceSet: page(100, 20) });
    const resources = await listManagedInRegion(async () => client, "dep-1", "ap-guangzhou");
    expect(resources).toHaveLength(120);
    expect(resources[0]?.resource_id).toBe("ins-0");
    expect(resources[119]?.resource_id).toBe("ins-119");
    expect(client.DescribeInstances).toHaveBeenCalledTimes(2);
  });
});

describe("listManagedAcrossRegions", () => {
  it("isolates failing regions into warnings", async () => {
    const factory = async (region: string) => {
      if (region === "ap-beijing") throw sdkError("RequestLimitExceeded", "throttled");
      return makeMockClient();
    };
    const { resources, warnings } = await listManagedAcrossRegions(factory, "dep-1", [
      "ap-guangzhou",
      "ap-beijing",
    ]);
    expect(resources).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ap-beijing");
  });
});

describe("instanceToManagedResource", () => {
  it("returns null for instances without an id", () => {
    expect(instanceToManagedResource({}, "ap-guangzhou")).toBeNull();
  });
});
