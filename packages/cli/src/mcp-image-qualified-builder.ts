/**
 * #858 R6 — trusted temporary builder for MCP qualified_build.
 *
 * NO second Store, scheduler or provider lifecycle. The image operation
 * remains the durable authority. The builder VM is a canonical CP Lease,
 * started from an immutable current Cell image, and prepared over the
 * already-authenticated private AgentTask dispatch channel.
 *
 * This is deliberately a fixed-recipe image build: no caller-controlled
 * shell script, cloud account, provider, VPC, SSH private key or machine
 * selection crosses the MCP tool boundary.
 */
import { createHash } from "node:crypto";
import {
  ComputeRequirementSchema, EcfError, WorkerLaunchPlanSchema,
  offerSatisfies, signAgentToken,
} from "@ecf/contracts";
import type { ImageBakingProvider, Provider } from "@ecf/contracts";
import { NodeImageRegistry, buildLaunchSpec, defaultClock } from "@ecf/control-plane";
import type { LeaseRecord } from "@ecf/control-plane";
import { isQuarantineAckCurrent } from "./mcp-image-qualification.ts";
import type { System } from "./compose.ts";

const PURPOSE = "mcp-image-builder";
const BUILDER_TTL_SECONDS = 1800;
// Real spot acquire + cold boot + handler start produced the first
// CP-authenticated heartbeat at ~4.7 min in the R9 physical E3 — the former
// 90x3s budget expired seconds before it. 200x3s (10 min) stays well inside
// the 30-minute builder TTL while covering cold-spot latency.
const MAX_BOOT_POLLS = 200;
const BOOT_POLL_INTERVAL_MS = 3_000;
const MAX_CLEANUP_POLLS = 8;
const CLEANUP_POLL_INTERVAL_MS = 3_000;
const READY_MARKER = "RUNX_MCP_IMAGE_BUILDER_PREPARED";

/**
 * Guest-owned shell is never an arbitrary MCP supplied script. It scrubs
 * per-instance host keys, shell and run-state before capture, then syncs.
 * The agent task result is bound to the authenticated lease by the existing
 * CP AgentTaskDispatchBoard. The fresh image is subsequently re-booted in
 * an entirely separate quarantine VM and independently qualified.
 */
export const FIXED_IMAGE_PREPARATION_SCRIPT = [
  "set -eu",
  "umask 077",
  "rm -f /root/.bash_history /root/.ash_history /root/.ssh/authorized_keys",
  "rm -f /root/.ssh/known_hosts",
  "rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub",
  "rm -f /var/log/ecf-agent-handler.log",
  "rm -f /run/ecf-agent-token",
  "rm -rf /root/run/*",
  "sync",
  "printf 'RUNX_MCP_IMAGE_BUILDER_PREPARED\\n'",
].join("\n");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeImageName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);
}

export interface QualifiedBuilderSource {
  readonly leaseId: string;
  readonly instanceId: string;
  readonly planRevision: string;
  readonly expectedSystemDiskGib: number;
}

export interface QualifiedBuildHost {
  prepare(input: {
    opId: string;
    requestKey: string;
    provider: string;
    region: string;
    imageName: string;
    baseRevisionId: string | null;
  }): Promise<QualifiedBuilderSource>;
  /** Verify provider deletion (not just a successful API call). */
  releaseAndConfirm(leaseId: string): Promise<boolean>;
}

export interface QualifiedBuilderOptions {
  system: System;
  tenant: string;
  /** Half of the operator's approved total two-VM CNY budget. */
  builderBudgetCny: number;
  approvedRequestKey: string;
  /** Test-only deterministic delay; defaults to real timer. */
  pause?: (ms: number) => Promise<void>;
  maxBootPolls?: number;
}

