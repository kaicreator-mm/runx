import { describe, expect, it, vi } from "vitest";
import {
  CellProfileSchema,
  ComputeLeaseSchema,
  NodeImageRevisionSchema,
  buildWorkerLaunchPlan,
} from "@ecf/contracts";
import type { LeaseRecord } from "@ecf/control-plane";
import type { System } from "../src/compose.ts";
import {
  FIXED_IMAGE_PREPARATION_SCRIPT,
  createQualifiedMcpImageBuilder,
} from "../src/mcp-image-qualified-builder.ts";

const DIGEST = "sha256:" + "a".repeat(64);
const REQUEST_KEY = "operator-approved-image-build";

function makeRig(authenticated = true) {
  const nowMs = Date.now();
  const iso = (delta: number) => new Date(nowMs + delta).toISOString();
  const profile = CellProfileSchema.parse({
    cellId: "cell-image-build",
    provider: "aliyun",
    topology: {
      region: "cn-home", zone: "cn-home-a",
      vpcId: "vpc-image-build", vSwitchId: "vsw-image-build",
      securityGroupId: "sg-image-build", egressClass: "registries", publicIp: false,
    },
    workers: {
      imageRef: "registry.internal/runx/node@" + DIGEST,
      resources: { cpuCount: 2, memoryGib: 4 },
      systemDiskGib: 20,
    },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787",
      agentImageRef: "registry.internal/runx/agent@" + DIGEST,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
    proxies: [],
  });
  const plan = buildWorkerLaunchPlan({ profile, leaseId: "lease-builder-1" });
  const preview = buildWorkerLaunchPlan({ profile, leaseId: "lease-worker-preview" });
  const revision = NodeImageRevisionSchema.parse({
    revision_id: "base-image-rev",
    created_at: iso(-3600_000),
    build_source: "source-v0.6",
    platform: "linux", arch: "x86_64",
    provider_metadata_verified: true,
    system_disk_gib: 20,
    images: [{ provider: "aliyun", region: "cn-home", image_id: "img-base" }],
  });
  const offer = {
    offer_id: "offer-qualified", provider: "aliyun", account: "account",
    region: "cn-home", zone: "cn-home-a", resource_class: "elastic",
    instance_type: "ecs.g7.large", vcpu: 4, memory_gib: 8, disk_gib: 40,
    gpu: 0, arch: "x86_64", billing: "spot", price_per_hour: 0.5,
    currency: "CNY", isolation: "vm", fetched_at: iso(-1000),
  };
  const lease = {
    ...ComputeLeaseSchema.parse({
      lease_id: "lease-builder-1", tenant: "tenant-1", epoch: 1,
      provider: "aliyun", resource_class: "elastic",
      resource_id: "i-image-builder-1", region: "cn-home", zone: "cn-home-a",
      isolation: "vm", enforcement: "both", billing: "spot", interruptible: true,
      expires_at: iso(3600_000), idempotency_key: "mcp-qualified-builder:op-image-1",
      state: "Active", created_at: iso(-40_000), updated_at: iso(-2000),
      node_image: { revision_id: revision.revision_id, provider_image_id: "img-base" },
      offer,
    }),
    purpose: "mcp-image-builder",
    cell_id: profile.cellId, cell_config_revision: plan.configRevision,
    worker_launch_plan: plan,
    worker_launch_plan_revision: plan.planRevision,
    worker_launch_plan_digest: plan.planRevision,
  } as LeaseRecord;
  const auth = {
    agent_id: "iid-i-image-builder-1", lease_id: lease.lease_id,
    epoch: 1, last_seen: iso(-1000),
  };
  const ack = {
    ready: true, instance_id: "i-image-builder-1", lease_id: lease.lease_id, epoch: 1,
    kernel: "6.6.0-ecf", node_version: "v24.21.0", kind: "zcode-llm-agent",
    handler_started_at: iso(-30_000), heartbeat_at: iso(-1000),
    heartbeat_age_seconds: 1,
    capabilities: {
      nfs_rw: "yes", proxy_connect: "ok", zcode_cli: "yes", gateway_heartbeat: "yes",
    },
  };
  const provider = {
    imageDetails: vi.fn(async () => ({
      image_id: "img-base", platform: "linux", arch: "x86_64", system_disk_gib: 20,
    })),
    observe: vi.fn(async () => ({
      status: lease.state === "Released" ? "not_found" : "running", observed_at: iso(0),
      public_ip: null,
    })),
  };
  const board = {
    offer: vi.fn(async (_leaseId: string, task: { task_id: string; request: string }) => ({
      task_id: task.task_id, ok: true, output: "RUNX_MCP_IMAGE_BUILDER_PREPARED\n",
    })),
  };
  const store = {
    getResourceOperation: vi.fn(() => ({
      op_id: "op-image-1", tenant: "tenant-1", kind: "image_build", status: "RUNNING",
      request_key: REQUEST_KEY,
      input: {
        provider: "aliyun", region: "cn-home", build_kind: "qualified_build",
        image_name: "img-build-1", base_revision_id: revision.revision_id,
      },
    })),
    listLeases: vi.fn(() => [lease]),
    getLease: vi.fn(() => lease),
    getAgent: vi.fn(() => authenticated ? auth : undefined),
  };
  const leases = {
    previewWorkerLaunchPlan: vi.fn(() => preview),
    get: vi.fn(() => lease),
    release: vi.fn(async () => {
      lease.state = "Released";
      return { status: "released" };
    }),
    createWriteAhead: vi.fn(),
    acquire: vi.fn(),
    resumeAcquire: vi.fn(),
  };
  const system = {
    effectiveCell: { profile },
    registry: { get: vi.fn(() => provider) },
    offerEngine: { collectOffers: vi.fn(), checkStock: vi.fn() },
    cp: {
      agentBoot: { kindForLease: vi.fn(() => "zcode-llm-agent"), readiness: vi.fn(() => ack) },
      agentTaskDispatch: board,
      store, leases,
      nodeImages: {
        refFor: vi.fn(() => ({ revision_id: revision.revision_id, provider_image_id: "img-base" })),
        revision: vi.fn(() => revision),
      },
      config: {
        deployment: "dev", ttlPadMinutes: 0, agentSecret: "test-token-signing-key",
        network: { publicIp: false, vpcId: "vpc-image-build", subnetByZone: {}, securityGroupByRegion: {} },
      },
    },
  } as unknown as System;
  return { system, lease, board, store, leases, provider, offer, preview };
}

