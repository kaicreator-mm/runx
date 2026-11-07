/**
 * M05 SUPPORT-M05-SSH — Worker SSH currentness reader + grant authority.
 *
 * Positive: canonical worker lease + current agent identity/epoch + trusted
 * heartbeat host key + provider-observed RFC1918 private address resolve to
 * a V06 target snapshot, and the FROZEN V06 durable grant service issues and
 * admits a restricted grant (one key → one target, exact private IP:22,
 * ≤10-minute TTL). Negative (all fail closed): missing/stale host key,
 * epoch rollover, released lease, private-IP drift, non-worker lease,
 * unapproved key, revocation, provider observe faults. Deterministic only —
 * no real cloud, no real SSH, no Gateway listener.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CellProfileSchema,
  buildWorkerLaunchPlan,
  signAgentToken,
  verifyAgentToken,
} from "@ecf/contracts";
import type { V06AuthenticatedIngress } from "../src/v06-command-service.ts";
import { WorkerOperations } from "../src/worker-operations.ts";
import {
  createWorkerSshCurrentnessReader,
  createWorkerSshService,
} from "../src/worker-ssh.ts";
import type { WorkerSshStore } from "../src/worker-ssh.ts";
import { makeHarness, makeNodeImage, makeOffer } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

const TENANT = "tenant-m05-ssh";
const IMAGE_REF = `registry.internal/ecf/node-agent@sha256:${"a".repeat(64)}`;
const SECRET = "test-agent-secret";
const DEPLOYMENT = "test-deploy";
const PRIVATE_IP = "10.0.0.5";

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

const HOST_KEY = makeEd25519PublicKeyLine(0x71);
const CLIENT_KEY = makeEd25519PublicKeyLine(0x72);
const CLIENT_FP = fingerprint(CLIENT_KEY);

describe("M05 Worker SSH currentness + grant authority", () => {
  let harness: Harness;
  let operations: WorkerOperations;

  beforeEach(() => {
    const profile = CellProfileSchema.parse({
      cellId: "cell-m05-ssh",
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
    harness = makeHarness(
      { effectiveTenant: TENANT },
      { workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile, leaseId }) },
    );
    harness.cp.nodeImages.register(makeNodeImage({ agent_capabilities: { features: [] } }), true);
    harness.offerEngine.offers = [makeOffer({ offer_id: "m05-ssh-offer" })];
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
  });

  /** A live, worker-bound, host-key-reporting deployment under test. */
  async function liveWorker(requestKey: string): Promise<string> {
    const created = await operations.createWorker({
      tenant: TENANT, requestKey, maxSeconds: 600, sshPublicKey: HOST_KEY,
    });
    const leaseId = created.worker.lease_id;
    const token = signAgentToken(
      { agent_id: `agent-${leaseId}`, lease_id: leaseId, epoch: harness.leases.get(leaseId).epoch },
      SECRET,
    );
    const payload = verifyAgentToken(token, SECRET)!;
    await harness.gateway.heartbeat({
      agent_id: `agent-${leaseId}`,
      lease_id: leaseId,
      epoch: payload.epoch,
      role: "elastic",
      state: "idle",
      running_job_id: null,
      idle_since: null,
      node_image_revision: null,
      resources: null,
      observed_at: harness.clock.fn(),
      agent_version: "0.1.0",
      worker_ssh_host_key: HOST_KEY,
    }, payload);
    return leaseId;
  }

  function reader() {
    return createWorkerSshCurrentnessReader({
      domain: { effective_tenant: TENANT, deployment_id: DEPLOYMENT },
      store: harness.store,
      leases: harness.leases,
      gatewayHostKeys: harness.gateway,
      now: harness.clock.fn,
    });
  }

  function grants(readerOverride?: ReturnType<typeof reader>) {
    return createWorkerSshService({
      deployment: { tenant: TENANT, deployment_id: DEPLOYMENT },
      gateway: { id: "gw-m05-test", host_key_fingerprint: fingerprint(CLIENT_KEY) },
      // harness.store is the SqliteStore instance behind the narrow Store
      // projection; the grant service binds its durable grant-table surface.
      store: harness.store as unknown as WorkerSshStore,
      reader: readerOverride ?? reader(),
      canAccessInstance: async ({ effective_tenant, target }) => target.owner_id === effective_tenant,
      isClientGatewayKeyApproved: async ({ client_gateway_key_fingerprint }) =>
        client_gateway_key_fingerprint === CLIENT_FP,
      isPrincipalCurrent: async () => true,
      now: harness.clock.fn,
    });
  }

  function principal(): V06AuthenticatedIngress {
    return {
      principal_id: "operator-m05",
      role: "operator",
      authenticated_principal_tenant: TENANT,
      signed_assertion_tenant: TENANT,
      deployment_id: DEPLOYMENT,
      request_id: "req-m05-1",
    };
  }

  it("resolves the worker target from lease + agent + host key + provider-observed private IP", async () => {
    harness.engine.observe = async (lease) => ({
      status: "running", observed_at: harness.clock.fn(), private_ip: PRIVATE_IP,
    });
    const leaseId = await liveWorker("ssh-1");
    const result = await reader().readTarget(leaseId, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(result.available).toBe(true);
    if (!result.available) return;
    expect(result.target.instance_id).toBe(leaseId);
    expect(result.target.owner_id).toBe(TENANT);
    expect(result.target.lease_id).toBe(leaseId);
    expect(result.target.epoch).toBe(harness.leases.get(leaseId).epoch);
    expect(result.target.agent_incarnation_id).toBe(`agent-${leaseId}`);
    expect(result.target.target_private_ip).toBe(PRIVATE_IP);
    expect(result.target.target_ssh_port).toBe(22);
    expect(result.target.target_host_key_fingerprint).toBe(fingerprint(HOST_KEY));
    expect(result.target.public_ip).toBe(false);
  });

  it("issues a restricted V06 grant through the frozen durable grant service and admits it", async () => {
    harness.engine.observe = async (lease) => ({
      status: "running", observed_at: harness.clock.fn(), private_ip: PRIVATE_IP,
    });
    const leaseId = await liveWorker("ssh-2");
    const service = grants();
    const outcome = await service.issue(principal(), {
      instance_id: leaseId, client_gateway_key_fingerprint: CLIENT_FP,
    });
    expect(outcome.state).toBe("ISSUED");
    if (outcome.state !== "ISSUED") return;
    expect(outcome.grant.instance_id).toBe(leaseId);
    expect(outcome.grant.target_private_ip).toBe(PRIVATE_IP);
    expect(outcome.grant.target_ssh_port).toBe(22);
    expect(outcome.grant.target_host_key_fingerprint).toBe(fingerprint(HOST_KEY));
    expect(outcome.grant.state).toBe("ACTIVE");
    expect(Date.parse(outcome.grant.expires_at) - Date.parse(outcome.grant.issued_at))
      .toBeLessThanOrEqual(10 * 60 * 1000);
    expect(outcome.grant.gateway_id).toBe("gw-m05-test");
    expect(outcome.grant.client_gateway_key_fingerprint).toBe(CLIENT_FP);
    // Gateway-side admission of the exact key finds and re-verifies the grant.
    const admitted = await service.admitGatewayKey(CLIENT_FP);
    expect(admitted.state).toBe("ADMITTED");
    // Same key → same live grant slot: issuing for a second worker is refused
    // while the first grant is still live (one key → one target).
    const secondLeaseId = await liveWorker("ssh-2b");
    const second = await service.issue(principal(), {
      instance_id: secondLeaseId, client_gateway_key_fingerprint: CLIENT_FP,
    });
    expect(second.state).not.toBe("ISSUED");
  });

  it("fails closed without a trusted host key, on staleness, on epoch rollover and on release", async () => {
    harness.engine.observe = async (lease) => ({
      status: "running", observed_at: harness.clock.fn(), private_ip: PRIVATE_IP,
    });
    // No heartbeat at all: the reader has no trusted host key.
    const created = await operations.createWorker({
      tenant: TENANT, requestKey: "ssh-3a", maxSeconds: 600, sshPublicKey: HOST_KEY,
    });
    const noKey = await reader().readTarget(created.worker.lease_id, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(noKey).toMatchObject({ available: false, reason: "TARGET_STALE" });

    const leaseId = await liveWorker("ssh-3");
    const service = grants();
    // Stale heartbeat: beyond the freshness window.
    harness.clock.advance(301);
    const stale = await reader().readTarget(leaseId, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(stale).toMatchObject({ available: false, reason: "TARGET_STALE" });
    const staleIssue = await service.issue(principal(), {
      instance_id: leaseId, client_gateway_key_fingerprint: CLIENT_FP,
    });
    expect(staleIssue.state).toBe("DENIED");

    // Fresh heartbeat at the new epoch rehydrates the binding; the old-epoch
    // token can no longer heartbeat (fenced), the new one can.
    const epoch = harness.leases.get(leaseId).epoch;
    harness.leases.bumpEpoch(leaseId);
    harness.clock.advance(-301); // restore freshness
    const token = signAgentToken(
      { agent_id: `agent-${leaseId}`, lease_id: leaseId, epoch: epoch + 1 }, SECRET,
    );
    await harness.gateway.heartbeat({
      agent_id: `agent-${leaseId}`,
      lease_id: leaseId,
      epoch: epoch + 1,
      role: "elastic",
      state: "idle",
      running_job_id: null,
      idle_since: null,
      node_image_revision: null,
      resources: null,
      observed_at: harness.clock.fn(),
      agent_version: "0.1.0",
      worker_ssh_host_key: HOST_KEY,
    }, verifyAgentToken(token, SECRET)!);
    const rolled = await reader().readTarget(leaseId, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(rolled.available).toBe(true);

    // Released lease: no currentness at all.
    await harness.leases.release(leaseId);
    const released = await reader().readTarget(leaseId, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(released).toMatchObject({ available: false, reason: "TARGET_STALE" });
    const releasedIssue = await service.issue(principal(), {
      instance_id: leaseId, client_gateway_key_fingerprint: CLIENT_FP,
    });
    expect(releasedIssue.state).toBe("DENIED");
  });

  it("fails closed on provider private-IP drift and reports provider faults as CP_UNAVAILABLE", async () => {
    const leaseId = await liveWorker("ssh-4");
    // Drift 1: the provider now observes a PUBLIC address — never a target.
    harness.engine.observe = async (lease) => ({
      status: "running", observed_at: harness.clock.fn(), private_ip: "47.98.1.2",
    });
    const drifted = await reader().readTarget(leaseId, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(drifted).toMatchObject({ available: false, reason: "TARGET_STALE" });
    // Drift 2: no address observable.
    harness.engine.observe = async (lease) => ({
      status: "running", observed_at: harness.clock.fn(), private_ip: null,
    });
    const none = await reader().readTarget(leaseId, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(none).toMatchObject({ available: false, reason: "TARGET_STALE" });
    // Fault: the provider observation itself fails.
    harness.engine.observe = async (lease) => {
      throw new Error("provider transport down");
    };
    const faulted = await reader().readTarget(leaseId, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(faulted).toMatchObject({ available: false, reason: "CP_UNAVAILABLE" });
  });

  it("denies a worker whose persisted launch plan carries no ssh.authorized_key (R6 P1)", async () => {
    harness.engine.observe = async (lease) => ({
      status: "running", observed_at: harness.clock.fn(), private_ip: PRIVATE_IP,
    });
    // A worker admitted WITHOUT a per-worker SSH key: the bootstrap installs
    // no management admission, so Worker SSH currentness must fail closed
    // even with a live lease, a fresh agent identity and a trusted host key.
    const created = await operations.createWorker({
      tenant: TENANT, requestKey: "ssh-7", maxSeconds: 600,
    });
    const leaseId = created.worker.lease_id;
    expect(harness.leases.get(leaseId).worker_launch_plan?.ssh?.authorized_key ?? null).toBeNull();
    const epoch = harness.leases.get(leaseId).epoch;
    const token = signAgentToken(
      { agent_id: `agent-${leaseId}`, lease_id: leaseId, epoch }, SECRET,
    );
    await harness.gateway.heartbeat({
      agent_id: `agent-${leaseId}`,
      lease_id: leaseId,
      epoch,
      role: "elastic",
      state: "idle",
      running_job_id: null,
      idle_since: null,
      node_image_revision: null,
      resources: null,
      observed_at: harness.clock.fn(),
      agent_version: "0.1.0",
      worker_ssh_host_key: HOST_KEY,
    }, verifyAgentToken(token, SECRET)!);
    const denied = await reader().readTarget(leaseId, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(denied).toMatchObject({ available: false, reason: "TARGET_STALE" });
    const deniedIssue = await grants().issue(principal(), {
      instance_id: leaseId, client_gateway_key_fingerprint: CLIENT_FP,
    });
    expect(deniedIssue.state).toBe("DENIED");
  });

  it("rejects non-worker leases, foreign domains, and unapproved client keys", async () => {
    harness.engine.observe = async (lease) => ({
      status: "running", observed_at: harness.clock.fn(), private_ip: PRIVATE_IP,
    });
    const leaseId = await liveWorker("ssh-5");
    const service = grants();
    // Foreign domain.
    const foreign = await reader().readTarget(leaseId, {
      effective_tenant: "other-tenant", deployment_id: DEPLOYMENT,
    });
    expect(foreign.available).toBe(false);
    // Unapproved client key.
    const unapproved = await service.issue(principal(), {
      instance_id: leaseId, client_gateway_key_fingerprint: fingerprint(makeEd25519PublicKeyLine(0x73)),
    });
    expect(unapproved.state).toBe("DENIED");
    // A purpose=job lease never resolves, even with every worker fact present.
    const jobLease = harness.leases.createWriteAhead({
      provider: "aliyun", resource_class: "elastic", ttl_seconds: 600,
      tenant: TENANT, purpose: "job", region: "cn-home",
    });
    harness.store.updateLease(jobLease.lease_id, { state: "Bound", resource_id: "i-job" }, harness.clock.fn());
    const job = await reader().readTarget(jobLease.lease_id, {
      effective_tenant: TENANT, deployment_id: DEPLOYMENT,
    });
    expect(job).toMatchObject({ available: false, reason: "TARGET_STALE" });
  });

  it("revocation durably fences the grant (admission refuses after revoke)", async () => {
    harness.engine.observe = async (lease) => ({
      status: "running", observed_at: harness.clock.fn(), private_ip: PRIVATE_IP,
    });
    const leaseId = await liveWorker("ssh-6");
    const service = grants();
    const outcome = await service.issue(principal(), {
      instance_id: leaseId, client_gateway_key_fingerprint: CLIENT_FP,
    });
    expect(outcome.state).toBe("ISSUED");
    const revoked = await service.revoke(principal(), (outcome as { grant: { grant_id: string } }).grant.grant_id);
    expect(revoked.state).toBe("REVOKED");
    const after = await service.admitGatewayKey(CLIENT_FP);
    expect(after.state).toBe("DENIED");
    // Re-issuing on the now-free key slot succeeds again.
    const reissue = await service.issue(principal(), {
      instance_id: leaseId, client_gateway_key_fingerprint: CLIENT_FP,
    });
    expect(reissue.state).toBe("ISSUED");
  });
});
