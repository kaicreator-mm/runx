/**
 * Woodpecker server API client (§14 Woodpecker Integration).
 *
 * Wire shapes are normalized inside this adapter. v0.3 W001 pins compatibility
 * evidence to Woodpecker v3.18.1 while retaining explicitly tested legacy
 * numeric queue counters where they are unambiguous.
 *
 * Endpoints used:
 * - GET  /api/queue/info  -> queue task arrays + stats in v3.18.1
 * - GET  /api/agents      -> agent objects (admin token)
 * - POST /api/agents      -> creates an agent; response carries its `token`
 * - DELETE /api/agents/:id -> removes an ECF-created server-side record
 */
import { z } from "zod";
import { EcfError } from "@ecf/contracts";
import {
  defaultSleeper,
  requestJson,
  zparse,
  errorMessage,
  type AdminTokenSource,
  type FetchLike,
  type Sleeper,
} from "./http.ts";

// ---------------------------------------------------------------------------
// Normalized shapes
// ---------------------------------------------------------------------------

export interface QueueInfo {
  pending: number;
  running: number;
  waitingOnDeps: number;
  /** Raw task arrays are private control-loop inputs; counts alone cannot prove scoped demand. */
  pendingTasks?: readonly unknown[];
  runningTasks?: readonly unknown[];
  /** Present only after Cell selection; prevents a foreign/other agent's job from locking every lease. */
  runningAgentNames?: readonly string[];
  paused?: boolean;
}

/** Server-enforced workflow-label selection; agent self-reported labels are not an authorization boundary. */
export type QueueSelector = Readonly<Record<string, string>>;

const ScopedQueueTaskSchema = z.object({
  labels: z.record(z.string(), z.string()),
  agent_id: z.number().int().nonnegative().nullish(),
  agent_name: z.string().nullish(),
});

/**
 * Fail closed when the queue response cannot prove each live task's labels.
 * Legacy numeric-only counters remain readable, but never authorize scoped
 * Cell acquisition or a potentially unsafe scale-down.
 */
export function scopeQueueInfo(queue: QueueInfo, selector: QueueSelector, agents: readonly WpAgent[]): QueueInfo {
  if (Object.keys(selector).length === 0 || Object.values(selector).some((v) => !v || v === "*")) {
    throw new EcfError("validation", "Cell selector must pin non-wildcard backend/cell/managed-by labels");
  }
  if (queue.paused) throw new EcfError("provider_error", "Woodpecker queue paused: scoped scaling held");
  const read = (items: readonly unknown[] | undefined, count: number, lane: string) => {
    if (!items || items.length !== count) {
      throw new EcfError("provider_error", `Woodpecker ${lane} task detail missing/inconsistent; scoped scaling held`);
    }
    return items.map((raw) => {
      const parsed = ScopedQueueTaskSchema.safeParse(raw);
      if (!parsed.success) {
        throw new EcfError("provider_error", `Woodpecker ${lane} task missing trusted label metadata; scoped scaling held`);
      }
      return parsed.data;
    });
  };
  const pending = read(queue.pendingTasks, queue.pending, "pending");
  const running = read(queue.runningTasks, queue.running, "running");
  const matches = (labels: Record<string, string>) => Object.entries(selector).every(([key, value]) => labels[key] === value);
  const ownPending = pending.filter((task) => matches(task.labels));
  const ownRunning = running.filter((task) => matches(task.labels));
  const ownAgentNames = ownRunning.map((task) => {
    const fromId = task.agent_id == null ? undefined : agents.find((agent) => agent.id === task.agent_id)?.name;
    if (task.agent_id != null && !fromId) {
      throw new EcfError("provider_error", "own-Cell running task refers to unknown agent id");
    }
    if (task.agent_name && fromId && task.agent_name !== fromId) {
      throw new EcfError("provider_error", "own-Cell running task has inconsistent agent identity");
    }
    const name = task.agent_name || fromId;
    if (!name) throw new EcfError("provider_error", "own-Cell running task has no proven agent attribution");
    return name;
  });
  return {
    pending: ownPending.length,
    running: ownRunning.length,
    waitingOnDeps: 0,
    pendingTasks: ownPending,
    runningTasks: ownRunning,
    runningAgentNames: ownAgentNames,
    paused: false,
  };
}

