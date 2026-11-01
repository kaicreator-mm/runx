/**
 * C01 (v0.6.3, #648): typed Cell effective configuration contracts (AD-1).
 *
 * Schema-level positive and negative fixtures: strict unknown-field
 * rejection, camel/snake drift rejection, loopback gRPC rejection, missing
 * cloud subnet/SG rejection, incompatible topology rejection, untrusted
 * SecretRef rejection, deterministic legacy migration shape at the contract
 * boundary, immutable launch-plan revisions and redacted diagnostics.
 * Deterministic only — no cloud, no network, no paid calls.
 */
import { describe, expect, it } from "vitest";
import {
  CellProfileSchema,
  DigestPinnedImageRefSchema,
  SecretRefSchema,
  WorkerLaunchPlanSchema,
  buildWorkerLaunchPlan,
  effectiveCellRevision,
  parseGrpcEndpoint,
  redactCellDiagnostics,
  redactCellProfileForEvidence,
  type CellProfile,
} from "../src/cell-profile.ts";

const DIGEST = `sha256:${"3f7a1c9e5b2d8f60a4c1e7b9d2f8046a5c3e1b7d9f20468a5c3e1b7d9f204680"}`;

function validProfileInput(): Record<string, unknown> {
  return {
    cellId: "cell-1",
    provider: "aliyun",
    topology: { region: "cn-beijing", vSwitchId: "vsw-123", securityGroupId: "sg-456" },
    workers: { imageRef: `registry.internal/ecf/agent@${DIGEST}` },
    runtime: {
      grpcEndpoint: "cell-1.cell.internal:8787",
      agentImageRef: `registry.internal/ecf/agent@${DIGEST}`,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
  };
}

function parseProfile(input: unknown): CellProfile {
  const parsed = CellProfileSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(`fixture profile no longer valid: ${parsed.error.message}`);
  }
  return parsed.data;
}

function expectRejection(input: unknown, ...pathFragments: string[]): string {
  const parsed = CellProfileSchema.safeParse(input);
  expect(parsed.success).toBe(false);
  if (parsed.success) throw new Error("expected rejection, parsed instead");
  const message = parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ");
  for (const fragment of pathFragments) {
    expect(message).toContain(fragment);
  }
  return message;
}

describe("CellProfileSchema — strict positive parse", () => {
  it("parses a full cloud profile and fills documented defaults", () => {
    const profile = parseProfile(validProfileInput());
    expect(profile.scaling.minAgents).toBe(0);
    expect(profile.scaling.maxAgents).toBe(1);
    expect(profile.scaling.leaseTtlSeconds).toBe(900);
    expect(profile.topology.egressClass).toBe("registries");
    expect(profile.topology.publicIp).toBe(false);
    expect(profile.env).toEqual({});
  });

  it("parses a minimal fake profile with no cloud topology", () => {
    const profile = parseProfile({
      cellId: "dev",
      provider: "fake",
      workers: { imageRef: `localhost/ecf/agent@${DIGEST}` },
      runtime: {
        grpcEndpoint: "cell-1.cell.internal:8787",
        agentImageRef: `localhost/ecf/agent@${DIGEST}`,
        agentSecretRef: { kind: "store", ref: "deployments/dev/agent-secret" },
      },
    });
    expect(profile.topology.region).toBe("fake-east");
    expect(profile.provider).toBe("fake");
  });
});

