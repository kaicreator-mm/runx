import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CellProfileSchema,
  buildWorkerLaunchPlan,
  signAgentToken,
} from "@ecf/contracts";
import { WORKER_SSH_BRIDGE_PATHS, WorkerOperations } from "@ecf/control-plane";
import type { ControlPlane } from "@ecf/control-plane";
import { makeHarness, makeNodeImage, makeOffer } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

const TENANT = "tenant-worker-bridge";
const DEPLOYMENT = "test-deploy";
const IMAGE_REF = `registry.internal/ecf/node-agent@sha256:${"a".repeat(64)}`;
const TOKEN = "b".repeat(48);

function key(seed: number): string {
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, seed),
  ]);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}
function fingerprint(line: string): string {
  const blob = Buffer.from(line.slice("ssh-ed25519 ".length), "base64");
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}
const HOST_KEY = key(0x71);
const CLIENT_KEY = key(0x72);
const GATEWAY_KEY = key(0x73);
const dirs: string[] = [];
const open: Harness[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()!.cp.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function config() {
  return {
    gateway: {
      id: "gateway-worker-bridge",
      host_key_fingerprint: fingerprint(GATEWAY_KEY),
      host_public_key: GATEWAY_KEY,
    },
    clientGatewayPublicKey: CLIENT_KEY,
    listen: { host: "127.0.0.1", port: 0, token: TOKEN },
  };
}

function rig(dbPath = ":memory:") {
  const profile = CellProfileSchema.parse({
    cellId: "cell-worker-bridge",
    provider: "aliyun",
    topology: {
      region: "cn-home", zone: "cn-home-a", vpcId: "vpc-worker-bridge",
      vSwitchId: "vsw-worker-bridge", securityGroupId: "sg-worker-bridge",
      egressClass: "registries", publicIp: false,
    },
    workers: {
      imageRef: IMAGE_REF,
      resources: { cpuCount: 2, memoryGib: 4 },
      requiredCapabilities: [],
    },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787", agentImageRef: IMAGE_REF,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
    proxies: [],
  });
  const harness = makeHarness(
    { effectiveTenant: TENANT, dbPath },
    {
      v06DeploymentDomain: { tenant: TENANT, deployment_id: DEPLOYMENT },
      workerSshGateway: config(),
      workerLaunchPlanFactory: leaseId => buildWorkerLaunchPlan({ profile, leaseId }),
    },
  );
  open.push(harness);
  harness.cp.nodeImages.register(makeNodeImage({ agent_capabilities: { features: [] } }), true);
  harness.offerEngine.offers = [makeOffer({ offer_id: `offer-${open.length}` })];
  harness.engine.observe = async lease => ({
    status: "running", observed_at: harness.clock.fn(), private_ip: "10.30.0.15",
  });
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

async function heartbeat(harness: Harness, leaseId: string, hostKey: string | undefined = HOST_KEY) {
  const epoch = harness.leases.get(leaseId).epoch;
  const token = signAgentToken({
    agent_id: `agent-${leaseId}`, lease_id: leaseId, epoch,
  }, "test-agent-secret");
  const response = await harness.api.inject({
    method: "POST",
    url: "/v1/agent/heartbeat",
    headers: { authorization: `Bearer ${token}` },
    payload: {
      agent_id: `agent-${leaseId}`, lease_id: leaseId, epoch,
      role: "elastic", state: "idle", running_job_id: null, idle_since: null,
      node_image_revision: null, resources: null,
      observed_at: harness.clock.fn(), agent_version: "0.1.0",
      ...(hostKey == null ? {} : { worker_ssh_host_key: hostKey }),
    },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().epoch_ok).toBe(true);
}

async function liveWorker(
  rigValue: ReturnType<typeof rig>,
  requestKey: string,
  loginKey: string | null = HOST_KEY,
): Promise<string> {
  const created = await rigValue.operations.createWorker({
    tenant: TENANT, requestKey, maxSeconds: 600, ...(loginKey == null ? {} : { sshPublicKey: loginKey }),
  });
  const leaseId = created.worker.lease_id;
  await heartbeat(rigValue.harness, leaseId);
  return leaseId;
}

async function call(
  cp: ControlPlane,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  token = TOKEN,
): Promise<{ status: number; body: any }> {
  if (cp.workerSsh!.address() == null) await cp.workerSsh!.listen();
  const address = cp.workerSsh!.address()!;
  const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body == null ? {} : { "content-type": "application/json" }),
    },
    ...(body == null ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

describe("heartbeat-serving CP Worker SSH bridge", () => {
  it("refuses mismatched Worker and Environment Gateway identities at composition", () => {
    expect(() => makeHarness(
      { effectiveTenant: TENANT },
      {
        v06DeploymentDomain: { tenant: TENANT, deployment_id: DEPLOYMENT },
        workerSshGateway: config(),
        v06SshGateway: {
          gateway: { id: "gateway-other", host_key_fingerprint: fingerprint(GATEWAY_KEY) },
          resolver: { resolveTarget: async () => null },
          canAccessInstance: async () => true,
          isClientGatewayKeyApproved: async () => true,
          isPrincipalCurrent: async () => true,
        },
      },
    )).toThrow(/same Gateway identity/);
  });

  it("serves authenticated identity and a durable grant from the real HTTP heartbeat path", async () => {
    const value = rig();
    const { harness } = value;
    const leaseId = await liveWorker(value, "bridge-positive");

    const identity = await call(harness.cp, "GET", WORKER_SSH_BRIDGE_PATHS.identity);
    expect(identity.status).toBe(200);
    expect(identity.body).toMatchObject({
      state: "IDENTITY", effective_tenant: TENANT, deployment_id: DEPLOYMENT,
      gateway_id: "gateway-worker-bridge",
      gateway_key_fingerprint: fingerprint(GATEWAY_KEY),
      client_gateway_key_fingerprint: fingerprint(CLIENT_KEY),
    });
    const issued = await call(harness.cp, "POST", WORKER_SSH_BRIDGE_PATHS.issue, { lease_id: leaseId });
    expect(issued.status).toBe(200);
    expect(issued.body.state).toBe("ISSUED");
    expect(issued.body.grant).toMatchObject({
      lease_id: leaseId, instance_id: leaseId, epoch: 1,
      target_private_ip: "10.30.0.15", target_ssh_port: 22,
      gateway_id: "gateway-worker-bridge",
      client_gateway_key_fingerprint: fingerprint(CLIENT_KEY),
    });
    expect(issued.body.worker_host_key.host_key_public).toBe(HOST_KEY);
    expect(JSON.stringify(issued.body)).not.toMatch(/private[_ ]key/i);
    expect(harness.cp.workerSsh!.grants.readGrant(issued.body.grant.grant_id)).toMatchObject({
      state: "ACTIVE", lease_id: leaseId,
    });
    // The exact service instance consumed by the Gateway UDS admits this grant.
    const admitted = await harness.cp.workerSsh!.grants.admitGatewayKey(fingerprint(CLIENT_KEY));
    expect(admitted.state).toBe("ADMITTED");
  });

  it("rejects wrong authentication and caller-supplied authority fields without issuing a grant", async () => {
    const value = rig();
    const { harness } = value;
    const leaseId = await liveWorker(value, "bridge-negative-auth");
    const wrong = await call(
      harness.cp, "GET", WORKER_SSH_BRIDGE_PATHS.identity, undefined, "x".repeat(48),
    );
    expect(wrong.status).toBe(401);
    const forged = await call(harness.cp, "POST", WORKER_SSH_BRIDGE_PATHS.issue, {
      lease_id: leaseId,
      target_private_ip: "47.79.240.83",
      gateway_id: "attacker-gateway",
      epoch: 999,
    });
    expect(forged.status).toBe(400);
    expect(forged.body.state).toBe("DENIED");
    const missing = await call(harness.cp, "POST", WORKER_SSH_BRIDGE_PATHS.issue, {
      lease_id: leaseId,
    }, "");
    expect(missing.status).toBe(401);
    const admitted = await harness.cp.workerSsh!.grants.admitGatewayKey(fingerprint(CLIENT_KEY));
    expect(admitted.state).toBe("DENIED");
  });

  it("fails closed for no login key, stale epoch and released Worker leases", async () => {
    const value = rig();
    const { harness } = value;
    const noLoginKey = await liveWorker(value, "bridge-no-login-key", null);
    expect((await call(harness.cp, "POST", WORKER_SSH_BRIDGE_PATHS.issue, {
      lease_id: noLoginKey,
    })).body.state).toBe("DENIED");

    const stale = await liveWorker(value, "bridge-stale-epoch");
    harness.leases.bumpEpoch(stale);
    expect((await call(harness.cp, "POST", WORKER_SSH_BRIDGE_PATHS.issue, {
      lease_id: stale,
    })).body.state).toBe("DENIED");

    const released = await liveWorker(value, "bridge-released");
    await harness.leases.release(released);
    expect((await call(harness.cp, "POST", WORKER_SSH_BRIDGE_PATHS.issue, {
      lease_id: released,
    })).body.state).toBe("DENIED");
  });

  it("stays denied after CP restart until a fresh authenticated heartbeat rehydrates the Host Key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-worker-bridge-restart-"));
    dirs.push(dir);
    const dbPath = join(dir, "cp.sqlite");
    const first = rig(dbPath);
    const leaseId = await liveWorker(first, "bridge-restart");
    await first.harness.cp.close();
    open.splice(open.indexOf(first.harness), 1);

    const second = rig(dbPath);
    const denied = await call(second.harness.cp, "POST", WORKER_SSH_BRIDGE_PATHS.issue, {
      lease_id: leaseId,
    });
    expect(denied.body.state).toBe("DENIED");
    expect(second.harness.gateway.currentWorkerHostKey(leaseId)).toBeNull();

    await heartbeat(second.harness, leaseId);
    const issued = await call(second.harness.cp, "POST", WORKER_SSH_BRIDGE_PATHS.issue, {
      lease_id: leaseId,
    });
    expect(issued.body.state).toBe("ISSUED");
    expect(issued.body.grant.lease_id).toBe(leaseId);
  });
});
