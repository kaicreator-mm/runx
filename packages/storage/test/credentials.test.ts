import { describe, expect, it, vi } from "vitest";
import { StorageCredentialsSchema } from "@ecf/contracts";
import type { StorageCredentials } from "@ecf/contracts";
import type { StsAssumer } from "../src/credentials.ts";
import {
  assertLeastPrivilege,
  buildStorageCredentials,
  buildTaskPolicy,
  issueTaskCredentials,
} from "../src/credentials.ts";

const NOW = "2026-09-20T12:00:00Z";
const now = () => NOW;

describe("buildStorageCredentials", () => {
  it("computes expires_at = now + ttlSeconds in canonical UTC form", () => {
    const creds = buildStorageCredentials({
      backend: "fs",
      keyPrefix: "jobs/j1/",
      ttlSeconds: 900,
      now,
    });
    expect(creds.expires_at).toBe("2026-09-20T12:15:00Z");
    expect(creds.backend).toBe("fs");
    expect(creds.key_prefix).toBe("jobs/j1/");
    expect(() => StorageCredentialsSchema.parse(creds)).not.toThrow();
  });

  it("carries bucket/region/endpoint and STS material for oss (§16.3)", () => {
    const creds = buildStorageCredentials({
      backend: "oss",
      bucket: "ecf-prod",
      region: "cn-hangzhou",
      endpoint: "http://oss-cn-hangzhou-internal.aliyuncs.com", // §10.3 internal preferred
      keyPrefix: "jobs/j1/",
      ttlSeconds: 3600,
      now,
      sts: { accessKeyId: "STS.ak", accessKeySecret: "sec", securityToken: "tok" },
    });
    expect(() => StorageCredentialsSchema.parse(creds)).not.toThrow();
    expect(creds).toMatchObject({
      backend: "oss",
      access_key_id: "STS.ak",
      access_key_secret: "sec",
      security_token: "tok",
      bucket: "ecf-prod",
      region: "cn-hangzhou",
      endpoint: "http://oss-cn-hangzhou-internal.aliyuncs.com",
      expires_at: "2026-09-20T13:00:00Z",
    });
  });

  it("crosses day boundaries correctly", () => {
    const creds = buildStorageCredentials({
      backend: "mem",
      keyPrefix: "x/",
      ttlSeconds: 86_400,
      now: () => "2026-09-20T23:59:59Z",
    });
    expect(creds.expires_at).toBe("2026-09-21T23:59:59Z");
  });

  it("defaults to the real clock when now is not injected", () => {
    const before = Date.now();
    const creds = buildStorageCredentials({ backend: "fs", keyPrefix: "jobs/", ttlSeconds: 60 });
    const expiresMs = Date.parse(creds.expires_at);
    expect(expiresMs).toBeGreaterThanOrEqual(before + 60_000 - 2_000);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + 60_000 + 2_000);
  });

  it("validates inputs", () => {
    expect(() =>
      buildStorageCredentials({ backend: "fs", keyPrefix: "jobs/", ttlSeconds: 0, now }),
    ).toThrow(/positive integer/);
    expect(() =>
      buildStorageCredentials({ backend: "fs", keyPrefix: "jobs/", ttlSeconds: -5, now }),
    ).toThrow(/positive integer/);
    expect(() =>
      buildStorageCredentials({ backend: "fs", keyPrefix: "jobs/", ttlSeconds: 1.5, now }),
    ).toThrow(/positive integer/);
    expect(() =>
      buildStorageCredentials({ backend: "oss", keyPrefix: "jobs/", ttlSeconds: 60, now }),
    ).toThrow(/bucket is required/);
    expect(() =>
      buildStorageCredentials({ backend: "fs", keyPrefix: "", ttlSeconds: 60, now }),
    ).toThrow(/must not be empty/);
    expect(() =>
      buildStorageCredentials({ backend: "fs", keyPrefix: "../escape/", ttlSeconds: 60, now }),
    ).toThrow(/traversal/);
  });
});

describe("assertLeastPrivilege (§16.3)", () => {
  const creds: StorageCredentials = {
    backend: "oss",
    access_key_id: null,
    access_key_secret: null,
    security_token: null,
    bucket: "ecf-prod",
    region: null,
    endpoint: null,
    key_prefix: "jobs/j1/",
    expires_at: "2026-09-20T13:00:00Z",
  };

  it("passes when the required prefix is inside the credential scope", () => {
    expect(() => assertLeastPrivilege(creds, "jobs/j1/")).not.toThrow();
    expect(() => assertLeastPrivilege(creds, "jobs/j1/artifacts/out.bin")).not.toThrow();
    expect(() => assertLeastPrivilege(creds, "jobs/j1/logs/")).not.toThrow();
  });

  it("throws unauthorized for prefixes outside the scope", () => {
    expect(() => assertLeastPrivilege(creds, "jobs/j2/")).toThrow(/least privilege/);
    expect(() => assertLeastPrivilege(creds, "caches/acme/npm/x")).toThrow(/least privilege/);
    expect(() => assertLeastPrivilege(creds, "jobs/j1x")).toThrow(/least privilege/);
    try {
      assertLeastPrivilege(creds, "jobs/j2/");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as { code: string }).code).toBe("unauthorized");
    }
  });

  it("validates the required prefix itself", () => {
    expect(() => assertLeastPrivilege(creds, "")).toThrow(/non-empty/);
  });
});

