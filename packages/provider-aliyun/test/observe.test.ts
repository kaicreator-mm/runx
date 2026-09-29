/** observe() — ECS status mapping, Recycling lock, best-effort system events. */
import { describe, expect, it } from "vitest";
import { AliyunApiError } from "../src/client.ts";
import type { InstanceItem } from "../src/client.ts";
import { createTestEnv, makeInstance, makeLease } from "./fakes.ts";
import type { TestEnv } from "./fakes.ts";

function observeEnv(instance: InstanceItem | undefined, opts: { events?: unknown; eventsThrow?: boolean } = {}): TestEnv {
  return createTestEnv({
    onFake: (_region, fake) => {
      fake.on("describeInstances", () => ({ instances: instance ? [instance] : [], nextToken: null }));
      fake.on("describeInstanceHistoryEvents", () => {
        if (opts.eventsThrow) throw new AliyunApiError("Forbidden", "no permission for event API");
        return opts.events ?? { events: [], nextToken: null };
      });
    },
  });
}

describe("observe", () => {
  it("maps Running → running with the VPC private IP", async () => {
    const env = observeEnv(makeInstance());
    const result = await env.provider.observe(makeLease());
    expect(result).toMatchObject({
      status: "running",
      private_ip: "172.30.0.10",
      public_ip: null,
      interrupt_at: null,
    });
    expect(result.observed_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const params = env.fakeFor("cn-hongkong").callsTo("describeInstances")[0];
    expect(params.instanceIds).toEqual(["i-test0001"]);
  });

  it.each([
    ["Pending", "starting"],
    ["Starting", "starting"],
    ["Running", "running"],
    ["Stopping", "stopped"],
    ["Stopped", "stopped"],
    ["SomethingNew", "unknown"],
  ])("maps ECS status %s → %s (mature lease)", async (ecsStatus, expected) => {
    const env = observeEnv(makeInstance({ status: ecsStatus }));
    // Mature lease: created an hour before the fixed test clock, so the
    // boot-window Stopped grace does not apply.
    const result = await env.provider.observe(makeLease({ created_at: "2026-09-19T23:00:00Z" }));
    expect(result.status).toBe(expected);
  });

  it("treats a transient boot Stopped on a fresh lease as starting (Aliyun boot lifecycle)", async () => {
    const env = observeEnv(makeInstance({ status: "Stopped" }));
    // created_at equals the fixed test clock → inside the boot window.
    const result = await env.provider.observe(makeLease());
    expect(result.status).toBe("starting");
    expect(result.message).toContain("boot window");
  });

  it("keeps Recycling locks ahead of the boot-window grace", async () => {
    const env = observeEnv(makeInstance({ status: "Stopped", lockReasons: ["Recycling"] }));
    const result = await env.provider.observe(makeLease());
    expect(result.status).toBe("interrupt_scheduled");
  });

  it("maps an absent instance → not_found", async () => {
    const env = observeEnv(undefined);
    await expect(env.provider.observe(makeLease())).resolves.toMatchObject({ status: "not_found" });
  });

  it("maps InvalidInstanceId.NotFound from the API → not_found", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("describeInstances", () => {
          throw new AliyunApiError("InvalidInstanceId.NotFound", "The specified InstanceId does not exist");
        });
      },
    });
    await expect(env.provider.observe(makeLease())).resolves.toMatchObject({ status: "not_found" });
  });

  it("maps a Recycling operation lock → interrupt_scheduled (§8.4)", async () => {
    const env = observeEnv(makeInstance({ lockReasons: ["Recycling"] }));
    const result = await env.provider.observe(makeLease());
    expect(result.status).toBe("interrupt_scheduled");
    expect(result.message).toContain("Recycling");
  });

  it("detects a scheduled reclaim system event best-effort and reports notBefore", async () => {
    const env = observeEnv(makeInstance(), {
      events: {
        events: [
          {
            instanceId: "i-test0001",
            eventId: "e-1",
            eventType: "InstanceFailure.Reclaim",
            eventCycleStatus: "Scheduled",
            notBefore: "2026-09-20T00:10:00Z",
          },
        ],
        nextToken: null,
      },
    });
    const result = await env.provider.observe(makeLease());
    expect(result.status).toBe("interrupt_scheduled");
    expect(result.interrupt_at).toBe("2026-09-20T00:10:00Z");
    expect(result.message).toContain("InstanceFailure.Reclaim");
  });

  it("ignores failures of the best-effort event query", async () => {
    const env = observeEnv(makeInstance(), { eventsThrow: true });
    const result = await env.provider.observe(makeLease());
    expect(result.status).toBe("running");
  });

  it("reports not_found when the lease has no resource_id", async () => {
    const env = observeEnv(makeInstance());
    const result = await env.provider.observe(makeLease({ resource_id: null }));
    expect(result.status).toBe("not_found");
  });

  it("throws a provider_error for other API failures", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("describeInstances", () => {
          throw new AliyunApiError("Throttling.User", "flow control");
        });
      },
    });
    await expect(env.provider.observe(makeLease())).rejects.toMatchObject({ code: "provider_error" });
  });
});
