/**
 * CP-owned M03 image-build dispatcher for the standard MCP facade.
 *
 * The journal and WorkerOperations/Store remain the only lifecycle authorities.
 * This runner drives either a lease-proven instance_capture or an operator-
 * budgeted qualified_build via the same CP LeaseManager and AgentTask board.
 * qualified_build never degrades into instance_capture or legacy timer-bake.
 * READY publication additionally requires a trusted VM fresh-boot
 * qualification receipt: provider availability + DescribeImages metadata
 * alone never produces a READY NodeImageRevision, because later activation
 * or promotion is not a proof gate.
 */
import { createHash } from "node:crypto";
import {
  EcfError,
  NodeImageRevisionSchema,
  WorkerLaunchPlanSchema,
  sanitizeErrorText,
} from "@ecf/contracts";
import type { ImageBakingProvider, NodeImageRevision, Provider } from "@ecf/contracts";
import type { WorkerOperations, LeaseRecord } from "@ecf/control-plane";
import type { System } from "./compose.ts";
import type { QualifiedBuildHost } from "./mcp-image-qualified-builder.ts";

const IMAGE_POLL_INTERVAL_MS = 10_000;
const IMAGE_POLL_MAX = 180;
const WORKER_LOOKUP_MAX_PAGES = 100;

interface ImageBuildInput {
  provider: string;
  region: string;
  build_kind: "qualified_build" | "instance_capture";
  image_name?: string;
  instance_id?: string;
  /** Legacy untrusted recipes are forbidden by the new qualified builder. */
  script?: string;
  base_revision_id?: string | null;
  note?: string;
}

interface OperationOutput {
  image_id?: string;
  instance_id?: string;
  source_lease_id?: string;
  source_plan_revision?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeErrorText(raw).slice(0, 512);
}

function isImageBakingProvider(provider: Provider): provider is Provider & ImageBakingProvider {
  const candidate = provider as Provider & Partial<ImageBakingProvider>;
  return typeof candidate.createImageFromInstance === "function" &&
    typeof candidate.imageStatus === "function" &&
    typeof candidate.imageDetails === "function";
}

export interface McpImageBuildRunner {
  /** Queue a durable image operation; duplicate scheduling is coalesced by op id. */
  schedule(opId: string): void;
  /** Resume all recoverable operations for the fixed effective tenant. */
  start(): void;
  /** Stop dispatching; in-flight provider calls remain journaled for restart recovery. */
  stop(): void;
}

/**
 * Immutable proof that a captured provider image was qualified through a
 * trusted VM fresh boot with real agent/toolchain readiness facts. The
 * receipt is bound to exactly one image-build operation, its trusted
 * WorkerLaunchPlan revision, and one provider image identity; the runner
 * re-verifies every binding before it allows READY publication.
 */
export interface ImageBuildQualificationReceipt {
  /** Journal operation this receipt qualifies. */
  readonly opId: string;
  /** sha256 revision of the trusted source WorkerLaunchPlan. */
  readonly planRevision: string;
  readonly provider: string;
  readonly region: string;
  readonly providerImageId: string;
  /** Facts observed from a real fresh VM boot of the captured image. */
  readonly freshBoot: {
    readonly bootedAt: string;
    readonly kernel: string;
    readonly containerRuntime: string;
    readonly agentVersion: string;
    readonly readiness: "agent_ready";
  };
}

/**
 * Trusted VM image-qualification capability composed by the CP owner. When
 * absent, the runner is fail-closed: an available provider image alone never
 * becomes a READY NodeImageRevision. No v0.6.3 composition provides this
 * capability yet — unqualified instance_capture READY publication stays
 * unavailable until a bounded qualification host with real fresh-boot,
 * agent, and toolchain proof is composed.
 */
export interface ImageQualificationCapability {
  /** Pre-provider-effect admission for the operator's one approved request key. */
  admitRequestKey?(requestKey: string): boolean;
  qualify(input: {
    opId: string;
    planRevision: string;
    provider: string;
    region: string;
    imageId: string;
  }): Promise<ImageBuildQualificationReceipt | null>;
}