describe("buildTaskPolicy", () => {
  it("restricts to Get/Put/List on exactly {bucket}/{keyPrefix}*", () => {
    const policy = buildTaskPolicy("ecf-prod", "jobs/j1/");
    const parsed = JSON.parse(policy) as {
      Version: string;
      Statement: Array<{ Effect: string; Action: string[]; Resource: string[] }>;
    };
    expect(parsed.Version).toBe("1");
    expect(parsed.Statement).toHaveLength(1);
    const stmt = parsed.Statement[0];
    expect(stmt?.Effect).toBe("Allow");
    expect(stmt?.Action).toEqual(["oss:GetObject", "oss:PutObject", "oss:ListObjects"]);
    expect(stmt?.Resource).toEqual(["acs:oss:*:*:ecf-prod/jobs/j1/*"]);
    // Least privilege: no wildcard resources, no wildcard/extra actions.
    expect(policy).not.toContain("acs:oss:*:*:*");
    expect(policy).not.toContain("DeleteObject");
    expect(stmt?.Action).not.toContain("oss:*");
    expect(stmt?.Action).toHaveLength(3);
  });

  it("rejects wildcards and traversal in the prefix, invalid buckets", () => {
    expect(() => buildTaskPolicy("ecf-prod", "jobs/*")).toThrow(/wildcards/);
    expect(() => buildTaskPolicy("ecf-prod", "jobs/?")).toThrow(/wildcards/);
    expect(() => buildTaskPolicy("ecf-prod", "../secrets/")).toThrow(/traversal/);
    expect(() => buildTaskPolicy("ecf-prod", "")).toThrow(/must not be empty/);
    expect(() => buildTaskPolicy("Invalid_Bucket!", "jobs/")).toThrow(/invalid oss bucket name/);
    expect(() => buildTaskPolicy("", "jobs/")).toThrow(/invalid oss bucket name/);
  });
});

describe("issueTaskCredentials (injected STS assumer — no network)", () => {
  it("assumes the role with the task policy and shapes worker credentials", async () => {
    const assume = vi.fn<StsAssumer["assume"]>(async () => ({
      accessKeyId: "STS.assumed-ak",
      accessKeySecret: "assumed-sk",
      securityToken: "assumed-token",
      expiration: "2026-09-20T13:00:00Z",
    }));
    const sts: StsAssumer = { assume };

    const creds = await issueTaskCredentials(sts, {
      roleArn: "acs:ram::123456789:role/ecf-worker-storage",
      sessionName: "job-j1-attempt-1",
      bucket: "ecf-prod",
      region: "cn-hangzhou",
      endpoint: "http://oss-cn-hangzhou-internal.aliyuncs.com",
      keyPrefix: "jobs/j1/",
      ttlSeconds: 3600,
      now,
    });

    expect(assume).toHaveBeenCalledExactlyOnceWith(
      "acs:ram::123456789:role/ecf-worker-storage",
      "job-j1-attempt-1",
      buildTaskPolicy("ecf-prod", "jobs/j1/"),
      3600,
    );
    expect(() => StorageCredentialsSchema.parse(creds)).not.toThrow();
    expect(creds).toMatchObject({
      backend: "oss",
      access_key_id: "STS.assumed-ak",
      access_key_secret: "assumed-sk",
      security_token: "assumed-token",
      bucket: "ecf-prod",
      endpoint: "http://oss-cn-hangzhou-internal.aliyuncs.com",
      key_prefix: "jobs/j1/",
      expires_at: "2026-09-20T13:00:00Z",
    });
    // The minted credentials satisfy their own least-privilege check.
    expect(() => assertLeastPrivilege(creds, "jobs/j1/artifacts/a")).not.toThrow();
  });

  it("rejects incomplete STS results", async () => {
    const sts: StsAssumer = {
      assume: async () => ({
        accessKeyId: "ak",
        accessKeySecret: undefined as unknown as string,
        securityToken: "tok",
        expiration: NOW,
      }),
    };
    await expect(
      issueTaskCredentials(sts, {
        roleArn: "role",
        sessionName: "s",
        bucket: "ecf-prod",
        keyPrefix: "jobs/j1/",
        ttlSeconds: 600,
        now,
      }),
    ).rejects.toMatchObject({ code: "provider_error" });
  });
});
