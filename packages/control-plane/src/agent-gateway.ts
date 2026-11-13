/**
 * AgentGateway — server side of the node agent protocol (§11, §16, §17.3).
 *
 * Workers are untrusted (§16.1): every message is Bearer-token authenticated
 * (HMAC agent tokens from contracts) and epoch-fenced. Stale epochs get
 * epoch_ok:false on heartbeats — the agent MUST then stop and exit (§17.3).
 * Storage access handed to workers is task-scoped and short-lived (§16.3).
 */
import {
  EcfError,
  canAutoRetry,
  canTransitionJob,
  estimateNetworkCost,
  evaluateNetworkBudget,
  isStaleEpoch,
  isTerminalJobState,
  parseSshEd25519PublicKey,
  signAgentToken,
  sumBreakdown,
  verifyAgentToken,
} from "@ecf/contracts";
import type {
  AgentDirective,
  AgentStatusEvent,
  AgentTokenPayload,
  ArtifactReadyEvent,
  BudgetAction,
  CostBreakdown,
  HeartbeatRequest,
  HeartbeatResponse,
  JobAssignment,
  JobResult,
  JobState,
  LogChunk,
  NetworkCostModel,
  NetworkReport,
  NetworkUsage,
  RuntimeRef,
  RuntimeRevision,
  RuntimeRevisionExecutionIdentity,
  QualifiedOciRuntimeAssignment,
  StorageCredentials,
  Timestamp,
} from "@ecf/contracts";
import { addSeconds, defaultClock, gateSeqForJob } from "./config.ts";
import type { Clock, GateConfig } from "./config.ts";
import {
  compileEgressPolicy,
} from "@ecf/contracts";
import {
  jobGateAddrs,
  jobGateNetnsName,
  jobGateVethNames,
  policyRevisionDigest,
  JobGateTopologySchema,
  EnforcerIdentitySchema,
} from "@ecf/network";
import type { EvidenceService } from "./evidence.ts";
import type { JobService } from "./jobs.ts";
import type { LeaseManager } from "./leases.ts";
import type { PoolManager } from "./pool.ts";
import type { AssignmentRecord, JobRecord, LeaseRecord, Store } from "./store/sqlite.ts";
import type { V06OciAssignmentDecision } from "./v06-oci-assignment-owner.ts";

/** Task-scoped, short-lived storage credentials factory (§16.3). */
export type StorageCredentialsFactory = (
  job: JobRecord,
  artifactPrefix: string,
) => StorageCredentials | null | undefined | Promise<StorageCredentials | null | undefined>;

export interface GatewayConfig {
  agentSecret: string;
  retryOnInterrupt: boolean;
  requeueBackoffSeconds: number;
  networkCostModel: NetworkCostModel;
  /** N002 F1: gate intent template (absent = ungated deployment). */
  gate?: GateConfig | null;
  /** Upper bound on v0.6 OCI pending/unavailable admission, from Job creation. */
  v06OciPendingMaxSeconds?: number;
  /**
   * M05 Worker SSH: how long a heartbeat-reported host key stays current.
   * Fresh heartbeats re-report it every beat; a key not refreshed within the
   * window is stale and Worker SSH info fails closed. Defaults to the V06 SSH
   * grant TTL (5 minutes).
   */
  workerHostKeyStalenessMs?: number;
}

/**
 * M05 Worker SSH: the latest authenticated host key fact for one worker lease.
 * Process-local only — a control-plane restart drops the cache and Worker SSH
 * info fails closed until a fresh authenticated heartbeat rehydrates it. The
 * record carries the PUBLIC key only (the agent never transmits private key
 * bytes and this gateway never persists or logs them).
 */
export interface WorkerHostKeyRecord {
  agent_id: string;
  lease_id: string;
  epoch: number;
  /** Normalized "ssh-ed25519 <base64>" public key line. */
  host_key_public: string;
  /** SHA256 fingerprint derived at bind time (never caller-supplied). */
  fingerprint: string;
  reported_at: Timestamp;
}

export interface AgentGatewayDeps {
  store: Store;
  jobs: JobService;
  leases: LeaseManager;
  pool: PoolManager;
  evidence: EvidenceService;
  config: GatewayConfig;
  clock?: Clock;
  storageCredentialsFactory?: StorageCredentialsFactory;
  /** Resolves a JobSpec runtime ref to its full immutable revision (§7.4). */
  runtimeRegistry?: (ref: RuntimeRef, tenant: string) => RuntimeRevision | undefined;
  /** Resolves the narrower READY revision execution identity used by the
   * revision-backed gated OCI lane. This projection must never invent libc. */
  runtimeIdentityRegistry?: (ref: RuntimeRef, tenant: string, jobId: string) => RuntimeRevisionExecutionIdentity | undefined;
  /** v0.6 Store-backed OCI ticket lookup; disabled outside explicit deployment. */
  ociRuntimeRegistry?: (ref: RuntimeRef, jobTenant: string) => V06OciAssignmentDecision;
}

export interface StatusAck {
  ack: boolean;
  ignored?: string;
}

export interface LogIngestResult {
  accepted: number;
  duplicates: number;
}

export interface NetworkReportResponse {
  allowed: boolean;
  action: BudgetAction | null;
  reason: string | null;
}

const RELEASED_LEASE_STATES = ["Releasing", "Released", "Lost", "Interrupted", "Failed"];
const WORKER_PATH = ["Acquiring", "Preparing", "Running", "Collecting"] as const;