export interface WpAgent {
  id: number;
  name: string;
  /** Unix seconds of the agent's last contact with the Woodpecker server. */
  lastContactUnix?: number;
  /** Unix seconds of the agent's last completed workflow (0/absent = never). */
  lastWorkUnix?: number;
  platform?: string;
  backend?: string;
  capacity?: number;
}

export interface CreatedAgent {
  id: number;
  token: string;
}

// ---------------------------------------------------------------------------
// Wire schemas + normalization
// ---------------------------------------------------------------------------

// Woodpecker 3.18.1 authority (upstream pinned by W001): queue endpoints expose
// pending/running/waiting_on_deps task arrays and stats counters. Nil slices can
// serialize as null. Older explicitly supported shapes used numeric counters.
// Never treat a missing/unknown counter shape as zero demand: each normalized
// counter must have an explicit top-level value or the corresponding stats
// counter, otherwise the payload fails closed as provider_error via zparse.
const QueueCounterWireSchema = z.union([z.number().int().nonnegative(), z.array(z.unknown()), z.null()]);

const QueueInfoWireSchema = z
  .object({
    pending: QueueCounterWireSchema.optional(),
    running: QueueCounterWireSchema.optional(),
    waiting_on_deps: QueueCounterWireSchema.optional(),
    waitingOnDeps: QueueCounterWireSchema.optional(),
    paused: z.boolean().optional(),
    stats: z
      .object({
        worker_count: z.number().int().nonnegative().nullish(),
        pending_count: z.number().int().nonnegative().nullish(),
        running_count: z.number().int().nonnegative().nullish(),
        waiting_on_deps_count: z.number().int().nonnegative().nullish(),
      })
      .nullish(),
  })
  .refine((wire) =>
    !Array.isArray(wire.pending) || wire.stats?.pending_count == null ||
    wire.pending.length === wire.stats.pending_count,
    { message: "pending task list/stats count mismatch" },
  )
  .refine((wire) =>
    !Array.isArray(wire.running) || wire.stats?.running_count == null ||
    wire.running.length === wire.stats.running_count,
    { message: "running task list/stats count mismatch" },
  )
  .refine((wire) => wire.pending !== undefined || wire.stats?.pending_count != null, {
    message: "queue payload missing pending counter/task list",
  })
  .refine((wire) => wire.running !== undefined || wire.stats?.running_count != null, {
    message: "queue payload missing running counter/task list",
  })
  .refine(
    (wire) =>
      wire.waiting_on_deps !== undefined ||
      wire.waitingOnDeps !== undefined ||
      wire.stats?.waiting_on_deps_count != null,
    { message: "queue payload missing waiting_on_deps counter/task list" },
  );

function queueCount(value: number | unknown[] | null | undefined, fromStats: number | null | undefined): number {
  if (typeof value === "number") return value;
  if (Array.isArray(value)) return value.length;
  if (value === null && fromStats == null) return 0;
  if (fromStats != null) return fromStats;
  // QueueInfoWireSchema guarantees this branch is unreachable for accepted
  // payloads. Keep the function total without silently accepting malformed raw
  // responses at the schema boundary.
  throw new EcfError("provider_error", "woodpecker queue counter missing after validation");
}

export function parseQueueInfo(raw: unknown, options: { includeTasks?: boolean } = {}): QueueInfo {
  const wire = zparse(QueueInfoWireSchema, raw, "queue info");
  return {
    pending: queueCount(wire.pending, wire.stats?.pending_count),
    running: queueCount(wire.running, wire.stats?.running_count),
    waitingOnDeps: queueCount(wire.waitingOnDeps ?? wire.waiting_on_deps, wire.stats?.waiting_on_deps_count),
    ...(options.includeTasks
      ? {
          pendingTasks: Array.isArray(wire.pending) ? wire.pending : wire.pending === null ? [] : undefined,
          runningTasks: Array.isArray(wire.running) ? wire.running : wire.running === null ? [] : undefined,
          paused: wire.paused,
        }
      : {}),
  };
}

