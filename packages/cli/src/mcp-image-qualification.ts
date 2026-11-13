/**
 * #858 R4 — CP-owned private candidate-image qualification.
 *
 * The candidate exists ONLY in a launch-only in-memory registry used to
 * construct LaunchSpec; it is never registered or activated in the durable
 * NodeImage registry until MCP's journal publishes a verified READY revision.
 * Every paid VM is owned by the canonical CP LeaseManager, Provider lifecycle
 * and Sweeper. This capability is operator-budget-gated, never a caller tool.
 */
import { createHash } from "node:crypto";
import {
  ComputeRequirementSchema,
  EcfError,
  NodeImageRevisionSchema,
  WorkerLaunchPlanSchema,
  offerSatisfies,
  signAgentToken,
} from "@ecf/contracts";
import type { ImageBakingProvider } from "@ecf/contracts";
import {
  NodeImageRegistry,
  buildLaunchSpec,
  defaultClock,
  pinnedHandlerDigests,
} from "@ecf/control-plane";
import type { AgentBootReadiness, AgentRecord, LeaseRecord } from "@ecf/control-plane";
import type { System } from "./compose.ts";
import type {
  ImageBuildQualificationReceipt,
  ImageQualificationCapability,
} from "./mcp-image-build-runner.ts";

const QUALIFICATION_TTL_SECONDS = 480;
// Same real-boot latency rationale as the builder (first authenticated
// heartbeat observed ~4.7 min in R9): 150x3s = 450s still fits the 480s
// candidate TTL and covers cold-spot boot + handler start.
const QUALIFICATION_POLL_COUNT = 150;
const QUALIFICATION_POLL_MS = 3_000;
const PURPOSE = "mcp-image-qualification";

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Guest ACK is not authenticated authority: require a separate CP-authenticated heartbeat. */
export function isQuarantineAckCurrent(
  lease: Pick<LeaseRecord, "lease_id" | "resource_id" | "epoch" | "created_at" | "state">,
  ack: AgentBootReadiness | { error: string } | null,
  nowMs = Date.now(),
  authenticatedAgent?: Pick<AgentRecord, "agent_id" | "lease_id" | "epoch" | "last_seen"> | null,
): ack is AgentBootReadiness {
  if (!ack || "error" in ack || lease.state !== "Active" || lease.resource_id == null ||
      authenticatedAgent == null || authenticatedAgent.agent_id !== `iid-${lease.resource_id}` ||
      authenticatedAgent.lease_id !== lease.lease_id || authenticatedAgent.epoch !== lease.epoch) return false;
  if (ack.lease_id !== lease.lease_id || ack.instance_id !== lease.resource_id ||
      ack.epoch !== lease.epoch || ack.kind !== "zcode-llm-agent" || !ack.ready) return false;
  if (ack.capabilities.nfs_rw !== "yes" || ack.capabilities.proxy_connect !== "ok" ||
      ack.capabilities.zcode_cli !== "yes" || ack.capabilities.gateway_heartbeat !== "yes") return false;
  if (typeof ack.kernel !== "string" || !/^[A-Za-z0-9._+-]{2,128}$/.test(ack.kernel)) return false;
  if (typeof ack.node_version !== "string" || !/^v(2[4-9]|[3-9][0-9])\.[0-9]+\.[0-9]+$/.test(ack.node_version)) return false;
  const started = Date.parse(ack.handler_started_at ?? "");
  const heartbeat = Date.parse(ack.heartbeat_at ?? "");
  const authenticatedHeartbeat = Date.parse(authenticatedAgent.last_seen);
  const leaseCreated = Date.parse(lease.created_at);
  // Guest-written timestamps prove INTERNAL handler consistency only. Guest
  // and CP clocks can be skewed (R9 physical E3: the guest kernel clock ran
  // +8h ahead while `date -u` labeled it Z), so NO guest timestamp is ever
  // compared against CP wall-clock time. Freshness is anchored EXCLUSIVELY on
  // the CP-authenticated agent row below — removing the cross-clock checks
  // adds no forgery surface: identity binding was already checked above and
  // the authenticated row is minted ONLY by a real signed gateway attestation
  // (a forged guest-written ACK, however fresh, is not a CP token/epoch
  // heartbeat; the agent row is mutated only after gateway authentication).
  if (!Number.isFinite(started) || !Number.isFinite(heartbeat) ||
      !Number.isFinite(leaseCreated) || !Number.isFinite(authenticatedHeartbeat)) return false;
  if (heartbeat < started) return false;
  return authenticatedHeartbeat >= leaseCreated &&
    authenticatedHeartbeat <= nowMs + 5_000 &&
    nowMs - authenticatedHeartbeat <= 90_000;
}