export class AgentGateway {
  private readonly store: Store;
  private readonly jobs: JobService;
  private readonly leases: LeaseManager;
  private readonly pool: PoolManager;
  private readonly evidence: EvidenceService;
  private readonly config: GatewayConfig;
  private readonly clock: Clock;
  private readonly storageCredentialsFactory: StorageCredentialsFactory | undefined;
  private readonly runtimeRegistry: ((ref: RuntimeRef, tenant: string) => RuntimeRevision | undefined) | undefined;
  private readonly runtimeIdentityRegistry:
    | ((ref: RuntimeRef, tenant: string, jobId: string) => RuntimeRevisionExecutionIdentity | undefined)
    | undefined;
  private readonly ociRuntimeRegistry: ((ref: RuntimeRef, tenant: string) => V06OciAssignmentDecision) | undefined;
  /** M05: process-local worker host-key cache, keyed by lease id; the
   * fingerprint index detects one key claimed by two agents/leases. */
  private readonly workerHostKeys = new Map<string, WorkerHostKeyRecord>();
  private readonly workerHostKeyFingerprints = new Map<string, string>();
  /** M05 R6/R7 P1: lease/epoch pairs quarantined by a same-epoch host-key
   * change or by a duplicate-key collision across two live leases; no report
   * may rebind them until the lease's epoch rolls over. */
  private readonly workerHostKeyQuarantine = new Map<string, number>();
  private readonly workerHostKeyStalenessMs: number;

  constructor(deps: AgentGatewayDeps) {
    this.store = deps.store;
    this.jobs = deps.jobs;
    this.leases = deps.leases;
    this.pool = deps.pool;
    this.evidence = deps.evidence;
    this.config = deps.config;
    this.clock = deps.clock ?? defaultClock;
    this.storageCredentialsFactory = deps.storageCredentialsFactory;
    this.runtimeRegistry = deps.runtimeRegistry;
    this.runtimeIdentityRegistry = deps.runtimeIdentityRegistry;
    this.ociRuntimeRegistry = deps.ociRuntimeRegistry;
    this.workerHostKeyStalenessMs = deps.config.workerHostKeyStalenessMs ?? 300_000;
  }

  /** Issue a bootstrap token (pool nodes at registration; elastic via user_data). */
  issueToken(agentId: string, leaseId: string, epoch: number): string {
    return signAgentToken({ agent_id: agentId, lease_id: leaseId, epoch }, this.config.agentSecret);
  }

  /** Verify `Authorization: Bearer <agent-token>`; throws unauthorized (§16). */
  authenticate(header: string | undefined): AgentTokenPayload {
    if (!header || !header.startsWith("Bearer ")) {
      throw new EcfError("unauthorized", "missing Bearer agent token");
    }
    const payload = verifyAgentToken(header.slice("Bearer ".length).trim(), this.config.agentSecret);
    if (!payload) throw new EcfError("unauthorized", "invalid agent token");
    return payload;
  }

  // ---------------------------------------------------------------------------
  // Heartbeat (§11): liveness, fencing, directives, assignment delivery
  // ---------------------------------------------------------------------------