const WpAgentWireSchema = z.object({
  id: z.number().int(),
  name: z.string().nullish(),
  hostname: z.string().nullish(),
  /** Woodpecker reports unix seconds here. */
  last_contact: z.number().nullish(),
  lastContactUnix: z.number().nullish(),
  /** Unix seconds of the last workflow this agent ran. */
  last_work: z.number().nullish(),
  lastWorkUnix: z.number().nullish(),
  platform: z.string().nullish(),
  backend: z.string().nullish(),
  capacity: z.number().int().nullish(),
});

export function parseWpAgent(raw: unknown): WpAgent {
  const wire = zparse(WpAgentWireSchema, raw, "woodpecker agent");
  const lastContactUnix = wire.lastContactUnix ?? wire.last_contact ?? undefined;
  const lastWorkUnix = wire.lastWorkUnix ?? wire.last_work ?? undefined;
  return {
    id: wire.id,
    name: wire.name ?? wire.hostname ?? `agent-${wire.id}`,
    lastContactUnix,
    lastWorkUnix,
    platform: wire.platform ?? undefined,
    backend: wire.backend ?? undefined,
    capacity: wire.capacity ?? undefined,
  };
}

const CreatedAgentWireSchema = z.object({
  id: z.number().int(),
  /** Woodpecker returns the new agent's token only on creation. */
  token: z.string().min(1),
});

export function parseCreatedAgent(raw: unknown): CreatedAgent {
  return zparse(CreatedAgentWireSchema, raw, "created agent");
}

// ---------------------------------------------------------------------------
// Deterministic createAgent reconciliation (F-E02)
// ---------------------------------------------------------------------------

/** Details carried by the "record exists, token unavailable" conflict. */
export interface AgentTokenUnavailableDetails {
  agent_id: number;
  agent_name: string;
  reconciliation: "token_unavailable";
}

export function isAgentTokenUnavailableDetails(value: unknown): value is AgentTokenUnavailableDetails {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as AgentTokenUnavailableDetails).reconciliation === "token_unavailable" &&
    typeof (value as AgentTokenUnavailableDetails).agent_id === "number" &&
    typeof (value as AgentTokenUnavailableDetails).agent_name === "string"
  );
}

/** Truthful outcome when a same-named record exists but its one-time token is lost. */
export function agentTokenUnavailableError(agentId: number, agentName: string, cause: string): EcfError {
  return new EcfError(
    "conflict",
    `woodpecker agent record ${agentName} (#${agentId}) already exists but its one-time token is unavailable — reconciliation required (no twin will be created): ${cause}`,
    { agent_id: agentId, agent_name: agentName, reconciliation: "token_unavailable" } satisfies AgentTokenUnavailableDetails,
  );
}

// ---------------------------------------------------------------------------
// Client interface
// ---------------------------------------------------------------------------

export interface WoodpeckerClient {
  /** GET /api/queue/info, normalized. */
  getQueueInfo(options?: { includeTasks?: boolean }): Promise<QueueInfo>;
  /** GET /api/agents (requires admin token). */
  listAgents(): Promise<WpAgent[]>;
  /** POST /api/agents; response contains the one-time agent token. */
  createAgent(name: string, filters?: QueueSelector): Promise<CreatedAgent>;
  /** DELETE /api/agents/:id for ECF-created server-side state. */
  deleteAgent(id: number): Promise<void>;
}

// ---------------------------------------------------------------------------
// HTTP implementation
// ---------------------------------------------------------------------------

export interface HttpWoodpeckerClientOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  sleeper?: Sleeper;
}

export class HttpWoodpeckerClient implements WoodpeckerClient {
  private readonly baseUrl: string;
  private readonly token: AdminTokenSource;
  private readonly fetchImpl: FetchLike;
  private readonly opts: HttpWoodpeckerClientOptions;

