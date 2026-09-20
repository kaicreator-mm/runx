/** renew() — AutoReleaseTime extension with the 30-min minimum lead (§17.4). */
import { describe, expect, it } from "vitest";
import { AliyunApiError } from "../src/client.ts";
import { createTestEnv, makeLease } from "./fakes.ts";
import type { TestEnv } from "./fakes.ts";

function renewEnv(modifyError?: AliyunApiError): TestEnv {
  return createTestEnv({
    onFake: (_region, fake) => {
      fake.on("modifyInstanceAutoReleaseTime", () => {
        if (modifyError) throw modifyError;
        return {};
      });
    },
  });
}

describe("renew", () => {
  it("sets the new AutoReleaseTime on success", async () => {
    const env = renewEnv();
    const result = await env.provider.renew(makeLease(), "2026-09-20T03:00:00Z");
    expect(result).toMatchObject({ status: "renewed", expires_at: "2026-09-20T03:00:00Z" });
    expect(env.fakeFor("cn-hongkong").callsTo("modifyInstanceAutoReleaseTime")[0]).toEqual({
      regionId: "cn-hongkong",
      instanceId: "i-test0001",
      autoReleaseTime: "2026-09-20T03:00:00Z",
    });
  });

  it("accepts exactly the 30-minute minimum lead", async () => {
    const env = renewEnv();
    // NOW = 2026-09-20T00:00:00Z → +1800s is the boundary (>= passes).
    const result = await env.provider.renew(makeLease(), "2026-09-20T00:30:00Z");
    expect(result.status).toBe("renewed");
  });

  it("fails with a message when the requested lead is under 30 minutes", async () => {
    const env = renewEnv();
    const result = await env.provider.renew(makeLease(), "2026-09-20T00:10:00Z");
    expect(result.status).toBe("failed");
    expect(result.message).toContain("1800");
    expect(result.message).toContain("600s");
    expect(env.fakeFor("cn-hongkong").countCalls("modifyInstanceAutoReleaseTime")).toBe(0);
  });

  it("fails when the requested time is in the past", async () => {
    const env = renewEnv();
    const result = await env.provider.renew(makeLease(), "2026-09-19T23:00:00Z");
    expect(result.status).toBe("failed");
  });

  it("fails on an unparsable expiresAt", async () => {
    const env = renewEnv();
    const result = await env.provider.renew(makeLease(), "not-a-timestamp");
    expect(result.status).toBe("failed");
    expect(result.message).toContain("invalid expiresAt");
  });

  it("maps InvalidInstanceId.NotFound → not_found", async () => {
    const env = renewEnv(new AliyunApiError("InvalidInstanceId.NotFound", "The specified InstanceId does not exist"));
    const result = await env.provider.renew(makeLease(), "2026-09-20T03:00:00Z");
    expect(result.status).toBe("not_found");
  });

  it("maps other API errors → failed with the message", async () => {
    const env = renewEnv(new AliyunApiError("IncorrectInstanceStatus", "instance is stopping"));
    const result = await env.provider.renew(makeLease(), "2026-09-20T03:00:00Z");
    expect(result.status).toBe("failed");
    expect(result.message).toContain("IncorrectInstanceStatus");
  });

  it("fails when the lease has no resource_id", async () => {
    const env = renewEnv();
    const result = await env.provider.renew(makeLease({ resource_id: null }), "2026-09-20T03:00:00Z");
    expect(result.status).toBe("failed");
    expect(result.message).toContain("resource_id");
  });

  it("falls back to defaultRegion when the lease has no region", async () => {
    const env = createTestEnv({
      provider: { defaultRegion: "cn-hangzhou" },
      onFake: (_region, fake) => {
        fake.on("modifyInstanceAutoReleaseTime", () => ({}));
      },
    });
    const result = await env.provider.renew(makeLease({ region: null }), "2026-09-20T03:00:00Z");
    expect(result.status).toBe("renewed");
    expect(env.fakeFor("cn-hangzhou").callsTo("modifyInstanceAutoReleaseTime")[0].regionId).toBe("cn-hangzhou");
  });
});