  async heartbeat(req: HeartbeatRequest, token: AgentTokenPayload): Promise<HeartbeatResponse> {
    const now = this.clock();
    // M05 R6 P1: the request-body agent_id is untrusted input. Every state
    // mutation below (agent row, lease activation, worker host-key binding)
    // happens only under the authenticated token identity — a mismatched
    // body identity is refused before anything is read or written.
    if (req.agent_id !== token.agent_id) {
      throw new EcfError("unauthorized", "heartbeat agent_id does not match the authenticated agent token");
    }
    const leaseKey = req.lease_id ?? (token.lease_id === "" ? null : token.lease_id);
    const lease = this.leases.maybeGet(leaseKey);
    // Elastic: lease.epoch is the fence. Pool without lease: agents-row epoch (§17.3).
    const currentEpoch = lease ? lease.epoch : (this.store.getAgent(token.agent_id)?.epoch ?? token.epoch);
    if (token.epoch !== currentEpoch || isStaleEpoch(req.epoch, currentEpoch) || req.epoch !== token.epoch) {
      // Stale agent: it must stop and exit; never hand it work (§17.3).
      return {
        ack: true,
        epoch_ok: false,
        server_time: now,
        lease_expires_at: lease?.expires_at ?? null,
        assignment: null,
        directives: ["shutdown"],
      };
    }
    if (req.role === "elastic" && token.lease_id !== (req.lease_id ?? "")) {
      throw new EcfError("unauthorized", "agent token not valid for this lease");
    }

    if (req.role === "pool") {
      // Pool agents bring node capacity online by heartbeating (§8.1).
      const nodeId = leaseKey ?? req.agent_id;
      this.pool.heartbeat(nodeId, { agent_id: req.agent_id, at: now, resources: req.resources ?? undefined });
      this.store.upsertAgent({ agent_id: req.agent_id, lease_id: nodeId, epoch: req.epoch, token_hash: null, last_seen: now, state: req.state, idle_since: req.idle_since ?? null });
    } else {
      if (!lease) throw new EcfError("not_found", `no lease for elastic agent: ${leaseKey}`);
      if (lease.state === "Bound") {
        this.leases.markActive(lease.lease_id, req.agent_id, now); // Bound→Active on first valid heartbeat
      }
      // Always refresh the agent row: §14 idle signal (idle_since) is projected
      // from heartbeats of the dedicated agent bound to this lease.
      this.store.upsertAgent({ agent_id: req.agent_id, lease_id: lease.lease_id, epoch: lease.epoch, token_hash: null, last_seen: now, state: req.state, idle_since: req.idle_since ?? null });
      // M05 Worker SSH: bind the reported host PUBLIC key to the exact
      // authenticated agent/lease/epoch, after the token/epoch fencing above.
      this.bindWorkerHostKey(req, lease, now);
      // §14: leases serve agents, not single workflows — once the lease is
      // live, hand any Acquiring job bound to it to this agent via the
      // assignment queue (gateway pickup below).
      this.enqueueAssignmentsForAcquiringJobs(lease.lease_id, now);
    }

    const liveLease = lease ? this.leases.get(lease.lease_id) : undefined;
    const directives: AgentDirective[] = [];
    if (liveLease) {
      if (RELEASED_LEASE_STATES.includes(liveLease.state)) {
        directives.push("release", "shutdown");
      } else if (liveLease.expires_at <= now) {
        directives.push("release"); // §17.4: expiry → worker winds down
      } else if (liveLease.idle_until != null && liveLease.idle_until <= now) {
        directives.push("release"); // §14: idle timeout → release lease
      }
    }

    // Cancel path (§15): flag picked up here → Cancelled + drain, then release.
    const assignmentKey = leaseKey ?? req.agent_id;
    let cancelled = false;
    for (const job of this.attachedJobs(assignmentKey, req.running_job_id ?? null)) {
      if (job.cancel_requested && !isTerminalJobState(job.state)) {
        await this.finalizeCancelled(job, now);
        cancelled = true;
      }
    }
    if (cancelled) {
      if (!directives.includes("drain")) directives.push("drain");
      if (!directives.includes("release")) directives.push("release");
    }

    let assignment: JobAssignment | null = null;
    if (!directives.includes("release") && !directives.includes("shutdown")) {
      const row = this.store.nextAssignment(assignmentKey);
      if (row) {
        const job = this.jobs.maybeGet(row.job_id);
        if (!job || isTerminalJobState(job.state)) {
          this.store.deleteAssignmentsForJob(row.job_id);
        } else {
          const oci = this.ociRuntimeRegistry?.(job.spec.runtime, job.spec.job.tenant)
            ?? { kind: "not-managed" as const };
          if (oci.kind === "blocked") {
            // Every blocked reason is intrinsic to the job (foreign tenant,
            // ambiguous/unqualified build identity), so re-placement onto
            // another worker can never admit it. Fail the job terminally:
            // drain/release here would re-place it and churn workers forever.
            await this.failBlockedJob(job, oci.reason, now);
          } else if (oci.kind === "pending" || oci.kind === "unavailable") {
            // Keep this exact assignment undelivered; BUILDING revisions and
            // CP Store faults may recover. Never churn leases or run without
            // a qualified OCI ticket. Recheck on a later heartbeat.
          } else if (oci.kind === "qualified" &&
              req.oci_runtime_protocol !== "rt003_dockerfile_oci_v1") {
            // Never deliver an RT003 OCI job to a legacy/unsupported worker:
            // it would strip the new field and silently run a host process.
            // No assignment is marked delivered. Release this incompatible
            // worker through the existing lease lifecycle for re-placement.
            directives.push("drain", "release");
          } else {
            assignment = await this.buildAssignment(
              job, row, assignmentKey, currentEpoch,
              oci.kind === "qualified" ? oci.ticket : null,
            );
            this.store.markAssignmentDelivered(assignmentKey, row.job_id);
          }
        }
      }
    }

    return {
      ack: true,
      epoch_ok: true,
      server_time: now,
      lease_expires_at: liveLease?.expires_at ?? null,
      assignment,
      directives,
    };
  }

  // ---------------------------------------------------------------------------
  // Status events (§15 worker-side half)
  // ---------------------------------------------------------------------------

  async statusEvent(ev: AgentStatusEvent, token: AgentTokenPayload): Promise<StatusAck> {
    this.assertEpoch(ev.lease_id, ev.epoch, token);
    const job = this.jobs.get(ev.job_id);
    if (job.attempt !== ev.job_attempt) {
      return { ack: true, ignored: `stale attempt ${ev.job_attempt}, job is on attempt ${job.attempt}` };
    }
    if (isTerminalJobState(job.state)) {
      return { ack: true, ignored: `job already ${job.state}` };
    }
    if (ev.runtime_cache_hit != null && job.placement_id) {
      this.evidence.update(job.placement_id, { runtime_cache_hit: ev.runtime_cache_hit, updated_at: ev.at });
    }

    switch (ev.phase) {
      case "Preparing":
        this.driveTo(job.job_id, "Preparing");
        break;
      case "Running":
        // N002 F1: the agent only reports Running AFTER the gate was installed,
        // exact-readback-verified and admitted — the persisted binding becomes
        // ready here. A gated job can never reach Running without the
        // node-side admission boundary having passed.
        this.driveTo(job.job_id, "Running");
        this.transitionGateForStatus(job, "ready", ev.at);
        break;
      case "Collecting":
        this.driveTo(job.job_id, "Collecting");
        break;
      case "Completed": {
        this.driveTo(job.job_id, "Collecting");
        const fresh = this.jobs.get(job.job_id);
        const result: JobResult = {
          state: "Completed",
          exit_code: ev.exit_code ?? 0,
          message: ev.message ?? null,
          artifacts: [],
          network_usage: null,
          cost: null,
          attempts: fresh.attempt,
          started_at: fresh.started_at,
          finished_at: ev.at,
        };
        this.jobs.transition(job.job_id, "Completed", { result });
        await this.handleTerminal(job.job_id, ev.at);
        break;
      }
      case "Failed": {
        const result: JobResult = {
          state: "Failed",
          exit_code: ev.exit_code ?? null,
          message: ev.message ?? null,
          artifacts: [],
          network_usage: null,
          cost: null,
          attempts: job.attempt,
          started_at: job.started_at,
          finished_at: ev.at,
        };
        this.jobs.transition(job.job_id, "Failed", { result });
        // A gate that never admitted (refusal before Running) records FAILED:
        // a ready binding that never ran the job would be a lie.
        if (job.state === "Preparing") {
          this.transitionGateForStatus(job, "failed", ev.at, ev.message ?? undefined);
        }
        await this.handleTerminal(job.job_id, ev.at);
        break;
      }
      case "Interrupted": {
        // §8.4: external side effects must NEVER auto-repeat; none/idempotent
        // may requeue (attempt+1) when policy allows — a fresh lease is placed.
        if (canAutoRetry(job.spec) && this.config.retryOnInterrupt) {
          this.jobs.requeueForRetry(job.job_id, {
            notBefore: addSeconds(ev.at, this.config.requeueBackoffSeconds * (job.attempt + 1)),
            reason: ev.message ?? "interrupted; requeued per §8.4",
          });
        } else {
          const result: JobResult = {
            state: "Interrupted",
            exit_code: ev.exit_code ?? null,
            message: ev.message ?? "interrupted; external side effects forbid auto retry (§8.4)",
            artifacts: [],
            network_usage: null,
            cost: null,
            attempts: job.attempt,
            started_at: job.started_at,
            finished_at: ev.at,
          };
          this.jobs.transition(job.job_id, "Interrupted", { result });
        }
        await this.handleTerminal(job.job_id, ev.at);
        break;
      }
    }
    return { ack: true };
  }