function start(rig: ReturnType<typeof makeRig>) {
  const host = createQualifiedMcpImageBuilder({
    system: rig.system, tenant: "tenant-1",
    approvedRequestKey: REQUEST_KEY,
    builderBudgetCny: 1,
    pause: async () => undefined,
    maxBootPolls: 1,
  });
  return host;
}

const request = {
  opId: "op-image-1", requestKey: REQUEST_KEY, provider: "aliyun",
  region: "cn-home", imageName: "img-build-1", baseRevisionId: "base-image-rev",
};

describe("R6 qualified MCP image-builder trusted CP host", () => {
  it("uses one existing immutable lease, authenticated guest task and confirms provider cleanup", async () => {
    const rig = makeRig();
    const host = start(rig);
    const built = await host.prepare(request);
    expect(built).toMatchObject({
      leaseId: rig.lease.lease_id, instanceId: "i-image-builder-1",
      planRevision: rig.lease.worker_launch_plan_revision,
      expectedSystemDiskGib: 20,
    });
    expect(rig.leases.createWriteAhead).not.toHaveBeenCalled();
    expect(rig.leases.acquire).not.toHaveBeenCalled();
    expect(rig.board.offer).toHaveBeenCalledTimes(1);
    expect(rig.board.offer.mock.calls[0]?.[1]?.request).toBe(FIXED_IMAGE_PREPARATION_SCRIPT);
    expect(await host.releaseAndConfirm(rig.lease.lease_id)).toBe(true);
    expect(rig.leases.release).toHaveBeenCalledWith(rig.lease.lease_id);
    expect(rig.provider.observe).toHaveBeenCalled();
  });

  it("rejects a guest ACK without current CP-authenticated identity and cleans the temporary lease", async () => {
    const rig = makeRig(false);
    const host = start(rig);
    await expect(host.prepare(request)).rejects.toThrow(/authenticated agent readiness/);
    expect(rig.board.offer).not.toHaveBeenCalled();
    expect(rig.leases.release).toHaveBeenCalledOnce();
    expect(rig.leases.createWriteAhead).not.toHaveBeenCalled();
  });

  it("refuses an unapproved request key before any provider or temporary-lease effects", async () => {
    const rig = makeRig();
    const host = start(rig);
    await expect(host.prepare({ ...request, requestKey: "other" })).rejects.toThrow(/approved CP journal/);
    expect(rig.provider.imageDetails).not.toHaveBeenCalled();
    expect(rig.board.offer).not.toHaveBeenCalled();
    expect(rig.leases.acquire).not.toHaveBeenCalled();
  });

  it("requires a real private CP dispatch host and positive bounded operator budget", () => {
    const rig = makeRig();
    for (const cap of [0, -1, Number.POSITIVE_INFINITY, 22]) {
      expect(() => createQualifiedMcpImageBuilder({
        system: rig.system, tenant: "tenant-1", builderBudgetCny: cap,
        approvedRequestKey: REQUEST_KEY,
      })).toThrow();
    }
    (rig.system.cp as unknown as { agentTaskDispatch: unknown }).agentTaskDispatch = null;
    expect(() => start(rig)).toThrow(/trusted CP identity/);
  });

  it("never enables an arbitrary supplied script or image name", async () => {
    const rig = makeRig();
    const host = start(rig);
    await expect(host.prepare({ ...request, imageName: "bad;rm" })).rejects.toThrow(/approved CP journal/);
    expect(rig.leases.createWriteAhead).not.toHaveBeenCalled();
    expect(FIXED_IMAGE_PREPARATION_SCRIPT).not.toMatch(/curl http|wget http|eval |sudo/);
  });
});