describe("CellProfileSchema — rejection classes (fail-closed, never stripping)", () => {
  it("rejects unknown fields", () => {
    const input = { ...validProfileInput(), bogusField: true };
    expectRejection(input, "bogusField", "Unrecognized key");
  });

  it("rejects camel/snake drift inside the strict profile", () => {
    const input = validProfileInput();
    (input.workers as Record<string, unknown>).resources = { cpuCount: 2, memoryGib: 4, memory_gib: 4 };
    expectRejection(input, "memory_gib", "Unrecognized key");
  });

  it("rejects loopback and unspecified gRPC endpoints", () => {
    for (const endpoint of ["127.0.0.1:8787", "localhost:8787", "[::1]:8787", "0.0.0.0:8787", "cell-1.cell.internal"]) {
      const input = validProfileInput();
      (input.runtime as Record<string, unknown>).grpcEndpoint = endpoint;
      expectRejection(input, "grpcEndpoint");
    }
  });

  it("rejects cloud cells with missing subnet or security group", () => {
    const input = validProfileInput();
    (input.topology as Record<string, unknown>) = { region: "cn-beijing" };
    const message = expectRejection(input, "vSwitchId", "subnet", "securityGroupId", "security group");
    expect(message).toContain("aliyun");
  });

  it("rejects incompatible topology: publicIp cannot widen none/internal", () => {
    const input = validProfileInput();
    (input.topology as Record<string, unknown>).publicIp = true;
    (input.topology as Record<string, unknown>).egressClass = "none";
    expectRejection(input, "publicIp", "cannot widen");
  });

  it("rejects fake provider cells that carry cloud topology fields", () => {
    const input = {
      cellId: "dev",
      provider: "fake",
      topology: { vSwitchId: "vsw-123" },
      workers: { imageRef: `localhost/ecf/agent@${DIGEST}` },
      runtime: {
        grpcEndpoint: "cell-1.cell.internal:8787",
        agentImageRef: `localhost/ecf/agent@${DIGEST}`,
        agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
      },
    };
    expectRejection(input, "incompatible topology", "vSwitchId");
  });

  it("rejects untrusted SecretRef material and secret-looking env keys", () => {
    const inlineEnv = validProfileInput();
    (inlineEnv.runtime as Record<string, unknown>).agentSecretRef = { kind: "env", ref: "ECF_AGENT_SECRET=hunter2" };
    expectRejection(inlineEnv, "agentSecretRef", "bare environment variable name");

    const inlineStore = validProfileInput();
    (inlineStore.runtime as Record<string, unknown>).agentSecretRef = { kind: "store", ref: "secret=hunter2" };
    expectRejection(inlineStore, "agentSecretRef", "bare store key");

    const envSecret = validProfileInput();
    (envSecret as Record<string, unknown>).env = { AGENT_TOKEN: "hunter2" };
    expectRejection(envSecret, "env", "AGENT_TOKEN", "SecretRef");
  });

  it("rejects scaling policies whose minimum exceeds the maximum", () => {
    const input = validProfileInput();
    (input as Record<string, unknown>).scaling = { minAgents: 5, maxAgents: 2 };
    expectRejection(input, "minAgents", "must not exceed");
  });
});

describe("SecretRef / digest-pinned refs", () => {
  it("accepts bare env names and store keys", () => {
    expect(SecretRefSchema.safeParse({ kind: "env", ref: "ECF_AGENT_SECRET" }).success).toBe(true);
    expect(SecretRefSchema.safeParse({ kind: "store", ref: "deployments/dev/agent-secret" }).success).toBe(true);
    expect(SecretRefSchema.safeParse({ kind: "env", ref: "" }).success).toBe(false);
    expect(SecretRefSchema.safeParse({ kind: "env", ref: "has space" }).success).toBe(false);
    expect(SecretRefSchema.safeParse({ kind: "unknown", ref: "x" }).success).toBe(false);
  });

  it("requires digest-pinned image references", () => {
    expect(DigestPinnedImageRefSchema.safeParse(`registry.internal/ecf/agent@${DIGEST}`).success).toBe(true);
    expect(DigestPinnedImageRefSchema.safeParse("registry.internal/ecf/agent:latest").success).toBe(false);
    expect(DigestPinnedImageRefSchema.safeParse(`registry.internal/ecf/agent@sha256:${"zz"}`).success).toBe(false);
  });
});

describe("parseGrpcEndpoint", () => {
  it("parses explicit endpoints including IPv6 literals and schemes", () => {
    expect(parseGrpcEndpoint("cell-1.cell.internal:8787")).toEqual({ host: "cell-1.cell.internal", port: 8787 });
    expect(parseGrpcEndpoint("https://CELL.internal:443")).toEqual({ host: "cell.internal", port: 443 });
    expect(parseGrpcEndpoint("[fd00::5]:8787")).toEqual({ host: "fd00::5", port: 8787 });
    expect(parseGrpcEndpoint("host.internal")).toBeNull();
    expect(parseGrpcEndpoint("host.internal:notaport")).toBeNull();
  });
});