  // ---------------------------------------------------------------------------
  // Logs / artifacts / network accounting
  // ---------------------------------------------------------------------------

  /** Deduped by (job_id, seq); out-of-order chunks are tolerated (§11). */
  logChunks(chunks: LogChunk[], token: AgentTokenPayload): LogIngestResult {
    const epochCache = new Map<string, number>();
    let accepted = 0;
    let duplicates = 0;
    for (const c of chunks) {
      let current = epochCache.get(c.lease_id);
      if (current === undefined) {
        current = this.currentEpoch(c.lease_id, token);
        epochCache.set(c.lease_id, current);
      }
      if (token.epoch !== current || isStaleEpoch(c.epoch, current) || c.epoch !== token.epoch) {
        throw new EcfError("stale_epoch", `log epoch ${c.epoch} stale for ${c.lease_id} (current ${current})`);
      }
      if (this.store.insertLog({ job_id: c.job_id, seq: c.seq, stream: c.stream, text: c.text, at: c.at })) {
        accepted += 1;
      } else {
        duplicates += 1;
      }
    }
    return { accepted, duplicates };
  }

  artifactReady(ev: ArtifactReadyEvent, token: AgentTokenPayload): { ack: boolean; stored: boolean } {
    this.assertEpoch(ev.lease_id, ev.epoch, token);
    const stored = this.store.insertArtifact({
      id: ev.artifact_id,
      job_id: ev.job_id,
      kind: "artifact",
      uri: ev.uri,
      size_bytes: ev.size_bytes ?? null,
      sha256: ev.sha256 ?? null,
      content_type: null,
      created_at: ev.at,
    });
    return { ack: true, stored };
  }

  /**
   * Network byte accounting + hard budget (§10.5, AC4). The budget is a gate,
   * never a score: over-budget reports trigger the job's budget_action.
   */
  async networkReport(rep: NetworkReport, token: AgentTokenPayload): Promise<NetworkReportResponse> {
    this.assertEpoch(rep.lease_id, rep.epoch, token);
    const jobId =
      rep.job_id ??
      this.store.listJobsByLease(rep.lease_id).find((j) => !isTerminalJobState(j.state))?.job_id ??
      null;
    const estimatedCost = estimateNetworkCost(rep.external_bytes, rep.internal_bytes, this.config.networkCostModel);
    this.store.upsertNetworkUsage({
      job_id: jobId,
      lease_id: rep.lease_id,
      external_bytes: rep.external_bytes,
      internal_bytes: rep.internal_bytes,
      estimated_cost: estimatedCost,
      updated_at: rep.at,
    });
    if (!jobId) return { allowed: true, action: null, reason: null };
    const job = this.jobs.maybeGet(jobId);
    if (!job) return { allowed: true, action: null, reason: null };
    const usage: NetworkUsage = {
      external_bytes: rep.external_bytes,
      internal_bytes: rep.internal_bytes,
      by_category: {},
      estimated_cost: estimatedCost,
      updated_at: rep.at,
    };
    const verdict = evaluateNetworkBudget(job.spec.network, usage);
    if (verdict.allowed) return { allowed: true, action: null, reason: null };

    const action = verdict.action ?? "deny";
    if (action === "terminate" && canTransitionJob(job.state, "Cancelled")) {
      // AC4: hard budget with terminate → job cancelled and lease released.
      this.jobs.transition(job.job_id, "Cancelled", {
        result: {
          state: "Cancelled",
          exit_code: null,
          message: `network budget exceeded: ${verdict.reason ?? ""}`,
          artifacts: [],
          network_usage: usage,
          cost: null,
          attempts: job.attempt,
          started_at: job.started_at,
          finished_at: rep.at,
        },
      });
      await this.handleTerminal(job.job_id, rep.at);
    }
    // deny: the report is refused — gateway/agent must block further egress.
    // throttle: gateway/agent must rate-limit to the job's max_mbps.
    return { allowed: false, action, reason: verdict.reason ?? "network budget exceeded" };
  }

  // ---------------------------------------------------------------------------
  // M05 Worker SSH host-key trust (process-local, heartbeat-rehydrated)
  // ---------------------------------------------------------------------------

