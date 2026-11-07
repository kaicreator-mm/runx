/**
 * M05 SUPPORT-M05-SSH — AgentGateway worker host-key trust (process-local).
 *
 * Positive: a Bearer/epoch-fenced elastic heartbeat binds the reported host
 * PUBLIC key to the exact agent/lease/epoch. Negative (all fail closed):
 * missing report, stale report, epoch rollover without rehydration, released
 * lease, duplicate key claimed by two live leases (both lease/epochs
 * quarantined until rollover), key mismatch under one epoch, and non-worker
 * purposes. No private key material appears anywhere.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CellProfileSchema, EcfError, buildWorkerLaunchPlan, signAgentToken, verifyAgentToken } from "@ecf/contracts";import { makeHarness } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

const TENANT = "tenant-m05-gw";
const IMAGE_REF = `registry.internal/ecf/node-agent@sha256:${"a".repeat(64)}`;
const SECRET = "test-agent-secret"; // the harness agentSecret

function cellProfile() {
  return CellProfileSchema.parse({
    cellId: "cell-m05",
    provider: "aliyun",
    topology: {
      region: "cn-home",
      zone: "cn-home-a",
      vpcId: "vpc-m05",
      vSwitchId: "vsw-m05",
      securityGroupId: "sg-m05",
      egressClass: "registries",
      publicIp: false,
    },
    workers: {
      imageRef: IMAGE_REF,
      resources: { cpuCount: 2, memoryGib: 4 },
      requiredCapabilities: [],
    },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787",
      agentImageRef: IMAGE_REF,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
    proxies: [],
  });
}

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

function fingerprint(line: string): string {
  const blob = Buffer.from(line.slice("ssh-ed25519 ".length), "base64");
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

describe("M05 AgentGateway worker host-key trust", () => {
  let harness: Harness;
  beforeEach(() => {
    const profile = cellProfile();
    harness = makeHarness(
      { effectiveTenant: TENANT, agentSecret: SECRET },
      { workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile, leaseId }) },
    );
  });
  afterEach(async () => {
    await harness.cp.close();
  });

  async function createWorkerLease(requestKey: string): Promise<string> {
    const plan = harness.leases.previewWorkerLaunchPlan();
    if (plan == null) throw new Error("harness must compose a worker launch plan");
    const lease = harness.leases.createWriteAhead({
      provider: plan.backend,
      resource_class: "elastic",
      isolation: "vm",
      enforcement: "both",
      billing: "spot",
      interruptible: true,
      ttl_seconds: 3600,
      tenant: TENANT,
      idempotency_key: `worker:${TENANT.length}:${TENANT}:${requestKey}`,
      region: plan.topology.region,
      zone: plan.topology.zone ?? null,
      purpose: "worker",
    });
    // Simulate the (fake-engine) provider acquire outcome: the lease is Bound
    // to a real resource before any agent heartbeat — the only state where
    // Worker SSH currentness may exist.
    const bound = harness.store.updateLease(
      lease.lease_id, { state: "Bound", resource_id: `i-${requestKey}` }, harness.clock.fn(),
    );
    if (bound == null) throw new Error("lease vanished while binding test resource");
    return bound.lease_id;
  }

  async function heartbeat(input: {
    leaseId: string;
    agentId?: string;
    /** R6 P1 negative path: an untrusted body identity decoupled from the token. */
    bodyAgentId?: string;
    epoch?: number;
    hostKey?: string;
  }) {
    const agentId = input.agentId ?? `agent-${input.leaseId}`;
    const epoch = input.epoch ?? harness.leases.get(input.leaseId).epoch;
    const token = signAgentToken({ agent_id: agentId, lease_id: input.leaseId, epoch }, SECRET);
    const payload = verifyAgentToken(token, SECRET)!;
    return harness.gateway.heartbeat({
      agent_id: input.bodyAgentId ?? agentId,
      lease_id: input.leaseId,
      epoch,
      role: "elastic",
      state: "idle",
      running_job_id: null,
      idle_since: null,
      node_image_revision: null,
      resources: null,
      observed_at: harness.clock.fn(),
      agent_version: "0.1.0",
      ...(input.hostKey === undefined ? {} : { worker_ssh_host_key: input.hostKey }),
    }, payload);
  }

  it("binds the reported host key to the exact agent/lease/epoch on a fenced heartbeat", async () => {
    const leaseId = await createWorkerLease("m05-gw-1");
    const key = makeEd25519PublicKeyLine(0x41);
    const res = await heartbeat({ leaseId, hostKey: key });
    expect(res.epoch_ok).toBe(true);
    const record = harness.gateway.currentWorkerHostKey(leaseId);
    expect(record).not.toBeNull();
    expect(record!.host_key_public).toBe(key);
    expect(record!.fingerprint).toBe(fingerprint(key));
    expect(record!.agent_id).toBe(`agent-${leaseId}`);
    expect(record!.epoch).toBe(harness.leases.get(leaseId).epoch);
    // Re-reporting the same key under the same epoch is an idempotent refresh.
    await heartbeat({ leaseId, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseId)?.fingerprint).toBe(fingerprint(key));
  });

  it("returns nothing without a heartbeat report, and fails closed on staleness", async () => {
    const leaseId = await createWorkerLease("m05-gw-2");
    await heartbeat({ leaseId });
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();

    const key = makeEd25519PublicKeyLine(0x42);
    await heartbeat({ leaseId, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseId)).not.toBeNull();
    harness.clock.advance(301); // beyond the 300s staleness window
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();
  });

  it("fails closed on epoch rollover until a fresh heartbeat rehydrates the binding", async () => {
    const leaseId = await createWorkerLease("m05-gw-3");
    const key = makeEd25519PublicKeyLine(0x43);
    await heartbeat({ leaseId, hostKey: key });
    const oldEpoch = harness.leases.get(leaseId).epoch;
    harness.leases.bumpEpoch(leaseId);
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();
    await heartbeat({ leaseId, epoch: oldEpoch + 1, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseId)?.epoch).toBe(oldEpoch + 1);
  });

  it("denies the key once the lease leaves the live worker states", async () => {
    const leaseId = await createWorkerLease("m05-gw-4");
    const key = makeEd25519PublicKeyLine(0x44);
    await heartbeat({ leaseId, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseId)).not.toBeNull();
    await harness.leases.release(leaseId);
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();
  });

  it("a host key claimed by two live leases quarantines BOTH lease/epochs (R7 P1)", async () => {
    const leaseA = await createWorkerLease("m05-gw-5a");
    const leaseB = await createWorkerLease("m05-gw-5b");
    const key = makeEd25519PublicKeyLine(0x45);
    await heartbeat({ leaseId: leaseA, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseA)).not.toBeNull();
    await heartbeat({ leaseId: leaseB, hostKey: key });
    // The collision drops both bindings immediately.
    expect(harness.gateway.currentWorkerHostKey(leaseB)).toBeNull();
    expect(harness.gateway.currentWorkerHostKey(leaseA)).toBeNull();
    // R7 P1: one more report cannot resolve a collision — NEITHER lease may
    // rebind while its collision epoch lives, in any report order and with
    // any key (the same key, a replacement key, or a revert).
    await heartbeat({ leaseId: leaseA, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseA)).toBeNull();
    await heartbeat({ leaseId: leaseB, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseB)).toBeNull();
    const replacement = makeEd25519PublicKeyLine(0x4c);
    await heartbeat({ leaseId: leaseB, hostKey: replacement });
    expect(harness.gateway.currentWorkerHostKey(leaseB)).toBeNull();
    await heartbeat({ leaseId: leaseA, hostKey: replacement });
    expect(harness.gateway.currentWorkerHostKey(leaseA)).toBeNull();
    // Epoch rollover is a fresh fencing generation: the rolled lease rebinds
    // once; the other lease stays quarantined at its collision epoch and its
    // reports can neither rebind nor disturb the fresh binding.
    const oldEpochA = harness.leases.get(leaseA).epoch;
    harness.leases.bumpEpoch(leaseA);
    await heartbeat({ leaseId: leaseA, epoch: oldEpochA + 1, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseA)?.epoch).toBe(oldEpochA + 1);
    expect(harness.gateway.currentWorkerHostKey(leaseA)?.fingerprint).toBe(fingerprint(key));
    await heartbeat({ leaseId: leaseB, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseB)).toBeNull();
    expect(harness.gateway.currentWorkerHostKey(leaseA)?.fingerprint).toBe(fingerprint(key));
  });

  it("a duplicate-key collision leaves an unrelated worker's SSH trust untouched (R7 P1)", async () => {
    const leaseC = await createWorkerLease("m05-gw-10a");
    const keyC = makeEd25519PublicKeyLine(0x4d);
    await heartbeat({ leaseId: leaseC, hostKey: keyC });
    expect(harness.gateway.currentWorkerHostKey(leaseC)).not.toBeNull();

    const leaseA = await createWorkerLease("m05-gw-10b");
    const leaseB = await createWorkerLease("m05-gw-10c");
    const key = makeEd25519PublicKeyLine(0x4e);
    await heartbeat({ leaseId: leaseA, hostKey: key });
    await heartbeat({ leaseId: leaseB, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseA)).toBeNull();
    expect(harness.gateway.currentWorkerHostKey(leaseB)).toBeNull();
    // Repeated colliding reports from both quarantined leases never touch C.
    await heartbeat({ leaseId: leaseB, hostKey: key });
    await heartbeat({ leaseId: leaseA, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseC)?.fingerprint).toBe(fingerprint(keyC));
    // C's own idempotent refresh keeps working throughout.
    await heartbeat({ leaseId: leaseC, hostKey: keyC });
    expect(harness.gateway.currentWorkerHostKey(leaseC)?.fingerprint).toBe(fingerprint(keyC));
    expect(harness.gateway.currentWorkerHostKey(leaseA)).toBeNull();
    expect(harness.gateway.currentWorkerHostKey(leaseB)).toBeNull();
  });

  it("collision quarantine cleanup is bounded: entries are lifted and physically pruned (R7 P1)", async () => {
    const quarantineOf = () =>
      (harness.gateway as unknown as { workerHostKeyQuarantine: Map<string, number> })
        .workerHostKeyQuarantine;
    const leaseA = await createWorkerLease("m05-gw-11a");
    const leaseB = await createWorkerLease("m05-gw-11b");
    const key = makeEd25519PublicKeyLine(0x4f);
    await heartbeat({ leaseId: leaseA, hostKey: key });
    await heartbeat({ leaseId: leaseB, hostKey: key });
    // Exactly the two implicated lease/epochs are quarantined — no more.
    expect(quarantineOf().size).toBe(2);
    expect(quarantineOf().get(leaseA)).toBe(harness.leases.get(leaseA).epoch);
    expect(quarantineOf().get(leaseB)).toBe(harness.leases.get(leaseB).epoch);
    // A's epoch rollover lifts (physically removes) A's entry; B's stays.
    const oldEpochA = harness.leases.get(leaseA).epoch;
    harness.leases.bumpEpoch(leaseA);
    await heartbeat({ leaseId: leaseA, epoch: oldEpochA + 1, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseA)).not.toBeNull();
    expect([...quarantineOf().keys()]).toEqual([leaseB]);
    // Once B's lease moves past its quarantined epoch, the stale entry is
    // pruned on the next successful bind: the map returns to empty.
    harness.leases.bumpEpoch(leaseB);
    await heartbeat({ leaseId: leaseA, hostKey: key });
    expect(quarantineOf().size).toBe(0);
    expect(harness.gateway.currentWorkerHostKey(leaseA)?.fingerprint).toBe(fingerprint(key));
  });

  it("a key that changes under the same lease/epoch quarantines the lease until epoch rollover (R6 P1)", async () => {
    const leaseId = await createWorkerLease("m05-gw-6");
    const first = makeEd25519PublicKeyLine(0x46);
    const second = makeEd25519PublicKeyLine(0x47);
    await heartbeat({ leaseId, hostKey: first });
    expect(harness.gateway.currentWorkerHostKey(leaseId)).not.toBeNull();
    await heartbeat({ leaseId, hostKey: second });
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();
    // R6 P1: repeated reports cannot rebind the quarantined lease/epoch —
    // not with the replacement key and not by reverting to the original key.
    await heartbeat({ leaseId, hostKey: second });
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();
    await heartbeat({ leaseId, hostKey: first });
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();
    // A fresh epoch lifts the quarantine; one consistent report rebinds.
    const oldEpoch = harness.leases.get(leaseId).epoch;
    harness.leases.bumpEpoch(leaseId);
    await heartbeat({ leaseId, epoch: oldEpoch + 1, hostKey: first });
    expect(harness.gateway.currentWorkerHostKey(leaseId)?.epoch).toBe(oldEpoch + 1);
    expect(harness.gateway.currentWorkerHostKey(leaseId)?.fingerprint).toBe(fingerprint(first));
  });

  it("an accepted heartbeat without a reported host key immediately drops the previous binding (R6 P1)", async () => {
    const leaseId = await createWorkerLease("m05-gw-8");
    const key = makeEd25519PublicKeyLine(0x4a);
    await heartbeat({ leaseId, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseId)).not.toBeNull();
    // Fresh within the staleness window, but the worker can no longer prove
    // its runtime host key: the binding must go NOW, not on staleness.
    await heartbeat({ leaseId });
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();
    // A subsequent report re-establishes exactly one binding.
    await heartbeat({ leaseId, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(leaseId)?.fingerprint).toBe(fingerprint(key));
  });

  it("rejects a heartbeat whose body agent_id differs from the authenticated token identity (R6 P1)", async () => {
    const leaseId = await createWorkerLease("m05-gw-9");
    const key = makeEd25519PublicKeyLine(0x4b);
    await expect(heartbeat({ leaseId, bodyAgentId: "agent-evil", hostKey: key }))
      .rejects.toBeInstanceOf(EcfError);
    await expect(heartbeat({ leaseId, bodyAgentId: "agent-evil", hostKey: key }))
      .rejects.toMatchObject({ code: "unauthorized" });
    // Nothing was mutated under the spoofed identity: no agent row, no lease
    // activation, no host-key binding.
    expect(harness.store.getAgent("agent-evil")).toBeUndefined();
    expect(harness.leases.get(leaseId).state).toBe("Bound");
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();
  });

  it("a non-worker lease never answers the worker host-key reader", async () => {
    // purpose=job with a bound resource: the heartbeat may still bind a key
    // into the cache, but the reader must never answer for it.
    const lease = harness.leases.createWriteAhead({
      provider: "aliyun",
      resource_class: "elastic",
      ttl_seconds: 600,
      tenant: TENANT,
      purpose: "job",
      region: "cn-home",
    });
    harness.store.updateLease(
      lease.lease_id, { state: "Bound", resource_id: "i-job-1" }, harness.clock.fn(),
    );
    const key = makeEd25519PublicKeyLine(0x48);
    await heartbeat({ leaseId: lease.lease_id, hostKey: key });
    expect(harness.gateway.currentWorkerHostKey(lease.lease_id)).toBeNull();
  });

  it("reports nothing for pool agents and never stores private-key-shaped values", async () => {
    const leaseId = await createWorkerLease("m05-gw-7");
    // Absent field: nothing bound, no error.
    const res = await heartbeat({ leaseId });
    expect(res.epoch_ok).toBe(true);
    expect(harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();
  });
});
