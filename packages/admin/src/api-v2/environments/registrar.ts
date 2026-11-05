/**
 * SEP04-B (#729) — typed JSON boundary for the environment and execution
 * lifecycle (`/api/v2/admin/environments/**`).
 *
 * Authority: every route reuses the frozen API002 machinery — the caller
 * supplies the signed application transport (the same port the v1
 * application API uses), principals resolve through the existing admin auth
 * policy, and the deployment-effective tenant is pinned server-side. The
 * browser never talks to the control plane; this module never mints
 * credentials and never widens the injected context.
 *
 * Composition note: this module is deliberately import-only. Central
 * registration in server.ts is the SEP04 #760 composition task; tests import
 * this registrar and mount it on their own app instance.
 *
 * Truthfulness: POST acceptance is returned as 202 with the durable operation
 * identity and a nonterminal outcome projection — never as completion. All
 * authority responses are re-validated against the S0 DTO contracts and
 * re-checked for tenant/object ownership before projection.
 */
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  APPLICATION_API_CONTRACT_VERSION,
  APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS,
  ApplicationBuildCreateRequestSchema,
  ApplicationContextUploadRequestSchema,
  ApplicationEnvironmentCreateRequestSchema,
  ApplicationExecuteRequestSchema,
  ApplicationLifecycleMutationRequestSchema,
  applicationPrincipalSubjectRef,
  WORKSPACE_ROOT,
} from "@ecf/contracts";
import type { AdminServerContext, AuthCtx } from "../../server-context.ts";
import type { ApplicationTransport } from "../../application-api.ts";
import { resolveApplicationPrincipal } from "../../application-api.ts";
import {
  ENVIRONMENTS_SCHEMA_REVISION,
  buildEnvironmentForm,
  createEnvironmentForm,
  executeEnvironmentForm,
  lifecycleEnvironmentForm,
  LIFECYCLE_ACTIONS,
} from "./form-schema.ts";
import type { LifecycleAction } from "./form-schema.ts";
import {
  projectAcceptedOperation,
  projectBuildStatus,
  projectCheckpointArtifact,
  projectCheckpointSummary,
  projectContextUpload,
  projectEnvironmentDetail,
  projectEnvironmentList,
  projectExecutionHistory,
  projectExecutionLogs,
  projectExecutionResult,
  projectOperationPoll,
} from "./projection.ts";

/** Narrow context surface: auth policy closures only (single owner: auth-policy.ts). */
export interface EnvironmentsV2Context {
  requireJsonRole: AdminServerContext["requireJsonRole"];
  tenantFilter: AdminServerContext["tenantFilter"];
  audit: AdminServerContext["audit"];
}

/** The API002 signed application transport port (tests inject a scripted fake). */
export interface EnvironmentsV2Authority {
  invoke: ApplicationTransport["invoke"];
}

export interface EnvironmentsV2Deps {
  authority: EnvironmentsV2Authority;
}

/** Frozen API001 /workspace exclusion projection (validated again by the S0 schema). */
const FIXED_WORKSPACE_EXCLUSIONS = [
  "uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity",
  "outside_root", "rootfs", "memory", "process", "foreign_mounts",
] as const;

const ENV_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/** 64 MiB decoded context is 89,478,488 base64 bytes; 96 MiB bounds its JSON/CSRF envelope. */
const CONTEXT_UPLOAD_HTTP_BODY_LIMIT_BYTES = 96 * 1024 * 1024;

/** CP application error code -> HTTP status (same table as the v1 API002 boundary). */
const AUTHORITY_ERROR_STATUS: Record<string, number> = {
  invalid: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_visible: 404,
  conflict: 409,
  ambiguous: 409,
  unsupported: 400,
  unavailable: 503,
  operation_failure: 500,
};

function noStore(reply: FastifyReply): void {
  reply.header("cache-control", "no-store");
  reply.header("vary", "Cookie, Authorization");
  reply.header("x-content-type-options", "nosniff");
}

