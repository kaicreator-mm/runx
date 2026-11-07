/** M06 deterministic Worker/temp-builder orphan and attachment reconciliation. */
import { beforeEach, describe, expect, it } from "vitest";
import { EcfLabel, managedLabels } from "@ecf/contracts";
import type { ManagedResource, SshCloseSshInput, SshCloseSshResult } from "@ecf/contracts";
import { Sweeper } from "../src/sweeper.ts";
import {
  isLongLivedImageResource,
  workerOrphanBackoffMs,
} from "../src/worker-orphan-reconcile.ts";
import type { WorkerOrphanOptions } from "../src/worker-orphan-reconcile.ts";
import { makeHarness, makeNodeImage, TEST_DEPLOYMENT } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

const EXPIRED = "2026-09-19T23:00:00Z";
const CREATED = "2026-09-19T22:00:00Z";

function workerResource(
  resourceId: string,
  overrides: Partial<ManagedResource> = {},
): ManagedResource {
  return {
    resource_id: resourceId,
    provider: "aliyun",
    region: "cn-home",
    created_at: CREATED,
    expires_at_hint: null,
    labels: {
      ...managedLabels({
        deployment: TEST_DEPLOYMENT,
        leaseId: `lease-${resourceId}`,
        tenant: "tenant-a",
        purpose: "worker",
        expiresAt: EXPIRED,
      }),
      "ecf:epoch": "1",
    },
    ...overrides,
  };
}

function makeSweeper(h: Harness, options: WorkerOrphanOptions = {}): Sweeper {
  const resolved: WorkerOrphanOptions = {
    baseBackoffMs: 10_000,
    maxBackoffMs: 40_000,
    jitterRatio: 0,
    maxCandidates: 64,
    maxReleaseAttempts: 4,
    random: () => 0.5,
    ...options,
  };
  return new Sweeper({
    store: h.store,
    leases: h.leases,
    providers: [h.provider],
    config: {
      deployment: TEST_DEPLOYMENT,
      graceSeconds: 120,
      workerOrphan: resolved,
    },
    clock: h.clock.fn,
    workerOrphan: resolved,
  });
}

function terminalWorkerLease(
  h: Harness,
  input: { id?: string; tenant?: string; resourceId?: string; purpose?: string; epoch?: number } = {},
) {
  const lease = h.leases.createWriteAhead({
    provider: "aliyun",
    ttl_seconds: 3_600,
    tenant: input.tenant ?? "tenant-a",
    purpose: input.purpose ?? "worker",
    resource_id: input.resourceId ?? "i-worker",
    region: "cn-home",
    idempotency_key: input.id,
  });
  if (input.epoch != null) h.store.updateLease(lease.lease_id, { epoch: input.epoch }, h.clock.fn());
  h.store.updateLease(lease.lease_id, { state: "Released" }, h.clock.fn());
  return h.leases.get(lease.lease_id);
}