export function createQualifiedMcpImageBuilder(options: QualifiedBuilderOptions): QualifiedBuildHost {
  const { system, tenant, builderBudgetCny, approvedRequestKey } = options;
  const pause = options.pause ?? sleep;
  const maxBootPolls = options.maxBootPolls ?? MAX_BOOT_POLLS;
  const boot = system.cp.agentBoot;
  const board = system.cp.agentTaskDispatch;
  if (!Number.isFinite(builderBudgetCny) || builderBudgetCny <= 0 || builderBudgetCny > 20 ||
      !approvedRequestKey || approvedRequestKey.length > 256 || !boot || !board ||
      boot.kindForLease(PURPOSE) !== "zcode-llm-agent" ||
      !Number.isInteger(maxBootPolls) || maxBootPolls < 1 || maxBootPolls > MAX_BOOT_POLLS) {
    throw new EcfError("validation", "qualified MCP build requires a trusted CP identity/dispatch host and explicit bounded operator budget");
  }

  const releaseAndConfirm = async (leaseId: string): Promise<boolean> => {
    const lease = system.cp.store.getLease(leaseId);
    if (!lease || lease.tenant !== tenant || lease.purpose !== PURPOSE || !lease.resource_id) return false;
    const provider = system.registry.get(lease.provider);
    if (!provider) return false;
    try {
      const release = await system.cp.leases.release(leaseId);
      if (release.status !== "released" && release.status !== "not_found") return false;
      if (system.cp.leases.get(leaseId).state !== "Released") return false;
      for (let attempt = 0; attempt < MAX_CLEANUP_POLLS; attempt += 1) {
        const observed = await provider.observe(lease);
        if (observed.status === "not_found") return true;
        if (attempt + 1 < MAX_CLEANUP_POLLS) await pause(CLEANUP_POLL_INTERVAL_MS);
      }
      return false;
    } catch {
      // Lease and Sweeper own uncertain cleanup; never certify READY.
      return false;
    }
  };

  return {
    releaseAndConfirm,
    async prepare(input): Promise<QualifiedBuilderSource> {
      const operation = system.cp.store.getResourceOperation(input.opId);
      const cell = system.effectiveCell?.profile;
      if (!cell || !operation || operation.tenant !== tenant ||
          operation.kind !== "image_build" || operation.status !== "RUNNING" ||
          operation.request_key !== approvedRequestKey || input.requestKey !== approvedRequestKey ||
          !operation.input || typeof operation.input !== "object" ||
          (operation.input as Record<string, unknown>).build_kind !== "qualified_build" ||
          input.provider !== cell.provider || input.region !== cell.topology.region ||
          !safeImageName(input.imageName)) {
        throw new EcfError("validation", "qualified image build is not bound to one approved CP journal/Cell identity");
      }
      const claim = operation.input as Record<string, unknown>;
      if (claim.instance_id != null || claim.script != null ||
          claim.image_name !== input.imageName ||
          (claim.base_revision_id ?? null) !== input.baseRevisionId) {
        throw new EcfError("validation", "qualified build forbids caller-supplied instance or customization recipe");
      }
      const trustedPlan = system.cp.leases.previewWorkerLaunchPlan();
      const baseRef = system.cp.nodeImages.refFor(input.provider, input.region);
      const baseRevision = system.cp.nodeImages.revision(baseRef?.revision_id);
      if (!trustedPlan || !baseRef || !baseRef.provider_image_id || !baseRevision ||
          (input.baseRevisionId != null && baseRef.revision_id !== input.baseRevisionId) ||
          trustedPlan.backend !== input.provider || trustedPlan.topology.region !== input.region) {
        throw new EcfError("validation", "qualified build requires a trusted current Cell and pinned base image");
      }
      const provider = system.registry.get(input.provider);
      if (!provider) throw new EcfError("validation", "qualified build cloud provider unavailable");
      const baker = provider as Provider & Partial<ImageBakingProvider>;
      if (typeof baker.imageDetails !== "function") {
        throw new EcfError("validation", "qualified builder requires authoritative base image metadata");
      }
      const facts = await baker.imageDetails({ region: input.region, imageId: baseRef.provider_image_id });
      if (!facts || facts.image_id !== baseRef.provider_image_id ||
          facts.platform !== trustedPlan.platform || facts.arch !== trustedPlan.arch ||
          facts.system_disk_gib == null || facts.system_disk_gib < trustedPlan.systemDiskGib) {
        throw new EcfError("validation", "qualified builder base image OS/arch/disk cannot be proven");
      }

      const requirement = ComputeRequirementSchema.parse({
        cpu: trustedPlan.resources.cpuCount,
        memory_gib: trustedPlan.resources.memoryGib,
        disk_gib: Math.max(trustedPlan.systemDiskGib, facts.system_disk_gib),
        arch: trustedPlan.arch,
        isolation: "vm",
        interruptible: true,
        max_seconds: BUILDER_TTL_SECONDS,
        regions: [input.region],
        provider: input.provider,
        billing: ["spot"],
      });
      const key = "mcp-qualified-builder:" + input.opId;
      let lease = system.cp.store.listLeases({ tenant, purpose: PURPOSE })
        .find((entry) => entry.idempotency_key === key);
      if (!lease) {
        const offers = (await system.offerEngine.collectOffers(requirement))
          .filter((offer) => offer.resource_class === "elastic" && offer.billing === "spot" &&
            offer.provider === input.provider && offer.region === input.region &&
            (trustedPlan.topology.zone == null || offer.zone === trustedPlan.topology.zone) &&
            offer.currency === "CNY" && offerSatisfies(offer, requirement) &&
            offer.price_per_hour * Math.max(3600, offer.min_billable_seconds) / 3600 <= builderBudgetCny)
          .sort((a, b) => a.price_per_hour - b.price_per_hour);
        let chosen: typeof offers[number] | null = null;
        for (const offer of offers) {
          if (await system.offerEngine.checkStock(offer)) {
            chosen = offer;
            break;
          }
        }
        if (!chosen) throw new EcfError("no_capacity", "approved image builder CNY budget has no verified spot offer");
        // Re-read after await: the canonical single-active CP Store owns the
        // reservation. One immutable offer/token is persisted before acquire.
        lease = system.cp.store.listLeases({ tenant, purpose: PURPOSE })
          .find((entry) => entry.idempotency_key === key);
        if (!lease) {
          lease = system.cp.leases.createWriteAhead({
            provider: input.provider,
            tenant,
            purpose: PURPOSE,
            idempotency_key: key,
            node_image: baseRef,
            resource_class: "elastic",
            isolation: "vm",
            billing: "spot",
            interruptible: true,
            enforcement: "both",
            ttl_seconds: BUILDER_TTL_SECONDS,
            region: input.region,
            offer: chosen,
          });
        }
      }
      if (lease.tenant !== tenant || lease.purpose !== PURPOSE ||
          lease.node_image?.revision_id !== baseRef.revision_id ||
          lease.node_image.provider_image_id !== baseRef.provider_image_id ||
          lease.region !== input.region || lease.provider !== input.provider ||
          lease.offer == null || lease.state === "Released" || lease.state === "Failed" ||
          lease.state === "Releasing") {
        throw new EcfError("conflict", "qualified builder lease was already used or changed");
      }
      const plan = WorkerLaunchPlanSchema.parse(lease.worker_launch_plan);
      if (plan.leaseId !== lease.lease_id || plan.planRevision !== lease.worker_launch_plan_revision ||
          plan.backend !== input.provider || plan.topology.region !== input.region ||
          plan.configRevision !== trustedPlan.configRevision ||
          plan.platform !== trustedPlan.platform || plan.arch !== trustedPlan.arch) {
        throw new EcfError("validation", "qualified builder launch plan differs from trusted Cell");
      }
      // Only this local projection chooses the base image. No registry update.
      const launch = buildLaunchSpec({
        config: system.cp.config,
        nodeImages: new NodeImageRegistry([baseRevision], baseRevision.revision_id),
        clock: defaultClock,
        agentTokenSigner: (leaseId, epoch) =>
          signAgentToken({ agent_id: leaseId, lease_id: leaseId, epoch }, system.cp.config.agentSecret),
      }, {
        leaseId: lease.lease_id, epoch: lease.epoch, offer: lease.offer,
        req: requirement, egressClass: plan.topology.egressClass,
        tenant, purpose: PURPOSE, workerLaunchPlan: plan,
      });
      if (launch.network.public_ip || launch.node_image?.revision_id !== baseRef.revision_id ||
          launch.node_image?.provider_image_id !== baseRef.provider_image_id) {
        throw new EcfError("validation", "qualified builder must use private pinned Cell base image");
      }

      let prepared = false;
      try {
        if (lease.state === "Requested") await system.cp.leases.acquire(lease.lease_id, launch);
        else if (lease.state === "Acquiring") await system.cp.leases.resumeAcquire(lease.lease_id, launch);
        let instanceId: string | null = null;
        for (let i = 0; i < maxBootPolls; i += 1) {
          const current = system.cp.leases.get(lease.lease_id);
          if (current.state === "Failed" || current.state === "Lost" || current.state === "Interrupted") break;
          if (current.resource_id && current.state === "Active") {
            const observed = await provider.observe(current);
            const ack = boot.readiness(current.resource_id);
            const authenticated = system.cp.store.getAgent("iid-" + current.resource_id);
            if (observed.status === "running" && observed.public_ip == null &&
                isQuarantineAckCurrent(current, ack, Date.now(), authenticated)) {
              instanceId = current.resource_id;
              break;
            }
          }
          if (i + 1 < maxBootPolls) await pause(BOOT_POLL_INTERVAL_MS);
        }
        if (!instanceId) throw new EcfError("conflict", "qualified builder did not prove fresh authenticated agent readiness within budget");
        const taskId = "mcp-builder-" +
          createHash("sha256").update(input.opId + ":" + lease.lease_id).digest("hex").slice(0, 24);
        const report = await board.offer(lease.lease_id, {
          task_id: taskId,
          request: FIXED_IMAGE_PREPARATION_SCRIPT,
        });
        if (!report.ok || report.task_id !== taskId || report.output?.trim() !== READY_MARKER) {
          throw new EcfError("validation", "qualified builder guest preparation and secret scrub did not complete");
        }
        prepared = true;
        return {
          leaseId: lease.lease_id,
          instanceId,
          planRevision: plan.planRevision,
          expectedSystemDiskGib: Math.max(facts.system_disk_gib, baseRevision.system_disk_gib, plan.systemDiskGib),
        };
      } finally {
        // A prepared builder must remain live until CreateImage has completed.
        // All failed preparation attempts are released (unknown cleanup is
        // still tracked by the CP Sweeper and blocks journal publication).
        if (!prepared) await releaseAndConfirm(lease.lease_id);
      }
    },
  };
}
