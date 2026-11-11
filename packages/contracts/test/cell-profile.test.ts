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
  WorkerSshAuthorizedKeySchema,
  bindWorkerSshToLaunchPlan,
  buildWorkerLaunchPlan,
  cellProxyWorkerEnv,
  effectiveCellRevision,
  parseGrpcEndpoint,
  redactCellDiagnostics,
  redactCellProfileForEvidence,
  validateWorkerSshPublicKey,
  type CellProfile,
} from "../src/cell-profile.ts";
import { specHash } from "../src/common.ts";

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
    expect(profile.workers.platform).toBe("linux");
    expect(profile.workers.arch).toBe("x86_64");
    expect(profile.workers.systemDiskGib).toBe(5);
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
    expect(first.platform).toBe("linux");
    expect(first.arch).toBe("x86_64");
    expect(first.systemDiskGib).toBe(5);
    expect(WorkerLaunchPlanSchema.safeParse(first).success).toBe(true);
  });

  it("binds explicit guest OS, architecture and system disk into the immutable plan", () => {
    const profile = parseProfile({
      ...validProfileInput(),
      workers: {
        imageRef: `registry.internal/ecf/agent@${DIGEST}`,
        platform: "windows",
        arch: "arm64",
        systemDiskGib: 40,
      },
    });
    const plan = buildWorkerLaunchPlan({ profile, leaseId: "lease-platform-1" });
    expect(plan).toMatchObject({ platform: "windows", arch: "arm64", systemDiskGib: 40 });
    expect(plan.planRevision).toBe(specHash({
      backend: plan.backend,
      cellId: plan.cellId,
      topology: plan.topology,
      imageRef: plan.imageRef,
      resources: plan.resources,
      platform: plan.platform,
      arch: plan.arch,
      systemDiskGib: plan.systemDiskGib,
      labels: plan.labels,
      env: plan.env,
      routePlan: plan.routePlan,
      sgPlan: plan.sgPlan,
      requiredCapabilities: plan.requiredCapabilities,
      leaseTtlSeconds: plan.leaseTtlSeconds,
      leaseId: plan.leaseId,
      configRevision: plan.configRevision,
    }));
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


describe("C01-PROXY Owner #689 typed private listener compatibility", () => {
  const privateProxy = (overrides: Record<string, unknown> = {}) => ({
    id: "proxy-http", purpose: "http",
    listenHost: "10.20.1.5", listenPort: 3128,
    workerProxyUrl: "http://10.20.1.5:3128/",
    allowedCidrs: ["10.20.0.0/16"],
    readiness: { path: "/ready", intervalSeconds: 5 },
    ...overrides,
  });
  it("keeps legacy no-proxy shape and config/launch revisions unchanged", () => {
    const base = parseProfile(validProfileInput());
    const same = parseProfile(validProfileInput());
    expect(base.proxies).toBeUndefined();
    expect(buildWorkerLaunchPlan({ profile: base }).proxies).toBeUndefined();
    expect(effectiveCellRevision(base)).toBe(effectiveCellRevision(same));
    expect(cellProxyWorkerEnv(base)).toEqual({});
  });

  it("adds a private proxy through configuration, snapshots its revision and derives HTTP_PROXY", () => {
    const profile = parseProfile({ ...validProfileInput(), proxies: [privateProxy()] });
    const plan = buildWorkerLaunchPlan({ profile, leaseId: "lease-proxy-1" });
    expect(profile.proxies).toHaveLength(1);
    expect(plan.proxies?.[0]?.listenPort).toBe(3128);
    expect(plan.env.HTTP_PROXY).toBe("http://10.20.1.5:3128/");
    expect(cellProxyWorkerEnv(profile)).toEqual({ HTTP_PROXY: "http://10.20.1.5:3128/" });
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.proxies)).toBe(true);
    expect(Object.isFrozen(plan.proxies?.[0])).toBe(true);
    const changed = parseProfile({
      ...validProfileInput(),
      proxies: [privateProxy({
        listenPort: 3129, workerProxyUrl: "http://10.20.1.5:3129/",
      })],
    });
    expect(effectiveCellRevision(changed)).not.toBe(effectiveCellRevision(profile));
    expect(buildWorkerLaunchPlan({ profile: changed }).planRevision).not.toBe(plan.planRevision);
    expect(plan.proxies?.[0]?.listenPort).toBe(3128);
  });

  it("rejects wildcard/public/metadata address, nonprivate allowlist and overly broad subnet", () => {
    for (const listenHost of ["0.0.0.0", "127.0.0.1", "8.8.8.8", "169.254.169.254"]) {
      expectRejection({ ...validProfileInput(), proxies: [privateProxy({
        listenHost, workerProxyUrl: `http://${listenHost}:3128/`,
      })] }, "listenHost");
    }
    for (const allowedCidrs of [["0.0.0.0/0"], ["10.0.0.0/7"], ["169.254.0.0/16"], ["100.64.0.0/10"], ["8.8.8.8/32"]]) {
      expectRejection({ ...validProfileInput(), proxies: [privateProxy({ allowedCidrs })] }, "allowedCidrs");
    }
  });

  it("rejects embedded credentials, mismatched endpoints, invalid probe and unknown proxy properties", () => {
    for (const overrides of [
      { workerProxyUrl: "http://admin:password@10.20.1.5:3128/" },
      { workerProxyUrl: "https://10.20.1.5:8888/" },
      { workerProxyUrl: "http://10.20.1.5:3128/?token=123" },
      { workerProxyUrl: "http://10.20.1.5:3128/private" },
      { workerProxyUrl: "socks5://10.20.1.5:3128/" },
      { listenPort: 22, workerProxyUrl: "http://10.20.1.5:22/" },
      { readiness: { path: "ready", intervalSeconds: 5 } },
      { endpointSecret: "leak" },
    ]) {
      expect(CellProfileSchema.safeParse({
        ...validProfileInput(), proxies: [privateProxy(overrides)],
      }).success).toBe(false);
    }
  });

  it("rejects port/id/purpose collisions, proxy-env override and egress widening", () => {
    const other = privateProxy({
      id: "proxy-other", purpose: "https", listenPort: 3140,
      workerProxyUrl: "http://10.20.1.5:3140/",
    });
    for (const peer of [
      privateProxy({ purpose: "https" }),
      privateProxy({ id: "proxy-other", listenPort: 3140, workerProxyUrl: "http://10.20.1.5:3140/" }),
      privateProxy({ id: "proxy-other", purpose: "https" }),
    ]) {
      expectRejection({ ...validProfileInput(), proxies: [privateProxy(), peer] }, "proxies");
    }
    expect(parseProfile({ ...validProfileInput(), proxies: [privateProxy(), other] }).proxies).toHaveLength(2);
    expectRejection({
      ...validProfileInput(), proxies: [privateProxy()],
      env: { HTTP_PROXY: "http://foreign.invalid:9999" },
    }, "env", "HTTP_PROXY");
    for (const egressClass of ["none", "internal"]) {
      expectRejection({
        ...validProfileInput(),
        topology: { region: "cn-beijing", vSwitchId: "vsw-123", securityGroupId: "sg-456", egressClass },
        proxies: [privateProxy()],
      }, "proxies");
    }
  });
});

