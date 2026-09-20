/** GC support (§17.5) — tag-filtered listing, pagination, region isolation. */
import { describe, expect, it } from "vitest";
import { AliyunApiError } from "../src/client.ts";
import { DEPLOYMENT, createTestEnv, makeInstance } from "./fakes.ts";

describe("listManaged", () => {
  it("filters by the ECF tags and maps instances to ManagedResource", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("describeInstances", (params) => {
          expect(params.tagFilters).toEqual([
            { key: "ecf:managed", value: "true" },
            { key: "ecf:deployment", value: DEPLOYMENT },
          ]);
          expect(params.maxResults).toBe(100);
          return {
            instances: [
              makeInstance({
                instanceId: "i-a",
                status: "Running",
                creationTime: "2026-09-20T00:05:00Z",
                autoReleaseTime: "2026-09-20T01:00:00Z",
                tags: { "ecf:managed": "true", "ecf:deployment": DEPLOYMENT, "ecf:lease": "lease-0001" },
              }),
            ],
            nextToken: null,
          };
        });
      },
    });
    const managed = await env.provider.listManaged(DEPLOYMENT, "cn-hongkong");
    expect(managed).toEqual([
      {
        resource_id: "i-a",
        provider: "aliyun",
        region: "cn-hongkong",
        labels: { "ecf:managed": "true", "ecf:deployment": DEPLOYMENT, "ecf:lease": "lease-0001" },
        state: "Running",
        created_at: "2026-09-20T00:05:00Z",
        expires_at_hint: "2026-09-20T01:00:00Z",
      },
    ]);
  });

  it("pages through NextToken until exhausted", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        let page = 0;
        fake.on("describeInstances", (params) => {
          page += 1;
          if (page === 1) {
            expect(params.nextToken).toBeUndefined();
            return { instances: [makeInstance({ instanceId: "i-1" })], nextToken: "page2" };
          }
          expect(params.nextToken).toBe("page2");
          return { instances: [makeInstance({ instanceId: "i-2" })], nextToken: null };
        });
      },
    });
    const managed = await env.provider.listManaged(DEPLOYMENT, "cn-hongkong");
    expect(managed.map((m) => m.resource_id)).toEqual(["i-1", "i-2"]);
    expect(env.fakeFor("cn-hongkong").countCalls("describeInstances")).toBe(2);
  });

  it("sweeps only the defaultRegion when no region is given", async () => {
    const env = createTestEnv({
      provider: { defaultRegion: "cn-hangzhou" },
      onFake: (_region, fake) => {
        fake.on("describeInstances", () => ({ instances: [], nextToken: null }));
      },
    });
    await env.provider.listManaged(DEPLOYMENT);
    expect([...env.fakes.keys()]).toEqual(["cn-hangzhou"]);
  });

  it("isolates per-region failures into warnings and keeps the healthy regions", async () => {
    const env = createTestEnv({
      badRegions: ["bad-region"],
      provider: { regions: ["cn-hongkong", "bad-region"], defaultRegion: undefined },
      onFake: (_region, fake) => {
        fake.on("describeInstances", () => ({ instances: [makeInstance({ instanceId: "i-hk" })], nextToken: null }));
      },
    });
    const managed = await env.provider.listManaged(DEPLOYMENT);
    expect(managed.map((m) => [m.region, m.resource_id])).toEqual([["cn-hongkong", "i-hk"]]);
    expect(env.provider.warnings.some((w) => w.includes("bad-region"))).toBe(true);
  });

  it("reports API failures of a region as warnings, not throws", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("describeInstances", () => {
          throw new AliyunApiError("Throttling.User", "flow control");
        });
      },
    });
    const managed = await env.provider.listManaged(DEPLOYMENT, "cn-hongkong");
    expect(managed).toEqual([]);
    expect(env.provider.warnings.some((w) => w.includes("Throttling"))).toBe(true);
  });
});
