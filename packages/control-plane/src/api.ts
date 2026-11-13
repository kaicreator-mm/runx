/**
 * HTTP API — public Job API (§15/§21 M6), agent protocol endpoints (§11,
 * Bearer agent-token authed) and admin-gated pool registration.
 * EcfError codes map to HTTP statuses: not_found 404, conflict/stale_epoch 409,
 * unauthorized 401, validation 400.
 */
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AdminControlPlaneAssertionSchema,
  ApplicationPrincipalSubjectSchema,
  AgentStatusEventSchema,
  ArtifactReadyEventSchema,
  EcfError,
  FixedPoolNodeSchema,
  HeartbeatRequestSchema,
  JobSpecSchema,
  JobStateSchema,
  V06CommandEnvelopeSchema,
  V06QueryEnvelopeSchema,
  assertionMatchesApplicationBinding,
  isApplicationAssertionFresh,
  sha256Hex,
  stableStringify,
  LeaseStateSchema,
  LogChunkSchema,
  NetworkReportSchema,
  NodeImageRevisionSchema,
} from "@ecf/contracts";
import type { AdminControlPlaneAssertion, ApplicationPrincipalSubject, ErrorCode } from "@ecf/contracts";
import type { V06AuthenticatedIngress } from "./v06-command-service.ts";
import type { V06DeploymentDomain } from "./v06-tenant-guard.ts";
import { z } from "zod";
import type { ControlPlaneConfig } from "./config.ts";
import type { NodeImageRegistry } from "./config.ts";
import type { AgentGateway } from "./agent-gateway.ts";
import type { AgentIdentityService } from "./agent-identity.ts";
import type { AgentTaskDispatchBoard } from "./agent-task-dispatch.ts";
import type { CatalogService } from "./catalog.ts";
import type { EvidenceService } from "./evidence.ts";
import type { JobService } from "./jobs.ts";
import type { LeaseManager } from "./leases.ts";
import type { PoolManager } from "./pool.ts";
import type { Store } from "./store/sqlite.ts";
import { LOG_LIST_DEFAULT_LIMIT, LOG_LIST_MAX_LIMIT, LEASE_PAGE_MAX_LIMIT } from "./store/sqlite.ts";
import { AcquireAgentLeaseRequestSchema, ReleaseLeaseBodySchema, LeasePurposeSchema, WoodpeckerService } from "./woodpecker.ts";

export interface ApiDeps {
  store: Store;
  jobs: JobService;
  leases: LeaseManager;
  pool: PoolManager;
  gateway: AgentGateway;
  evidence: EvidenceService;
  woodpecker: WoodpeckerService;
  config: ControlPlaneConfig;
  catalog?: CatalogService;
  /** #847 P1-B: guest identity attestation service (absent = routes 404). */
  agentIdentity?: AgentIdentityService;
  /** #847 P1-C: in-process agent-task dispatch board (absent = routes 404). */
  agentTaskDispatch?: AgentTaskDispatchBoard;
  /** Node-image registry (AC5); admin API exposes list/register for the
   * standalone admin console (`ecf admin` without --dev). */
  nodeImages?: NodeImageRegistry;
}

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  validation: 400,
  not_found: 404,
  conflict: 409,
  stale_epoch: 409,
  budget_exceeded: 409,
  no_capacity: 409,
  provider_error: 502,
  idempotency_conflict: 409,
  unauthorized: 401,
  internal: 500,
};

const IdParamsSchema = z.object({ id: z.string().min(1) });
const LeaseIdParamsSchema = z.object({ lease_id: z.string().min(1) });
const LeasePurposeQuerySchema = z.object({ purpose: LeasePurposeSchema });
const JobListQuerySchema = z.object({
  state: JobStateSchema.optional(),
  tenant: z.string().optional(),
});
const LeaseListQuerySchema = z.object({
  state: LeaseStateSchema.optional(),
  tenant: z.string().optional(),
});
// T06 F-G02: log reads are bounded incremental pages. `limit` is optional and
// clamped to the store-agreed ceiling; out-of-bounds/malformed values are
// typed 400s — never an unbounded full-history transfer.
const LogsQuerySchema = z.object({
  after_seq: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.coerce.number().int().positive().max(LOG_LIST_MAX_LIMIT).optional(),
});
// B02 (#647): paged terminal-lease audit reads. Same bounded-page discipline as
// logs: the default LIMIT applies when `limit` is omitted, ceiling-clamped.
const WoodpeckerLeaseHistoryQuerySchema = z.object({
  purpose: LeasePurposeSchema,
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().positive().max(LEASE_PAGE_MAX_LIMIT).optional(),
});
const WoodpeckerLeaseGcBodySchema = z.object({
  retention_seconds: z.number().nonnegative().optional(),
  max_rows: z.number().int().positive().optional(),
});