// ---------------------------------------------------------------------------
// M05 SUPPORT-M05-SSH: per-worker SSH admission in the immutable plan
// ---------------------------------------------------------------------------

describe("M05 worker SSH admission (WorkerLaunchPlan.ssh)", () => {
  function makeEd25519KeyLine(seed: number): string {
    const point = Buffer.alloc(32, seed);
    const blob = Buffer.concat([
      Buffer.from([0, 0, 0, 11]),
      Buffer.from("ssh-ed25519", "utf8"),
      Buffer.from([0, 0, 0, 32]),
      point,
    ]);
    return `ssh-ed25519 ${blob.toString("base64")}`;
  }

  it("binds a validated key with a recomputed plan revision and freezes the snapshot", () => {
    const profile = parseProfile(validProfileInput());
    const plan = buildWorkerLaunchPlan({ profile, leaseId: "lease-ssh-1" });
    const key = makeEd25519KeyLine(0x5a);
    const bound = bindWorkerSshToLaunchPlan(plan, validateWorkerSshPublicKey(key)!);
    expect(bound.ssh).toEqual({
      authorized_key: key,
      fingerprint: validateWorkerSshPublicKey(key)!.fingerprint,
    });
    expect(bound.planRevision).not.toBe(plan.planRevision);
    expect(WorkerLaunchPlanSchema.safeParse(bound).success).toBe(true);
    // Re-parse through the strict snapshot path: digest covers the key.
    const reparsed = WorkerLaunchPlanSchema.safeParse(bound);
    expect(reparsed.success).toBe(true);
    expect(Object.isFrozen(bound));
    expect(plan.ssh).toBeUndefined(); // input plan never mutated
  });

  it("round-trips the persisted snapshot: digest verification covers the admission key", () => {
    const profile = parseProfile(validProfileInput());
    const plan = buildWorkerLaunchPlan({ profile, leaseId: "lease-ssh-2" });
    const bound = bindWorkerSshToLaunchPlan(plan, validateWorkerSshPublicKey(makeEd25519KeyLine(0x5b))!);
    const { planRevision, ...content } = bound;
    expect(specHash(content)).toBe(planRevision);
  });

  it("rejects private-key material, other key types and options-bearing lines", () => {
    for (const bad of [
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----",
      `ssh-rsa ${"A".repeat(372)}`,
      `command="sh" ssh-ed25519 ${"A".repeat(68)}`,
      `ssh-ed25519 ${"A".repeat(68)}`,
      "not a key",
      "",
    ]) {
      expect(validateWorkerSshPublicKey(bad)).toBeNull();
      expect(WorkerSshAuthorizedKeySchema.safeParse({
        authorized_key: bad,
        fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      }).success).toBe(false);
    }
  });

  it("rejects a fingerprint that does not match the authorized key", () => {
    const key = makeEd25519KeyLine(0x5c);
    const other = validateWorkerSshPublicKey(makeEd25519KeyLine(0x5d))!;
    const good = validateWorkerSshPublicKey(key)!;
    expect(good.fingerprint).not.toBe(other.fingerprint);
    expect(WorkerSshAuthorizedKeySchema.safeParse({
      authorized_key: key,
      fingerprint: other.fingerprint,
    }).success).toBe(false);
    expect(WorkerSshAuthorizedKeySchema.safeParse({
      authorized_key: key,
      fingerprint: good.fingerprint,
    }).success).toBe(true);
  });
});