  /**
   * Bind one heartbeat-reported host PUBLIC key to the exact authenticated
   * agent/lease/epoch. Fail-closed semantics:
   * - an accepted heartbeat that reports NO key immediately invalidates the
   *   previous binding for this lease (R6 P1 — an unproven worker is a
   *   changed worker; freshness is never carried over);
   * - malformed keys are never cached (the transport schema already rejects
   *   them; this is defense in depth);
   * - a key that CHANGES under the same lease/epoch quarantines that
   *   lease/epoch (R6 P1) — the binding is dropped and no repeated report,
   *   not even a consistent one, can rebind until the epoch rolls over;
   * - the same fingerprint claimed by a second agent/lease is a duplicate —
   *   both bindings are dropped and BOTH implicated lease/epochs are
   *   quarantined (R7 P1): one more report cannot resolve the collision, so
   *   no report from either lease rebinds anything until its epoch rolls
   *   over;
   * - an epoch rollover on the same lease legitimately rebinds (the old epoch
   *   could never answer the reader anyway) and lifts the quarantine.
   */
  private bindWorkerHostKey(req: HeartbeatRequest, lease: LeaseRecord, now: Timestamp): void {
    const leaseId = lease.lease_id;
    const reported = req.worker_ssh_host_key;
    if (reported == null) {
      // R6 P1: absent report on an accepted heartbeat — drop any prior
      // binding for this lease immediately.
      const existing = this.workerHostKeys.get(leaseId);
      if (existing != null) this.dropWorkerHostKey(existing);
      return;
    }
    const parsed = parseSshEd25519PublicKey(reported);
    if (parsed === null) return; // malformed: never cached
    if (this.workerHostKeyQuarantine.get(leaseId) === lease.epoch) {
      // Quarantined lease/epoch: trust nothing, no matter how consistent the
      // repeated reports look; the binding stays absent until a new epoch.
      const existing = this.workerHostKeys.get(leaseId);
      if (existing != null) this.dropWorkerHostKey(existing);
      return;
    }
    const existing = this.workerHostKeys.get(leaseId);
    if (existing != null && existing.epoch === lease.epoch &&
        existing.fingerprint !== parsed.fingerprint) {
      // Key mismatch under the same fencing epoch: drop the binding and
      // quarantine this lease/epoch against any rebinding.
      this.workerHostKeyQuarantine.set(leaseId, lease.epoch);
      this.dropWorkerHostKey(existing);
      return;
    }
    if (this.workerHostKeyQuarantine.has(leaseId)) {
      // Epoch rollover past a quarantine is a fresh fencing generation.
      this.workerHostKeyQuarantine.delete(leaseId);
    }
    const holder = this.workerHostKeyFingerprints.get(parsed.fingerprint);
    if (holder != null && holder !== leaseId) {
      // One runtime host key reported by two different agents/leases: the
      // fact is untrustworthy for both, and one more report cannot resolve
      // the collision (R7 P1). Quarantine BOTH implicated lease/epochs and
      // drop both bindings — no report from either lease rebinds anything
      // while its collision epoch lives; only an epoch rollover re-opens
      // rebinding (fresh fencing generation under a verified identity).
      this.workerHostKeyQuarantine.set(leaseId, lease.epoch);
      const other = this.workerHostKeys.get(holder);
      if (other != null) {
        this.workerHostKeyQuarantine.set(other.lease_id, other.epoch);
        this.dropWorkerHostKey(other);
      }
      if (existing != null && existing !== other) this.dropWorkerHostKey(existing);
      return;
    }
    if (existing != null) this.dropWorkerHostKey(existing); // epoch rollover / rebind
    const record: WorkerHostKeyRecord = {
      agent_id: req.agent_id,
      lease_id: leaseId,
      epoch: lease.epoch,
      host_key_public: `${parsed.type} ${parsed.base64}`,
      fingerprint: parsed.fingerprint,
      reported_at: now,
    };
    this.workerHostKeys.set(leaseId, record);
    this.workerHostKeyFingerprints.set(record.fingerprint, leaseId);
    this.pruneWorkerHostKeys(now);
  }

  private dropWorkerHostKey(record: WorkerHostKeyRecord): void {
    if (this.workerHostKeys.get(record.lease_id) === record) {
      this.workerHostKeys.delete(record.lease_id);
    }
    if (this.workerHostKeyFingerprints.get(record.fingerprint) === record.lease_id) {
      this.workerHostKeyFingerprints.delete(record.fingerprint);
    }
  }