export interface QuarantineQualificationOptions {
  system: System;
  tenant: string;
  /** Operator-only maximum charge for ONE 8-minute spot VM, in CNY. */
  maxCny: number;
  /** One exact operator-approved request_key, not a blanket permission to spend. */
  approvedRequestKey: string;
}

export function createQuarantineImageQualification(
  options: QuarantineQualificationOptions,
): ImageQualificationCapability {
  const { system, tenant, maxCny, approvedRequestKey } = options;
  const boot = system.cp.agentBoot;
  if (typeof approvedRequestKey !== "string" || approvedRequestKey.length < 1 || approvedRequestKey.length > 256 ||
      !Number.isFinite(maxCny) || maxCny <= 0 || maxCny > 20 ||
      boot == null || boot.kindForLease(PURPOSE) !== "zcode-llm-agent" ||
      system.effectiveCell?.profile == null) {
    throw new EcfError("validation", "MCP VM qualification requires trusted Cell AgentBoot and a bounded operator CNY budget");
  }

  return {
    admitRequestKey: (requestKey: string) => requestKey === approvedRequestKey,
    async qualify(input): Promise<ImageBuildQualificationReceipt | null> {
      const cell = system.effectiveCell?.profile;
      const operation = system.cp.store.getResourceOperation(input.opId);
      if (cell == null || operation?.tenant !== tenant || operation.kind !== "image_build" ||
          operation.request_key !== approvedRequestKey ||
          cell.provider !== input.provider || cell.topology.region !== input.region) {
        throw new EcfError("validation", "quarantine image qualification has no matching trusted Cell and journal");
      }
      const output = operation.output as Record<string, unknown> | null;
      const sourceLeaseId = output?.source_lease_id;
      if (typeof sourceLeaseId !== "string") {
        throw new EcfError("validation", "candidate image operation lacks source lease identity");
      }
      const source = system.cp.store.getLease(sourceLeaseId);
      const buildInput = operation.input != null && typeof operation.input === "object"
        ? operation.input as Record<string, unknown> : null;
      const qualifiedBuild = buildInput?.build_kind === "qualified_build";
      const sourcePurpose = qualifiedBuild ? "mcp-image-builder" : "worker";
      if (!source || source.tenant !== tenant || source.purpose !== sourcePurpose ||
          (qualifiedBuild && source.state !== "Released") ||
          !source.worker_launch_plan || source.provider !== input.provider ||
          source.region !== input.region) {
        throw new EcfError("validation", "candidate source lease is not CP-owned");
      }
      const sourcePlan = WorkerLaunchPlanSchema.parse(source.worker_launch_plan);
      const preview = system.cp.leases.previewWorkerLaunchPlan();
      if (preview == null || sourcePlan.planRevision !== input.planRevision ||
          source.worker_launch_plan_revision !== input.planRevision ||
          preview.configRevision !== sourcePlan.configRevision ||
          preview.backend !== input.provider || preview.topology.region !== input.region ||
          preview.arch !== sourcePlan.arch || preview.platform !== sourcePlan.platform) {
        throw new EcfError("validation", "candidate source plan does not match trusted current Cell");
      }

      const provider = system.registry.get(input.provider);
      if (provider == null) throw new EcfError("validation", "quarantine provider is not registered");
      const baking = provider as typeof provider & Partial<ImageBakingProvider>;
      if (typeof baking.imageDetails !== "function" ||
          typeof baking.imageStatus !== "function") {
        throw new EcfError("validation", "candidate provider lacks authoritative image readback");
      }
      const details = await baking.imageDetails({ region: input.region, imageId: input.imageId });
      if (details == null || details.image_id !== input.imageId ||
          details.platform !== sourcePlan.platform || details.arch !== sourcePlan.arch ||
          details.system_disk_gib == null || details.system_disk_gib < sourcePlan.systemDiskGib) {
        throw new EcfError("validation", "candidate image metadata mismatches trusted source");
      }
      const candidateId = "mcp-quarantine-" +
        createHash("sha256").update(input.opId + ":" + input.imageId).digest("hex").slice(0, 24);
      const candidate = NodeImageRevisionSchema.parse({
        revision_id: candidateId,
        created_at: new Date().toISOString(),
        build_source: "mcp:quarantine:" + input.opId,
        platform: details.platform,
        arch: details.arch,
        system_disk_gib: details.system_disk_gib,
        images: [{ provider: input.provider, region: input.region, image_id: input.imageId }],
      });
      const effectiveBudgetCny = qualifiedBuild ? maxCny / 2 : maxCny;
      const req = ComputeRequirementSchema.parse({
        cpu: preview.resources.cpuCount,
        memory_gib: preview.resources.memoryGib,
        disk_gib: Math.max(preview.systemDiskGib, details.system_disk_gib),
        arch: preview.arch,
        isolation: "vm",
        interruptible: true,
        max_seconds: QUALIFICATION_TTL_SECONDS,
        provider: input.provider,
        regions: [input.region],
        billing: ["spot"],
      });
      const key = "mcp-quarantine:" + input.opId;
      // Includes all states: a released or indeterminate old qualification
      // cannot be retried as a second paid VM by process restart.
      const prior = system.cp.store.listLeases({ tenant, purpose: PURPOSE })
        .find((lease) => lease.idempotency_key === key);
      let lease = prior;
      if (!lease) {
        const offers = (await system.offerEngine.collectOffers(req))
          .filter((o) => o.resource_class === "elastic" && o.billing === "spot" &&
            o.provider === input.provider && o.region === input.region &&
            (preview.topology.zone == null || o.zone === preview.topology.zone) &&
            offerSatisfies(o, req) &&
            o.currency === "CNY")
          .sort((a, b) => a.price_per_hour - b.price_per_hour);
        const eligible = offers.filter((o) => o.price_per_hour *
          Math.max(o.min_billable_seconds, 1800) / 3600 <= effectiveBudgetCny);
        let offer = undefined as (typeof eligible)[number] | undefined;
        for (const item of eligible) {
          if (await system.offerEngine.checkStock(item)) {
            offer = item;
            break;
          }
        }
        if (!offer) return null;
        // Re-read after async stock checks; one JS process and one CP Store
        // are the durable single-active write owner. No second scheduler.
        lease = system.cp.store.listLeases({ tenant, purpose: PURPOSE })
          .find((row) => row.idempotency_key === key);
        if (!lease) {
          lease = system.cp.leases.createWriteAhead({
            provider: input.provider,
            tenant,
            purpose: PURPOSE,
            idempotency_key: key,
            node_image: { revision_id: candidateId, provider_image_id: input.imageId },
            resource_class: "elastic",
            isolation: "vm",
            billing: "spot",
            interruptible: true,
            enforcement: "both",
            ttl_seconds: QUALIFICATION_TTL_SECONDS,
            region: input.region,
            offer,
          });
        }
      }
      if (lease.node_image?.revision_id !== candidateId ||
          lease.node_image?.provider_image_id !== input.imageId ||
          lease.tenant !== tenant || lease.provider !== input.provider ||
          lease.purpose !== PURPOSE || !lease.offer ||
          lease.state === "Released" || lease.state === "Releasing" ||
          lease.state === "Failed") {
        return null;
      }
      const plan = WorkerLaunchPlanSchema.parse(lease.worker_launch_plan);
      if (plan.leaseId !== lease.lease_id ||
          plan.planRevision !== lease.worker_launch_plan_revision ||
          plan.configRevision !== sourcePlan.configRevision ||
          plan.backend !== input.provider || plan.topology.region !== input.region) {
        throw new EcfError("validation", "quarantine lease launch plan is stale");
      }
      // Launch-only projection; no registration, persistence or active image
      // mutation. Same pinned-launch helper as ordinary WorkerOperations.
      const localLaunchRegistry = new NodeImageRegistry([candidate], candidateId);
      const launch = buildLaunchSpec({
        config: system.cp.config,
        nodeImages: localLaunchRegistry,
        clock: defaultClock,
        agentTokenSigner: (leaseId, epoch) =>
          signAgentToken({ agent_id: leaseId, lease_id: leaseId, epoch }, system.cp.config.agentSecret),
      }, {
        leaseId: lease.lease_id,
        epoch: lease.epoch,
        offer: lease.offer,
        req,
        egressClass: plan.topology.egressClass,
        tenant,
        purpose: PURPOSE,
        workerLaunchPlan: plan,
      });
      if (launch.network.public_ip || launch.node_image == null ||
          launch.node_image.provider_image_id !== input.imageId ||
          launch.node_image.revision_id !== candidateId) {
        throw new EcfError("validation", "quarantine launch must be private and candidate-image pinned");
      }

      let proof: ImageBuildQualificationReceipt | null = null;
      let clean = false;
      try {
        if (lease.state === "Requested") {
          await system.cp.leases.acquire(lease.lease_id, launch);
        } else if (lease.state === "Acquiring") {
          await system.cp.leases.resumeAcquire(lease.lease_id, launch);
        }
        for (let i = 0; i < QUALIFICATION_POLL_COUNT; i += 1) {
          const live = system.cp.leases.get(lease.lease_id);
          if (live.state === "Failed" || live.state === "Lost" ||
              live.state === "Interrupted") break;
          if (live.resource_id != null && live.state === "Active") {
            const observed = await provider.observe(live);
            if (observed.public_ip != null) break;
            const ack = boot.readiness(live.resource_id);
            // The NFS ACK is writable by the guest. An isolated worker may
            // forge it, so NEVER treat gateway_heartbeat=yes as proof without
            // reading the CP's own authenticated agent-row freshness.
            const authenticatedAgent = system.cp.store.getAgent(`iid-${live.resource_id}`);
            if (observed.status === "running" &&
                isQuarantineAckCurrent(live, ack, Date.now(), authenticatedAgent)) {
              proof = {
                opId: input.opId,
                planRevision: input.planRevision,
                provider: input.provider,
                region: input.region,
                providerImageId: input.imageId,
                freshBoot: {
                  bootedAt: ack.handler_started_at as string,
                  kernel: ack.kernel as string,
                  containerRuntime: "vm-native",
                  agentVersion: "ecf-handler-sha256:" + pinnedHandlerDigests()["zcode-llm-agent"],
                  readiness: "agent_ready",
                },
              };
              break;
            }
          }
          await pause(QUALIFICATION_POLL_MS);
        }
      } finally {
        try {
          const beforeRelease = system.cp.leases.get(lease.lease_id);
          const result = await system.cp.leases.release(lease.lease_id);
          if ((result.status === "released" || result.status === "not_found") &&
              system.cp.leases.get(lease.lease_id).state === "Released" &&
              beforeRelease.resource_id != null) {
            for (let i = 0; i < 6; i += 1) {
              const final = await provider.observe(beforeRelease);
              if (final.status === "not_found") {
                clean = true;
                break;
              }
              await pause(3_000);
            }
          }
        } catch {
          // Lease/Sweeper owns unconfirmed cleanup; never claim READY.
          clean = false;
        }
      }
      return clean ? proof : null;
    },
  };
}

/** Explicit operator budget, not MCP caller input or a persisted cloud config. */
export function parseMcpQualificationBudget(env: Record<string, string | undefined>): number | null {
  const value = env.ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY;
  if (value == null || value === "") return null;
  if (!/^(?:[0-9]+)(?:\.[0-9]{1,2})?$/.test(value)) {
    throw new EcfError("validation", "ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY must be bounded CNY decimal");
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 20) {
    throw new EcfError("validation", "MCP VM qualification per-VM budget must be >0 and <=20 CNY");
  }
  return amount;
}