function sendTypedError(
  reply: FastifyReply,
  status: number,
  code: string,
  extra?: Record<string, unknown>,
): unknown {
  return reply.status(status).send({ ok: false, error: { code, ...(extra ?? {}) } });
}

function rejectQuery(req: FastifyRequest, reply: FastifyReply): boolean {
  if (Object.keys((req.query ?? {}) as Record<string, unknown>).length > 0) {
    void sendTypedError(reply, 400, "invalid_query");
    return true;
  }
  return false;
}

function readBody(req: FastifyRequest): Record<string, unknown> {
  return ((req.body ?? {}) as Record<string, unknown>) ?? {};
}

function bodyHasOnly(body: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(body).every((key) => allowed.includes(key));
}

function asInteger(raw: unknown, min: number, max: number): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) return null;
  return raw;
}

function asOptionalText(raw: unknown, max: number): string | null {
  if (raw === undefined) return "";
  if (typeof raw !== "string" || raw.length > max) return null;
  return raw;
}

function parseBuildArgs(raw: string): Record<string, string> | null {
  if (raw.length > 65_536) return null;
  const args: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const equals = trimmed.indexOf("=");
    if (equals <= 0) return null;
    const key = trimmed.slice(0, equals);
    const value = trimmed.slice(equals + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) || value.length > 4096 ||
        Object.keys(args).length >= 128 || Object.hasOwn(args, key)) return null;
    args[key] = value;
  }
  return args;
}

/**
 * Deterministic, replay-safe idempotency key: re-submitting the same form
 * values observes the same durable operation instead of admitting a second
 * one. The key is scoped to tenant + principal so two operators never share
 * one key space.
 */
function mintIdempotencyKey(scope: string, payload: unknown): string {
  const canonical = JSON.stringify(payload);
  const digest = createHash("sha256").update(scope + "\n" + canonical).digest("hex");
  return `envv2-${digest.slice(0, 48)}`;
}