export function composeMcpImageBuildRunner(input: {
  system: System;
  tenant: string;
  workerOperations: WorkerOperations;
  /** Trusted VM qualification; absent = READY publication is fail-closed. */
  imageQualification?: ImageQualificationCapability;
  /** Trusted temporary builder, never an MCP caller-supplied port. */
  qualifiedBuildHost?: QualifiedBuildHost;
  onEvent?: (event: { kind: string; opId: string; detail?: string }) => void;
  pollIntervalMs?: number;
  maxPolls?: number;
}): McpImageBuildRunner {
  const { system, tenant, workerOperations } = input;
  const imageQualification = input.imageQualification;
  const qualifiedBuildHost = input.qualifiedBuildHost;
  const operations = system.cp.nodeImageOperations;
  const inFlight = new Set<string>();
  const pollIntervalMs = input.pollIntervalMs ?? IMAGE_POLL_INTERVAL_MS;
  const maxPolls = input.maxPolls ?? IMAGE_POLL_MAX;
  let stopped = false;
  let started = false;

  const event = (kind: string, opId: string, detail?: string): void => {
    input.onEvent?.({ kind, opId, ...(detail == null ? {} : { detail: detail.slice(0, 240) }) });
  };

  function operation(opId: string) {
    return operations.statusImageBuild({ tenant, opId });
  }

  function fail(opId: string, token: string, reason: string): void {
    try {
      operations.failImageBuild({ tenant, opId, operationToken: token, reason: safeReason(reason) });
      event("failed", opId, reason);
    } catch (error) {
      event("failure_transition_unconfirmed", opId, safeReason(error));
    }
  }

  function failPending(opId: string, token: string, reason: string): void {
    try {
      operations.failPendingImageBuild({ tenant, opId, operationToken: token, reason: safeReason(reason) });
      event("failed", opId, reason);
    } catch (error) {
      event("pending_failure_transition_unconfirmed", opId, safeReason(error));
    }
  }

  function markUnknown(opId: string, token: string, reason: string): void {
    const current = operation(opId);
    if (current?.status !== "RUNNING") return;
    try {
      operations.markImageBuildOutcomeUnknown({
        tenant, opId, operationToken: token, reason: safeReason(reason),
      });
      event("outcome_unknown", opId, reason);
    } catch (error) {
      event("unknown_transition_unconfirmed", opId, safeReason(error));
    }
  }

  async function findSourceWorker(
    instanceId: string,
    providerName: string,
    region: string,
    provider: Provider & ImageBakingProvider,
  ): Promise<{
    lease: NonNullable<ReturnType<System["cp"]["store"]["getLease"]>>;
    plan: ReturnType<typeof WorkerLaunchPlanSchema.parse>;
    expectedSystemDiskGib: number;
  }> {
    let cursor: string | null = null;
    let match: {
      lease: LeaseRecord;
      plan: ReturnType<typeof WorkerLaunchPlanSchema.parse>;
      expectedSystemDiskGib: number;
    } | null = null;
    for (let pageNumber = 0; pageNumber < WORKER_LOOKUP_MAX_PAGES; pageNumber += 1) {
      const page = workerOperations.listWorkers({ tenant, limit: 100, cursor });
      for (const worker of page.items) {
        if (worker.resource_id !== instanceId) continue;
        if (match != null) throw new EcfError("conflict", "provider instance id maps to multiple Worker leases");
        if (worker.state !== "Active" || worker.certainty !== "KNOWN" ||
            worker.provider !== providerName || worker.region !== region) {
          throw new EcfError("validation", "source instance is not a current Active Worker in the trusted Cell");
        }
        const lease = system.cp.store.getLease(worker.lease_id);
        if (lease == null || lease.tenant !== tenant || lease.purpose !== "worker" ||
            lease.state !== "Active" || lease.resource_id !== instanceId ||
            lease.provider !== providerName || lease.region !== region ||
            Date.parse(lease.expires_at) <= Date.now()) {
          throw new EcfError("validation", "source Worker lease is not current, active, and tenant-bound");
        }
        if (!isRecord(lease.worker_launch_plan)) {
          throw new EcfError("validation", "source Worker lease has no persisted WorkerLaunchPlan");
        }
        const plan = WorkerLaunchPlanSchema.parse(lease.worker_launch_plan);
        // The lease row persists the immutable plan and its digest together.
        // New plans explicitly carry platform/arch/disk; legacy plans receive
        // schema defaults, then provider DescribeImages must prove those
        // compatibility facts before capture is allowed.
        if (plan.leaseId !== lease.lease_id ||
            lease.worker_launch_plan_revision !== plan.planRevision ||
            (lease.worker_launch_plan_digest != null && lease.worker_launch_plan_digest !== plan.planRevision) ||
            plan.backend !== providerName || plan.topology.region !== region ||
            plan.cellId !== lease.cell_id || plan.configRevision !== lease.cell_config_revision) {
          throw new EcfError("validation", "source WorkerLaunchPlan identity does not match the persisted lease digest");
        }
        const sourceImageRef = lease.node_image;
        if (sourceImageRef == null || !sourceImageRef.provider_image_id) {
          throw new EcfError("validation", "source Worker lease has no pinned provider image identity");
        }
        const sourceRevision = system.cp.nodeImages.revision(sourceImageRef.revision_id);
        if (sourceRevision == null ||
            !sourceRevision.images.some((image) =>
              image.provider === providerName && image.region === region &&
              image.image_id === sourceImageRef.provider_image_id)) {
          throw new EcfError("validation", "source NodeImageRevision does not pin this provider image in the trusted region");
        }
        // Legacy NodeImageRevision rows may predate provider metadata fields.
        // Re-read the exact pinned source image from the provider rather than
        // guessing its OS/architecture or requiring a migration of old rows.
        const sourceDetails = await provider.imageDetails({
          region,
          imageId: sourceImageRef.provider_image_id,
        });
        if (sourceDetails == null || sourceDetails.image_id !== sourceImageRef.provider_image_id ||
            sourceDetails.platform == null || sourceDetails.arch == null ||
            sourceDetails.system_disk_gib == null ||
            sourceDetails.platform !== plan.platform || sourceDetails.arch !== plan.arch) {
          throw new EcfError("validation", "provider readback cannot prove the source image platform and architecture required by the WorkerLaunchPlan");
        }
        // buildLaunchSpec uses max(image revision disk, Cell request disk).
        // Provider readback is authoritative for legacy revisions whose
        // system_disk_gib field was defaulted before this metadata existed.
        const expectedSystemDiskGib = Math.max(sourceDetails.system_disk_gib, sourceRevision.system_disk_gib, plan.systemDiskGib);
        match = { lease, plan, expectedSystemDiskGib };
      }
      if (!page.has_more) break;
      cursor = page.next_cursor;
      if (cursor == null) throw new EcfError("internal", "Worker lease pagination lost its continuation cursor");
      if (pageNumber + 1 === WORKER_LOOKUP_MAX_PAGES) {
        throw new EcfError("no_capacity", "source Worker lookup exceeded its bounded page budget");
      }
    }
    if (match == null) throw new EcfError("not_found", "instance_id is not owned by a current Worker lease in this tenant");
    return match;
  }

  async function pollAndPublish(
    opId: string,
    token: string,
    provider: Provider & ImageBakingProvider,
    providerName: string,
    region: string,
    imageId: string,
    sourceLeaseId: string,
    plan: ReturnType<typeof WorkerLaunchPlanSchema.parse>,
    expectedSystemDiskGib: number,
    buildKind: "instance_capture" | "qualified_build" = "instance_capture",
  ): Promise<void> {
    for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      if (stopped) return;
      let status: Awaited<ReturnType<typeof provider.imageStatus>>;
      try {
        status = await provider.imageStatus({ region, imageId });
      } catch (error) {
        markUnknown(opId, token, safeReason(error));
        return;
      }
      if (stopped) return;
      if (status === "creating") {
        if (attempt + 1 < maxPolls) await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
        continue;
      }
      if (status === "failed") {
        if (buildKind === "qualified_build" &&
            (qualifiedBuildHost == null || !await qualifiedBuildHost.releaseAndConfirm(sourceLeaseId))) {
          markUnknown(opId, token, "builder cleanup unconfirmed after failed provider image build");
          return;
        }
        fail(opId, token, "provider reports image creation failed");
        return;
      }
      if (status !== "available") {
        markUnknown(opId, token, "provider image status is unknown; operation will not issue another CreateImage");
        return;
      }
      let details: Awaited<ReturnType<typeof provider.imageDetails>>;
      try {
        details = await provider.imageDetails({ region, imageId });
      } catch (error) {
        // Provider image is already AVAILABLE, so a qualified-build source
        // can be released even if its metadata readback is inconclusive.
        // Retain the operation as UNKNOWN, never publish on uncertain facts.
        if (buildKind === "qualified_build" && qualifiedBuildHost != null) {
          try { await qualifiedBuildHost.releaseAndConfirm(sourceLeaseId); }
          catch { /* Sweeper retains the lease for reconciliation. */ }
        }
        markUnknown(opId, token, safeReason(error));
        return;
      }
      if (details == null || details.image_id !== imageId ||
          details.platform == null || details.arch == null ||
          details.system_disk_gib == null) {
        if (buildKind === "qualified_build" &&
            (qualifiedBuildHost == null || !await qualifiedBuildHost.releaseAndConfirm(sourceLeaseId))) {
          markUnknown(opId, token, "builder cleanup unconfirmed after incomplete provider image metadata");
        } else {
          fail(opId, token, "provider image metadata readback is incomplete");
        }
        return;
      }
      if (stopped) return;
      if (details.platform !== plan.platform || details.arch !== plan.arch ||
          details.system_disk_gib !== expectedSystemDiskGib) {
        if (buildKind === "qualified_build" &&
            (qualifiedBuildHost == null || !await qualifiedBuildHost.releaseAndConfirm(sourceLeaseId))) {
          markUnknown(opId, token, "builder cleanup unconfirmed after provider image metadata mismatch");
        } else {
          fail(opId, token, "provider image platform, architecture, or system disk differs from the trusted source WorkerLaunchPlan");
        }
        return;
      }
      // A qualified build's source VM is transient. Provider AVAILABLE
      // alone is not permission to publish while its builder still exists.
      // Cleanup must be provider-confirmed before the separate fresh-boot
      // quarantine qualification begins; ambiguous cleanup preserves UNKNOWN.
      if (buildKind === "qualified_build" &&
          (qualifiedBuildHost == null || !await qualifiedBuildHost.releaseAndConfirm(sourceLeaseId))) {
        markUnknown(opId, token, "temporary qualified image builder deletion remains unconfirmed");
        return;
      }
      // Provider availability + metadata readback is necessary but NOT
      // sufficient for READY. v0.6 forbids AVAILABLE-only publication
      // (node-images.ts v06_qualified policy): without a trusted VM fresh-boot
      // qualification receipt, the image must not become a READY
      // NodeImageRevision at all — not even inactive, because later
      // activation/promotion is not a proof gate (#858 P1). The journaled
      // provider image identity is retained for explicit reconciliation.
      if (imageQualification == null) {
        markUnknown(opId, token,
          "provider image is available and metadata-verified, but no trusted VM fresh-boot qualification capability is composed; refusing READY publication without fresh-boot/agent/toolchain proof");
        return;
      }
      let receipt: ImageBuildQualificationReceipt | null = null;
      try {
        receipt = await imageQualification.qualify({
          opId, planRevision: plan.planRevision,
          provider: providerName, region, imageId,
        });
      } catch (error) {
        markUnknown(opId, token, `trusted image qualification did not complete: ${safeReason(error)}`);
        return;
      }
      if (stopped) return;
      if (receipt == null) {
        markUnknown(opId, token, "trusted image qualification produced no receipt; refusing READY publication");
        return;
      }
      if (receipt.opId !== opId || receipt.planRevision !== plan.planRevision ||
          receipt.provider !== providerName || receipt.region !== region ||
          receipt.providerImageId !== imageId) {
        markUnknown(opId, token, "qualification receipt is not bound to this operation, plan, or image; refusing READY publication");
        return;
      }
      if (receipt.freshBoot.readiness !== "agent_ready") {
        markUnknown(opId, token, "qualification receipt does not prove agent/toolchain readiness; refusing READY publication");
        return;
      }
      const revisionId = "mcp-" + createHash("sha256").update(opId, "utf8").digest("hex").slice(0, 24);
      const revision: NodeImageRevision = NodeImageRevisionSchema.parse({
        revision_id: revisionId,
        created_at: new Date().toISOString(),
        build_source: `mcp:${buildKind}:${sourceLeaseId}`,
        platform: details.platform,
        arch: details.arch,
        provider_metadata_verified: true,
        kernel: receipt.freshBoot.kernel,
        container_runtime: receipt.freshBoot.containerRuntime,
        node_agent_version: receipt.freshBoot.agentVersion,
        system_disk_gib: details.system_disk_gib,
        images: [{ provider: providerName, region, image_id: imageId }],
        notes: `Provider metadata verified; trusted VM fresh-boot qualification receipt at ${receipt.freshBoot.bootedAt}; inactive until explicit promotion`,
      });
      try {
        operations.publishImageReady({
          tenant, opId, operationToken: token, revision, activate: false,
        });
      } catch (error) {
        markUnknown(opId, token, safeReason(error));
        return;
      }
      event("published", opId, `revision=${revisionId}; qualified by fresh-boot receipt; provider image remains inactive`);
      return;
    }
    markUnknown(opId, token, "provider image availability polling budget exhausted; image identity is retained for restart reconciliation");
  }

  async function runOperation(opId: string): Promise<void> {
    let current = operation(opId);
    if (current == null || current.tenant !== tenant ||
        current.status === "SUCCEEDED" || current.status === "FAILED") return;
    const token = current.operation_token;
    if (typeof token !== "string" || token.trim() === "") {
      event("missing_operation_token", opId);
      return;
    }
    const inputRecord = isRecord(current.input) ? current.input : null;
    if (inputRecord == null) {
      fail(opId, token, "image build journal input is unreadable");
      return;
    }
    const build = inputRecord as unknown as ImageBuildInput;
    const cell = system.effectiveCell?.profile;
    if (cell == null || build.provider !== cell.provider || build.region !== cell.topology.region) {
      fail(opId, token, "image build provider/region do not match the frozen effective Cell");
      return;
    }
    if (build.build_kind !== "qualified_build" && build.build_kind !== "instance_capture") {
      fail(opId, token, "unsupported image build kind");
      return;
    }
    const provider = system.registry.get(cell.provider);
    if (provider == null || !isImageBakingProvider(provider)) {
      fail(opId, token, "trusted Cell provider does not expose image baking and metadata readback");
      return;
    }
    const output = isRecord(current.output) ? current.output as OperationOutput : {};
    if (current.status === "PENDING" && build.build_kind === "qualified_build" &&
        (qualifiedBuildHost == null || imageQualification == null)) {
      failPending(opId, token, "trusted qualified image builder and fresh-boot verifier are not both composed");
      return;
    }
    // An operator budget is not blanket permission for arbitrary MCP callers
    // or repeated paid images. Reject an unapproved key BEFORE provider I/O.
    if (current.status === "PENDING" && imageQualification?.admitRequestKey?.(current.request_key) === false) {
      failPending(opId, token, "MCP image qualification is not approved for this request key");
      return;
    }
    // New candidate-image provider operations require a trusted qualifier.
    // Fail a *new* capture before the paid Provider CreateImage side effect:
    // otherwise each request would create an unusable image, then report
    // OUTCOME_UNKNOWN and leave an artifact requiring reconciliation.
    // Previously issued images MUST retain their existing restart/UNKNOWN path.
    if (current.status === "PENDING" && imageQualification == null &&
        (typeof output.image_id !== "string" || output.image_id.trim() === "")) {
      failPending(opId, token,
        "trusted VM fresh-boot qualification is not composed; refusing provider CreateImage before side effect");
      return;
    }
    if (typeof output.image_id === "string" && output.image_id.trim() !== "") {
      // A restart may poll an already-recorded provider identity, but it may
      // never issue a second CreateImage.
      const sourceLeaseId = output.source_lease_id;
      const sourcePlanRevision = output.source_plan_revision;
      const sourceInstanceId = output.instance_id;
      if (typeof sourceLeaseId !== "string" || typeof sourcePlanRevision !== "string" ||
          typeof sourceInstanceId !== "string") {
        markUnknown(opId, token, "provider image id is missing its persisted source lease/plan proof");
        return;
      }
      const lease = system.cp.store.getLease(sourceLeaseId);
      const expectedPurpose = build.build_kind === "qualified_build" ? "mcp-image-builder" : "worker";
      if (lease == null || lease.tenant !== tenant || lease.purpose !== expectedPurpose ||
          lease.resource_id !== sourceInstanceId || !isRecord(lease.worker_launch_plan)) {
        markUnknown(opId, token, "persisted source Worker proof cannot be re-read; image is not re-created");
        return;
      }
      const plan = WorkerLaunchPlanSchema.parse(lease.worker_launch_plan);
      const sourceRevision = lease.node_image == null
        ? undefined
        : system.cp.nodeImages.revision(lease.node_image.revision_id);
      if (plan.planRevision !== sourcePlanRevision ||
          lease.worker_launch_plan_revision !== plan.planRevision ||
          (lease.worker_launch_plan_digest != null && lease.worker_launch_plan_digest !== plan.planRevision) ||
          plan.leaseId !== sourceLeaseId || plan.backend !== cell.provider ||
          plan.topology.region !== cell.topology.region ||
          plan.cellId !== lease.cell_id || plan.configRevision !== lease.cell_config_revision ||
          lease.provider !== cell.provider || lease.region !== cell.topology.region ||
          sourceRevision == null || lease.node_image == null ||
          !sourceRevision.images.some((image) =>
            image.provider === cell.provider && image.region === cell.topology.region &&
            image.image_id === lease.node_image?.provider_image_id)) {
        markUnknown(opId, token, "persisted source WorkerLaunchPlan no longer matches image operation proof");
        return;
      }
      const sourceDetails = await provider.imageDetails({
        region: cell.topology.region,
        imageId: lease.node_image.provider_image_id as string,
      });
      if (sourceDetails == null || sourceDetails.image_id !== lease.node_image.provider_image_id ||
          sourceDetails.platform !== plan.platform || sourceDetails.arch !== plan.arch ||
          sourceDetails.system_disk_gib == null) {
        markUnknown(opId, token, "persisted source provider image metadata cannot be revalidated; image is not re-created");
        return;
      }
      const expectedSystemDiskGib = Math.max(sourceDetails.system_disk_gib, sourceRevision.system_disk_gib, plan.systemDiskGib);
      await pollAndPublish(opId, token, provider, cell.provider, cell.topology.region,
        output.image_id, sourceLeaseId, plan, expectedSystemDiskGib, build.build_kind);
      return;
    }
    if (current.status !== "PENDING") {
      // A RUNNING/OUTCOME_UNKNOWN row without a provider identity is ambiguous.
      // Do not risk a duplicate provider mutation after restart.
      markUnknown(opId, token, "image operation has no recorded provider image id; duplicate CreateImage is forbidden");
      return;
    }
    if (stopped) return;
    if (build.build_kind === "qualified_build") {
      if (build.instance_id != null || build.script != null ||
          typeof build.image_name !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(build.image_name)) {
        failPending(opId, token, "qualified_build requires only a safe image name, not an instance id or caller script");
        return;
      }
      // Only the exact PENDING claimant may create the temporary CP lease.
      // A restarted RUNNING/UNKNOWN operation without a recorded image id
      // MUST NOT issue another builder acquire or Provider CreateImage.
      try {
        operations.startImageBuild({ tenant, opId, operationToken: token });
      } catch (error) {
        const latest = operation(opId);
        if (latest != null && latest.status !== "PENDING") {
          event("claim_lost", opId, "another dispatcher owns qualified image-build journal transition");
          return;
        }
        throw error;
      }
      let preparedLeaseId: string | null = null;
      let createIssued = false;
      try {
        const builder = await qualifiedBuildHost!.prepare({
          opId,
          requestKey: current.request_key,
          provider: cell.provider,
          region: cell.topology.region,
          imageName: build.image_name,
          baseRevisionId: build.base_revision_id ?? null,
        });
        preparedLeaseId = builder.leaseId;
        // Write source authority BEFORE CreateImage. A crash between this
        // write and provider response is OUTCOME_UNKNOWN: never re-create.
        operations.recordImageBuildProviderResult({
          tenant, opId, operationToken: token,
          instanceId: builder.instanceId,
          leaseId: builder.leaseId,
          sourcePlanRevision: builder.planRevision,
        });
        let imageId: string;
        try {
          createIssued = true;
          const created = await provider.createImageFromInstance({
            region: cell.topology.region,
            instanceId: builder.instanceId,
            name: build.image_name,
          });
          imageId = created.imageId;
        } catch (error) {
          markUnknown(opId, token, "qualified Provider CreateImage response uncertain: " + safeReason(error));
          return;
        }
        if (!imageId) {
          markUnknown(opId, token, "qualified Provider CreateImage returned no immutable image id");
          return;
        }
        operations.recordImageBuildProviderResult({
          tenant, opId, operationToken: token, imageId,
          instanceId: builder.instanceId,
          leaseId: builder.leaseId,
          sourcePlanRevision: builder.planRevision,
        });
        event("provider_qualified_image_created", opId, imageId);
        const lease = system.cp.store.getLease(builder.leaseId);
        if (!lease || !isRecord(lease.worker_launch_plan)) {
          markUnknown(opId, token, "qualified builder source proof unavailable after provider effect");
          return;
        }
        const plan = WorkerLaunchPlanSchema.parse(lease.worker_launch_plan);
        await pollAndPublish(opId, token, provider, cell.provider, cell.topology.region,
          imageId, builder.leaseId, plan, builder.expectedSystemDiskGib, "qualified_build");
      } catch (error) {
        // If journal recording failed before Provider CreateImage was issued,
        // the builder is no longer needed and can be cleaned immediately.
        // Once CreateImage was issued its response may be lost: do not
        // prematurely delete a still-snapshotting source; Sweeper owns TTL.
        if (!createIssued && preparedLeaseId != null) {
          try {
            await qualifiedBuildHost!.releaseAndConfirm(preparedLeaseId);
          } catch {
            // Unconfirmed cleanup remains a durable CP Lease responsibility.
          }
        }
        markUnknown(opId, token, "qualified image build outcome uncertain: " + safeReason(error));
      }
      return;
    }
    if (typeof build.instance_id !== "string" || build.instance_id.trim() === "" ||
        typeof build.image_name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(build.image_name)) {
      fail(opId, token, "instance_capture requires a valid instance_id and safe image_name");
      return;
    }
    try {
      const source = await findSourceWorker(build.instance_id, cell.provider, cell.topology.region, provider);
      if (build.base_revision_id != null && build.base_revision_id !== source.lease.node_image?.revision_id) {
        throw new EcfError("conflict", "base_revision_id does not match the source Worker lease's pinned image revision");
      }
      const observed = await provider.observe(source.lease);
      if (observed.status !== "running") {
        throw new EcfError("validation", "source Worker provider instance is not running");
      }
      if (stopped) return;
      // Multiple MCP compositions may share one durable journal. A losing
      // PENDING→RUNNING claimant must never mark the winner's RUNNING row
      // FAILED while its provider side effect is still in progress.
      try {
        operations.startImageBuild({ tenant, opId, operationToken: token });
      } catch (startError) {
        const fresh = operation(opId);
        if (fresh != null && fresh.status !== "PENDING") {
          event("claim_lost", opId, "another image dispatcher owns the journal transition");
          return;
        }
        throw startError;
      }
      // Persist source authority before the provider mutation. If the process
      // dies after this point and before an image id is recorded, recovery
      // remains UNKNOWN and cannot issue a duplicate CreateImage.
      operations.recordImageBuildProviderResult({
        tenant, opId, operationToken: token,
        instanceId: build.instance_id,
        leaseId: source.lease.lease_id,
        sourcePlanRevision: source.plan.planRevision,
      });
      let imageId: string;
      try {
        const created = await provider.createImageFromInstance({
          region: cell.topology.region,
          instanceId: build.instance_id,
          name: build.image_name,
        });
        imageId = created.imageId;
      } catch (error) {
        markUnknown(opId, token, safeReason(error));
        return;
      }
      if (typeof imageId !== "string" || imageId.trim() === "") {
        markUnknown(opId, token, "provider CreateImage returned no immutable image id");
        return;
      }
      try {
        operations.recordImageBuildProviderResult({
          tenant, opId, operationToken: token,
          imageId,
          instanceId: build.instance_id,
          leaseId: source.lease.lease_id,
          sourcePlanRevision: source.plan.planRevision,
        });
      } catch (error) {
        markUnknown(opId, token, safeReason(error));
        return;
      }
      event("provider_image_created", opId, imageId);
      await pollAndPublish(opId, token, provider, cell.provider, cell.topology.region,
        imageId, source.lease.lease_id, source.plan, source.expectedSystemDiskGib);
    } catch (error) {
      fail(opId, token, safeReason(error));
    }
  }

  function schedule(opId: string): void {
    if (stopped || !opId || inFlight.has(opId)) return;
    inFlight.add(opId);
    void runOperation(opId).catch((error) => event("runner_error", opId, safeReason(error)))
      .finally(() => inFlight.delete(opId));
  }

  return {
    schedule,
    start() {
      if (started || stopped) return;
      started = true;
      if (system.effectiveCell == null || tenant.trim() === "") return;
      for (const row of operations.recoverableImageBuilds()) {
        if (row.tenant === tenant) schedule(row.op_id);
      }
    },
    stop() {
      stopped = true;
    },
  };
}
