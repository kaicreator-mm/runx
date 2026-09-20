/**
 * release() — ownership verification before deletion (§17.6/D4), NotFound
 * success semantics (AC8), and the IncorrectInstanceStatus.Initializing retry
 * loop with a fake sleeper (docs/05-aliyun.md: ECS refuses deletion for ~60s
 * after launch).
 */
import { describe, expect, it } from "vitest";
import { AliyunApiError } from "../src/client.ts";
import type { DeleteInstanceParams, InstanceItem } from "../src/client.ts";
import { DEPLOYMENT, createTestEnv, makeInstance, makeLease } from "./fakes.ts";
import type { TestEnv } from "./fakes.ts";

interface ReleaseEnvOptions {
  /** What DescribeInstances returns (default: one managed instance). */
  describeResult?: InstanceItem[];
  describeError?: AliyunApiError;
  /** deleteInstance behavior: errors to throw before succeeding ("always" = never succeed). */
  deleteErrors?: (AliyunApiError | "always")[];
  provider?: Record<string, unknown>;
}

function releaseEnv(opts: ReleaseEnvOptions = {}): TestEnv {
  const errors = [...(opts.deleteErrors ?? [])];
  return createTestEnv({
    provider: opts.provider,
    onFake: (_region, fake) => {
      fake.on("describeInstances", () => {
        if (opts.describeError) throw opts.describeError;
        return { instances: opts.describeResult ?? [makeInstance()], nextToken: null };
      });
      fake.on("deleteInstance", () => {
        if (errors[0] === "always") {
          throw new AliyunApiError("IncorrectInstanceStatus.Initializing", "instance is initializing");
        }
        const next = errors.shift();
        if (next) throw next;
        return {};
      });
    },
  });
}

describe("release", () => {
  it("deletes a managed instance with Force=true", async () => {
    const env = releaseEnv();
    const result = await env.provider.release(makeLease());
    expect(result.status).toBe("released");
    const params = env.fakeFor("cn-hongkong").callsTo("deleteInstance")[0] as DeleteInstanceParams;
    expect(params).toEqual({ instanceId: "i-test0001", force: true });
  });

  it("refuses to delete an instance without ECF tags and never calls DeleteInstance (§17.6)", async () => {
    const env = releaseEnv({ describeResult: [makeInstance({ tags: {} })] });
    const result = await env.provider.release(makeLease());
    expect(result.status).toBe("failed");
    expect(result.message).toContain("refusing to delete unmanaged resource");
    expect(env.fakeFor("cn-hongkong").countCalls("deleteInstance")).toBe(0);
  });

  it("refuses to delete an instance tagged with a different deployment (AC7)", async () => {
    const env = releaseEnv({
      describeResult: [makeInstance({ tags: { "ecf:managed": "true", "ecf:deployment": "some-other-deployment" } })],
    });
    const result = await env.provider.release(makeLease());
    expect(result.status).toBe("failed");
    expect(result.message).toContain(DEPLOYMENT);
    expect(env.fakeFor("cn-hongkong").countCalls("deleteInstance")).toBe(0);
  });

  it("refuses when ecf:managed is not exactly 'true'", async () => {
    const env = releaseEnv({
      describeResult: [makeInstance({ tags: { "ecf:managed": "yes", "ecf:deployment": DEPLOYMENT } })],
    });
    const result = await env.provider.release(makeLease());
    expect(result.status).toBe("failed");
  });

  it("reports not_found when the instance is already gone (idempotent release, AC8)", async () => {
    const env = releaseEnv({ describeResult: [] });
    const result = await env.provider.release(makeLease());
    expect(result.status).toBe("not_found");
    expect(env.fakeFor("cn-hongkong").countCalls("deleteInstance")).toBe(0);
  });

  it("reports not_found when DescribeInstances answers InvalidInstanceId.NotFound", async () => {
    const env = releaseEnv({ describeError: new AliyunApiError("InvalidInstanceId.NotFound", "gone") });
    await expect(env.provider.release(makeLease())).resolves.toMatchObject({ status: "not_found" });
  });

  it("reports not_found when DeleteInstance races to NotFound", async () => {
    const env = releaseEnv({ deleteErrors: [new AliyunApiError("InvalidInstanceId.NotFound", "gone mid-flight")] });
    await expect(env.provider.release(makeLease())).resolves.toMatchObject({ status: "not_found" });
  });

  it("retries IncorrectInstanceStatus.Initializing with 5s sleeps until success", async () => {
    const env = releaseEnv({
      deleteErrors: [
        new AliyunApiError("IncorrectInstanceStatus.Initializing", "initializing"),
        new AliyunApiError("IncorrectInstanceStatus.Initializing", "initializing"),
      ],
    });
    const result = await env.provider.release(makeLease());
    expect(result.status).toBe("released");
    expect(env.fakeFor("cn-hongkong").countCalls("deleteInstance")).toBe(3);
    expect(env.sleeps).toEqual([5000, 5000]);
  });

  it("gives up as failed when the Initializing window outlasts the timeout", async () => {
    const env = releaseEnv({
      deleteErrors: ["always"],
      provider: { deleteTimeoutMs: 10_000 }, // the fake sleeper advances the clock
    });
    const result = await env.provider.release(makeLease());
    expect(result.status).toBe("failed");
    expect(result.message).toContain("IncorrectInstanceStatus.Initializing");
    // deadline = NOW+10s, interval 5s → retries at t=0,5,10 then stops at t=15
    expect(env.fakeFor("cn-hongkong").countCalls("deleteInstance")).toBe(4);
    expect(env.sleeps).toEqual([5000, 5000, 5000]);
  });

  it("fails with the API message on other delete errors", async () => {
    const env = releaseEnv({ deleteErrors: [new AliyunApiError("DependencyViolation", "still attached")] });
    const result = await env.provider.release(makeLease());
    expect(result.status).toBe("failed");
    expect(result.message).toContain("DependencyViolation");
  });

  it("reports not_found when the lease has no resource_id", async () => {
    const env = releaseEnv();
    const result = await env.provider.release(makeLease({ resource_id: null }));
    expect(result.status).toBe("not_found");
    expect(env.fakes.size).toBe(0); // never even built a client
  });
});
