/**
 * HTTP API — public Job API (§15/§21 M6), agent protocol endpoints (§11,
 * Bearer agent-token authed) and admin-gated pool registration.
 * EcfError codes map to HTTP statuses: not_found 404, conflict/stale_epoch 409,
 * unauthorized 401, validation 400.
 */
import Fastify from "fastify";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AgentStatusEventSchema,
  ArtifactReadyEventSchema,
  EcfError,
  FixedPoolNodeSchema,
  HeartbeatRequestSchema,
  JobSpecSchema,
  JobStateSchema,
  LeaseStateSchema,
  LogChunkSchema,
  NetworkReportSchema,
  NodeImageRevisionSchema,
} from "@ecf/contracts";
import type { ErrorCode } from "@ecf/contracts";
import { z } from "zod";
import type { ControlPlaneConfig } from "./config.ts";
import type { NodeImageRegistry } from "./config.ts";
import type { AgentGateway } from "./agent-gateway.ts";
import type { CatalogService } from "./catalog.ts";
import type { EvidenceService } from "./evidence.ts";
import type { JobService } from "./jobs.ts";
import type { LeaseManager } from "./leases.ts";
import type { PoolManager } from "./pool.ts";
import type { Store } from "./store/sqlite.ts";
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
const LogsQuerySchema = z.object({
  after_seq: z.coerce.number().int().nonnegative().optional(),
});

function invalid(details: unknown): EcfError {
  return new EcfError("validation", "invalid request", details);
}

export function createApi(deps: ApiDeps): FastifyInstance {
  const { store, jobs, leases, pool, gateway, evidence, woodpecker, config } = deps;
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
    return { logs: store.listLogs(id, q.data.after_seq) };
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

  return app;
}