  /** Keep the process-local cache bounded: expired facts are pure garbage. */
  private pruneWorkerHostKeys(now: Timestamp): void {
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) return;
    for (const record of this.workerHostKeys.values()) {
      const reportedMs = Date.parse(record.reported_at);
      if (!Number.isFinite(reportedMs) || nowMs - reportedMs > this.workerHostKeyStalenessMs) {
        this.dropWorkerHostKey(record);
      }
    }
    // Quarantine entries only fence the epoch they were raised at: a lease
    // that rolled or vanished can never present that epoch again.
    for (const [leaseId, quarantinedEpoch] of this.workerHostKeyQuarantine) {
      const lease = this.leases.maybeGet(leaseId);
      if (lease == null || lease.epoch !== quarantinedEpoch) {
        this.workerHostKeyQuarantine.delete(leaseId);
      }
    }
  }

  /**
   * The only Worker SSH host-key read surface: the CURRENT binding for one
   * WORKER-purpose lease, live (Bound/Active), fresh within the staleness
   * window and still matching the lease's current fencing epoch. Everything
   * else (missing, stale, non-worker purpose, releasing/released lease, epoch
   * mismatch, control-plane restart) returns null and Worker SSH info fails
   * closed.
   */
  currentWorkerHostKey(leaseId: string): WorkerHostKeyRecord | null {
    const record = this.workerHostKeys.get(leaseId);
    if (record == null) return null;
    const nowMs = Date.parse(this.clock());
    const reportedMs = Date.parse(record.reported_at);
    if (!Number.isFinite(nowMs) || !Number.isFinite(reportedMs) ||
        nowMs - reportedMs > this.workerHostKeyStalenessMs) {
      return null; // stale: no fresh heartbeat rehydration within the window
    }
    const lease = this.leases.maybeGet(leaseId);
    if (lease == null || lease.purpose !== "worker" ||
        (lease.state !== "Bound" && lease.state !== "Active") ||
        lease.epoch !== record.epoch) {
      return null; // non-worker, non-live or epoch-rolled lease: fail closed
    }
    return record;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private currentEpoch(leaseKey: string | null, token: AgentTokenPayload): number {
    const lease = this.leases.maybeGet(leaseKey);
    if (lease) return lease.epoch;
    return this.store.getAgent(token.agent_id)?.epoch ?? token.epoch;
  }

  private assertEpoch(leaseKey: string | null, messageEpoch: number, token: AgentTokenPayload): void {
    if (token.lease_id !== "" && leaseKey !== null && token.lease_id !== leaseKey) {
      throw new EcfError("unauthorized", "agent token not valid for this lease");
    }
    const current = this.currentEpoch(leaseKey, token);
    if (token.epoch !== current || isStaleEpoch(messageEpoch, current) || messageEpoch !== token.epoch) {
      throw new EcfError("stale_epoch", `epoch ${messageEpoch} rejected (current ${current}) — agent must exit (§17.3)`);
    }
  }

  /** Queue delivery of Acquiring jobs bound to a live lease (§5/§14). */
  private enqueueAssignmentsForAcquiringJobs(leaseId: string, now: Timestamp): void {
    const existing = new Set(this.store.listAssignments(leaseId).map((a) => a.job_id));
    for (const job of this.store.listJobsByLease(leaseId)) {
      if (job.state === "Acquiring" && !existing.has(job.job_id)) {
        this.store.insertAssignment({ lease_id: leaseId, job_id: job.job_id, issued_at: now, delivered: false });
      }
    }
  }

  private attachedJobs(assignmentKey: string, runningJobId: string | null): JobRecord[] {    const out: JobRecord[] = [];
    const seen = new Set<string>();
    const push = (j: JobRecord | undefined): void => {
      if (j && !seen.has(j.job_id)) {
        seen.add(j.job_id);
        out.push(j);
      }
    };
    if (runningJobId) push(this.jobs.maybeGet(runningJobId));
    for (const a of this.store.listAssignments(assignmentKey)) push(this.jobs.maybeGet(a.job_id));
    for (const j of this.store.listJobsByLease(assignmentKey)) push(j);
    return out;
  }

  private async buildAssignment(
    job: JobRecord,
    row: AssignmentRecord,
    leaseKey: string,
    epoch: number,
    ociTicket: QualifiedOciRuntimeAssignment | null = null,
  ): Promise<JobAssignment> {
    // §16.3: task-scoped, short-lived storage credentials per job.
    const artifactPrefix = `jobs/${job.job_id}/`;
    const creds = (await this.storageCredentialsFactory?.(job, artifactPrefix)) ?? null;
    const runtime = this.runtimeRegistry
      ? (this.runtimeRegistry(job.spec.runtime, job.spec.job.tenant) ?? null)
      : null;
    const runtimeRevision = this.runtimeIdentityRegistry
      ? (this.runtimeIdentityRegistry(job.spec.runtime, job.spec.job.tenant, job.job_id) ?? null)
      : null;
    // N002 F1: deterministic gate intent + WRITE-AHEAD enforcement binding.
    // The intent (spec.network + topology + enforcer identity) is exactly what
    // the agent's deterministic compiler consumes, so both sides reproduce the
    // SAME policy_revision; the binding persists through the D003 store before
    // delivery and is transitioned with lease/assignment state.
    const gate = this.config.gate
      ? this.buildGateIntent(job, leaseKey, epoch)
      : null;
    return {
      assignment_id: `${job.job_id}:a${job.attempt}`,
      job_id: job.job_id,
      job_attempt: job.attempt,
      lease_id: leaseKey,
      epoch,
      issued_at: row.issued_at,
      spec: job.spec,
      runtime,
      runtime_revision: runtimeRevision,
      ...(ociTicket != null ? { oci_runtime: ociTicket } : {}),
      storage_credentials: creds,
      artifact_prefix: artifactPrefix,
      network: job.spec.network,
      gate,
    };
  }

  /**
   * Deterministic gate intent for one assignment + write-ahead binding row.
   * Any compile refusal (frozen N001 validation, e.g. an unsupported
   * max_external_cost) fails the delivery CLOSED — no assignment is handed
   * to a worker that the gate cannot enforce for.
   */
  private buildGateIntent(job: JobRecord, leaseKey: string, epoch: number): JobAssignment["gate"] {
    const gate = this.config.gate;
    if (!gate) return null;
    const topology = JobGateTopologySchema.parse({
      seq: gateSeqForJob(job.job_id),
      resolverIps: gate.resolverIps,
      proxyEndpoints: gate.proxyEndpoints,
      internalCidrs: gate.internalCidrs,
      metadataEndpoints: gate.metadataEndpoints,
    });
    const enforcer = EnforcerIdentitySchema.parse({
      enforcerId: gate.enforcerId,
      enforcerRevision: gate.enforcerRevision,
      heartbeatTimeoutMs: gate.heartbeatTimeoutMs,
    });
    // Compile EXACTLY what the agent will compile (frozen N001 validation
    // included) — a refusal here means the job must never be delivered.
    const policy = compileEgressPolicy(job.spec.network);
    const revision = policyRevisionDigest(policy, topology, enforcer);
    const veth = jobGateVethNames(topology.seq);
    const addrs = jobGateAddrs(topology.seq);
    const now = this.clock();
    this.store.upsertEnforcementBinding({
      job_id: job.job_id,
      lease_id: leaseKey,
      epoch,
      policy_revision: revision,
      enforcer_id: enforcer.enforcerId,
      enforcer_revision: enforcer.enforcerRevision,
      netns_name: jobGateNetnsName({ jobId: job.job_id, leaseId: leaseKey, epoch }),
      veth_host: veth.host,
      veth_job: veth.job,
      job_addr_cidr: addrs.jobCidr,
      job_gateway: addrs.gateway,
      status: "installing",
      last_reason: null,
      created_at: now,
      updated_at: now,
    });
    return { topology, enforcer };
  }

  /**
   * N002 F1: drive the persisted enforcement binding with assignment state.
   * ready: the agent crossed the node-side admission boundary (Running);
   * stale: job terminal with a ready binding (released after turnover);
   * failed: never admitted (refusal before Running).
   */
  private transitionGateForStatus(job: JobRecord, target: "ready" | "stale" | "failed", at: Timestamp, reason?: string): void {
    const live = this.store.findLiveEnforcementBinding(job.job_id);
    if (!live) return;
    try {
      this.store.transitionEnforcementBinding(
        live.job_id,
        live.lease_id,
        live.epoch,
        target,
        reason ?? `assignment ${target}`,
        at,
      );
    } catch (err) {
      // A conflicting binding transition must never break the job status path;
      // the binding keeps its fail-closed previous state and the discrepancy
      // stays visible in last_reason on the next legal transition attempt.
      this.warnGateTransition(job.job_id, target, err);
    }
  }

  private warnGateTransition(jobId: string, target: string, err: unknown): void {
    // Silent-swallow avoidance: the conflict is rethrowable evidence, recorded
    // on the binding row where reconciliation can find it.
    const live = this.store.findLiveEnforcementBinding(jobId);
    if (live) {
      try {
        this.store.transitionEnforcementBinding(
          live.job_id,
          live.lease_id,
          live.epoch,
          live.status,
          `gate transition to ${target} rejected: ${err instanceof Error ? err.message : String(err)}`,
        );
      } catch {
        /* nothing more can be done without breaking the status path */
      }
    }
  }

  /** Walk a job forward along Acquiring→Preparing→Running→Collecting. */
  private driveTo(jobId: string, target: "Preparing" | "Running" | "Collecting"): void {
    const job = this.jobs.get(jobId);
    const from = WORKER_PATH.indexOf(job.state as (typeof WORKER_PATH)[number]);
    const to = WORKER_PATH.indexOf(target);
    if (from < 0 || from >= to) return;
    for (let i = from + 1; i <= to; i += 1) {
      this.jobs.transition(jobId, WORKER_PATH[i] as JobState);
    }
  }

  private async finalizeCancelled(job: JobRecord, now: Timestamp): Promise<void> {
    if (!canTransitionJob(job.state, "Cancelled")) return; // e.g. Collecting finishes first
    this.jobs.transition(job.job_id, "Cancelled", {
      result: {
        state: "Cancelled",
        exit_code: null,
        message: "cancelled by request",
        artifacts: [],
        network_usage: null,
        cost: null,
        attempts: job.attempt,
        started_at: job.started_at,
        finished_at: now,
      },
    });
    await this.handleTerminal(job.job_id, now);
  }

  private async failBlockedJob(job: JobRecord, reason: string, now: Timestamp): Promise<void> {
    if (!canTransitionJob(job.state, "Failed")) return;
    this.jobs.transition(job.job_id, "Failed", {
      result: {
        state: "Failed",
        exit_code: null,
        message: `v0.6 OCI runtime admission blocked: ${reason}`,
        artifacts: [],
        network_usage: null,
        cost: null,
        attempts: job.attempt,
        started_at: job.started_at,
        finished_at: now,
      },
    });
    await this.handleTerminal(job.job_id, now);
  }

  /**
   * v0.6-only reconciliation of OCI assignments after capacity loss or timeout.
   * A release by the generic lease sweeper does not reconcile its attached
   * Acquiring jobs; never let those reference a Released elastic lease.
   *
   * The global Job age (not each lease attempt's age) bounds repeat placement
   * of still-BUILDING images and paid elastic capacity. A delivered or
   * multiple/ambiguous assignment is never automatically retried here.
   * Existing §8.4 side-effect restrictions remain authoritative.
   */
  async reapUndeliveredOci(now: Timestamp): Promise<number> {
    if (!this.ociRuntimeRegistry) return 0; // v0.5.1 is untouched
    const maxMs = (this.config.v06OciPendingMaxSeconds ?? 900) * 1_000;
    let count = 0;
    for (const job of this.store.listJobs({ state: "Acquiring" })) {
      if (job.cancel_requested) continue; // existing cancellation reaper owns it
      const assignments = this.store.findAssignmentsForJob(job.job_id);
      const provenUndelivered = assignments.length === 1 && !assignments[0]!.delivered;
      const oci = this.ociRuntimeRegistry(job.spec.runtime, job.spec.job.tenant);
      if (oci.kind === "not-managed") continue;
      const lease = job.lease_id ? this.leases.maybeGet(job.lease_id) : undefined;
      const releasedElastic = lease?.resource_class === "elastic" && lease.state === "Released";
      const pending = oci.kind === "pending" || oci.kind === "unavailable";
      const elapsed = Date.parse(now) - Date.parse(job.created_at);
      // A delivered assignment can have an effect in flight. Never terminate
      // or replay it solely because OCI admission is reported unavailable.
      const timedOut = pending && (provenUndelivered || assignments.length === 0) &&
        Number.isFinite(elapsed) && elapsed >= maxMs;
      if (!releasedElastic && !timedOut) continue;

      if (releasedElastic && !provenUndelivered && !timedOut) {
        // No assignment row (worker never booted) OR delivered/ambiguous row:
        // terminalize the lost-owner job but never infer that retry is safe.
        this.jobs.transition(job.job_id, "Interrupted", {
          result: {
            state: "Interrupted", exit_code: null,
            message: "v0.6 OCI elastic lease released without proven-undelivered assignment",
            artifacts: [], attempts: job.attempt, started_at: job.started_at, finished_at: now,
          },
        });
        await this.handleTerminal(job.job_id, now);
      } else if (releasedElastic && !timedOut && provenUndelivered && canAutoRetry(job.spec)) {
        // One PROVEN undelivered assignment: no effect has been dispatched.
        // A fresh attempt obtains a new lease, epoch and assignment identity.
        this.jobs.requeueForRetry(job.job_id, {
          notBefore: addSeconds(now, this.config.requeueBackoffSeconds * (job.attempt + 1)),
          reason: `v0.6 OCI undelivered assignment lost elastic lease ${job.lease_id}`,
        });
        if (job.placement_id) {
          this.evidence.update(job.placement_id, { outcome_state: "Queued", updated_at: now });
        }
      } else {
        // Timeout or external-side-effect policy: final admission failure.
        await this.failBlockedJob(job, timedOut
          ? "OCI_PENDING_ADMISSION_TIMEOUT"
          : "OCI_UNDELIVERED_ELASTIC_LEASE_RELEASED", now);
      }
      count++;
    }
    return count;
  }

  /**
   * Cancel-flag reaper (§15). Heartbeats consume `cancel_requested` only for
   * jobs whose owner is actively reporting; a job cancelled while its
   * assignment is pending behind a busy or not-yet-booted agent (e.g. an
   * elastic lease with no worker heartbeating yet) would otherwise stick in
   * Acquiring forever — reproduced live in the admin-flow verification.
   * Periodic sweep semantics:
   * - Acquiring/Preparing + flag → Cancelled now (assignment dropped, capacity
   *   or lease released via handleTerminal);
   * - Running + flag → left for the heartbeat drain UNLESS the owning agent is
   *   stale (no heartbeat within `staleAfterMs`) → Cancelled (dead owner).
   * Returns how many jobs were finalized this sweep.
   */
  async reapCancellations(now: Timestamp, staleAfterMs = 60_000): Promise<number> {
    const candidates = this.store
      .listJobs({ state: ["Acquiring", "Preparing", "Running"] })
      .filter((j) => j.cancel_requested);
    let count = 0;
    for (const job of candidates) {
      if (job.state === "Running") {
        // Owner freshness resolution: fixed-pool lease resource_id (node id) →
        // assignment row (pool jobs carry no lease; rows are keyed by node id)
        // → lease id (elastic agent heartbeats under its lease id).
        const lease = this.leases.maybeGet(job.lease_id);
        let ownerKey: string | null | undefined =
          lease?.resource_class === "fixed_pool" && lease.resource_id ? lease.resource_id : job.lease_id;
        if (!ownerKey) {
          ownerKey = this.store.findAssignmentsForJob(job.job_id)[0]?.lease_id ?? null;
        }
        const agent = ownerKey ? this.store.findAgentByLease(ownerKey) : undefined;
        const lastSeenMs = agent ? Date.parse(agent.last_seen) : Number.NaN;
        if (Number.isFinite(lastSeenMs) && Date.parse(now) - lastSeenMs < staleAfterMs) {
          continue; // a live owner will drain it via the heartbeat path
        }
      }
      await this.finalizeCancelled(job, now);
      count++;
    }
    return count;
  }

  /**
   * Terminal cleanup: drop pending assignments, refresh evidence (outcome,
   * actual usage/cost — §19/AC10) and give compute back (pool capacity or
   * elastic lease release; §17.6 release is idempotent).
   */
  private async handleTerminal(jobId: string, at: Timestamp): Promise<void> {
    const job = this.jobs.get(jobId);
    this.store.deleteAssignmentsForJob(jobId);
    // N002 F1 lease/assignment lifecycle tie: a terminal job releases its gate
    // binding — ready → stale (released after turnover); a binding that never
    // admitted (still installing) is recorded failed, never stale-as-ready.
    const live = this.store.findLiveEnforcementBinding(jobId);
    if (live) {
      this.transitionGateForStatus(job, live.status === "ready" ? "stale" : "failed", at, "job terminal; gate released");
    }

    const ev = job.placement_id ? this.evidence.get(job.placement_id) : undefined;
    const usageRow = job.lease_id
      ? this.store.getNetworkUsageByLease(job.lease_id)
      : this.store.getNetworkUsageByJob(jobId);
    const usage: NetworkUsage | null = usageRow
      ? {
          external_bytes: usageRow.external_bytes,
          internal_bytes: usageRow.internal_bytes,
          by_category: {},
          estimated_cost: usageRow.estimated_cost,
          updated_at: usageRow.updated_at,
        }
      : null;

    if (job.placement_id) {
      let cost: CostBreakdown | null = job.result?.cost ?? null;
      const est = ev?.decision.estimated_cost;
      if (!cost && est) {
        // Actual compute is unknown post-hoc; keep the estimate and meter network for real (§20).
        cost = sumBreakdown({
          compute: est.compute,
          disk: est.disk,
          storage: est.storage,
          network: usage ? estimateNetworkCost(usage.external_bytes, usage.internal_bytes, this.config.networkCostModel) : est.network,
          runtime_materialization: est.runtime_materialization,
          retry: est.retry,
        });
      }
      this.evidence.update(job.placement_id, { outcome_state: job.state, usage, cost, updated_at: at });
    }

    const selected = ev?.decision.selected;
    if (selected && selected.kind === "fixed_pool") {
      this.pool.release(selected.node_id, selected.vcpu, selected.memory_gib);
      return;
    }
    const lease: LeaseRecord | undefined = this.leases.maybeGet(job.lease_id);
    if (lease && lease.state !== "Released" && lease.state !== "Releasing") {
      await this.leases.release(lease.lease_id);
    }
  }
}