describe("effectiveCellRevision — immutable content revision", () => {
  it("is stable across parses and sensitive to any configuration change", () => {
    const a = effectiveCellRevision(parseProfile(validProfileInput()));
    const b = effectiveCellRevision(parseProfile(validProfileInput()));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);

    const changed = validProfileInput();
    (changed as Record<string, unknown>).scaling = { maxAgents: 3 };
    expect(effectiveCellRevision(parseProfile(changed))).not.toBe(a);
  });
});

describe("buildWorkerLaunchPlan — deterministic, frozen, revision-bound", () => {
  it("produces identical plans for identical input and binds the config revision", () => {
    const profile = parseProfile(validProfileInput());
    const first = buildWorkerLaunchPlan({ profile, leaseId: "lease-1" });
    const second = buildWorkerLaunchPlan({ profile, leaseId: "lease-1" });
    expect(second).toEqual(first);
    expect(Object.isFrozen(first));
    expect(Object.isFrozen(first.topology));
    expect(first.configRevision).toBe(effectiveCellRevision(profile));
    expect(first.planRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(first.leaseTtlSeconds).toBe(profile.scaling.leaseTtlSeconds);
    expect(WorkerLaunchPlanSchema.safeParse(first).success).toBe(true);
  });

  it("varies per acquire without moving the effective config revision", () => {
    const profile = parseProfile(validProfileInput());
    const preAcquire = buildWorkerLaunchPlan({ profile });
    const leaseOne = buildWorkerLaunchPlan({ profile, leaseId: "lease-1" });
    const leaseTwo = buildWorkerLaunchPlan({ profile, leaseId: "lease-2" });
    expect(preAcquire.leaseId).toBeNull();
    expect(leaseOne.planRevision).not.toBe(leaseTwo.planRevision);
    expect(leaseOne.planRevision).not.toBe(preAcquire.planRevision);
    expect(leaseOne.configRevision).toBe(leaseTwo.configRevision);
  });

  it("carries explicit route/SG plans and defaults the SG from the topology", () => {
    const profile = parseProfile(validProfileInput());
    const planned = buildWorkerLaunchPlan({
      profile,
      sgPlan: {
        securityGroupId: "sg-456",
        ingressRules: [{ protocol: "tcp", portRange: "22", source: "10.0.0.0/8", description: "" }],
        egressRules: [],
      },
      routePlan: { routeTableId: "vtb-1", entries: [{ destination: "10.0.0.0/8", target: "local" }] },
    });
    expect(planned.sgPlan.securityGroupId).toBe("sg-456");
    expect(planned.sgPlan.ingressRules[0]?.portRange).toBe("22");
    expect(planned.routePlan.routeTableId).toBe("vtb-1");
    const defaulted = buildWorkerLaunchPlan({ profile });
    expect(defaulted.sgPlan.securityGroupId).toBe("sg-456");
  });
});

describe("redacted diagnostics", () => {
  it("redacts env values wholesale while keeping names and ids", () => {
    const profile = parseProfile({ ...validProfileInput(), env: { ECF_MODE: "leak-me-not" } });
    const evidence = redactCellProfileForEvidence(profile) as { env: Record<string, string>; cellId: string };
    expect(evidence.env.ECF_MODE).toBe("[redacted]");
    expect(evidence.cellId).toBe("cell-1");
    expect(JSON.stringify(evidence)).not.toContain("leak-me-not");
  });

  it("redacts secret-looking free-form diagnostics", () => {
    const redacted = redactCellDiagnostics("agentSecret=hunter2hunter2 at endpoint cell-1.cell.internal:8787");
    expect(redacted).not.toContain("hunter2hunter2");
    expect(redacted).toContain("[redacted]");
    expect(redacted).toContain("cell-1.cell.internal:8787");
  });
});
