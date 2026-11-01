/**
 * Woodpecker autoscaler (§14, §21 M7): queue-driven desired agent count →
 * ECF agent leases (one lease = one woodpecker AGENT, never one workflow) →
 * bootstrap woodpecker-agent → idle timeout → release.
 *
 * E6/AC9 evidence: every tick appends a complete audit entry (queue snapshot,
 * desired/current accounting, acquisitions, releases with reasons, skips,
 * decision reasons) to an in-memory log and an optional injectable sink —
 * this is the exact-lease-accounting trail.
 */
import { z } from "zod";
import { DEFAULT_EGRESS_CLASS, EcfError, EgressClassSchema, IsolationSchema, sha256Hex } from "@ecf/contracts";
import { isAgentTokenUnavailableDetails, scopeQueueInfo, type AgentTokenUnavailableDetails } from "./client.ts";
import type { QueueInfo, WpAgent, WoodpeckerClient } from "./client.ts";
import { buildBootstrap } from "./bootstrap.ts";
import { COUNTED_LEASE_STATES, type AcquireAgentLeaseRequest, type AgentLeaseInfo, type EcfLeaseClient } from "./types.ts";
import { errorMessage } from "./http.ts";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * §21 M7 single-workflow concurrency per agent: every pending or running
 * workflow needs its own agent. waitingOnDeps is NOT counted — those
 * workflows enter the queue only after their dependencies complete.
 */
export const DEFAULT_DESIRED_FROM_QUEUE = (q: QueueInfo): number => q.pending + q.running;

export const AgentResourcesSchema = z
  .object({
    cpu: z.number().int().min(1).default(2),
    memoryGib: z.number().positive().default(4),
  })
  .prefault({});
export type AgentResources = z.infer<typeof AgentResourcesSchema>;

export const AutoScalerConfigSchema = z
  .object({
    /** Woodpecker server URL the scaler calls (queue/agents API). */
    serverUrl: z.string().min(1).nullish(),
    /**
     * URL agents use for WOODPECKER_SERVER — may differ from serverUrl when
     * agents run inside containers (localhost there is the container itself;
     * use the docker bridge/host address). Defaults to serverUrl.
     */
    agentServerUrl: z.string().min(1).nullish(),
    /** Digest-pinned agent image (G3): `woodpeckerci/woodpecker-agent:vX.Y.Z@sha256:<64 hex>`. */
    agentImage: z.string().min(1),
    egressClass: EgressClassSchema.default(DEFAULT_EGRESS_CLASS),
    minAgents: z.number().int().min(0).default(0),
    maxAgents: z.number().int().min(0).default(8),
    idleTimeoutSeconds: z.number().int().positive().default(300),
    /** Lease TTL in seconds — acquire max_seconds (§17 expiry/deadman). */
    leaseTtlSeconds: z.number().int().positive().default(3600),
    agentResources: AgentResourcesSchema,
    scaleIntervalMs: z.number().int().positive().default(15_000),
    /** Idempotency-key window; defaults to scaleIntervalMs when nullish. */
    acquireWindowMs: z.number().int().positive().nullish(),
    agentNamePrefix: z.string().min(1).default("ecf-wp"),
    /** Exact workflow labels that this Cell may provision for (never wildcard). */
    selector: z.record(z.string(), z.string()).nullish(),
    /** Advertised agent labels generated from the SAME Cell configuration. */
    workerLabels: z.record(z.string(), z.string()).nullish(),
    /**
     * §14 fallback token pool: used when the installed Woodpecker version has
     * no POST /api/agents. Tokens are consumed in order, one per agent.
     */
    preProvisionedTokens: z.array(z.string().min(1)).default([]),
    interruptible: z.boolean().default(true),
    isolation: IsolationSchema.default("vm_or_trusted_pool"),
    /** Extra env for the agent container (ECF_ALLOWLIST, proxies, backend...). */
    env: z.record(z.string(), z.string()).default({}),
    maxAuditEntries: z.number().int().positive().default(1000),
  })
  .refine((c) => c.maxAgents >= c.minAgents, { message: "maxAgents must be >= minAgents" })
  .superRefine((c, ctx) => {
    if (c.selector == null) return; // Legacy deployments without a Cell preserve their behavior.
    const keys = ["backend", "cell", "managed-by"];
    if (keys.some((key) => !c.selector?.[key])) {
      ctx.addIssue({ code: "custom", message: "Cell selector must explicitly bind backend, cell, managed-by" });
    }
    for (const [key, value] of Object.entries(c.selector)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key) || !value || /[=,*\n\r]/.test(value)) {
        ctx.addIssue({ code: "custom", message: "Cell selector keys/values must be concrete non-wildcard labels" });
      }
      if (c.workerLabels?.[key] !== value) {
        ctx.addIssue({ code: "custom", message: `Cell workerLabels mismatch selector at ${key}` });
      }
    }
    if (c.workerLabels == null ||
        Object.entries(c.workerLabels).some(([k, v]) => /[,=\n\r]/.test(k + v) || !v) ||
        Object.entries(c.workerLabels).some(([k, v]) => c.selector?.[k] !== v)) {
      ctx.addIssue({ code: "custom", message: "Cell worker labels must exactly match the full selector and be encodable as comma-separated pairs" });
    }
    if (c.env.WOODPECKER_AGENT_LABELS != null) {
      ctx.addIssue({ code: "custom", message: "Cell agent labels are generated from workerLabels, not overridden through env" });
    }
    if (c.preProvisionedTokens.length > 0) {
      ctx.addIssue({ code: "custom", message: "Cell-scoped agents require server-side filters; pre-provisioned token fallback is not permitted" });
    }
  });