function invalid(details: unknown): EcfError {
  return new EcfError("validation", "invalid request", details);
}

export function createApi(deps: ApiDeps): FastifyInstance {
  const { store, jobs, leases, pool, gateway, evidence, woodpecker, config } = deps;
  const agentIdentity = deps.agentIdentity;
  const agentTaskDispatch = deps.agentTaskDispatch;
  const app = Fastify({ logger: false });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof EcfError) {
      return reply.status(STATUS_BY_CODE[err.code]).send({
        error: { code: err.code, message: err.message, details: err.details ?? null },
      });
    }
    if (err instanceof z.ZodError) {
      return reply.status(400).send({ error: { code: "validation", message: "invalid request", details: err.issues } });
    }
    const anyErr = err as { statusCode?: unknown; message?: unknown };
    const statusCode = typeof anyErr.statusCode === "number" ? anyErr.statusCode : 500;
    const status = statusCode >= 400 && statusCode < 500 ? statusCode : 500;
    return reply.status(status).send({
      error: {
        code: status === 400 ? "validation" : "internal",
        message: typeof anyErr.message === "string" ? anyErr.message : "internal error",
        details: null,
      },
    });
  });

  const requireAdmin = (req: FastifyRequest): void => {
    if (!config.adminToken) return;
    if (req.headers.authorization !== `Bearer ${config.adminToken}`) {
      throw new EcfError("unauthorized", "admin token required");
    }
  };

  // -- health -----------------------------------------------------------------

  app.get("/v1/health", async () => ({ ok: true, deployment: config.deployment }));

  // -- public Job API (§15, §21 M6) --------------------------------------------
  // When adminToken is configured, mutating Job-API routes require the Bearer
  // token too: with the CP exposed through a public domain (ecf-api.*), an
  // open POST /v1/jobs would let anyone launch paid cloud work.

  app.post("/v1/jobs", async (req, reply) => {
    requireAdmin(req);
    const parsed = JobSpecSchema.safeParse(req.body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    const { job, created } = jobs.submit(parsed.data);
    // Idempotent replay returns 200 with the existing job (AC8); new → 201.
    return reply.status(created ? 201 : 200).send({ job, created });
  });

  app.get("/v1/jobs", async (req) => {
    const q = JobListQuerySchema.safeParse(req.query);
    if (!q.success) throw invalid(q.error.issues);
    return { jobs: jobs.list(q.data) };
  });

  app.get("/v1/jobs/:id", async (req) => {
    const { id } = IdParamsSchema.parse(req.params);
    const job = jobs.get(id);
    const lease = leases.maybeGet(job.lease_id) ?? null;
    const evidenceIds = evidence.forJob(id).map((ev) => ev.decision.decision_id);
    return { job, lease, evidence_ids: evidenceIds };
  });

  app.post("/v1/jobs/:id/cancel", async (req) => {
    requireAdmin(req);
    const { id } = IdParamsSchema.parse(req.params);
    return { job: jobs.cancel(id) };
  });

  app.get("/v1/jobs/:id/logs", async (req) => {
    const { id } = IdParamsSchema.parse(req.params);
    const q = LogsQuerySchema.safeParse(req.query);
    if (!q.success) throw invalid(q.error.issues);
    jobs.get(id); // 404 when unknown
    // T06 F-G02: bounded page — the default LIMIT applies when the caller
    // omits `limit`, so Admin pagination cannot fetch the full history.
    const limit = q.data.limit ?? LOG_LIST_DEFAULT_LIMIT;
    return { logs: store.listLogs(id, q.data.after_seq, limit) };
  });

  app.get("/v1/jobs/:id/artifacts", async (req) => {
    const { id } = IdParamsSchema.parse(req.params);
    jobs.get(id);
    return { artifacts: store.listArtifacts(id) };
  });

  /** Full placement evidence trail (§19, AC10). */
  app.get("/v1/jobs/:id/evidence", async (req) => {
    const { id } = IdParamsSchema.parse(req.params);
    jobs.get(id);
    return { evidence: evidence.forJob(id) };
  });

  app.get("/v1/leases", async (req) => {
    const q = LeaseListQuerySchema.safeParse(req.query);
    if (!q.success) throw invalid(q.error.issues);
    return { leases: leases.list(q.data.state ? { state: q.data.state, tenant: q.data.tenant } : { tenant: q.data.tenant }) };
  });

  // -- fixed pool (§8.1) ---------------------------------------------------------

  app.get("/v1/pool/nodes", async () => ({ nodes: pool.list(), state: pool.stateSnapshot() }));

  app.post("/v1/pool/nodes", async (req, reply) => {
    requireAdmin(req);
    const parsed = FixedPoolNodeSchema.safeParse(req.body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    const node = pool.registerNode(parsed.data);
    return reply.status(201).send({ node });
  });

  // -- node images (AC5): list + register, admin-token authed. Lets the
  // standalone admin console (`ecf admin` without --dev) manage the registry
  // over HTTP instead of only the embedded composition root.

  app.get("/v1/node-images", async (req) => {
    requireAdmin(req);
    const registry = deps.nodeImages;
    if (!registry) throw new EcfError("not_found", "node image registry not wired");
    return { revisions: registry.list(), active: registry.activeRevisionId() };
  });

  app.post("/v1/node-images/register", async (req, reply) => {
    requireAdmin(req);
    const registry = deps.nodeImages;
    if (!registry) throw new EcfError("not_found", "node image registry not wired");
    const parsed = z
      .object({
        revision: NodeImageRevisionSchema,
        /** Activate immediately (elastic launches use it on next placement). */
        activate: z.boolean().default(true),
      })
      .safeParse(req.body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    registry.register(parsed.data.revision, parsed.data.activate);
    return reply.status(201).send({ ok: true, active: registry.activeRevisionId() });
  });

  // -- catalog (§18) ---------------------------------------------------------------

  app.get("/v1/catalog", async () => ({ catalog: deps.catalog?.getLatest() ?? null }));

  // -- woodpecker autoscaler (§14, §21 M7, AC9): admin-token authed ----------------
  // Wire contract mirrored from packages/woodpecker/src/ecf-http.ts (rule 4:
  // no cross-package imports — shapes are locally mirrored in ./woodpecker.ts).

  /** Bare JSON array of AgentLeaseInfo (the client also accepts {leases:[...]}). */
  app.get("/v1/woodpecker/leases", async (req) => {
    requireAdmin(req);
    const q = LeasePurposeQuerySchema.safeParse(req.query);
    if (!q.success) throw invalid(q.error.issues);
    return woodpecker.list(q.data.purpose);
  });

  /** Idempotent by idempotency_key (§17.1/AC8): retries return the same lease. */
  app.post("/v1/woodpecker/leases", async (req, reply) => {
    requireAdmin(req);
    const parsed = AcquireAgentLeaseRequestSchema.safeParse(req.body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    const result = await woodpecker.acquire(parsed.data);
    return reply.status(result.deduped ? 200 : 201).send({
      lease_id: result.lease_id,
      deduped: result.deduped,
      via: result.via,
    });
  });

  /**
   * Generic lease release (§17.6 idempotent). Unknown lease → 404, which the
   * woodpecker client explicitly treats as success.
   */
  app.post("/v1/leases/:lease_id/release", async (req) => {
    requireAdmin(req);
    const { lease_id } = LeaseIdParamsSchema.parse(req.params);
    const body = ReleaseLeaseBodySchema.safeParse(req.body ?? {});
    if (!body.success) throw invalid(body.error.issues);
    const result = await woodpecker.release(lease_id, body.data.reason ?? "");
    return { released: result.released, already_released: result.already_released };
  });

  /**
   * B02 (#647): paged audit history over TERMINAL woodpecker leases (hot rows
   * pending retention GC ∪ archive). Explicit bounded pages — the full history
   * is never returned in one response; readers walk `next_cursor`.
   */
  app.get("/v1/woodpecker/leases/history", async (req) => {
    requireAdmin(req);
    const q = WoodpeckerLeaseHistoryQuerySchema.safeParse(req.query);
    if (!q.success) throw invalid(q.error.issues);
    const page = woodpecker.history(q.data.purpose, { cursor: q.data.cursor ?? null, limit: q.data.limit });
    // Wire shape mirrors packages/woodpecker ecf-http.ts LeaseHistoryEntrySchema:
    // flat lease fields + agent_name + archived_at (rule 4 local mirror).
    return {
      leases: page.items.map((entry) => ({
        ...entry.lease,
        agent_name: entry.agent_name,
        archived_at: entry.archived_at,
      })),
      next_cursor: page.next_cursor,
      has_more: page.has_more,
    };
  });

  /**
   * B02 (#647): explicit retention GC (admin). Archives+deletes contracts-
   * terminal (Released) woodpecker leases older than the retention window;
   * live/idempotency/acquiring rows and the live agent mapping are untouched.
   */
  app.post("/v1/woodpecker/leases/gc", async (req) => {
    requireAdmin(req);
    const body = WoodpeckerLeaseGcBodySchema.safeParse(req.body ?? {});
    if (!body.success) throw invalid(body.error.issues);
    return woodpecker.gcTerminal("woodpecker", {
      retentionSeconds: body.data.retention_seconds,
      maxRows: body.data.max_rows,
    });
  });

  // -- guest identity (#847 P1-B): provider-signed attestation IS the auth. --------
  // No Bearer: the one-time audience challenge + pinned-cert PKCS#7 verify +
  // lease binding mint the SAME epoch-fenced agent token /v1/agent/* takes.

  if (agentIdentity != null) {
    app.post("/v1/agent-identity/challenge", async (req) => {
      const body = z.object({ instance_id: z.string().min(1).max(128) }).safeParse(req.body);
      if (!body.success) throw invalid(body.error.issues);
      return agentIdentity.createChallenge(body.data);
    });

    app.post("/v1/agent-identity/attest", async (req) => {
      const body = z
        .object({
          instance_id: z.string().min(1).max(128),
          document: z.string().min(1),
          signature: z.string().min(1),
          audience: z.string().min(1).max(256),
        })
        .safeParse(req.body);
      if (!body.success) throw invalid(body.error.issues);
      // The minted token is returned to the attesting guest ONLY; it is
      // never logged and never persisted by the CP.
      return agentIdentity.attest(body.data);
    });
  }

  // -- agent protocol (§11): Bearer agent-token authed, epoch fenced (§17.3) --------

  app.post("/v1/agent/heartbeat", async (req) => {
    const token = gateway.authenticate(req.headers.authorization);
    const parsed = HeartbeatRequestSchema.safeParse(req.body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    return gateway.heartbeat(parsed.data, token);
  });

  app.post("/v1/agent/status", async (req) => {
    const token = gateway.authenticate(req.headers.authorization);
    const parsed = AgentStatusEventSchema.safeParse(req.body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    return gateway.statusEvent(parsed.data, token);
  });

  app.post("/v1/agent/logs", async (req) => {
    const token = gateway.authenticate(req.headers.authorization);
    const parsed = z.array(LogChunkSchema).safeParse(req.body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    return gateway.logChunks(parsed.data, token);
  });

  app.post("/v1/agent/artifacts", async (req) => {
    const token = gateway.authenticate(req.headers.authorization);
    const parsed = ArtifactReadyEventSchema.safeParse(req.body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    return gateway.artifactReady(parsed.data, token);
  });

  app.post("/v1/agent/network", async (req) => {
    const token = gateway.authenticate(req.headers.authorization);
    const parsed = NetworkReportSchema.safeParse(req.body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    return gateway.networkReport(parsed.data, token);
  });

  // -- agent-task worker channel (#847 P1-C): Bearer agent-token authed,
  // lease-bound, epoch-fenced. The dispatch board is process-local state;
  // journal transitions stay with AgentTaskOperations in this same process.

  if (agentTaskDispatch != null) {
    const fence = (req: FastifyRequest) => {
      const token = gateway.authenticate(req.headers.authorization);
      if (token.lease_id === "") {
        throw new EcfError("unauthorized", "agent-task channel requires a lease-bound agent token");
      }
      const lease = leases.maybeGet(token.lease_id);
      const currentEpoch = lease ? lease.epoch : undefined;
      if (lease == null || currentEpoch !== token.epoch) {
        throw new EcfError("unauthorized", "agent-task channel token epoch is stale — re-attest");
      }
      // A released/lost lease keeps its epoch until re-bind: the task channel
      // additionally requires a LIVE lease, so a post-release token cannot
      // claim or execute work the CP has already given up on.
      if (lease.state !== "Bound" && lease.state !== "Active") {
        throw new EcfError("unauthorized", `agent-task channel requires a live lease (lease is ${lease.state})`);
      }
      return token;
    };

    app.post("/v1/agent/task-next", async (req) => {
      const token = fence(req);
      const parsed = z
        .object({ lease_id: z.string().optional() })
        .safeParse(req.body ?? {});
      if (!parsed.success) throw invalid(parsed.error.issues);
      if (parsed.data.lease_id != null && parsed.data.lease_id !== token.lease_id) {
        throw new EcfError("unauthorized", "task-next lease_id does not match the authenticated agent token");
      }
      const payload = agentTaskDispatch.pollNext(token.lease_id);
      return payload == null ? { none: true } : { none: false, ...payload };
    });

    app.post("/v1/agent/task-result", async (req) => {
      const token = fence(req);
      const parsed = z
        .object({
          task_id: z.string().min(1).max(256),
          ok: z.boolean(),
          output: z.string().max(128 * 1024).optional(),
          error: z.string().max(8 * 1024).optional(),
        })
        .safeParse(req.body);
      if (!parsed.success) throw invalid(parsed.error.issues);
      return agentTaskDispatch.submit(token.lease_id, parsed.data);
    });
  }

  return app;
}


// ---------------------------------------------------------------------------
// v0.6 X01 authenticated HTTP/MCP convergence.
// ---------------------------------------------------------------------------

export interface V06BoundAssertionVerifier {
  verifySubjectBound(
    assertion: AdminControlPlaneAssertion,
    subject: ApplicationPrincipalSubject | null | undefined,
  ): Promise<{ verified: true; nonce_accepted: true } | { verified: false; reason: string }>;
}

export interface V06RouteCommandService {
  command(
    transport: "http" | "mcp" | "docker",
    principal: V06AuthenticatedIngress,
    raw: unknown,
  ): Promise<unknown>;
  query(
    transport: "http" | "mcp" | "docker",
    principal: V06AuthenticatedIngress,
    raw: unknown,
  ): Promise<unknown>;
}

const V06CommandTransportSchema = z.object({
  assertion: AdminControlPlaneAssertionSchema,
  subject: ApplicationPrincipalSubjectSchema,
  command: V06CommandEnvelopeSchema,
}).strict();

const V06QueryTransportSchema = z.object({
  assertion: AdminControlPlaneAssertionSchema,
  subject: ApplicationPrincipalSubjectSchema,
  query: V06QueryEnvelopeSchema,
}).strict();

export const V06_ROUTE_PATHS = Object.freeze({
  httpCommand: "/v1/v06/http/command",
  httpQuery: "/v1/v06/http/query",
  mcpCommand: "/v1/v06/mcp/command",
  mcpQuery: "/v1/v06/mcp/query",
});

type V06RouteAdmission =
  | { admitted: true; principal: V06AuthenticatedIngress }
  | { admitted: false; status: 401 | 403 | 503; code: "unauthenticated" | "forbidden" | "unavailable" };

async function admitV06RouteAssertion(input: {
  assertion: AdminControlPlaneAssertion;
  subject: ApplicationPrincipalSubject;
  request: unknown;
  path: string;
  operationKey: string;
  requestId: string;
  domain: V06DeploymentDomain;
  verifier: V06BoundAssertionVerifier | undefined;
  now: () => string;
}): Promise<V06RouteAdmission> {
  if (input.domain.tenant == null || input.domain.tenant.trim() === "" ||
      input.domain.deployment_id.trim() === "") {
    return { admitted: false, status: 503, code: "unavailable" };
  }
  if (input.verifier == null) {
    return { admitted: false, status: 503, code: "unavailable" };
  }
  const expected = {
    method: "POST",
    path: input.path,
    body_sha256: sha256Hex(stableStringify(input.request)),
    tenant: input.domain.tenant,
    role: input.assertion.payload.role,
    operation_key: input.operationKey,
  };
  if (!assertionMatchesApplicationBinding(input.assertion.payload, expected)) {
    return { admitted: false, status: 403, code: "forbidden" };
  }
  if (!isApplicationAssertionFresh(input.assertion.payload, input.now())) {
    return { admitted: false, status: 401, code: "unauthenticated" };
  }
  const verified = await input.verifier.verifySubjectBound(input.assertion, input.subject);
  if (!verified.verified || verified.nonce_accepted !== true) {
    return { admitted: false, status: 401, code: "unauthenticated" };
  }
  return {
    admitted: true,
    principal: {
      principal_id: input.subject.subject_id,
      role: input.assertion.payload.role,
      authenticated_principal_tenant: input.assertion.payload.tenant,
      signed_assertion_tenant: input.assertion.payload.tenant,
      deployment_id: input.domain.deployment_id,
      request_id: input.requestId,
    },
  };
}

export function registerV06CommandRoutes(app: FastifyInstance, input: {
  service: V06RouteCommandService;
  domain: V06DeploymentDomain;
  verifier: V06BoundAssertionVerifier | undefined;
  now?: () => string;
}): void {
  const now = input.now ?? (() => new Date().toISOString());
  const deny = (reply: FastifyReply, admission: Exclude<V06RouteAdmission, { admitted: true }>) =>
    reply.status(admission.status).send({
      error: { code: admission.code, message: "v0.6 admission denied", details: null },
    });

  const registerCommand = (path: string, transport: "http" | "mcp", operationKey: string): void => {
    app.post(path, async (req, reply) => {
      const parsed = V06CommandTransportSchema.parse(req.body);
      const admission = await admitV06RouteAssertion({
        assertion: parsed.assertion,
        subject: parsed.subject,
        request: parsed.command,
        path,
        operationKey,
        requestId: parsed.command.request_id,
        domain: input.domain,
        verifier: input.verifier,
        now,
      });
      if (!admission.admitted) return deny(reply, admission);
      try {
        return await input.service.command(transport, admission.principal, parsed.command);
      } catch {
        return reply.status(403).send({
          error: { code: "forbidden", message: "v0.6 command denied", details: null },
        });
      }
    });
  };

  const registerQuery = (path: string, transport: "http" | "mcp", operationKey: string): void => {
    app.post(path, async (req, reply) => {
      const parsed = V06QueryTransportSchema.parse(req.body);
      const admission = await admitV06RouteAssertion({
        assertion: parsed.assertion,
        subject: parsed.subject,
        request: parsed.query,
        path,
        operationKey,
        requestId: parsed.assertion.payload.nonce,
        domain: input.domain,
        verifier: input.verifier,
        now,
      });
      if (!admission.admitted) return deny(reply, admission);
      try {
        return await input.service.query(transport, admission.principal, parsed.query);
      } catch {
        return reply.status(403).send({
          error: { code: "forbidden", message: "v0.6 query denied", details: null },
        });
      }
    });
  };

  registerCommand(V06_ROUTE_PATHS.httpCommand, "http", "v06:http:command");
  registerQuery(V06_ROUTE_PATHS.httpQuery, "http", "v06:http:query");
  registerCommand(V06_ROUTE_PATHS.mcpCommand, "mcp", "v06:mcp:command");
  registerQuery(V06_ROUTE_PATHS.mcpQuery, "mcp", "v06:mcp:query");
}