  constructor(baseUrl: string, adminToken: AdminTokenSource, fetchImpl?: FetchLike, opts: HttpWoodpeckerClientOptions = {}) {
    if (!baseUrl) throw new EcfError("validation", "HttpWoodpeckerClient: baseUrl is required");
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = adminToken;
    this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.opts = opts;
  }

  getQueueInfo(options?: { includeTasks?: boolean }): Promise<QueueInfo> {
    return requestJson(this.fetchImpl, this.baseUrl, "/api/queue/info", this.token, (raw) => parseQueueInfo(raw, options), {
      ...this.opts,
      api: "woodpecker",
    });
  }

  listAgents(): Promise<WpAgent[]> {
    return requestJson(
      this.fetchImpl,
      this.baseUrl,
      "/api/agents",
      this.token,
      // Some 3.x stores serialize an empty list as literal null; normalize only
      // this explicitly known empty representation, not arbitrary shapes.
      (raw) => (zparse(z.array(z.unknown()).nullable(), raw, "agents list") ?? []).map(parseWpAgent),
      { ...this.opts, api: "woodpecker" },
    );
  }

  /**
   * POST /api/agents with deterministic-name reconciliation (F-E02).
   *
   * The agent token is returned exactly once, at creation, and Woodpecker does
   * not dedupe POSTs by name — so this mutation is NEVER blindly retried:
   * - list-before-create: an existing same-named record cannot yield its token
   *   again → a truthful "conflict / token unavailable" outcome (the caller
   *   reconciles: delete the orphan when no live lease carries the name);
   * - an ambiguous outcome (5xx / network error / timeout / unparseable
   *   response) re-lists by the deterministic name: if the server committed,
   *   the same truthful conflict is raised — no twin is ever minted; if the
   *   listing proves the create never landed, the original error surfaces and
   *   the next tick retries cleanly.
   */
  async createAgent(name: string, filters?: QueueSelector): Promise<CreatedAgent> {
    const preExisting = await this.findAgentNamed(name);
    if (preExisting != null) {
      throw agentTokenUnavailableError(preExisting.id, name, "found by list-before-create");
    }
    let created: CreatedAgent;
    try {
      created = await requestJson(this.fetchImpl, this.baseUrl, "/api/agents", this.token, (raw) => {
        const agent = parseCreatedAgent(raw);
        if (filters != null) {
          // The official API echoes persisted server-side filters. Never
          // hand a credential to a Cell VM when filters were dropped/drifted.
          const actual = zparse(z.object({ filters: z.record(z.string(), z.string()) }), raw, "agent server filters").filters;
          const expectedEntries = Object.entries(filters).sort(([a], [b]) => a.localeCompare(b));
          const actualEntries = Object.entries(actual).sort(([a], [b]) => a.localeCompare(b));
          if (JSON.stringify(actualEntries) !== JSON.stringify(expectedEntries)) {
            throw new EcfError("provider_error", "woodpecker agent server filters mismatch; refusing Cell worker token");
          }
        }
        return agent;
      }, {
        method: "POST",
        body: { name, ...(filters ? { filters } : {}) },
        ...this.opts,
        idempotent: false,
        api: "woodpecker",
      });
    } catch (err) {
      if (!(err instanceof EcfError)) throw err;
      // A 404/405 ("endpoint not supported") is a definitive, unambiguous
      // answer — surface it for the pre-provisioned-token fallback.
      if (err.code === "not_found") throw err;
      if (err.code === "validation" || err.code === "unauthorized" || err.code === "conflict") throw err;
      // provider_error / internal: the outcome is ambiguous — the create may
      // or may not have committed. Reconcile against the server by name.
      let twin: WpAgent | null = null;
      try {
        twin = await this.findAgentNamed(name);
      } catch (listErr) {
        throw new EcfError(
          "provider_error",
          `woodpecker createAgent outcome ambiguous (${err.message}) and reconciliation listing failed: ${errorMessage(listErr)}`,
        );
      }
      if (twin != null) throw agentTokenUnavailableError(twin.id, name, "ambiguous create outcome committed server-side");
      // Proven not created: the original failure is the truthful answer.
      throw err;
    }
    return created;
  }

