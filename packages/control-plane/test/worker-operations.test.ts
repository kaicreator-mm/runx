import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CellProfileSchema, buildWorkerLaunchPlan, specHash, sshPortFor } from "@ecf/contracts";
import { WorkerOperations } from "../src/worker-operations.ts";
import { makeHarness, makeNodeImage, makeOffer } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

const TENANT = "tenant-m04";
const IMAGE_REF = `registry.internal/ecf/node-agent@sha256:${"a".repeat(64)}`;

const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "runx-m04-worker-"));
  tempDirs.push(dir);
  return join(dir, "control-plane.sqlite");
}

function cellProfile(requiredCapabilities: string[] = []) {
  return CellProfileSchema.parse({
    cellId: "cell-m04",
    provider: "aliyun",
    topology: {
      region: "cn-home",
      zone: "cn-home-a",
      vpcId: "vpc-m04",
      vSwitchId: "vsw-m04",
      securityGroupId: "sg-m04",
      egressClass: "registries",
      publicIp: false,
    },
    workers: {
      imageRef: IMAGE_REF,
      resources: { cpuCount: 2, memoryGib: 4 },
      requiredCapabilities,
    },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787",
      agentImageRef: IMAGE_REF,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
    proxies: [],
  });
}

describe("M04 WorkerOperations", () => {
  let harness: Harness;
  let operations: WorkerOperations;

  beforeEach(() => {
    const profile = cellProfile();
    harness = makeHarness(
      { effectiveTenant: TENANT },
      { workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile, leaseId }) },
    );
    harness.cp.nodeImages.register(makeNodeImage({ agent_capabilities: { features: [] } }), true);
    harness.offerEngine.offers = [makeOffer({ offer_id: "m04-worker-offer" })];
    operations = new WorkerOperations({
      store: harness.store,
      leases: harness.leases,
      offerEngine: harness.offerEngine,
      config: harness.config,
      nodeImages: harness.cp.nodeImages,
      clock: harness.clock.fn,
    });
  });

  afterEach(async () => {
    await harness.cp.close();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("creates a Cell-bound worker lease through the canonical LeaseManager", async () => {
    const result = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-create-1",
      maxSeconds: 600,
    });

    expect(result.kind).toBe("created");
    expect(result.worker.state).toBe("Bound");
    expect(result.worker.certainty).toBe("KNOWN");
    expect(result.worker.provider).toBe("aliyun");
    expect(result.worker.cell_id).toBe("cell-m04");
    expect(result.worker.offer_id).toBe("m04-worker-offer");
    expect(result.worker.node_image_revision_id).toBe("ni-2026.09");
    expect(harness.leases.get(result.worker.lease_id).purpose).toBe("worker");
    expect(harness.engine.callsOf("acquire")).toHaveLength(1);
  });

  it("starts a worker from a same-tenant SUCCEEDED inactive MCP image without global activation", async () => {
    const image = makeNodeImage({
      revision_id: "mcp-qualified-1",
      build_source: "mcp:instance_capture:lease-original",
      provider_metadata_verified: true,
      platform: "linux", arch: "x86_64",
      kernel: "6.6.0-ecf", node_agent_version: "ecf-handler-1",
      container_runtime: "vm-native",
      images: [{ provider: "aliyun", region: "cn-home", image_id: "m-mcp-qualified-1" }],
      agent_capabilities: { features: [] },
    });
    const result = harness.cp.nodeImageOperations.createImageBuild({
      tenant: TENANT, requestKey: "qualified-image-1",
      input: { provider: "aliyun", region: "cn-home", build_kind: "instance_capture", image_name: "qualified-1", instance_id: "i-source-1" },
    });
    const opId = result.operation.op_id;
    const token = result.operation.operation_token;
    harness.cp.nodeImageOperations.startImageBuild({ tenant: TENANT, opId, operationToken: token });
    harness.cp.nodeImageOperations.publishImageReady({
      tenant: TENANT, opId, operationToken: token, revision: image, activate: false,
    });
    expect(harness.cp.nodeImages.activeRevisionId()).toBe("ni-2026.09");
    const launched = await operations.createWorker({
      tenant: TENANT, requestKey: "mcp-new-worker-1",
      imageBuildRequestKey: "qualified-image-1", maxSeconds: 600,
    });
    expect(launched.worker.node_image_revision_id).toBe("mcp-qualified-1");
    expect(harness.leases.get(launched.worker.lease_id).node_image).toEqual({
      revision_id: "mcp-qualified-1", provider_image_id: "m-mcp-qualified-1",
    });
    expect(harness.engine.callsOf("acquire")[0]?.spec?.node_image).toMatchObject({
      revision_id: "mcp-qualified-1", provider_image_id: "m-mcp-qualified-1",
    });
    expect(harness.cp.nodeImages.activeRevisionId()).toBe("ni-2026.09");
    await expect(operations.createWorker({
      tenant: TENANT, requestKey: "mcp-new-worker-1",
      imageBuildRequestKey: "not-qualified", maxSeconds: 600,
    })).rejects.toMatchObject({ code: "validation" });
  });

  it("R8 launches a qualified_build source only through its matching SUCCEEDED journal", async () => {
    const image = makeNodeImage({
      revision_id: "mcp-qualified-r8",
      build_source: "mcp:qualified_build:lease-builder-r8",
      provider_metadata_verified: true,
      platform: "linux", arch: "x86_64",
      images: [{ provider: "aliyun", region: "cn-home", image_id: "m-qualified-r8" }],
    });
    const claim = harness.cp.nodeImageOperations.createImageBuild({
      tenant: TENANT, requestKey: "qualified-r8",
      input: { provider: "aliyun", region: "cn-home", build_kind: "qualified_build", image_name: "qualified-r8" },
    });
    const opId = claim.operation.op_id;
    const operationToken = claim.operation.operation_token;
    harness.cp.nodeImageOperations.startImageBuild({ tenant: TENANT, opId, operationToken });
    harness.cp.nodeImageOperations.publishImageReady({ tenant: TENANT, opId, operationToken, revision: image, activate: false });
    const worker = await operations.createWorker({
      tenant: TENANT, requestKey: "worker-r8", imageBuildRequestKey: "qualified-r8", maxSeconds: 600,
    });
    expect(worker.worker.node_image_revision_id).toBe("mcp-qualified-r8");
    expect(harness.leases.get(worker.worker.lease_id).node_image?.provider_image_id).toBe("m-qualified-r8");
    expect(harness.cp.nodeImages.activeRevisionId()).toBe("ni-2026.09");
  });

  it("R8 rejects a cross-kind READY revision from a SUCCEEDED qualified_build journal", async () => {
    const mismatched = makeNodeImage({
      revision_id: "mcp-r8-mismatch",
      build_source: "mcp:instance_capture:lease-someone-else",
      provider_metadata_verified: true,
      platform: "linux", arch: "x86_64",
      images: [{ provider: "aliyun", region: "cn-home", image_id: "m-mismatch-r8" }],
    });
    const claim = harness.cp.nodeImageOperations.createImageBuild({
      tenant: TENANT, requestKey: "mismatch-r8",
      input: { provider: "aliyun", region: "cn-home", build_kind: "qualified_build", image_name: "mismatch-r8" },
    });
    const opId = claim.operation.op_id;
    const operationToken = claim.operation.operation_token;
    harness.cp.nodeImageOperations.startImageBuild({ tenant: TENANT, opId, operationToken });
    harness.cp.nodeImageOperations.publishImageReady({ tenant: TENANT, opId, operationToken, revision: mismatched, activate: false });
    await expect(operations.createWorker({
      tenant: TENANT, requestKey: "worker-mismatch-r8", imageBuildRequestKey: "mismatch-r8", maxSeconds: 600,
    })).rejects.toMatchObject({ code: "validation" });
    expect(harness.store.listLeases({ tenant: TENANT, purpose: "worker" })).toHaveLength(0);
    expect(harness.engine.callsOf("acquire")).toHaveLength(0);
  });

  it("rejects missing, incomplete and foreign image build claims before allocating any worker", async () => {
    await expect(operations.createWorker({
      tenant: TENANT, requestKey: "unproven-worker-1",
      imageBuildRequestKey: "absent", maxSeconds: 600,
    })).rejects.toMatchObject({ code: "validation" });
    const pending = harness.cp.nodeImageOperations.createImageBuild({
      tenant: TENANT, requestKey: "pending-image",
      input: { provider: "aliyun", region: "cn-home", build_kind: "instance_capture" },
    });
    expect(pending.operation.status).toBe("PENDING");
    await expect(operations.createWorker({
      tenant: TENANT, requestKey: "unproven-worker-2",
      imageBuildRequestKey: "pending-image", maxSeconds: 600,
    })).rejects.toMatchObject({ code: "validation" });
    expect(harness.store.listLeases({ tenant: TENANT, purpose: "worker" })).toHaveLength(0);
    expect(harness.engine.callsOf("acquire")).toHaveLength(0);
  });

  it("deduplicates the same request and rejects changed immutable inputs", async () => {
    const first = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-dedupe-1",
      maxSeconds: 600,
    });
    const replay = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-dedupe-1",
      maxSeconds: 600,
    });

    expect(replay.kind).toBe("replay");
    expect(replay.worker.lease_id).toBe(first.worker.lease_id);
    expect(harness.engine.callsOf("acquire")).toHaveLength(1);

    await expect(operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-dedupe-1",
      maxSeconds: 900,
    })).rejects.toMatchObject({ code: "conflict" });
  });

  it("reserves one durable Requested lease before asynchronous offer discovery", async () => {
    const original = harness.offerEngine.collectOffers.bind(harness.offerEngine);
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    harness.offerEngine.collectOffers = async (requirement) => {
      await gate;
      return original(requirement);
    };

    const firstPromise = operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-concurrent-1",
      maxSeconds: 600,
    });
    const replayPromise = operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-concurrent-1",
      maxSeconds: 600,
    });
    releaseGate();

    const [first, replay] = await Promise.all([firstPromise, replayPromise]);
    expect(first.worker.lease_id).toBe(replay.worker.lease_id);
    expect([first.kind, replay.kind].sort()).toEqual(["created", "replay"]);
    expect(harness.store.listLeases({ tenant: TENANT, purpose: "worker" })).toHaveLength(1);
    expect(harness.engine.callsOf("acquire")).toHaveLength(1);
  });

  it("keeps response-loss Acquiring UNKNOWN and resumes the same lease/token", async () => {
    harness.engine.acquireResults.push({ status: "retry_later", message: "provider response was lost" });
    const first = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-unknown-1",
      maxSeconds: 600,
    });

    expect(first.worker.state).toBe("Acquiring");
    expect(first.worker.certainty).toBe("UNKNOWN");
    const blockedRelease = await operations.releaseWorker({ tenant: TENANT, leaseId: first.worker.lease_id });
    expect(blockedRelease).toMatchObject({ found: true, released: false, certainty: "UNKNOWN", state: "Acquiring" });
    expect(harness.engine.callsOf("release")).toHaveLength(0);

    const replay = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-unknown-1",
      maxSeconds: 600,
    });
    expect(replay.kind).toBe("replay");
    expect(replay.worker.lease_id).toBe(first.worker.lease_id);
    expect(replay.worker.state).toBe("Bound");
    expect(harness.engine.callsOf("acquire").map((call) => call.leaseId)).toEqual([
      first.worker.lease_id,
      first.worker.lease_id,
    ]);
  });

  it("resumes the same Acquiring lease and deterministic token after a file-backed CP restart", async () => {
    const dbPath = tempDbPath();
    const profile = cellProfile();
    const workerLaunchPlanFactory = (leaseId: string) => buildWorkerLaunchPlan({ profile, leaseId });
    const firstHarness = makeHarness(
      { effectiveTenant: TENANT, dbPath },
      { workerLaunchPlanFactory },
    );
    let firstClosed = false;
    try {
      firstHarness.cp.nodeImages.register(makeNodeImage({ agent_capabilities: { features: [] } }), true);
      firstHarness.offerEngine.offers = [makeOffer({ offer_id: "m04-restart-offer" })];
      firstHarness.engine.acquireResults.push({ status: "retry_later", message: "response was lost before restart" });
      const firstOperations = new WorkerOperations({
        store: firstHarness.store,
        leases: firstHarness.leases,
        offerEngine: firstHarness.offerEngine,
        config: firstHarness.config,
        nodeImages: firstHarness.cp.nodeImages,
        clock: firstHarness.clock.fn,
      });
      const first = await firstOperations.createWorker({
        tenant: TENANT,
        requestKey: "worker-restart-1",
        maxSeconds: 600,
      });
      expect(first.worker.state).toBe("Acquiring");
      expect(first.worker.certainty).toBe("UNKNOWN");
      const originalLeaseId = first.worker.lease_id;
      const originalToken = firstHarness.leases.acquireToken(originalLeaseId);
      expect(firstHarness.engine.callsOf("acquire")).toHaveLength(1);

      await firstHarness.cp.close();
      firstClosed = true;

      const changedProfile = cellProfile();
      const changedPlanFactory = (leaseId: string) => buildWorkerLaunchPlan({
        profile: CellProfileSchema.parse({ ...changedProfile, env: { ...changedProfile.env, ECF_CONFIG_ROTATED: "true" } }),
        leaseId,
      });
      const secondHarness = makeHarness(
        { effectiveTenant: TENANT, dbPath },
        { workerLaunchPlanFactory: changedPlanFactory },
      );
      try {
        secondHarness.offerEngine.offers = [makeOffer({ offer_id: "m04-restart-offer" })];
        const secondOperations = new WorkerOperations({
          store: secondHarness.store,
          leases: secondHarness.leases,
          offerEngine: secondHarness.offerEngine,
          config: secondHarness.config,
          nodeImages: secondHarness.cp.nodeImages,
          clock: secondHarness.clock.fn,
        });
        const replay = await secondOperations.createWorker({
          tenant: TENANT,
          requestKey: "worker-restart-1",
          maxSeconds: 600,
        });

        expect(replay.kind).toBe("replay");
        expect(replay.worker.lease_id).toBe(originalLeaseId);
        expect(replay.worker.state).toBe("Bound");
        expect(replay.worker.cell_config_revision).toBe(first.worker.cell_config_revision);
        expect(secondHarness.leases.acquireToken(originalLeaseId)).toBe(originalToken);
        expect(secondHarness.engine.callsOf("acquire").map((call) => call.leaseId)).toEqual([originalLeaseId]);
        expect(secondHarness.store.listLeases({ tenant: TENANT, purpose: "worker" })).toHaveLength(1);
      } finally {
        await secondHarness.cp.close();
      }
    } finally {
      if (!firstClosed) await firstHarness.cp.close();
    }
  });

  it("uses the image revision pinned before asynchronous offer discovery even if active revision rotates", async () => {
    const pinned = makeNodeImage({
      revision_id: "ni-worker-pinned",
      images: [{ provider: "aliyun", region: "cn-home", image_id: "m-pinned-worker-image" }],
      agent_capabilities: { features: [] },
    });
    const rotated = makeNodeImage({
      revision_id: "ni-worker-rotated",
      images: [{ provider: "aliyun", region: "cn-home", image_id: "m-rotated-worker-image" }],
      agent_capabilities: { features: [] },
    });
    harness.cp.nodeImages.register(pinned, true);
    harness.offerEngine.offers = [makeOffer({ offer_id: "m04-pinned-image-offer" })];
    const collect = harness.offerEngine.collectOffers.bind(harness.offerEngine);
    harness.offerEngine.collectOffers = async (requirement) => {
      harness.cp.nodeImages.register(rotated, true);
      return collect(requirement);
    };

    const result = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-image-pin-1",
      maxSeconds: 600,
    });
    const lease = harness.leases.get(result.worker.lease_id);
    expect(lease.node_image).toEqual({
      revision_id: "ni-worker-pinned",
      provider_image_id: "m-pinned-worker-image",
    });
    expect(harness.engine.callsOf("acquire")[0]?.spec?.node_image).toEqual(lease.node_image);
    expect(harness.cp.nodeImages.activeRevisionId()).toBe("ni-worker-rotated");
  });

  it("fail-closes a capability-requiring Cell while the M03 launch-supported capability set is frozen empty", async () => {
    // agent_task_journal is the only closed-vocabulary capability and is
    // reserved for the journal-driven agent-task consumer task; M03 (#657)
    // keeps LAUNCH_SUPPORTED_NODE_IMAGE_AGENT_CAPABILITIES intentionally
    // empty, so the registry launch gate rejects any image that ADVERTISES
    // the capability. Worker admission must therefore fail closed before any
    // lease or provider effect — never bypass the M03 fence. Growing the
    // supported set belongs to that later bounded task, not M04.
    const profile = cellProfile(["agent_task_journal"]);
    const other = makeHarness(
      { effectiveTenant: TENANT },
      { workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile, leaseId }) },
    );
    try {
      other.cp.nodeImages.register(makeNodeImage({
        agent_capabilities: { features: ["agent_task_journal"] },
      }), true);
      other.offerEngine.offers = [makeOffer({ offer_id: "m04-capability-positive" })];
      const service = new WorkerOperations({
        store: other.store,
        leases: other.leases,
        offerEngine: other.offerEngine,
        config: other.config,
        nodeImages: other.cp.nodeImages,
        clock: other.clock.fn,
      });
      await expect(service.createWorker({
        tenant: TENANT,
        requestKey: "worker-capability-positive",
        maxSeconds: 600,
      })).rejects.toMatchObject({
        code: "validation",
        message: expect.stringContaining("declares unsupported agent capabilities: agent_task_journal"),
      });
      expect(other.engine.callsOf("acquire")).toHaveLength(0);
      expect(other.store.listLeases({ tenant: TENANT, purpose: "worker" })).toHaveLength(0);
    } finally {
      await other.cp.close();
    }
  });

  it("fails closed when the pinned image lacks a required Cell capability", async () => {
    const profile = cellProfile(["agent_task_journal"]);
    const other = makeHarness(
      { effectiveTenant: TENANT },
      { workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile, leaseId }) },
    );
    try {
      other.cp.nodeImages.register(makeNodeImage({ agent_capabilities: { features: [] } }), true);
      other.offerEngine.offers = [makeOffer()];
      const service = new WorkerOperations({
        store: other.store,
        leases: other.leases,
        offerEngine: other.offerEngine,
        config: other.config,
        nodeImages: other.cp.nodeImages,
        clock: other.clock.fn,
      });
      await expect(service.createWorker({
        tenant: TENANT,
        requestKey: "worker-capability-negative",
        maxSeconds: 600,
      })).rejects.toMatchObject({ code: "validation" });
      expect(other.engine.callsOf("acquire")).toHaveLength(0);
      expect(other.store.listLeases({ tenant: TENANT, purpose: "worker" })).toHaveLength(0);
    } finally {
      await other.cp.close();
    }
  });

  it("rejects fixed-billing offers from the elastic worker path", async () => {
    harness.offerEngine.offers = [makeOffer({
      offer_id: "invalid-fixed-elastic",
      billing: "fixed",
      resource_class: "elastic",
    })];

    const result = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-fixed-billing-negative",
      maxSeconds: 600,
    });

    expect(result.worker.state).toBe("Failed");
    expect(harness.engine.callsOf("acquire")).toHaveLength(0);
  });

  it("keeps an ambiguous provider release UNKNOWN and resumes the same lease", async () => {
    const created = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-release-unknown-1",
      maxSeconds: 600,
    });
    harness.engine.releaseResults.push({ status: "failed", message: "provider release response was lost" });

    const firstRelease = await operations.releaseWorker({
      tenant: TENANT,
      leaseId: created.worker.lease_id,
    });
    expect(firstRelease).toMatchObject({
      found: true,
      released: false,
      already_released: false,
      certainty: "UNKNOWN",
      state: "Releasing",
    });
    expect(harness.engine.callsOf("release")).toHaveLength(1);

    const createReplay = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-release-unknown-1",
      maxSeconds: 600,
    });
    expect(createReplay.kind).toBe("replay");
    expect(createReplay.worker.lease_id).toBe(created.worker.lease_id);
    expect(createReplay.worker.state).toBe("Releasing");
    expect(createReplay.worker.certainty).toBe("UNKNOWN");
    expect(harness.engine.callsOf("acquire")).toHaveLength(1);

    const retry = await operations.releaseWorker({
      tenant: TENANT,
      leaseId: created.worker.lease_id,
    });
    expect(retry).toMatchObject({
      found: true,
      released: true,
      already_released: false,
      certainty: "KNOWN",
      state: "Released",
    });
    expect(harness.engine.callsOf("release")).toHaveLength(2);
  });

  it("treats provider not_found as a successful first release, not a replay", async () => {
    const created = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-release-not-found-1",
      maxSeconds: 600,
    });
    harness.engine.releaseResults.push({ status: "not_found" });

    const firstRelease = await operations.releaseWorker({
      tenant: TENANT,
      leaseId: created.worker.lease_id,
    });
    expect(firstRelease).toMatchObject({
      found: true,
      released: true,
      already_released: false,
      certainty: "KNOWN",
      state: "Released",
    });

    const replay = await operations.releaseWorker({
      tenant: TENANT,
      leaseId: created.worker.lease_id,
    });
    expect(replay).toMatchObject({
      found: true,
      released: true,
      already_released: true,
      state: "Released",
    });
  });

  it("scopes status and bounded list to the trusted tenant and makes release idempotent", async () => {
    const created = await operations.createWorker({
      tenant: TENANT,
      requestKey: "worker-list-1",
      maxSeconds: 600,
    });
    const foreign = harness.leases.createWriteAhead({
      provider: "aliyun",
      tenant: "tenant-foreign",
      region: "cn-home",
      zone: "cn-home-a",
      ttl_seconds: 600,
      purpose: "worker",
    });

    expect(operations.statusWorker({ tenant: "tenant-foreign", leaseId: created.worker.lease_id })).toBeUndefined();
    expect(operations.statusWorker({ tenant: TENANT, leaseId: foreign.lease_id })).toBeUndefined();
    expect(operations.statusWorker({ tenant: ` ${TENANT} `, leaseId: created.worker.lease_id })).toBeDefined();
    expect(operations.listWorkers({ tenant: TENANT, limit: 10 }).items.map((item) => item.lease_id))
      .toEqual([created.worker.lease_id]);

    const released = await operations.releaseWorker({ tenant: ` ${TENANT} `, leaseId: created.worker.lease_id });
    expect(released).toMatchObject({ found: true, released: true, certainty: "KNOWN", state: "Released" });
    const repeated = await operations.releaseWorker({ tenant: TENANT, leaseId: created.worker.lease_id });
    expect(repeated).toMatchObject({ found: true, released: true, already_released: true, state: "Released" });
    expect(harness.engine.callsOf("release")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// M05 SUPPORT-M05-SSH: per-worker SSH public key admission
// ---------------------------------------------------------------------------

describe("M05 WorkerOperations sshPublicKey admission", () => {
  function makeEd25519PublicKeyLine(seed: number): string {
    const point = Buffer.alloc(32, seed);
    const blob = Buffer.concat([
      Buffer.from([0, 0, 0, 11]),
      Buffer.from("ssh-ed25519", "utf8"),
      Buffer.from([0, 0, 0, 32]),
      point,
    ]);
    return `ssh-ed25519 ${blob.toString("base64")}`;
  }
  const KEY_A = makeEd25519PublicKeyLine(0x61);
  const KEY_B = makeEd25519PublicKeyLine(0x62);

  function boot(): { harness: Harness; operations: WorkerOperations } {
    const profile = cellProfile();
    const harness = makeHarness(
      { effectiveTenant: TENANT },
      { workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile, leaseId }) },
    );
    harness.cp.nodeImages.register(makeNodeImage({ agent_capabilities: { features: [] } }), true);
    harness.offerEngine.offers = [makeOffer({ offer_id: "m05-worker-offer" })];
    const operations = new WorkerOperations({
      store: harness.store,
      leases: harness.leases,
      offerEngine: harness.offerEngine,
      config: harness.config,
      nodeImages: harness.cp.nodeImages,
      clock: harness.clock.fn,
    });
    return { harness, operations };
  }

  it("binds the validated key into the immutable persisted plan snapshot", async () => {
    const { harness, operations } = boot();
    const result = await operations.createWorker({
      tenant: TENANT, requestKey: "m05-key-1", maxSeconds: 600, sshPublicKey: KEY_A,
    });
    expect(result.kind).toBe("created");
    const plan = harness.leases.get(result.worker.lease_id).worker_launch_plan;
    expect(plan?.ssh?.authorized_key).toBe(KEY_A);
    // The recomputed plan revision covers the admission key (digest round-trip).
    const { planRevision, ...content } = plan!;
    expect(specHash(content)).toBe(planRevision);
    // The launch envelope carries the key and the private target port 22.
    const acquire = harness.engine.callsOf("acquire")[0]!;
    if (acquire.spec == null) throw new Error("fake acquire call must carry the LaunchSpec");
    const envelope = JSON.parse(acquire.spec.user_data!) as {
      ssh: { port: number; authorized_key?: string };
    };
    expect(envelope.ssh.port).toBe(22);
    expect(envelope.ssh.authorized_key).toBe(KEY_A);
    await harness.cp.close();
  });

  it("replays the same key and conflicts on a changed or omitted key", async () => {
    const { harness, operations } = boot();
    const first = await operations.createWorker({
      tenant: TENANT, requestKey: "m05-key-2", maxSeconds: 600, sshPublicKey: KEY_A,
    });
    const replay = await operations.createWorker({
      tenant: TENANT, requestKey: "m05-key-2", maxSeconds: 600, sshPublicKey: KEY_A,
    });
    expect(replay.kind).toBe("replay");
    expect(replay.worker.lease_id).toBe(first.worker.lease_id);
    expect(harness.engine.callsOf("acquire")).toHaveLength(1);

    await expect(operations.createWorker({
      tenant: TENANT, requestKey: "m05-key-2", maxSeconds: 600, sshPublicKey: KEY_B,
    })).rejects.toMatchObject({ code: "conflict" });
    await expect(operations.createWorker({
      tenant: TENANT, requestKey: "m05-key-2", maxSeconds: 600,
    })).rejects.toMatchObject({ code: "conflict" });
    await harness.cp.close();
  });

  it("fails closed on malformed and private-key-shaped keys BEFORE minting a lease", async () => {
    const { harness, operations } = boot();
    for (const bad of [
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
      `ssh-rsa ${"A".repeat(372)}`,
      `command="sh" ssh-ed25519 ${"A".repeat(68)}`,
      `ssh-ed25519 ${"A".repeat(68)}`,
      "",
    ]) {
      await expect(operations.createWorker({
        tenant: TENANT, requestKey: "m05-key-bad", maxSeconds: 600, sshPublicKey: bad,
      })).rejects.toMatchObject({ code: "validation" });
    }
    // No write-ahead lease was minted for the failed admissions.
    expect(harness.store.listLeases({ tenant: TENANT, purpose: "worker" })).toHaveLength(0);
    await harness.cp.close();
  });

  it("an unkeyed worker keeps the legacy envelope shape with private target port 22", async () => {
    const { harness, operations } = boot();
    const result = await operations.createWorker({
      tenant: TENANT, requestKey: "m05-nokey", maxSeconds: 600,
    });
    expect(result.kind).toBe("created");
    const plan = harness.leases.get(result.worker.lease_id).worker_launch_plan;
    expect(plan?.ssh).toBeUndefined();
    const acquire = harness.engine.callsOf("acquire")[0]!;
    if (acquire.spec == null) throw new Error("fake acquire call must carry the LaunchSpec");
    const envelope = JSON.parse(acquire.spec.user_data!) as { ssh: { port: number; authorized_key?: string } };
    expect(envelope.ssh.port).toBe(22);
    expect(envelope.ssh.authorized_key).toBeUndefined();
    // Non-worker purposes keep the deterministic break-glass high port.
    const highPort = sshPortFor("lease-any");
    expect(highPort).toBeGreaterThanOrEqual(20000);
    expect(highPort).toBeLessThan(40000);
    await harness.cp.close();
  });
});
