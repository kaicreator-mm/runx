/**
 * buildLaunchSpec — the single place where a ranked ComputeOffer becomes a
 * provider LaunchSpec. Shared by the job scheduler (§8.3 stages 5/6) and the
 * Woodpecker agent-lease burst path (§14, §21 M7) so both produce identical
 * private-worker wiring: no public IP (§10.1/AC3), pinned NodeImageRevision
 * (AC5), managed labels (§17.2), deadman TTL (§17.4) and the bootstrap-v1
 * user_data envelope carrying the lease-bound agent token (§16).
 */
import { LaunchSpecSchema, NODE_IMAGE_SYSTEM_DISK_TARGET_GIB, managedLabels, sshPortFor } from "@ecf/contracts";
import type { CellProfile, ComputeOffer, ComputeRequirement, EgressClass, LaunchSpec, WorkerLaunchPlan } from "@ecf/contracts";
import { addSeconds } from "./config.ts";
import type { Clock, ControlPlaneConfig, NodeImageRegistry } from "./config.ts";
import { selectCellLaunchNetwork, selectCellLaunchNetworkFromWorkerPlan } from "./cell-network.ts";

export interface LaunchBuildDeps {
  config: ControlPlaneConfig;
  nodeImages: NodeImageRegistry;
  clock: Clock;
  /** Signs the bootstrap agent token embedded in user_data (§16). */
  agentTokenSigner?: (leaseId: string, epoch: number) => string;
}

export interface LaunchBuildInput {
  leaseId: string;
  epoch: number;
  offer: ComputeOffer;
  req: ComputeRequirement;
  egressClass: EgressClass;
  tenant: string;
  /** Label/launch purpose: "job" (scheduler) or "woodpecker" (agent leases, §14). */
  purpose: string;
  /** Break-glass SSH key name from the job spec (§10.1); empty = platform default. */
  sshKey?: string;
  /** Extra sections merged into the bootstrap-v1 user_data JSON envelope. */
  userDataExtra?: Record<string, unknown>;
  /** C02 legacy direct profile path; new lease acquires use the persisted plan below. */
  cellProfile?: CellProfile;
  /** Exact lease-bound immutable snapshot loaded from the durable Lease row. */
  workerLaunchPlan?: WorkerLaunchPlan | null;
}

/** §17.4 deadman TTL: job/lease runtime + padding, ≥30min (Aliyun auto-release lead). */
export function launchTtlMinutes(req: Pick<ComputeRequirement, "max_seconds">, config: ControlPlaneConfig): number {
  return Math.max(30, Math.ceil(req.max_seconds / 60 + config.ttlPadMinutes));
}