export type AutoScalerConfig = z.infer<typeof AutoScalerConfigSchema>;

// ---------------------------------------------------------------------------
// Pure decision math (no I/O) — verified directly by tests (E6)
// ---------------------------------------------------------------------------

export interface ScaleDecisionConfig {
  desiredFromQueue: (q: QueueInfo) => number;
  minAgents: number;
  maxAgents: number;
  idleTimeoutSeconds: number;
}

export type LeaseActivitySource =
  | "idle_since"
  | "recent_contact"
  | "stale_contact"
  | "booting"
  | "no_signal"
  | "workflows_running"
  | "quiescent_agent"
  | "never_worked";

export interface LeaseActivity {
  busy: boolean;
  /** Epoch ms since which the lease has been idle; undefined when busy. */
  idleSinceMs?: number;
  source: LeaseActivitySource;
}

/**
 * Busy/idle classification for a lease.
 *
 * Authoritative signal: `idle_since`, maintained by the control plane from
 * node-agent heartbeats (contracts HeartbeatRequest.idle_since — present only
 * while the agent is idle). Fallback when absent: the Woodpecker agent's
 * `last_contact` mapped by agent_name — an agent that contacted the server
 * within idleTimeout could be running a workflow → busy (never released);
 * an agent silent for longer is treated as idle since its last contact.
 * No signal at all → conservatively busy.
 */