  deleteAgent(id: number): Promise<void> {
    return requestJson(this.fetchImpl, this.baseUrl, `/api/agents/${id}`, this.token, () => undefined, {
      method: "DELETE",
      ...this.opts,
      api: "woodpecker",
    });
  }

  /** Exact-name lookup used for deterministic createAgent reconciliation. */
  private async findAgentNamed(name: string): Promise<WpAgent | null> {
    const agents = await this.listAgents();
    return agents.find((a) => a.name === name) ?? null;
  }
}

// ---------------------------------------------------------------------------
// Fake for tests
// ---------------------------------------------------------------------------

export class FakeWoodpeckerClient implements WoodpeckerClient {
  createAgentUnsupported = false;
  tokenForName: (name: string) => string = (name) => `fake-token-${name}`;
  readonly calls: { method: "getQueueInfo" | "listAgents" | "createAgent" | "deleteAgent"; args?: unknown[] }[] = [];

  private queueRaw: unknown = { pending: 0, running: 0, waiting_on_deps: 0 };
  private agentList: WpAgent[] = [];
  private nextAgentId = 1;

  setQueue(q: { pending?: number; running?: number; waiting_on_deps?: number; waitingOnDeps?: number }): void {
    this.queueRaw = {
      pending: q.pending ?? 0,
      running: q.running ?? 0,
      waiting_on_deps: q.waiting_on_deps ?? q.waitingOnDeps ?? 0,
    };
  }

  /** Test-only raw Woodpecker queue; scoped behavior must prove each task from real arrays. */
  setQueueRaw(raw: unknown): void {
    this.queueRaw = raw;
  }

  setAgents(agents: WpAgent[]): void {
    this.agentList = agents.map((a) => ({ ...a }));
  }

  addAgent(agent: Omit<WpAgent, "id"> & { id?: number }): void {
    this.agentList.push({ ...agent, id: agent.id ?? this.nextAgentId++ });
  }

  touchAgent(name: string, lastContactUnix: number): void {
    const agent = this.agentList.find((a) => a.name === name);
    if (agent) agent.lastContactUnix = lastContactUnix;
  }

  setLastWork(name: string, lastWorkUnix: number): void {
    const agent = this.agentList.find((a) => a.name === name);
    if (agent) agent.lastWorkUnix = lastWorkUnix;
  }

  async getQueueInfo(options?: { includeTasks?: boolean }): Promise<QueueInfo> {
    this.calls.push({ method: "getQueueInfo" });
    return parseQueueInfo(this.queueRaw, options);
  }

  async listAgents(): Promise<WpAgent[]> {
    this.calls.push({ method: "listAgents" });
    return this.agentList.map((a) => ({ ...a }));
  }

  async createAgent(name: string, filters?: QueueSelector): Promise<CreatedAgent> {
    this.calls.push({ method: "createAgent", args: filters ? [name, filters] : [name] });
    if (this.createAgentUnsupported) {
      throw new EcfError("not_found", "POST /api/agents not supported by this Woodpecker version");
    }
    // Same contract as the HTTP client (F-E02): a same-named record cannot
    // yield its one-time token again — conflict, never a fabricated replay.
    const existing = this.agentList.find((a) => a.name === name);
    if (existing) throw agentTokenUnavailableError(existing.id, name, "fake: record already exists");
    const id = this.nextAgentId++;
    this.agentList.push({ id, name });
    return { id, token: this.tokenForName(name) };
  }

  async deleteAgent(id: number): Promise<void> {
    this.calls.push({ method: "deleteAgent", args: [id] });
    const i = this.agentList.findIndex((a) => a.id === id);
    if (i >= 0) this.agentList.splice(i, 1);
  }
}

export { defaultSleeper, errorMessage };