export function buildLaunchSpec(deps: LaunchBuildDeps, input: LaunchBuildInput): LaunchSpec {
  const { config, nodeImages } = deps;
  const ttlMinutes = launchTtlMinutes(input.req, config);
  const nodeImage = nodeImages.refFor(input.offer.provider, input.offer.region) ?? null;
  const revision = nodeImages.revision(nodeImage?.revision_id);
  const expiresAt = addSeconds(deps.clock(), ttlMinutes * 60);
  if (input.cellProfile !== undefined && input.workerLaunchPlan != null) {
    throw new Error("launch cannot combine a mutable CellProfile with a persisted WorkerLaunchPlan");
  }
  const cellNetwork = input.workerLaunchPlan != null
    ? selectCellLaunchNetworkFromWorkerPlan({
        plan: input.workerLaunchPlan,
        leaseId: input.leaseId,
        provider: input.offer.provider,
        region: input.offer.region,
        zone: input.offer.zone === "" ? null : input.offer.zone,
        requestedEgressClass: input.egressClass,
        legacyNetwork: config.network,
      })
    : input.cellProfile === undefined ? null : selectCellLaunchNetwork({
        cell: input.cellProfile,
        provider: input.offer.provider,
        region: input.offer.region,
        zone: input.offer.zone === "" ? null : input.offer.zone,
        requestedEgressClass: input.egressClass,
        legacyNetwork: config.network,
      });
  // Never accept a caller-provided proxy/listener contract when a strict
  // Cell owns this configuration. Only a validated persisted WorkerLaunchPlan
  // (or the legacy direct-profile path) may supply it; keep old non-Cell bytes unchanged.
  if (cellNetwork?.proxyPlan &&
      (Object.hasOwn(input.userDataExtra ?? {}, "cell_proxy") ||
       Object.hasOwn(input.userDataExtra ?? {}, "worker_env"))) {
    throw new Error("untrusted bootstrap extras cannot override the canonical Cell proxy plan");
  }
  // M05 Worker SSH: the per-worker management key travels only inside the
  // immutable persisted launch snapshot; untrusted bootstrap extras can never
  // inject or override it (checked below against userDataExtra).
  const planSshKey = input.workerLaunchPlan?.ssh?.authorized_key ?? null;
  if (planSshKey != null &&
      (Object.hasOwn(input.userDataExtra ?? {}, "ssh") ||
       Object.hasOwn(input.userDataExtra ?? {}, "worker_ssh"))) {
    throw new Error("untrusted bootstrap extras cannot override the persisted worker SSH admission");
  }
  // M05: purpose=worker is reached ONLY through the private target sshd port
  // 22 (no public IP, no break-glass high port). Every other purpose keeps
  // the deterministic §10.1 high-port break-glass behavior byte-identical.
  const sshPort = input.purpose === "worker" ? 22 : sshPortFor(input.leaseId);
  return LaunchSpecSchema.parse({
    region: input.offer.region,
    zone: input.offer.zone === "" ? null : input.offer.zone,
    instance_type: input.offer.instance_type,
    billing: input.offer.billing,
    arch: input.req.arch,
    isolation: "vm",
    node_image: nodeImage,
    system_disk_gib: Math.max(revision?.system_disk_gib ?? NODE_IMAGE_SYSTEM_DISK_TARGET_GIB, Math.ceil(input.req.disk_gib)),
    network: cellNetwork?.network ?? {
      // §10.1/AC3: workers are private by default (egress via NAT gateway);
      // network.publicIp opts a deployment into outbound-only public IPs —
      // the SG stays zero-inbound either way.
      public_ip: config.network.publicIp,
      vpc_id: config.network.vpcId ?? null,
      subnet_id: (input.offer.zone !== "" ? config.network.subnetByZone[input.offer.zone] : undefined) ?? null,
      security_group_id: config.network.securityGroupByRegion[input.offer.region] ?? null,
      egress_class: input.egressClass,
      egress_gateway: config.network.egressGateway ?? null,
    },
    ttl_minutes: ttlMinutes,
    // §17.2: every managed resource self-describes (deployment/lease/expiry).
    labels: {
      ...managedLabels({
        deployment: config.deployment,
        leaseId: input.leaseId,
        tenant: input.tenant,
        purpose: input.purpose,
        expiresAt,
      }),
      ...(cellNetwork ? {
        "ecf:cell": cellNetwork.cellId,
        "ecf:cell_revision": cellNetwork.configRevision,
      } : {}),
    },
    key_pair_name: null,
    ssh_key: input.sshKey || null,
    user_data: JSON.stringify({
      ecf: "bootstrap-v1",
      lease_id: input.leaseId,
      epoch: input.epoch,
      agent_token: deps.agentTokenSigner ? deps.agentTokenSigner(input.leaseId, input.epoch) : null,
      // Break-glass SSH (§10.1): deterministic high port for non-worker
      // purposes; purpose=worker stays on the private target port 22. A
      // persisted per-worker authorized key (M05) rides the same envelope and
      // is installed by the strict bootstrap-v1 image runners — it is the
      // ONLY login key admitted on the worker management account.
      ssh: {
        port: sshPort,
        ...(planSshKey != null ? { authorized_key: planSshKey } : {}),
      },
      ...input.userDataExtra,
      ...(cellNetwork?.proxyPlan ? {
        // Versioned, immutable requested config for the private listener
        // supervisor; bootstrap must explicitly verify/consume this before
        // declaring Cell proxy readiness. This does not itself start a proxy.
        cell_proxy: {
          config_revision: cellNetwork.configRevision,
          listeners: cellNetwork.proxyPlan.listeners,
          security_group_plan: cellNetwork.proxyPlan.sgPlan,
        },
        worker_env: cellNetwork.proxyPlan.workerEnv,
      } : {}),
    }),
    purpose: input.purpose,
  });
}