export function classifyLease(
  lease: AgentLeaseInfo,
  wpAgents: readonly WpAgent[],
  nowMs: number,
  idleTimeoutSeconds: number,
  queueRunning = 0,
): LeaseActivity {
  // Real queue ownership is stronger than a potentially stale idle heartbeat.
  // Evaluate it before idle_since to avoid releasing an actually busy agent.
  if (queueRunning > 0) return { busy: true, source: "workflows_running" };
  if (lease.idle_since != null) {
    const t = Date.parse(lease.idle_since);
    if (!Number.isNaN(t)) return { busy: false, idleSinceMs: t, source: "idle_since" };
  }
  if (lease.state === "Acquiring") return { busy: true, source: "booting" };

  const agent = lease.agent_name != null ? wpAgents.find((a) => a.name === lease.agent_name) : undefined;
  const createdAtMs = Number.isNaN(Date.parse(lease.created_at)) ? nowMs : Date.parse(lease.created_at);
  const idleWindowMs = idleTimeoutSeconds * 1000;

  if (agent == null) {
    if (lease.state === "Bound") {
      // Booting protection is time-boxed: a pool lease whose agent never
      // registered with Woodpecker within the idle window is dead weight
      // (live-verified: pool-path leases stay Bound — no dedicated heartbeat
      // ever flips them to Active).
      if (nowMs - createdAtMs < idleWindowMs) return { busy: true, source: "booting" };
      return { busy: false, idleSinceMs: createdAtMs, source: "never_worked" };
    }
    return { busy: true, source: "no_signal" };
  }

  // Legacy mode conservatively passes the global running count here;
  // Cell mode has already proven an exact agent name from task metadata.

  const contactMs = (agent.lastContactUnix ?? 0) * 1000;
  const workMs = (agent.lastWorkUnix ?? 0) * 1000;
  const connected = contactMs > 0 && nowMs - contactMs <= idleWindowMs * 2;
  if (!connected) {
    // Agent vanished/stopped: idle since its last sign of life.
    return { busy: false, idleSinceMs: Math.max(workMs, contactMs, createdAtMs), source: "stale_contact" };
  }
  // Connected and quiescent (NOTE: a healthy idle agent keeps last_contact
  // fresh by polling — contact freshness is NOT a busy signal). Idle since the
  // last workflow, or since creation when it never ran one.
  return {
    busy: false,
    idleSinceMs: workMs > 0 ? workMs : createdAtMs,
    source: workMs > 0 ? "quiescent_agent" : "never_worked",
  };
}

export interface ScaleDecision {
  desired: number;
  current: number;
  deficit: number;
  surplus: number;
  /** How many new leases to acquire this tick. */
  toAcquire: number;
  /** lease_ids to release, most-idle first. Only idle-expired; never busy. */
  toRelease: string[];
  /** Per-lease release reason for the audit trail. */
  releaseReasons: Record<string, string>;
  reasons: string[];
}

/**
 * Pure scale-decision math (§14 autoscaler semantics):
 * 1. desired = clamp(desiredFromQueue(queue), minAgents, maxAgents);
 * 2. current = leases in {Acquiring, Bound, Active} + in-flight acquires;
 * 3. deficit → acquire;
 * 4. release = idle-expired leases only (idle ≥ idleTimeoutSeconds, most idle
 *    first), never busy ones, never below the minAgents floor. A surplus does
 *    NOT force-release still-fresh idle leases — §21 M7's release trigger is
 *    the idle timeout, which keeps warm agents through bursty queues.
 */
