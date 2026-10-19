import { describe, expect, it } from "vitest";
import {
  V06CommandEnvelopeSchema,
  V06CommandOutcomeSchema,
  V06EffectiveContextSchema,
  V06QueryEnvelopeSchema,
  admitV06DeploymentTenant,
  v06CommandInputFingerprint,
} from "../src/v06-command.ts";

describe("C01 v0.6 bounded API contracts", () => {
  const command = {
    kind: "build.submit" as const,
    request_id: "request-01",
    idempotency_key: "same-request",
    input: { source_ref: "immutable:abc", build_args: { a: "1", b: "2" } },
  };

  it("requires a server-derived effective deployment tenant", () => {
    expect(V06EffectiveContextSchema.parse({
      principal_id: "actor", role: "operator", deployment_id: "deployment-01",
      effective_tenant: "tenant-01", tenant_source: "deployment", request_id: "request-01",
    }).tenant_source).toBe("deployment");
    expect(() => V06EffectiveContextSchema.parse({
      principal_id: "actor", role: "admin", deployment_id: "deployment-01",
      effective_tenant: "tenant-02", tenant_source: "request", request_id: "request-01",
    })).toThrow();
  });

  it("rejects a valid-signed-but-foreign tenant despite administrator role elsewhere", () => {
    expect(admitV06DeploymentTenant({
      configured_deployment_tenant: "tenant-01",
      authenticated_principal_tenant: "tenant-01",
      signed_assertion_tenant: "tenant-02",
      requested_tenant: "tenant-02",
    })).toEqual({ admitted: false, code: "DEPLOYMENT_TENANT_DENIED" });
    expect(admitV06DeploymentTenant({
      configured_deployment_tenant: "tenant-01",
      authenticated_principal_tenant: "tenant-02",
    })).toEqual({ admitted: false, code: "DEPLOYMENT_TENANT_DENIED" });
  });

  it("fails closed on missing, malformed or drifting deployment identity", () => {
    for (const configured_deployment_tenant of [null, undefined, "", " tenant-01 "]) {
      expect(admitV06DeploymentTenant({
        configured_deployment_tenant,
        authenticated_principal_tenant: "tenant-01",
      }).admitted).toBe(false);
    }
    expect(admitV06DeploymentTenant({
      configured_deployment_tenant: "tenant-01",
      authenticated_principal_tenant: "tenant-01",
      signed_assertion_tenant: "tenant-01",
    })).toEqual({ admitted: true, effective_tenant: "tenant-01" });
  });

  it("does not accept Docker Engine/socket or arbitrary host commands", () => {
    expect(V06CommandEnvelopeSchema.safeParse({ ...command, kind: "docker.host.exec" }).success).toBe(false);
    expect(V06CommandEnvelopeSchema.safeParse({ ...command, tenant: "tenant-02" }).success).toBe(false);
    expect(V06CommandEnvelopeSchema.parse(command).kind).toBe("build.submit");
    expect(V06CommandEnvelopeSchema.safeParse({
      kind: "build.submit", request_id: "r1", idempotency_key: "k1",
    }).success).toBe(false);
  });

  it("pins immutable input fingerprint independent of object key order", () => {
    expect(v06CommandInputFingerprint(command)).toBe(v06CommandInputFingerprint({
      ...command, input: { build_args: { b: "2", a: "1" }, source_ref: "immutable:abc" },
    }));
    expect(v06CommandInputFingerprint(command)).not.toBe(v06CommandInputFingerprint({
      ...command, input: { source_ref: "immutable:def", build_args: { a: "1", b: "2" } },
    }));
  });

  it("bounds query pagination and requires typed truthful terminal errors", () => {
    expect(V06QueryEnvelopeSchema.parse({ kind: "job.status" }).limit).toBe(50);
    expect(V06QueryEnvelopeSchema.safeParse({ kind: "job.status", limit: 201 }).success).toBe(false);
    expect(V06CommandOutcomeSchema.safeParse({
      operation_id: "op-01", phase: "FAILED", observed_at: "2026-10-12T00:00:00Z",
    }).success).toBe(false);
    expect(V06CommandOutcomeSchema.safeParse({
      operation_id: "op-01", phase: "COMPLETED", observed_at: "2026-10-12T00:00:00Z",
      error: { code: "OPERATION_FAILED", safe_message: "not ready" },
    }).success).toBe(false);
    for (const rawMessage of [
      "token=secret-credential",
      "failed at /home/alice/private/file",
      "failed at https://internal.example/secret",
      "stderr: /var/log/worker.log",
    ]) {
      expect(V06CommandOutcomeSchema.safeParse({
        operation_id: "op-01", phase: "FAILED", observed_at: "2026-10-12T00:00:00Z",
        error: { code: "OPERATION_FAILED", safe_message: rawMessage },
      }).success).toBe(false);
    }
    expect(V06CommandOutcomeSchema.safeParse({
      operation_id: "op-01", phase: "AMBIGUOUS", observed_at: "2026-10-12T00:00:00Z",
      error: { code: "AMBIGUOUS", safe_message: "provider state unknown" },
    }).success).toBe(true);
    expect(V06CommandOutcomeSchema.safeParse({
      operation_id: "op-01", phase: "FAILED", observed_at: "2026-10-12T00:00:00Z",
      error: { code: "UNAVAILABLE", safe_message: "resource unavailable" },
    }).success).toBe(true);
  });
});
