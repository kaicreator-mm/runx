/**
 * Woodpecker server API client (§14 Woodpecker Integration).
 *
 * Wire shapes are the real Woodpecker v2 REST API (snake_case); schemas here
 * accept snake_case AND camelCase and normalize to camelCase for the scaler.
 *
 * Endpoints used:
 * - GET  /api/queue/info  -> { pending, running, waiting_on_deps }
 * - GET  /api/agents      -> agent objects (admin token)
 * - POST /api/agents      -> creates an agent; response carries its `token`
 *
 * §14 fallback: when the installed Woodpecker version lacks agent creation,
 * POST /api/agents answers 404/405 -> EcfError("not_found"). AutoScaler then
 * falls back to a pre-provisioned agent token pool injected via config
 * (AutoScalerConfigSchema.preProvisionedTokens).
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
// Wire schemas + normalization (accept snake_case, emit camelCase)
// ---------------------------------------------------------------------------

// Woodpecker 3.8 live shapes (observed 2026-09):
//  - queue empty:   {"pending":null,"running":null,"waiting_on_deps":null,"stats":{"pending_count":0,...}}
//  - queue nonempty:{"pending":[{task objects}],"running":[...],...,"stats":{"pending_count":N,...}}
//  - legacy 2.x:    {"pending":N,"running":N,"waiting_on_deps":N}
// Accept number | array (length = count) | null (fall back to stats counters).
const QueueCounterWireSchema = z.union([z.number().int().nonnegative(), z.array(z.unknown()), z.null()]);

const QueueInfoWireSchema = z.object({
  pending: QueueCounterWireSchema.nullish(),
  running: QueueCounterWireSchema.nullish(),
  waiting_on_deps: QueueCounterWireSchema.nullish(),
  waitingOnDeps: QueueCounterWireSchema.nullish(),
  stats: z
    .object({
      worker_count: z.number().int().nonnegative().nullish(),
      pending_count: z.number().int().nonnegative().nullish(),
      running_count: z.number().int().nonnegative().nullish(),
      waiting_on_deps_count: z.number().int().nonnegative().nullish(),
    })
    .nullish(),
});

function queueCount(value: number | unknown[] | null | undefined, fromStats: number | null | undefined): number {
  if (typeof value === "number") return value;
  if (Array.isArray(value)) return value.length;
  return fromStats ?? 0;
}

export function parseQueueInfo(raw: unknown): QueueInfo {
  const wire = zparse(QueueInfoWireSchema, raw, "queue info");
  return {
    pending: queueCount(wire.pending, wire.stats?.pending_count),
    running: queueCount(wire.running, wire.stats?.running_count),
    waitingOnDeps: queueCount(wire.waitingOnDeps ?? wire.waiting_on_deps, wire.stats?.waiting_on_deps_count),
  };
}

const WpAgentWireSchema = z.object({
  id: z.number().int(),
  name: z.string().nullish(),
  hostname: z.string().nullish(),
  /** Woodpecker reports unix seconds here. */
  last_contact: z.number().nullish(),
  lastContactUnix: z.number().nullish(),
  /** Unix seconds of the last workflow this agent ran (live 3.8 field). */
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
// Client interface
// ---------------------------------------------------------------------------

export interface WoodpeckerClient {
  /** GET /api/queue/info, normalized. */
  getQueueInfo(): Promise<QueueInfo>;
  /** GET /api/agents (requires admin token). */
  listAgents(): Promise<WpAgent[]>;
  /**
   * POST /api/agents. Throws EcfError("not_found") when the server does not
   * support agent creation — callers fall back to pre-provisioned tokens (§14).
   */
  createAgent(name: string): Promise<CreatedAgent>;
  /**
   * DELETE /api/agents/:id — removes the server-side agent record when its
   * lease is released (or the acquire that created it failed), so retry loops
   * do not accumulate never-contacted orphan records. Best-effort by callers.
   */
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

  getQueueInfo(): Promise<QueueInfo> {
    return requestJson(this.fetchImpl, this.baseUrl, "/api/queue/info", this.token, parseQueueInfo, {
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
      // Woodpecker 3.8 returns literal `null` (not []) when no agents exist.
      (raw) => (zparse(z.array(z.unknown()).nullable(), raw, "agents list") ?? []).map(parseWpAgent),
      { ...this.opts, api: "woodpecker" },
    );
  }

  createAgent(name: string): Promise<CreatedAgent> {
    return requestJson(this.fetchImpl, this.baseUrl, "/api/agents", this.token, parseCreatedAgent, {
      method: "POST",
      body: { name },
      ...this.opts,
      api: "woodpecker",
    });
  }

  deleteAgent(id: number): Promise<void> {
    // 204 No Content; a JSON body is not expected — treat any 2xx as void.
    return requestJson(this.fetchImpl, this.baseUrl, `/api/agents/${id}`, this.token, () => undefined, {
      method: "DELETE",
      ...this.opts,
      api: "woodpecker",
    });
  }
}

// ---------------------------------------------------------------------------
// Fake for tests (exported for later cross-package e2e use)
// ---------------------------------------------------------------------------

/**
 * In-memory Woodpecker server fake. Queue depths are settable (snake_case or
 * camelCase — normalization goes through the same wire schema as the HTTP
 * client), the agents list is controllable, and createAgent returns
 * deterministic tokens (`fake-token-<name>`). Records every call.
 */
export class FakeWoodpeckerClient implements WoodpeckerClient {
  /** Set to true to simulate a Woodpecker version without POST /api/agents. */
  createAgentUnsupported = false;
  /** Deterministic token factory; override for special tests. */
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

  /** Set the last-workflow timestamp (idle detection signal on live 3.x). */
  setLastWork(name: string, lastWorkUnix: number): void {
    const agent = this.agentList.find((a) => a.name === name);
    if (agent) agent.lastWorkUnix = lastWorkUnix;
  }

  async getQueueInfo(): Promise<QueueInfo> {
    this.calls.push({ method: "getQueueInfo" });
    return parseQueueInfo(this.queueRaw);
  }

  async listAgents(): Promise<WpAgent[]> {
    this.calls.push({ method: "listAgents" });
    return this.agentList.map((a) => ({ ...a }));
  }

  async createAgent(name: string): Promise<CreatedAgent> {
    this.calls.push({ method: "createAgent", args: [name] });
    if (this.createAgentUnsupported) {
      throw new EcfError("not_found", "POST /api/agents not supported by this Woodpecker version");
    }
    const existing = this.agentList.find((a) => a.name === name);
    if (existing) return { id: existing.id, token: this.tokenForName(name) };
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