export function computeScaleDecision(
  queue: QueueInfo,
  leases: readonly AgentLeaseInfo[],
  inFlight: number,
  config: ScaleDecisionConfig,
  nowMs: number,
  wpAgents: readonly WpAgent[] = [],
): ScaleDecision {
  const reasons: string[] = [];
  const rawDesired = config.desiredFromQueue(queue);
  const desired = Math.max(config.minAgents, Math.min(config.maxAgents, Math.floor(rawDesired)));
  reasons.push(
    `queue pending=${queue.pending} running=${queue.running} waitingOnDeps=${queue.waitingOnDeps} -> desired ${desired} (raw ${rawDesired}, clamp [${config.minAgents}, ${config.maxAgents}])`,
  );

  const counted = leases.filter((l) => COUNTED_LEASE_STATES.includes(l.state));
  const current = counted.length + inFlight;
  const deficit = Math.max(0, desired - current);
  const surplus = Math.max(0, current - desired);
  reasons.push(`current ${current} = counted leases ${counted.length} + in-flight ${inFlight}; deficit ${deficit}; surplus ${surplus}`);
  if (deficit > 0) reasons.push(`acquire ${deficit} lease(s)`);

  const expired: { leaseId: string; idleForS: number; source: LeaseActivitySource }[] = [];
  for (const lease of counted) {
    // In scoped mode only a workflow attributed to THIS lease's agent is busy.
    // A foreign Cell's run, or another own Cell agent's run, cannot pin this lease.
    const runningForLease =
      queue.runningAgentNames === undefined
        ? queue.running
        : lease.agent_name && queue.runningAgentNames.includes(lease.agent_name)
          ? 1
          : 0;
    const activity = classifyLease(lease, wpAgents, nowMs, config.idleTimeoutSeconds, runningForLease);
    if (activity.busy || activity.idleSinceMs === undefined) continue;
    const idleForS = (nowMs - activity.idleSinceMs) / 1000;
    if (idleForS >= config.idleTimeoutSeconds) {
      expired.push({ leaseId: lease.lease_id, idleForS: Math.floor(idleForS), source: activity.source });
    }
  }
  expired.sort((a, b) => b.idleForS - a.idleForS); // most idle first

  const floorCap = Math.max(0, counted.length - config.minAgents);
  const selected = expired.slice(0, floorCap);
  if (expired.length > selected.length) {
    reasons.push(`min floor: releases capped ${expired.length} -> ${selected.length} (minAgents=${config.minAgents})`);
  }
  if (surplus > selected.length) {
    reasons.push(`surplus ${surplus} not force-released: only idle-expired leases are eligible (M7 idle-timeout release)`);
  }
  const releaseReasons: Record<string, string> = {};
  for (const s of selected) {
    releaseReasons[s.leaseId] = `idle_timeout: idle ${s.idleForS}s >= ${config.idleTimeoutSeconds}s (source: ${s.source})`;
  }
  if (selected.length > 0) {
    reasons.push(`release ${selected.length} idle-expired lease(s): ${selected.map((s) => s.leaseId).join(", ")}`);
  }
  return {
    desired,
    current,
    deficit,
    surplus,
    toAcquire: deficit,
    toRelease: selected.map((s) => s.leaseId),
    releaseReasons,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// Deterministic idempotency keys / agent names
// ---------------------------------------------------------------------------

/**
 * Acquire idempotency key scheme: `wp:{yyyymmddHH}:{slotHash}` where
 * - `yyyymmddHH` is the human-readable UTC hour bucket of the tick, and
 * - `slotHash` = sha256("ecf-wp-autoscale-v1:{window}:{slotIndex}")[0..16),
 *   with `window` = floor(nowMs / windowMs) as the tick-window counter and
 *   `slotIndex` the acquire index within the tick's deficit.
 *
 * Same window + same deficit ⇒ identical keys ⇒ the control plane dedupes
 * retries (§17.1-style write-ahead idempotency, AC8). A new window advances
 * the counter so later ticks can acquire again.
 */
export function acquireIdempotencyKey(nowMs: number, slotIndex: number, windowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const hour = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}`;
  const window = Math.floor(nowMs / windowMs);
  const slotHash = sha256Hex(`ecf-wp-autoscale-v1:${window}:${slotIndex}`).slice(0, 16);
  return `wp:${hour}:${slotHash}`;
}

/** Deterministic agent-name suffix: same key ⇒ same agent name (retry-safe). */
export function agentShortId(idempotencyKey: string): string {
  return sha256Hex(`ecf-wp-agent-name-v1:${idempotencyKey}`).slice(0, 8);
}

// ---------------------------------------------------------------------------
// Audit (E6 exact lease accounting / AC9 evidence trail)
// ---------------------------------------------------------------------------

export interface ScaleAuditEntry {
  /** ISO-8601 UTC. */
  at: string;
  /** Queue snapshot; null when the tick failed before reading the queue. */
  queue: QueueInfo | null;
  desired: number;
  current: number;
  deficit: number;
  surplus: number;
  /** In-flight acquire count at the END of the tick. */
  in_flight: number;
  acquired: { lease_id: string; idempotency_key: string; agent_name: string }[];
  released: { lease_id: string; reason: string }[];
  skipped: { idempotency_key?: string; lease_id?: string; agent_name?: string; reason: string }[];
  reasons: string[];
  error: string | null;
}

export type AuditSink = (entry: ScaleAuditEntry) => void;

// ---------------------------------------------------------------------------
// AutoScaler
// ---------------------------------------------------------------------------

export interface AutoScalerOptions {
  woodpecker: WoodpeckerClient;
  leases: EcfLeaseClient;
  /** Parsed with AutoScalerConfigSchema. */
  config?: unknown;
  /** Defaults to pending + running (§21 M7 single-workflow concurrency). */
  desiredFromQueue?: (q: QueueInfo) => number;
  /** Injectable clock (epoch ms). */
  nowMs?: () => number;
  /** Injectable audit sink; entries also accumulate in getAuditLog(). */
  auditSink?: AuditSink;
  /**
   * Woodpecker admin token source. Secrets are injected here instead of the
   * config object so they never appear in config dumps or the audit trail
   * (P9/§16.2). The scaler itself talks to Woodpecker only through the
   * injected WoodpeckerClient (which carries its own token); this field is
   * kept for the composition root's convenience.
   */
  adminTokenSource?: () => string | Promise<string>;
}

interface InFlightEntry {
  leaseId: string;
  agentName: string;
  sinceMs: number;
}

export class AutoScaler {
  readonly config: AutoScalerConfig;
  /** Tick interval for runAutoScaler (loop.ts). */
  readonly intervalMs: number;
  readonly adminTokenSource?: () => string | Promise<string>;

  private readonly woodpecker: WoodpeckerClient;
  private readonly leases: EcfLeaseClient;
  private readonly desiredFromQueue: (q: QueueInfo) => number;
  private readonly now: () => number;
  private readonly auditSink?: AuditSink;
  private readonly audit: ScaleAuditEntry[] = [];
  /** Acquires issued but not yet visible in listAgentLeases, by idempotency key. */
  private readonly inFlight = new Map<string, InFlightEntry>();
  private tokenCursor = 0;

  constructor(opts: AutoScalerOptions) {
    try {
      this.config = AutoScalerConfigSchema.parse(opts.config);
    } catch (err) {
      throw new EcfError("validation", `invalid autoscaler config: ${errorMessage(err)}`, err);
    }
    this.woodpecker = opts.woodpecker;
    this.leases = opts.leases;
    this.desiredFromQueue = opts.desiredFromQueue ?? DEFAULT_DESIRED_FROM_QUEUE;
    this.now = opts.nowMs ?? Date.now;
    this.auditSink = opts.auditSink;
    this.adminTokenSource = opts.adminTokenSource;
    this.intervalMs = this.config.scaleIntervalMs;
  }

  getAuditLog(): readonly ScaleAuditEntry[] {
    return this.audit;
  }

  /** Number of acquires issued but not yet seen in the control-plane listing. */
  inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Record a failed tick (called by the loop so errors stay in the evidence trail). */
  auditError(error: unknown): ScaleAuditEntry {
    const entry: ScaleAuditEntry = {
      at: isoFrom(this.now()),
      queue: null,
      desired: 0,
      current: 0,
      deficit: 0,
      surplus: 0,
      in_flight: this.inFlight.size,
      acquired: [],
      released: [],
      skipped: [],
      reasons: [`tick_error: ${errorMessage(error)}`],
      error: errorMessage(error),
    };
    this.pushAudit(entry);
    return entry;
  }

  /** One autoscaler tick (§14 control loop). Returns the audit entry. */
  async tick(): Promise<ScaleAuditEntry> {
    const nowMs = this.now();
    const [globalQueue, leases, wpAgents] = await Promise.all([
      this.woodpecker.getQueueInfo(this.config.selector ? { includeTasks: true } : undefined),
      this.leases.listAgentLeases("woodpecker"),
      this.woodpecker.listAgents(),
    ]);
    // Scoped Cell admission is all-or-nothing: incomplete labels, missing task
    // arrays or unbound running tasks freeze both paid acquire and release.
    const queue = this.config.selector
      ? scopeQueueInfo(globalQueue, this.config.selector, wpAgents)
      : globalQueue;
    const reasons: string[] = this.reconcileInFlight(leases, nowMs);

    const decision = computeScaleDecision(
      queue,
      leases,
      this.inFlight.size,
      {
        desiredFromQueue: this.desiredFromQueue,
        minAgents: this.config.minAgents,
        maxAgents: this.config.maxAgents,
        idleTimeoutSeconds: this.config.idleTimeoutSeconds,
      },
      nowMs,
      wpAgents,
    );
    reasons.push(...decision.reasons);

    const acquired: ScaleAuditEntry["acquired"] = [];
    const released: ScaleAuditEntry["released"] = [];
    const skipped: ScaleAuditEntry["skipped"] = [];
    const windowMs = this.config.acquireWindowMs ?? this.config.scaleIntervalMs;

    for (let i = 0; i < decision.toAcquire; i++) {
      const key = acquireIdempotencyKey(nowMs, i, windowMs);
      const agentName = `${this.config.agentNamePrefix}-${agentShortId(key)}`;
      if (this.inFlight.has(key)) {
        skipped.push({ idempotency_key: key, agent_name: agentName, reason: "already in-flight in this acquire window" });
        continue;
      }
      if (this.config.serverUrl == null) {
        skipped.push({ idempotency_key: key, agent_name: agentName, reason: "serverUrl not configured; cannot build bootstrap" });
        continue;
      }

      // Agent token: POST /api/agents when supported, else the pre-provisioned
      // pool (§14 fallback for Woodpecker versions without agent creation).
      let token: string;
      let createdAgentId: number | undefined;
      try {
        const serverFilters = this.config.selector
          ? Object.fromEntries(Object.entries(this.config.selector).map(([k, v]) => [`!${k}`, v]))
          : undefined;
        const created = await this.woodpecker.createAgent(agentName, serverFilters);
        token = created.token;
        createdAgentId = created.id;
      } catch (err) {
        // F-E02: deterministic-name conflict — a same-named record exists but
        // its one-time token is lost. Reconcile (never create a twin, never
        // invent a token): drop the orphan when no live lease carries the
        // name, so the next tick can create fresh.
        if (err instanceof EcfError && err.code === "conflict" && isAgentTokenUnavailableDetails(err.details)) {
          const reason = await this.reconcileTokenlessAgent(agentName, err.details);
          skipped.push({ idempotency_key: key, agent_name: agentName, reason });
          continue;
        }
        if (!(err instanceof EcfError) || err.code !== "not_found") {
          skipped.push({ idempotency_key: key, agent_name: agentName, reason: `createAgent failed: ${errorMessage(err)}` });
          continue;
        }
        // Never fall back to a token without immutable server-enforced Cell
        // filters, even when an agent could self-advertise matching labels.
        if (this.config.selector) {
          skipped.push({ idempotency_key: key, agent_name: agentName, reason: "Cell-scoped agent API unavailable; server filters required" });
          continue;
        }
        const preToken = this.config.preProvisionedTokens[this.tokenCursor];
        if (preToken === undefined) {
          skipped.push({
            idempotency_key: key,
            agent_name: agentName,
            reason: "agent creation unsupported and preProvisionedTokens pool exhausted",
          });
          continue;
        }
        this.tokenCursor++;
        token = preToken;
        reasons.push(`createAgent unsupported; using pre-provisioned token #${this.tokenCursor - 1} for ${agentName}`);
      }

      let req: AcquireAgentLeaseRequest;
      try {
        const bootstrap = buildBootstrap({
          woodpeckerServer: this.config.agentServerUrl ?? this.config.serverUrl,
          agentImage: this.config.agentImage,
          agentName,
          token,
          egressClass: this.config.egressClass,
          env: this.config.selector
            ? {
                ...this.config.env,
                WOODPECKER_AGENT_LABELS: Object.entries(this.config.workerLabels ?? {})
                  .map(([key, value]) => `${key}=${value}`)
                  .join(","),
              }
            : this.config.env,
        });
        req = {
          idempotency_key: key,
          agent_name: agentName,
          cpu: this.config.agentResources.cpu,
          memory_gib: this.config.agentResources.memoryGib,
          max_seconds: this.config.leaseTtlSeconds,
          interruptible: this.config.interruptible,
          isolation: this.config.isolation,
          purpose: "woodpecker",
          bootstrap,
        };
      } catch (err) {
        skipped.push({ idempotency_key: key, agent_name: agentName, reason: `bootstrap build failed: ${errorMessage(err)}` });
        continue;
      }

      try {
        const { lease_id } = await this.leases.acquireAgentLease(req);
        this.inFlight.set(key, { leaseId: lease_id, agentName, sinceMs: nowMs });
        acquired.push({ lease_id, idempotency_key: key, agent_name: agentName });
        reasons.push(`acquired lease ${lease_id} for agent ${agentName} (key ${key})`);
      } catch (err) {
        // Roll the just-created agent record back so retry loops (one fresh
        // agent per failed acquire attempt) do not accumulate never-contacted
        // orphans in the Woodpecker agent list — BUT only when no live lease
        // carries this agent, AND only when the record at that id still names
        // this agent (F-E02: never delete the wrong same-named record). A
        // client timeout does not mean the CP failed: the acquire can complete
        // server-side, and deleting the token would orphan the booted VM
        // (live-observed: agent auth "individual agent not found by token" →
        // restart loop → stuck pending workflow).
        if (createdAgentId !== undefined) {
          let liveLease = false;
          try {
            liveLease = (await this.leases.listAgentLeases("woodpecker")).some(
              (l) => l.agent_name === agentName && l.state !== "Released" && l.state !== "Failed" && l.state !== "Lost",
            );
          } catch {
            // listing failed: prefer NOT deleting (safer for the live VM)
            liveLease = true;
          }
          if (!liveLease) {
            const stillOurs = await this.woodpecker
              .listAgents()
              .then((agents) => agents.some((a) => a.id === createdAgentId && a.name === agentName))
              .catch(() => false);
            const rolled =
              stillOurs !== true
                ? false
                : await this.woodpecker
                    .deleteAgent(createdAgentId)
                    .then(() => true)
                    .catch(() => false);
            reasons.push(
              rolled
                ? `rolled back woodpecker agent record ${agentName} (#${createdAgentId}) after failed acquire`
                : stillOurs !== true
                  ? `WARNING: could not roll back woodpecker agent record ${agentName} (#${createdAgentId}) — record absent or renamed, not deleting by id alone`
                  : `WARNING: could not roll back woodpecker agent record ${agentName} (#${createdAgentId})`,
            );
          } else {
            reasons.push(`kept woodpecker agent record ${agentName} (#${createdAgentId}) — live lease exists despite acquire error`);
          }
        }
        skipped.push({ idempotency_key: key, agent_name: agentName, reason: `acquire failed: ${errorMessage(err)}` });
      }
    }

    for (const leaseId of decision.toRelease) {
      const reason = decision.releaseReasons[leaseId] ?? "idle_timeout";
      try {
        await this.leases.releaseLease(leaseId, reason);
        released.push({ lease_id: leaseId, reason });
        for (const [key, entry] of [...this.inFlight]) {
          if (entry.leaseId === leaseId) this.inFlight.delete(key);
        }
        // The lease is gone — the server-side agent record for it is now an
        // orphan (the VM is terminating); delete it so the agent list reflects
        // only live leases. Matched by name, so this also works after a scaler
        // restart — but ONLY when exactly one record carries the name (F-E02:
        // with same-named duplicates the owner is ambiguous and deleting the
        // first match could remove the wrong agent). Best-effort.
        const agentName = leases.find((l) => l.lease_id === leaseId)?.agent_name ?? null;
        const nameMatches = agentName != null ? wpAgents.filter((a) => a.name === agentName) : [];
        if (agentName != null && nameMatches.length === 1) {
          const wpAgent = nameMatches[0];
          if (wpAgent != null) {
            const deleted = await this.woodpecker
              .deleteAgent(wpAgent.id)
              .then(() => true)
              .catch(() => false);
            reasons.push(
              deleted
                ? `deleted woodpecker agent record ${wpAgent.name} (#${wpAgent.id}) with lease ${leaseId}`
                : `WARNING: could not delete woodpecker agent record ${wpAgent.name} (#${wpAgent.id})`,
            );
          }
        } else if (agentName != null && nameMatches.length > 1) {
          const ids = nameMatches.map((m) => `#${m.id}`).join(", #");
          reasons.push(
            `WARNING: ${nameMatches.length} same-named woodpecker agent records for ${agentName} (${ids}) — owner ambiguous, none deleted; reconciliation required`,
          );
        }
      } catch (err) {
        skipped.push({ lease_id: leaseId, reason: `release failed: ${errorMessage(err)}` });
      }
    }

    const entry: ScaleAuditEntry = {
      at: isoFrom(nowMs),
      queue,
      desired: decision.desired,
      current: decision.current,
      deficit: decision.deficit,
      surplus: decision.surplus,
      in_flight: this.inFlight.size,
      acquired,
      released,
      skipped,
      reasons,
      error: null,
    };
    this.pushAudit(entry);
    return entry;
  }

  /**
   * F-E02 reconciliation for a deterministic-name conflict (record exists,
   * one-time token unavailable): delete the stale record ONLY when no live
   * lease carries the name and exactly one same-named record exists at the
   * hinted id. Otherwise keep it and say so truthfully — the autoscaler never
   * deletes a possibly-live agent, never invents a token, never creates a twin.
   * Returns the audit reason.
   */
  private async reconcileTokenlessAgent(agentName: string, details: AgentTokenUnavailableDetails): Promise<string> {
    let liveLease: boolean;
    try {
      const leases = await this.leases.listAgentLeases("woodpecker");
      liveLease = leases.some(
        (l) => l.agent_name === agentName && l.state !== "Released" && l.state !== "Failed" && l.state !== "Lost",
      );
    } catch {
      liveLease = true; // listing failed: prefer NOT deleting (safer for live VMs)
    }
    if (liveLease) {
      return (
        `createAgent conflict: agent ${agentName} (#${details.agent_id}) exists without a retrievable token and ` +
        "a live lease carries the name — record kept, slot skipped (reconciliation required)"
      );
    }
    const sameNamed = await this.woodpecker
      .listAgents()
      .then((agents) => agents.filter((a) => a.name === agentName))
      .catch(() => null);
    if (sameNamed == null) {
      return (
        `createAgent conflict: agent ${agentName} (#${details.agent_id}) kept — reconciliation listing failed ` +
        "(no token available, no twin created)"
      );
    }
    if (sameNamed.length !== 1 || sameNamed[0]?.id !== details.agent_id) {
      return (
        `createAgent conflict: ${agentName} has ${sameNamed.length} same-named record(s), expected exactly #${details.agent_id} — ` +
        "owner ambiguous, nothing deleted; reconciliation required"
      );
    }
    const deleted = await this.woodpecker
      .deleteAgent(details.agent_id)
      .then(() => true)
      .catch(() => false);
    return deleted
      ? `reconciled: deleted stale same-named agent record ${agentName} (#${details.agent_id}) — no live lease carries the name; the next tick retries the create`
      : `createAgent conflict: could not delete stale record ${agentName} (#${details.agent_id}) — kept, reconciliation still required`;
  }

  /** Drop in-flight entries whose lease has materialized in the listing. */
  private reconcileInFlight(leases: readonly AgentLeaseInfo[], nowMs: number): string[] {
    const reasons: string[] = [];
    const listed = new Set(leases.map((l) => l.lease_id));
    const ttlMs = this.config.leaseTtlSeconds * 1000;
    for (const [key, entry] of [...this.inFlight]) {
      if (listed.has(entry.leaseId)) {
        this.inFlight.delete(key);
      } else if (nowMs - entry.sinceMs > ttlMs) {
        this.inFlight.delete(key);
        reasons.push(
          `in-flight acquire ${key} (lease ${entry.leaseId}) never materialized within leaseTtlSeconds; dropped from accounting`,
        );
      }
    }
    return reasons;
  }

  private pushAudit(entry: ScaleAuditEntry): void {
    this.audit.push(entry);
    const max = this.config.maxAuditEntries;
    if (this.audit.length > max) this.audit.splice(0, this.audit.length - max);
    this.auditSink?.(entry);
  }
}

function isoFrom(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