export function registerEnvironmentsV2Routes(
  app: FastifyInstance,
  ctx: EnvironmentsV2Context,
  deps: EnvironmentsV2Deps,
): void {
  const { requireJsonRole, tenantFilter, audit } = ctx;
  const { authority } = deps;

  /** Forward one API002 call with the pinned tenant; never returns partial truth. */
  async function forward(
    reply: FastifyReply,
    auth: AuthCtx,
    options: {
      operationKey: string;
      method: "GET" | "POST";
      path: string;
      body?: string;
    },
  ): Promise<
    | { ok: true; status: number; result: unknown }
    | { ok: false; reply: unknown }
  > {
    const response = await authority.invoke({
      method: options.method,
      path: options.path,
      body: options.body,
      query: undefined,
      principal: resolveApplicationPrincipal(auth),
      effectiveTenant: tenantFilter(auth),
      operationKey: options.operationKey,
    });
    if (response.body.ok) return { ok: true, status: response.status, result: response.body.result };
    const error = response.body.error;
    const status = AUTHORITY_ERROR_STATUS[error.code] ?? 503;
    return {
      ok: false,
      reply: sendTypedError(reply, status, error.code,
        error.operation_id != null ? { operation_id: error.operation_id } : undefined),
    };
  }

  function envIdOf(req: FastifyRequest): string | null {
    const raw = (req.params as { envId?: unknown }).envId;
    return typeof raw === "string" && ENV_ID_PATTERN.test(raw) ? raw : null;
  }

  /** Mutations require an interactive session (CSRF-cookie bound), like the other v2 writes. */
  function requireSessionMutation(auth: AuthCtx, reply: FastifyReply): boolean {
    if (auth.via !== "session") {
      void sendTypedError(reply, 403, "session_required");
      return false;
    }
    return true;
  }

  // -- form schema -------------------------------------------------------------

  app.get("/api/v2/admin/environments/schema", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    return reply.send({
      ok: true,
      revision: ENVIRONMENTS_SCHEMA_REVISION,
      observedAt: new Date().toISOString(),
      forms: {
        build: buildEnvironmentForm(),
        create: createEnvironmentForm(),
        execute: executeEnvironmentForm(),
        lifecycle: Object.fromEntries(
          LIFECYCLE_ACTIONS.map((action) => [action, lifecycleEnvironmentForm(action)]),
        ),
      },
    });
  });

  // -- build context + durable build operations -------------------------------

  app.post(
    "/api/v2/admin/environments/builds/context",
    { bodyLimit: CONTEXT_UPLOAD_HTTP_BODY_LIMIT_BYTES },
    async (req, reply) => {
      noStore(reply);
      const auth = requireJsonRole("operator")(req, reply);
      if (!auth) return reply;
      if (!requireSessionMutation(auth, reply)) return reply;
      const body = readBody(req);
      if (!bodyHasOnly(body, ["_csrf", "revision", "context_b64", "dockerfile_path", "source_revision"]) ||
          body.revision !== "environment-build-json-v1") {
        return sendTypedError(reply, 400, "invalid_form");
      }
      const contextB64 = asOptionalText(body.context_b64, APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS);
      const dockerfilePath = asOptionalText(body.dockerfile_path, 1024);
      const sourceRevision = asOptionalText(body.source_revision ?? "", 256);
      if (contextB64 === null || dockerfilePath === null || sourceRevision === null) {
        return sendTypedError(reply, 400, "invalid_form");
      }
      const parsed = ApplicationContextUploadRequestSchema.safeParse({
        api_version: APPLICATION_API_CONTRACT_VERSION,
        context_b64: contextB64,
        dockerfile_path: dockerfilePath,
        source_revision: sourceRevision === "" ? null : sourceRevision,
      });
      if (!parsed.success) return sendTypedError(reply, 400, "invalid_form");
      const forwarded = await forward(reply, auth, {
        operationKey: "build:context-upload",
        method: "POST",
        path: "/api/v1/builds/context",
        body: JSON.stringify(parsed.data),
      });
      if (!forwarded.ok) return forwarded.reply;
      const uploadedBy = applicationPrincipalSubjectRef(resolveApplicationPrincipal(auth).subject);
      const projected = projectContextUpload(forwarded.result, {
        tenant: tenantFilter(auth), uploadedBy, dockerfilePath,
      });
      if (!projected.ok) return sendTypedError(reply, 503, projected.code);
      audit(auth, "environment.build_context", projected.value.context_hash,
        "新 Admin-Web 经 API002 上传构建上下文并完成持久化回读");
      return reply.send({ ok: true, uploaded: true, ...projected.value, observedAt: new Date().toISOString() });
    },
  );

  app.post("/api/v2/admin/environments/builds", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("operator")(req, reply);
    if (!auth) return reply;
    if (!requireSessionMutation(auth, reply)) return reply;
    const body = readBody(req);
    if (!bodyHasOnly(body, [
      "_csrf", "revision", "context_ref", "context_hash", "uploaded_by", "dockerfile_path",
      "source_revision", "platform", "target", "args", "idempotency_key",
    ]) || body.revision !== "environment-build-json-v1") {
      return sendTypedError(reply, 400, "invalid_form");
    }
    const contextRef = asOptionalText(body.context_ref, 4096);
    const contextHash = asOptionalText(body.context_hash, 64);
    const uploadedBy = asOptionalText(body.uploaded_by, 512);
    const dockerfilePath = asOptionalText(body.dockerfile_path, 1024);
    const sourceRevision = asOptionalText(body.source_revision ?? "", 256);
    const platform = asOptionalText(body.platform, 128);
    const target = asOptionalText(body.target ?? "", 256);
    const argsRaw = asOptionalText(body.args ?? "", 65_536);
    if (contextRef === null || contextRef === "" || contextHash === null || !/^[0-9a-f]{64}$/.test(contextHash) ||
        uploadedBy === null || uploadedBy === "" || dockerfilePath === null || dockerfilePath === "" ||
        sourceRevision === null || platform === null || platform === "" || target === null || argsRaw === null) {
      return sendTypedError(reply, 400, "invalid_form");
    }
    const args = parseBuildArgs(argsRaw);
    if (args === null) return sendTypedError(reply, 422, "invalid_build_args");
    const tenant = tenantFilter(auth);
    const principalSubject = applicationPrincipalSubjectRef(resolveApplicationPrincipal(auth).subject);
    const expectedRef = `build-contexts/tenants/${tenant}/sha256/${contextHash}/context.bin`;
    if (contextRef !== expectedRef || uploadedBy !== principalSubject) {
      return sendTypedError(reply, 403, "build_context_binding_mismatch");
    }
    let idempotencyKey = "envv2-auto";
    if (body.idempotency_key !== undefined) {
      if (typeof body.idempotency_key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(body.idempotency_key)) {
        return sendTypedError(reply, 400, "invalid_form");
      }
      idempotencyKey = body.idempotency_key;
    }
    const scope = `${tenant}|${auth.user.username}|build`;
    const buildInput = { contextRef, contextHash, dockerfilePath, sourceRevision, platform, target, args };
    const requestKey = idempotencyKey === "envv2-auto"
      ? mintIdempotencyKey(scope, buildInput) : idempotencyKey;
    const requestId = mintIdempotencyKey(`${scope}|request`, requestKey);
    const sourceId = mintIdempotencyKey(`${scope}|source`, requestKey);
    const requestPayload = {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      idempotency_key: requestKey,
      build: {
        request_id: requestId,
        source: {
          source_id: sourceId,
          tenant,
          context_ref: contextRef,
          context_hash: contextHash,
          dockerfile_path: dockerfilePath,
          uploaded_by: uploadedBy,
          source_revision: sourceRevision === "" ? null : sourceRevision,
        },
        target: target === "" ? null : target,
        args,
        platform,
        secrets: [],
      },
    };
    const parsed = ApplicationBuildCreateRequestSchema.safeParse(requestPayload);
    if (!parsed.success) return sendTypedError(reply, 400, "invalid_form");
    const forwarded = await forward(reply, auth, {
      operationKey: "build:create",
      method: "POST",
      path: "/api/v1/builds",
      body: JSON.stringify(parsed.data),
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectBuildStatus(forwarded.result, { requestId, sourceId, tenant: tenantFilter(auth) });
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    audit(auth, "environment.build", projected.value.operation.build_id,
      "新 Admin-Web 经 API002 提交运行时构建；进度以权威轮询为准");
    return reply.send({ ok: true, ...projected.value, observedAt: new Date().toISOString() });
  });

  app.get("/api/v2/admin/environments/builds/:operationId", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    const operationId = (req.params as { operationId?: unknown }).operationId;
    if (typeof operationId !== "string" || !ENV_ID_PATTERN.test(operationId)) {
      return sendTypedError(reply, 400, "invalid_operation_id");
    }
    const forwarded = await forward(reply, auth, {
      operationKey: "build:read",
      method: "GET",
      path: `/api/v1/builds/${encodeURIComponent(operationId)}`,
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectBuildStatus(forwarded.result, { operationId, tenant: tenantFilter(auth) });
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    return reply.send({ ok: true, ...projected.value, observedAt: new Date().toISOString() });
  });

  // -- reads -------------------------------------------------------------------

  app.get("/api/v2/admin/environments", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    const forwarded = await forward(reply, auth, {
      operationKey: "environment:list",
      method: "GET",
      path: "/api/v1/environments",
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectEnvironmentList(forwarded.result, tenantFilter(auth));
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    return reply.send({ ok: true, ...projected.value, observedAt: new Date().toISOString() });
  });

  app.get("/api/v2/admin/environments/:envId", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    const envId = envIdOf(req);
    if (envId === null) return sendTypedError(reply, 400, "invalid_env_id");
    const forwarded = await forward(reply, auth, {
      operationKey: "environment:read",
      method: "GET",
      path: `/api/v1/environments/${encodeURIComponent(envId)}`,
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectEnvironmentDetail(forwarded.result, tenantFilter(auth), envId);
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    return reply.send({ ok: true, ...projected.value, observedAt: new Date().toISOString() });
  });

  app.get("/api/v2/admin/environments/:envId/operations/:opId", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    const envId = envIdOf(req);
    const opId = (req.params as { opId?: unknown }).opId;
    if (envId === null || typeof opId !== "string" || !ENV_ID_PATTERN.test(opId)) {
      return sendTypedError(reply, 400, "invalid_env_id");
    }
    const forwarded = await forward(reply, auth, {
      operationKey: "operation:poll",
      method: "GET",
      path: `/api/v1/environments/${encodeURIComponent(envId)}/operations/${encodeURIComponent(opId)}`,
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectOperationPoll(forwarded.result, envId, opId, auth.user.role === "viewer");
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    return reply.send({ ok: true, ...projected.value, observedAt: new Date().toISOString() });
  });

  app.get("/api/v2/admin/environments/:envId/executions", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    const envId = envIdOf(req);
    if (envId === null) return sendTypedError(reply, 400, "invalid_env_id");
    const forwarded = await forward(reply, auth, {
      operationKey: "execution:read",
      method: "GET",
      path: `/api/v1/environments/${encodeURIComponent(envId)}/executions`,
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectExecutionHistory(forwarded.result, envId);
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    return reply.send({ ok: true, ...projected.value, observedAt: new Date().toISOString() });
  });

  app.get("/api/v2/admin/environments/:envId/executions/:executionId", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    const envId = envIdOf(req);
    const executionId = (req.params as { executionId?: unknown }).executionId;
    if (envId === null || typeof executionId !== "string" || !ENV_ID_PATTERN.test(executionId)) {
      return sendTypedError(reply, 400, "invalid_env_id");
    }
    const forwarded = await forward(reply, auth, {
      operationKey: "execution:read",
      method: "GET",
      path: `/api/v1/environments/${encodeURIComponent(envId)}/executions/${encodeURIComponent(executionId)}`,
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectExecutionResult(forwarded.result, envId, executionId, auth.user.role === "viewer");
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    return reply.send({ ok: true, ...projected.value, observedAt: new Date().toISOString() });
  });

  app.get("/api/v2/admin/environments/:envId/executions/:executionId/logs", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    const envId = envIdOf(req);
    const executionId = (req.params as { executionId?: unknown }).executionId;
    if (envId === null || typeof executionId !== "string" || !ENV_ID_PATTERN.test(executionId)) {
      return sendTypedError(reply, 400, "invalid_env_id");
    }
    const forwarded = await forward(reply, auth, {
      operationKey: "log:read",
      method: "GET",
      path: `/api/v1/environments/${encodeURIComponent(envId)}/executions/${encodeURIComponent(executionId)}/logs`,
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectExecutionLogs(
      forwarded.result,
      envId,
      executionId,
      auth.user.role === "viewer",
    );
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    return reply.send({ ok: true, ...projected.value, observedAt: new Date().toISOString() });
  });

  app.get("/api/v2/admin/environments/:envId/checkpoint", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    const envId = envIdOf(req);
    if (envId === null) return sendTypedError(reply, 400, "invalid_env_id");
    const forwarded = await forward(reply, auth, {
      operationKey: "checkpoint:read",
      method: "GET",
      path: `/api/v1/environments/${encodeURIComponent(envId)}/checkpoint`,
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectCheckpointSummary(forwarded.result, envId, tenantFilter(auth));
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    return reply.send({ ok: true, ...projected.value, observedAt: new Date().toISOString() });
  });

  app.get("/api/v2/admin/environments/:envId/checkpoint/artifact", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (rejectQuery(req, reply)) return reply;
    const envId = envIdOf(req);
    if (envId === null) return sendTypedError(reply, 400, "invalid_env_id");
    const summary = await forward(reply, auth, {
      operationKey: "checkpoint:read",
      method: "GET",
      path: `/api/v1/environments/${encodeURIComponent(envId)}/checkpoint`,
    });
    if (!summary.ok) return summary.reply;
    const projectedSummary = projectCheckpointSummary(summary.result, envId, tenantFilter(auth));
    if (!projectedSummary.ok) return sendTypedError(reply, 503, projectedSummary.code);
    const checkpoint = (projectedSummary.value.checkpoint as {
      status: string;
      current_checkpoint?: { checkpoint_id?: string } | null;
    });
    const checkpointId = checkpoint.current_checkpoint?.checkpoint_id;
    if (checkpoint.status !== "current" || typeof checkpointId !== "string" || !ENV_ID_PATTERN.test(checkpointId)) {
      return sendTypedError(reply, 404, "artifact_not_visible");
    }
    const forwarded = await forward(reply, auth, {
      operationKey: "transient-evidence:read",
      method: "GET",
      path: `/api/v1/environments/${encodeURIComponent(envId)}/checkpoint/artifact`,
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectCheckpointArtifact(forwarded.result, checkpointId);
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    return reply.send({
      ok: true,
      checkpoint_id: checkpointId,
      artifact: projected.value,
      observedAt: new Date().toISOString(),
    });
  });

  // -- mutations (session + CSRF + S0 contract validation before any CP byte) ---

  app.post("/api/v2/admin/environments", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("operator")(req, reply);
    if (!auth) return reply;
    if (!requireSessionMutation(auth, reply)) return reply;
    const body = readBody(req);
    if (!bodyHasOnly(body, [
      "_csrf", "revision", "revision_id", "cpu", "memory_gib", "max_seconds",
      "egress_class", "provider", "regions", "idempotency_key",
    ]) || body.revision !== "environment-create-json-v1") {
      return sendTypedError(reply, 400, "invalid_form");
    }
    const revisionId = asOptionalText(body.revision_id, 128);
    const provider = asOptionalText(body.provider ?? "", 64);
    const regionsRaw = asOptionalText(body.regions ?? "", 1024);
    const egressClass = asOptionalText(body.egress_class, 32);
    const cpu = asInteger(body.cpu, 1, 512);
    const memoryGiB = asInteger(body.memory_gib, 1, 4096);
    const maxSeconds = asInteger(body.max_seconds, 1, 86400 * 14);
    if (revisionId === null || revisionId === "" || provider === null || regionsRaw === null ||
        egressClass === null || cpu === null || memoryGiB === null || maxSeconds === null) {
      return sendTypedError(reply, 400, "invalid_form");
    }
    const regions = [...new Set(regionsRaw.split(/[,，\s]+/).filter(Boolean))];
    if (regions.length > 32 || regions.some((region) => !/^[a-zA-Z0-9_-]{1,96}$/.test(region))) {
      return sendTypedError(reply, 422, "invalid_region");
    }
    let idempotencyKey = "envv2-auto";
    if (body.idempotency_key !== undefined) {
      if (typeof body.idempotency_key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(body.idempotency_key)) {
        return sendTypedError(reply, 400, "invalid_form");
      }
      idempotencyKey = body.idempotency_key;
    }
    const tenant = tenantFilter(auth);
    const scope = `${tenant}|${auth.user.username}|create`;
    const requestPayload = {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      idempotency_key: idempotencyKey === "envv2-auto"
        ? mintIdempotencyKey(scope, { revisionId, cpu, memoryGiB, maxSeconds, egressClass, provider, regions })
        : idempotencyKey,
      revision_id: revisionId,
      workspace: {
        root: WORKSPACE_ROOT,
        excluded_metadata: [...FIXED_WORKSPACE_EXCLUSIONS],
      },
      compute: {
        cpu,
        memory_gib: memoryGiB,
        max_seconds: maxSeconds,
        regions,
        provider,
      },
      network: { egress_class: egressClass },
    };
    const parsed = ApplicationEnvironmentCreateRequestSchema.safeParse(requestPayload);
    if (!parsed.success) return sendTypedError(reply, 400, "invalid_form");
    const forwarded = await forward(reply, auth, {
      operationKey: "environment:create",
      method: "POST",
      path: "/api/v1/environments",
      body: JSON.stringify(parsed.data),
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectAcceptedOperation(forwarded.result);
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    audit(auth, "environment.create", revisionId, "新 Admin-Web 经 API002 提交环境创建（异步受理）");
    return reply.status(202).send({
      ok: true,
      accepted: true,
      ...projected.value,
      observedAt: new Date().toISOString(),
    });
  });

  app.post("/api/v2/admin/environments/:envId/execute", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("operator")(req, reply);
    if (!auth) return reply;
    if (!requireSessionMutation(auth, reply)) return reply;
    const envId = envIdOf(req);
    if (envId === null) return sendTypedError(reply, 400, "invalid_env_id");
    const body = readBody(req);
    if (!bodyHasOnly(body, [
      "_csrf", "revision", "expected_generation", "expected_state_version",
      "command", "timeout_seconds", "side_effects", "workdir", "idempotency_key",
    ]) || body.revision !== "environment-execute-json-v1") {
      return sendTypedError(reply, 400, "invalid_form");
    }
    const expectedGeneration = asInteger(body.expected_generation, 1, Number.MAX_SAFE_INTEGER);
    const expectedStateVersion = asInteger(body.expected_state_version, 0, Number.MAX_SAFE_INTEGER);
    const timeoutSeconds = asInteger(body.timeout_seconds, 1, 86400);
    const commandRaw = asOptionalText(body.command, 4096);
    const sideEffects = asOptionalText(body.side_effects, 32);
    const workdir = asOptionalText(body.workdir ?? "", 1024);
    if (expectedGeneration === null || expectedStateVersion === null || timeoutSeconds === null ||
        commandRaw === null || sideEffects === null || workdir === null) {
      return sendTypedError(reply, 400, "invalid_form");
    }
    const command = commandRaw.split("\n").map((part) => part.trim()).filter(Boolean);
    if (command.length === 0 || command.some((part) => part.length > 1024)) {
      return sendTypedError(reply, 422, "invalid_command");
    }
    let idempotencyKey = "envv2-auto";
    if (body.idempotency_key !== undefined) {
      if (typeof body.idempotency_key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(body.idempotency_key)) {
        return sendTypedError(reply, 400, "invalid_form");
      }
      idempotencyKey = body.idempotency_key;
    }
    const tenant = tenantFilter(auth);
    const scope = `${tenant}|${auth.user.username}|execute|${envId}`;
    const spec = {
      command,
      timeout_seconds: timeoutSeconds,
      side_effects: sideEffects,
      workdir: workdir === "" ? null : workdir,
    };
    const requestPayload = {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      env_id: envId,
      idempotency_key: idempotencyKey === "envv2-auto"
        ? mintIdempotencyKey(scope, { expectedGeneration, expectedStateVersion, spec })
        : idempotencyKey,
      expected_generation: expectedGeneration,
      expected_state_version: expectedStateVersion,
      spec,
    };
    const parsed = ApplicationExecuteRequestSchema.safeParse(requestPayload);
    if (!parsed.success) return sendTypedError(reply, 400, "invalid_form");
    const forwarded = await forward(reply, auth, {
      operationKey: "environment:execute",
      method: "POST",
      path: `/api/v1/environments/${encodeURIComponent(envId)}/execute`,
      body: JSON.stringify(parsed.data),
    });
    if (!forwarded.ok) return forwarded.reply;
    const projected = projectAcceptedOperation(forwarded.result, envId);
    if (!projected.ok) return sendTypedError(reply, 503, projected.code);
    audit(auth, "environment.execute", envId, "新 Admin-Web 经 API002 提交命令执行（异步受理）");
    return reply.status(202).send({
      ok: true,
      accepted: true,
      ...projected.value,
      observedAt: new Date().toISOString(),
    });
  });

  /** v2 route segment + API002 path segment per frozen lifecycle action. */
  const ROUTE_SEGMENT: Record<LifecycleAction, string> = {
    save: "save",
    save_then_release: "release",
    resume_current: "resume",
    delete: "delete",
  };

  for (const action of LIFECYCLE_ACTIONS) {
    const routeAction: LifecycleAction = action;
    const segment = ROUTE_SEGMENT[routeAction];
    app.post(`/api/v2/admin/environments/:envId/${segment}`, async (req, reply) => {
      noStore(reply);
      const auth = requireJsonRole("operator")(req, reply);
      if (!auth) return reply;
      if (!requireSessionMutation(auth, reply)) return reply;
      const envId = envIdOf(req);
      if (envId === null) return sendTypedError(reply, 400, "invalid_env_id");
      const body = readBody(req);
      if (!bodyHasOnly(body, [
        "_csrf", "revision", "action", "expected_generation", "expected_state_version",
        "confirm", "idempotency_key",
      ]) || body.revision !== "environment-lifecycle-json-v1") {
        return sendTypedError(reply, 400, "invalid_form");
      }
      if (body.action !== routeAction) {
        return sendTypedError(reply, 400, "action_route_mismatch");
      }
      const destructive = routeAction === "save_then_release" || routeAction === "delete";
      if (destructive && body.confirm !== true) {
        return sendTypedError(reply, 409, "confirmation_required");
      }
      const expectedGeneration = asInteger(body.expected_generation, 1, Number.MAX_SAFE_INTEGER);
      const expectedStateVersion = asInteger(body.expected_state_version, 0, Number.MAX_SAFE_INTEGER);
      if (expectedGeneration === null || expectedStateVersion === null) {
        return sendTypedError(reply, 400, "invalid_form");
      }
      let idempotencyKey = "envv2-auto";
      if (body.idempotency_key !== undefined) {
        if (typeof body.idempotency_key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(body.idempotency_key)) {
          return sendTypedError(reply, 400, "invalid_form");
        }
        idempotencyKey = body.idempotency_key;
      }
      const tenant = tenantFilter(auth);
      const scope = `${tenant}|${auth.user.username}|${routeAction}|${envId}`;
      const requestPayload = {
        api_version: APPLICATION_API_CONTRACT_VERSION,
        action: routeAction,
        env_id: envId,
        idempotency_key: idempotencyKey === "envv2-auto"
          ? mintIdempotencyKey(scope, { routeAction, expectedGeneration, expectedStateVersion })
          : idempotencyKey,
        expected_generation: expectedGeneration,
        expected_state_version: expectedStateVersion,
      };
      const parsed = ApplicationLifecycleMutationRequestSchema.safeParse(requestPayload);
      if (!parsed.success) return sendTypedError(reply, 400, "invalid_form");
      const forwarded = await forward(reply, auth, {
        operationKey: `environment:${segment}`,
        method: "POST",
        path: `/api/v1/environments/${encodeURIComponent(envId)}/${segment}`,
        body: JSON.stringify(parsed.data),
      });
      if (!forwarded.ok) return forwarded.reply;
      const projected = projectAcceptedOperation(forwarded.result, envId);
      if (!projected.ok) return sendTypedError(reply, 503, projected.code);
      audit(auth, `environment.${routeAction}`, envId,
        destructive ? "新 Admin-Web 经 API002 提交破坏性生命周期操作（已显式确认，异步受理）"
          : "新 Admin-Web 经 API002 提交生命周期操作（异步受理）");
      return reply.status(202).send({
        ok: true,
        accepted: true,
        ...projected.value,
        observedAt: new Date().toISOString(),
      });
    });
  }
}