describe("WorkerOrphanReconciler", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it.each(["worker", "temporary-builder"])(
    "%s expiry requires a later provider not_found observation before deleted",
    async (purpose) => {
      const id = `i-${purpose}-expired`;
      h.provider.managed = [workerResource(id, {
        labels: {
          ...workerResource(id).labels,
          [EcfLabel.purpose]: purpose,
        },
      })];
      const sweeper = makeSweeper(h);

      const first = await sweeper.tick();
      expect(first.deleted).toEqual([]);
      expect(first.reportedOnly.map((r) => r.resource_id)).toContain(id);
      expect(h.provider.releasedResourceIds).toEqual([id]);

      h.clock.advance(11);
      h.engine.observeResults.push({ status: "not_found", observed_at: h.clock.fn() });
      const second = await sweeper.tick();
      expect(second.deleted).toEqual([id]);
      expect(h.provider.releasedResourceIds).toEqual([id]);

      // A stale provider listing after confirmed absence must not start another
      // destructive lifecycle for the same immutable identity.
      const third = await sweeper.tick();
      expect(third.deleted).toEqual([]);
      expect(h.provider.releasedResourceIds).toEqual([id]);
    },
  );

  it("preserves active and recoverable worker leases even when provider TTL is past", async () => {
    const active = h.leases.createWriteAhead({
      provider: "aliyun", ttl_seconds: 3_600, tenant: "tenant-a", purpose: "worker", resource_id: "i-active",
    });
    h.store.updateLease(active.lease_id, { state: "Bound" }, h.clock.fn());
    const interrupted = h.leases.createWriteAhead({
      provider: "aliyun", ttl_seconds: 3_600, tenant: "tenant-a", purpose: "worker", resource_id: "i-interrupted",
    });
    h.store.updateLease(interrupted.lease_id, { state: "Interrupted" }, h.clock.fn());
    h.provider.managed = [
      workerResource("i-active", { labels: { ...workerResource("i-active").labels, [EcfLabel.lease]: active.lease_id } }),
      workerResource("i-interrupted", { labels: { ...workerResource("i-interrupted").labels, [EcfLabel.lease]: interrupted.lease_id } }),
    ];

    const report = await makeSweeper(h).tick();
    expect(report.deleted).toEqual([]);
    expect(h.provider.releasedResourceIds).toEqual([]);
  });

  it("fails closed on wrong tenant, foreign deployment, purpose and stale epoch", async () => {
    const lease = terminalWorkerLease(h, { resourceId: "i-wrong-tenant" });
    const stale = terminalWorkerLease(h, { id: "stale", resourceId: "i-stale-epoch" });
    const wrongPurpose = terminalWorkerLease(h, { id: "purpose", resourceId: "i-wrong-purpose", purpose: "job" });
    const invalidEpoch = terminalWorkerLease(h, { id: "invalid-epoch", resourceId: "i-invalid-epoch" });
    const wrongTenant = workerResource("i-wrong-tenant", {
      labels: { ...workerResource("i-wrong-tenant").labels, [EcfLabel.lease]: lease.lease_id, [EcfLabel.tenant]: "tenant-b" },
    });
    h.provider.managed = [
      wrongTenant,
      workerResource("i-stale-epoch", {
        labels: { ...workerResource("i-stale-epoch").labels, [EcfLabel.lease]: stale.lease_id, "ecf:epoch": "2" },
      }),
      workerResource("i-wrong-purpose", {
        labels: { ...workerResource("i-wrong-purpose").labels, [EcfLabel.lease]: wrongPurpose.lease_id },
      }),
      workerResource("i-invalid-epoch", {
        labels: { ...workerResource("i-invalid-epoch").labels, [EcfLabel.lease]: invalidEpoch.lease_id, "ecf:epoch": "not-a-number" },
      }),
      workerResource("i-foreign", {
        labels: { ...workerResource("i-foreign").labels, [EcfLabel.deployment]: "other-deployment" },
      }),
      workerResource("i-unknown-purpose", {
        labels: { ...workerResource("i-unknown-purpose").labels, [EcfLabel.purpose]: "mystery" },
      }),
      workerResource("i-no-lease", {
        labels: Object.fromEntries(Object.entries(workerResource("i-no-lease").labels).filter(([key]) => key !== EcfLabel.lease)),
      }),
    ];

    const report = await makeSweeper(h).tick();
    expect(report.deleted).toEqual([]);
    expect(h.provider.releasedResourceIds).toEqual([]);
    expect(report.reportedOnly.map((r) => r.resource_id)).toEqual(expect.arrayContaining([
      "i-wrong-tenant", "i-stale-epoch", "i-wrong-purpose", "i-unknown-purpose", "i-invalid-epoch", "i-no-lease",
    ]));
  });

  it("missing or unbounded timestamps and missing orphan epoch stay report-only", async () => {
    h.provider.managed = [
      workerResource("i-no-created", { created_at: null }),
      workerResource("i-no-expiry", {
        labels: Object.fromEntries(Object.entries(workerResource("i-no-expiry").labels).filter(([key]) => key !== EcfLabel.expiresAt)),
      }),
      workerResource("i-no-epoch", {
        labels: Object.fromEntries(Object.entries(workerResource("i-no-epoch").labels).filter(([key]) => key !== "ecf:epoch")),
      }),
      workerResource("i-excessive-ttl", {
        created_at: "2026-09-01T00:00:00Z",
        labels: { ...workerResource("i-excessive-ttl").labels, [EcfLabel.expiresAt]: EXPIRED },
      }),
    ];

    const report = await makeSweeper(h).tick();
    expect(report.deleted).toEqual([]);
    expect(h.provider.releasedResourceIds).toEqual([]);
    expect(report.reportedOnly).toHaveLength(4);
  });

  it("provider listing failure freezes pending confirmation and all worker mutations", async () => {
    h.provider.managed = [workerResource("i-pending")];
    const sweeper = makeSweeper(h);
    await sweeper.tick();
    expect(h.provider.releasedResourceIds).toEqual(["i-pending"]);
    const observations = h.engine.callsOf("observe").length;
    h.provider.listManaged = async () => {
      throw new Error("provider read unavailable");
    };

    const report = await sweeper.tick();
    expect(report.deleted).toEqual([]);
    expect(report.errors.join(";")).toContain("provider read unavailable");
    expect(report.reportedOnly.map((r) => r.resource_id)).toContain("i-pending");
    expect(h.engine.callsOf("observe")).toHaveLength(observations);
    expect(h.provider.releasedResourceIds).toEqual(["i-pending"]);
  });

  it("provider observation failure is UNKNOWN/report-only, never deleted", async () => {
    h.provider.managed = [workerResource("i-observe-error")];
    const sweeper = makeSweeper(h);
    await sweeper.tick();
    h.provider.observe = async () => {
      throw new Error("observe ambiguous");
    };

    const report = await sweeper.tick();
    expect(report.deleted).toEqual([]);
    expect(report.errors.join(";")).toContain("observe ambiguous");
    expect(report.reportedOnly.map((r) => r.resource_id)).toContain("i-observe-error");
  });

  it("transient release failures retry only after deterministic backoff and stop at the attempt bound", async () => {
    h.provider.managed = [workerResource("i-retry")];
    h.engine.releaseResults.push(
      { status: "failed", message: "transient-1" },
      { status: "failed", message: "transient-2" },
    );
    const sweeper = makeSweeper(h, { maxReleaseAttempts: 2 });
    const first = await sweeper.tick();
    expect(first.errors.join(";")).toContain("transient-1");
    expect(h.provider.releasedResourceIds).toEqual(["i-retry"]);

    await sweeper.tick();
    expect(h.provider.releasedResourceIds).toEqual(["i-retry"]);
    h.clock.advance(11);
    await sweeper.tick();
    expect(h.provider.releasedResourceIds).toEqual(["i-retry", "i-retry"]);

    h.clock.advance(11);
    const exhausted = await sweeper.tick();
    expect(exhausted.deleted).toEqual([]);
    expect(exhausted.reportedOnly.map((r) => r.resource_id)).toContain("i-retry");
    expect(h.provider.releasedResourceIds).toEqual(["i-retry", "i-retry"]);
  });

  it("bounds each sweep by deterministic resource id order", async () => {
    h.provider.managed = [workerResource("i-b"), workerResource("i-a")];
    const sweeper = makeSweeper(h, { maxCandidates: 1 });
    const report = await sweeper.tick();
    expect(h.provider.releasedResourceIds).toEqual(["i-a"]);
    expect(report.deleted).toEqual([]);
    expect(report.reportedOnly.map((r) => r.resource_id)).toEqual(expect.arrayContaining(["i-a", "i-b"]));
  });

  it("does not let live workers starve later expired candidates out of the bounded sweep", async () => {
    const live = h.leases.createWriteAhead({
      provider: "aliyun", ttl_seconds: 3_600, tenant: "tenant-a", purpose: "worker", resource_id: "i-a-live",
    });
    h.store.updateLease(live.lease_id, { state: "Bound" }, h.clock.fn());
    h.provider.managed = [
      workerResource("i-a-live", { labels: { ...workerResource("i-a-live").labels, [EcfLabel.lease]: live.lease_id } }),
      workerResource("i-z-expired"),
    ];
    const report = await makeSweeper(h, { maxCandidates: 1 }).tick();
    expect(report.deleted).toEqual([]);
    expect(h.provider.releasedResourceIds).toEqual(["i-z-expired"]);
  });

  it("computes bounded exponential backoff with symmetric jitter", () => {
    const options = { baseBackoffMs: 100, maxBackoffMs: 400, jitterRatio: 0.2 };
    expect(workerOrphanBackoffMs(1, { ...options, random: () => 0 })).toBe(80);
    expect(workerOrphanBackoffMs(1, { ...options, random: () => 1 })).toBe(120);
    expect(workerOrphanBackoffMs(2, { ...options, random: () => 0 })).toBe(160);
    expect(workerOrphanBackoffMs(2, { ...options, random: () => 1 })).toBe(240);
    expect(workerOrphanBackoffMs(3, { ...options, random: () => 0 })).toBe(320);
    expect(workerOrphanBackoffMs(3, { ...options, random: () => 1 })).toBe(400);
    expect(() => workerOrphanBackoffMs(1, { ...options, random: () => 1.1 })).toThrow("out of range");
  });

  it("rejects an invalid jitter source before any provider mutation", async () => {
    h.provider.managed = [workerResource("i-invalid-jitter")];
    const sweeper = makeSweeper(h, { random: () => 1.1 });
    await expect(sweeper.tick()).rejects.toThrow("out of range");
    expect(h.provider.releasedResourceIds).toEqual([]);
  });

  it("never releases registered images or explicit image/archive resources", async () => {
    h.store.registerNodeImageRevision(makeNodeImage({
      revision_id: "rev-protected",
      images: [{ provider: "aliyun", region: "cn-home", image_id: "m-protected" }],
    }), false, h.clock.fn());
    const archive = workerResource("m-archive", {
      labels: { ...workerResource("m-archive").labels, "ecf:resource_kind": "archive" },
    });
    expect(isLongLivedImageResource(archive)).toBe(true);
    h.provider.managed = [workerResource("m-protected"), archive];

    const report = await makeSweeper(h).tick();
    expect(report.deleted).toEqual([]);
    expect(h.provider.releasedResourceIds).toEqual([]);
  });

  it("closes trusted SSH/SG/EIP attachments only after later already_gone observation", async () => {
    const lease = terminalWorkerLease(h, { resourceId: "i-worker" });
    h.store.createBreakGlassIntent({
      operation_id: "op-worker-ssh",
      deployment: TEST_DEPLOYMENT,
      provider: "aliyun",
      region: "cn-home",
      lease_id: lease.lease_id,
      instance_id: "i-worker",
      ssh_port: 22_222,
      source_cidr: "192.0.2.1/32",
      provider_identity: "ecf-owned-eip",
      allocation_id: "eip-1",
      public_ip: "203.0.113.1",
      ownership_source: "ecf_allocated",
      state: "associated",
      last_error: null,
      created_at: CREATED,
      updated_at: CREATED,
    });
    const calls: SshCloseSshInput[] = [];
    const outcomes: SshCloseSshResult[] = [
      { outcome: "released", allocationId: "eip-1" },
      { outcome: "already_gone", allocationId: "eip-1" },
    ];
    const provider = h.provider as typeof h.provider & {
      closeSsh(input: SshCloseSshInput): Promise<SshCloseSshResult>;
    };
    provider.closeSsh = async (input) => {
      calls.push(input);
      return outcomes.shift() ?? { outcome: "already_gone", allocationId: "eip-1" };
    };
    const listManaged = h.provider.listManaged.bind(h.provider);
    h.clock.advance(3_600 + 121); // terminal lease expiry + grace
    const sweeper = makeSweeper(h);

    const first = await sweeper.tick();
    expect(first.deleted).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      operationId: "op-worker-ssh", instanceId: "i-worker", port: 22_222, allocationId: "eip-1",
    });
    expect(h.store.getBreakGlassByOperation("op-worker-ssh")?.state).toBe("associated");

    h.clock.advance(11);
    h.provider.listManaged = async () => {
      throw new Error("attachment provider read unavailable");
    };
    const degraded = await sweeper.tick();
    expect(degraded.deleted).toEqual([]);
    expect(calls).toHaveLength(1);

    h.provider.listManaged = listManaged;
    h.clock.advance(11);
    const second = await sweeper.tick();
    expect(second.deleted).toEqual(["ssh:op-worker-ssh"]);
    expect(calls).toHaveLength(2);
    expect(h.store.getBreakGlassByOperation("op-worker-ssh")?.state).toBe("released");
  });

  it("does not close attachments for a live lease or an instance/identity mismatch", async () => {
    const lease = h.leases.createWriteAhead({
      provider: "aliyun", ttl_seconds: 3_600, tenant: "tenant-a", purpose: "worker", resource_id: "i-current",
    });
    h.store.updateLease(lease.lease_id, { state: "Bound" }, h.clock.fn());
    h.store.createBreakGlassIntent({
      operation_id: "op-mismatch",
      deployment: TEST_DEPLOYMENT,
      provider: "aliyun",
      region: "cn-home",
      lease_id: lease.lease_id,
      instance_id: "i-stale",
      ssh_port: 22_222,
      source_cidr: "192.0.2.1/32",
      provider_identity: null,
      allocation_id: null,
      public_ip: null,
      ownership_source: "ecf_allocated",
      state: "error",
      last_error: "ambiguous",
      created_at: CREATED,
      updated_at: CREATED,
    });
    let closeCalls = 0;
    const provider = h.provider as typeof h.provider & {
      closeSsh(input: SshCloseSshInput): Promise<SshCloseSshResult>;
    };
    provider.closeSsh = async () => {
      closeCalls += 1;
      return { outcome: "already_gone" };
    };

    const report = await makeSweeper(h).tick();
    expect(report.deleted).toEqual([]);
    expect(closeCalls).toBe(0);
  });
});
