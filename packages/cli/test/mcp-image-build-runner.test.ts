import { describe, expect, it, vi } from "vitest";
import {
  CellProfileSchema,
  ComputeLeaseSchema,
  NodeImageRevisionSchema,
  buildWorkerLaunchPlan,
} from "@ecf/contracts";
import type { ImageBakingProvider, NodeImageRevision, Provider } from "@ecf/contracts";
import type { LeaseRecord, WorkerOperations } from "@ecf/control-plane";
import type { System } from "../src/compose.ts";
import { composeMcpImageBuildRunner } from "../src/mcp-image-build-runner.ts";

const DIGEST = `sha256:${"3f7a1c9e5b2d8f60a4c1e7b9d2f8046a5c3e1b7d9f20468a5c3e1b7d9f204680"}`;
const NOW = "2026-11-12T00:00:00.000Z";

function makeRig(options: {
  status?: "PENDING" | "RUNNING" | "OUTCOME_UNKNOWN";
  output?: Record<string, unknown> | null;
  buildKind?: "instance_capture" | "qualified_build";
  workerState?: string;
  leaseTenant?: string;
  leaseExpiresAt?: string;
  buildProvider?: string;
  buildRegion?: string;
  sourceImageDetails?: {
    image_id: string; platform: "linux" | "windows" | null;
    arch: "x86_64" | "arm64" | null; system_disk_gib: number | null;
  } | null;
  capturedImageDetails?: {
    image_id: string; platform: "linux" | "windows" | null;
    arch: "x86_64" | "arm64" | null; system_disk_gib: number | null;
  } | null;
  createImageError?: Error;
} = {}) {
  const profile = CellProfileSchema.parse({
    cellId: "cell-1",
    provider: "aliyun",
    topology: { region: "cn-home", vSwitchId: "vsw-1", securityGroupId: "sg-1" },
    workers: { imageRef: `registry.internal/ecf/agent@${DIGEST}`, systemDiskGib: 5 },
    runtime: {
      grpcEndpoint: "cell-1.internal:8787",
      agentImageRef: `registry.internal/ecf/agent@${DIGEST}`,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
  });
  const plan = buildWorkerLaunchPlan({ profile, leaseId: "lease-worker-1" });
  const baseRevision = NodeImageRevisionSchema.parse({
    revision_id: "base-revision",
    created_at: NOW,
    build_source: "fixture",
    platform: "linux",
    arch: "x86_64",
    provider_metadata_verified: true,
    system_disk_gib: 20,
    images: [{ provider: "aliyun", region: "cn-home", image_id: "img-base" }],
  });
  const lease = {
    ...ComputeLeaseSchema.parse({
      lease_id: "lease-worker-1",
      tenant: options.leaseTenant ?? "tenant-1",
      epoch: 1,
      provider: "aliyun",
      account: "account-1",
      resource_class: "elastic",
      resource_id: "i-worker-1",
      region: "cn-home",
      zone: "cn-home-a",
      failure_domain: null,
      isolation: "vm",
      enforcement: "both",
      billing: "spot",
      expires_at: options.leaseExpiresAt ?? "2099-01-01T00:00:00.000Z",
      idle_until: null,
      interruptible: true,
      idempotency_key: "worker-request-1",
      node_image: { revision_id: baseRevision.revision_id, provider_image_id: "img-base" },
      offer: null,
      state: "Active",
      created_at: NOW,
      updated_at: NOW,
      last_error: null,
    }),
    purpose: "worker",
    cell_id: profile.cellId,
    cell_config_revision: plan.configRevision,
    worker_launch_plan_revision: plan.planRevision,
    worker_launch_plan_digest: plan.planRevision,
    worker_launch_plan: plan,
  } as LeaseRecord;

  const operation: {
    op_id: string;
    tenant: string;
    request_key: string;
    kind: string;
    status: "PENDING" | "RUNNING" | "OUTCOME_UNKNOWN" | "SUCCEEDED" | "FAILED";
    input_fingerprint: string;
    operation_token: string;
    input: Record<string, unknown>;
    output: Record<string, unknown> | null;
    error: string | null;
    created_at: string;
    updated_at: string;
  } = {
    op_id: "rop-image-1",
    tenant: "tenant-1",
    request_key: "image-request-1",
    kind: "image_build",
    status: options.status ?? "PENDING",
    input_fingerprint: "a".repeat(64),
    operation_token: "token-image-1",
    input: {
      provider: options.buildProvider ?? "aliyun",
      region: options.buildRegion ?? "cn-home",
      build_kind: options.buildKind ?? "instance_capture",
      image_name: "captured-worker-image",
      instance_id: "i-worker-1",
      base_revision_id: baseRevision.revision_id,
      note: "",
    },
    output: options.output ?? null,
    error: null,
    created_at: NOW,
    updated_at: NOW,
  };

  let published: NodeImageRevision | null = null;
  let activated: boolean | null = null;
  const operations = {
    statusImageBuild: vi.fn(() => operation),
    recoverableImageBuilds: vi.fn(() => [operation]),
    startImageBuild: vi.fn(() => { operation.status = "RUNNING"; return operation; }),
    recordImageBuildProviderResult: vi.fn((input: {
      imageId?: string; instanceId?: string; leaseId?: string; sourcePlanRevision?: string;
    }) => {
      operation.output = { ...(operation.output ?? {}) };
      if (input.imageId !== undefined) operation.output.image_id = input.imageId;
      if (input.instanceId !== undefined) operation.output.instance_id = input.instanceId;
      if (input.leaseId !== undefined) operation.output.source_lease_id = input.leaseId;
      if (input.sourcePlanRevision !== undefined) operation.output.source_plan_revision = input.sourcePlanRevision;
      return operation;
    }),
    markImageBuildOutcomeUnknown: vi.fn(() => { operation.status = "OUTCOME_UNKNOWN"; return operation; }),
    failImageBuild: vi.fn(() => { operation.status = "FAILED"; return operation; }),
    publishImageReady: vi.fn((input: { revision: NodeImageRevision; activate: boolean }) => {
      operation.status = "SUCCEEDED";
      published = input.revision;
      activated = input.activate;
      return { operation, activated: input.activate };
    }),
  };

  const provider = {
    name: "aliyun",
    account: "account-1",
    defaultRegions: () => ["cn-home"],
    listOffers: vi.fn(async () => []),
    checkStock: vi.fn(async () => true),
    observe: vi.fn(async () => ({ status: "running", observed_at: NOW })),
    createImageFromInstance: vi.fn(async () => {
      if (options.createImageError != null) throw options.createImageError;
      return { imageId: "img-captured" };
    }),
    imageStatus: vi.fn(async () => "available" as const),
    imageDetails: vi.fn(async ({ imageId }: { region: string; imageId: string }) => {
      if (imageId === "img-base") {
        return options.sourceImageDetails === undefined
          ? { image_id: imageId, platform: "linux" as const, arch: "x86_64" as const, system_disk_gib: 20 }
          : options.sourceImageDetails;
      }
      return options.capturedImageDetails === undefined
        ? { image_id: imageId, platform: "linux" as const, arch: "x86_64" as const, system_disk_gib: 20 }
        : options.capturedImageDetails;
    }),
  } as unknown as Provider & ImageBakingProvider;

  const system = {
    effectiveCell: { profile },
    registry: { get: vi.fn(() => provider) },
    cp: {
      nodeImageOperations: operations,
      store: { getLease: vi.fn(() => lease) },
      nodeImages: { revision: vi.fn(() => baseRevision) },
    },
  } as unknown as System;
  const workerOperations = {
    listWorkers: vi.fn(() => ({
      items: [{
        lease_id: lease.lease_id,
        state: options.workerState ?? "Active",
        certainty: "KNOWN",
        provider: "aliyun",
        resource_id: "i-worker-1",
        region: "cn-home",
      }],
      next_cursor: null,
      has_more: false,
    })),
  } as unknown as WorkerOperations;

  const runner = composeMcpImageBuildRunner({
    system,
    tenant: "tenant-1",
    workerOperations,
    pollIntervalMs: 0,
    maxPolls: 2,
  });
  return { runner, system, operation, operations, provider, workerOperations, lease, plan, baseRevision,
    get published() { return published; }, get activated() { return activated; } };
}

describe("CP-owned MCP image build runner (#858)", () => {
  it("captures only a current ready Worker and atomically publishes an inactive provider-verified revision", async () => {
    const x = makeRig();
    x.runner.schedule(x.operation.op_id);
    await vi.waitFor(() => expect(x.operation.status).toBe("SUCCEEDED"));

    expect(x.workerOperations.listWorkers).toHaveBeenCalledWith({ tenant: "tenant-1", limit: 100, cursor: null });
    expect(x.provider.observe).toHaveBeenCalledTimes(1);
    expect(x.provider.createImageFromInstance).toHaveBeenCalledWith({
      region: "cn-home", instanceId: "i-worker-1", name: "captured-worker-image",
    });
    expect(x.operations.recordImageBuildProviderResult).toHaveBeenCalledTimes(2);
    expect(x.operation.output).toMatchObject({
      image_id: "img-captured",
      instance_id: "i-worker-1",
      source_lease_id: "lease-worker-1",
      source_plan_revision: x.plan.planRevision,
    });
    expect(x.published).toMatchObject({
      platform: "linux",
      arch: "x86_64",
      provider_metadata_verified: true,
      system_disk_gib: 20,
      images: [{ provider: "aliyun", region: "cn-home", image_id: "img-captured" }],
    });
    expect(x.activated).toBe(false);
  });

  it("does not create a second provider image when a RUNNING row has no recorded image id", async () => {
    const x = makeRig({
      status: "RUNNING",
      output: {
        instance_id: "i-worker-1",
        source_lease_id: "lease-worker-1",
        source_plan_revision: "a".repeat(64),
      },
    });
    x.runner.schedule(x.operation.op_id);
    await vi.waitFor(() => expect(x.operation.status).toBe("OUTCOME_UNKNOWN"));
    expect(x.provider.createImageFromInstance).not.toHaveBeenCalled();
    expect(x.operations.markImageBuildOutcomeUnknown).toHaveBeenCalledTimes(1);
  });

  it("restart reconciles a recorded provider image id without issuing CreateImage again", async () => {
    const x = makeRig({
      status: "OUTCOME_UNKNOWN",
      output: {
        image_id: "img-captured",
        instance_id: "i-worker-1",
        source_lease_id: "lease-worker-1",
        source_plan_revision: "replace-with-plan",
      },
    });
    x.operation.output!.source_plan_revision = x.plan.planRevision;
    x.runner.schedule(x.operation.op_id);
    await vi.waitFor(() => expect(x.operation.status).toBe("SUCCEEDED"));
    expect(x.provider.createImageFromInstance).not.toHaveBeenCalled();
    expect(x.provider.imageStatus).toHaveBeenCalledWith({ region: "cn-home", imageId: "img-captured" });
    expect(x.activated).toBe(false);
  });

  it("fails closed for a non-Active source Worker before provider mutation", async () => {
    const x = makeRig({ workerState: "Bound" });
    x.runner.schedule(x.operation.op_id);
    await vi.waitFor(() => expect(x.operation.status).toBe("FAILED"));
    expect(x.provider.createImageFromInstance).not.toHaveBeenCalled();
  });


  it("rejects a caller journal row whose provider or region differs from the frozen Cell", async () => {
    for (const overrides of [{ buildProvider: "tencent" }, { buildRegion: "cn-away" }]) {
      const x = makeRig(overrides);
      x.runner.schedule(x.operation.op_id);
      await vi.waitFor(() => expect(x.operation.status).toBe("FAILED"));
      expect(x.provider.createImageFromInstance).not.toHaveBeenCalled();
    }
  });

  it("rejects foreign and expired source leases before provider mutation", async () => {
    for (const overrides of [
      { leaseTenant: "tenant-foreign" },
      { leaseExpiresAt: "2020-01-01T00:00:00.000Z" },
    ]) {
      const x = makeRig(overrides);
      x.runner.schedule(x.operation.op_id);
      await vi.waitFor(() => expect(x.operation.status).toBe("FAILED"));
      expect(x.provider.createImageFromInstance).not.toHaveBeenCalled();
    }
  });

  it("requires provider readback of source and captured image metadata before READY", async () => {
    const sourceUnknown = makeRig({
      sourceImageDetails: { image_id: "img-base", platform: null, arch: null, system_disk_gib: null },
    });
    sourceUnknown.runner.schedule(sourceUnknown.operation.op_id);
    await vi.waitFor(() => expect(sourceUnknown.operation.status).toBe("FAILED"));
    expect(sourceUnknown.provider.createImageFromInstance).not.toHaveBeenCalled();

    const capturedUnknown = makeRig({ capturedImageDetails: null });
    capturedUnknown.runner.schedule(capturedUnknown.operation.op_id);
    await vi.waitFor(() => expect(capturedUnknown.operation.status).toBe("FAILED"));
    expect(capturedUnknown.provider.createImageFromInstance).toHaveBeenCalledTimes(1);
    expect(capturedUnknown.operations.publishImageReady).not.toHaveBeenCalled();
  });

  it("records OUTCOME_UNKNOWN after an ambiguous CreateImage and never retries it", async () => {
    const x = makeRig({ createImageError: new Error("connection lost after request dispatch") });
    x.runner.schedule(x.operation.op_id);
    await vi.waitFor(() => expect(x.operation.status).toBe("OUTCOME_UNKNOWN"));
    x.runner.schedule(x.operation.op_id);
    await Promise.resolve();
    expect(x.provider.createImageFromInstance).toHaveBeenCalledTimes(1);
    expect(x.operations.publishImageReady).not.toHaveBeenCalled();
  });

  it("preserves the winning runner's RUNNING journal row after a second dispatcher loses the PENDING CAS", async () => {
    const x = makeRig();
    let observed = 0;
    let releaseObserved = () => {};
    const bothObserved = new Promise<void>((resolve) => {
      releaseObserved = () => resolve();
    });
    vi.mocked(x.provider.observe).mockImplementation(async () => {
      observed += 1;
      if (observed === 2) releaseObserved();
      await bothObserved;
      return { status: "running", observed_at: NOW };
    });
    vi.mocked(x.operations.startImageBuild).mockImplementation(() => {
      if (x.operation.status !== "PENDING") {
        throw new Error("PENDING to RUNNING compare-and-swap already won by a second runner");
      }
      x.operation.status = "RUNNING";
      return x.operation;
    });
    const competingRunner = composeMcpImageBuildRunner({
      system: x.system,
      tenant: "tenant-1",
      workerOperations: x.workerOperations,
      pollIntervalMs: 0,
      maxPolls: 2,
    });
    x.runner.schedule(x.operation.op_id);
    competingRunner.schedule(x.operation.op_id);
    await vi.waitFor(() => expect(observed).toBe(2));
    await vi.waitFor(() => expect(x.operation.status).toBe("SUCCEEDED"));
    expect(x.operations.startImageBuild).toHaveBeenCalledTimes(2);
    expect(x.provider.createImageFromInstance).toHaveBeenCalledTimes(1);
    expect(x.operations.failImageBuild).not.toHaveBeenCalled();
    expect(x.operations.publishImageReady).toHaveBeenCalledTimes(1);
  });

  it("never downgrades qualified_build into instance_capture", async () => {
    const x = makeRig({ buildKind: "qualified_build" });
    x.runner.schedule(x.operation.op_id);
    await vi.waitFor(() => expect(x.operation.status).toBe("FAILED"));
    expect(x.provider.createImageFromInstance).not.toHaveBeenCalled();
  });
});
