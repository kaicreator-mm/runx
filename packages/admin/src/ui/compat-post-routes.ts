/**
 * SEP05 (#732) — legacy environment/workload POST compatibility actions.
 *
 * The old UX001/UX002/W01 SSR pages were REMOVED in the atomic single-UI
 * cutover. These thin controllers stay registered so the frozen 98-route
 * inventory keeps every legacy POST with unchanged auth/CSRF/tenant
 * authority. Each action is exactly the previous page module's POST handler
 * minus the SSR rendering:
 * - success answers are redirects into the Admin-Web SPA route model (the
 *   shell serves the app and the client polls authoritative JSON);
 * - failures are typed JSON (`{ ok:false, error:{ code, message } }`), or a
 *   redirect with `?err=` for text/html form posts the shell surfaces.
 * Data flow is unchanged: the real API002 route stack via app.inject with
 * the request's own session cookie/Authorization forwarded (and `_csrf` on
 * mutations) — never a second authority, never a domain import.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { APPLICATION_API_CONTRACT_VERSION } from "@ecf/contracts";
import type { AdminRouteRegistrar } from "../server-context.ts";
import type { AuthCtx } from "../auth-policy.ts";
import { UI_WORKSPACE_SUMMARY } from "./workspace.ts";
import { ADMIN_JFR_PATH, WORKLOAD_CREATE_PATH, parseWorkloadCreateForm, readWorkloadRevisionTruth } from "./workload-create-form.ts";
import type { CompatApiCall } from "./workload-create-form.ts";

/** Session principal the compat actions render from (server AuthCtx shape). */
export interface CompatAuth {
  user: { username: string; role: string; tenant: string };
  csrf: string;
  via: "session" | "token";
}

export interface CompatPostDeps {
  /** Per-request API factory: the real API002 route stack via app.inject. */
  api: (auth: CompatAuth, req: FastifyRequest) => CompatApiCall;
}

interface UiTypedError {
  code: string;
  message: string;
}

function uiTypedError(response: { status: number; body: unknown }): UiTypedError | undefined {
  const error = (response.body as { error?: { code?: unknown; message?: unknown } } | null | undefined)?.error;
  if (error == null || typeof error !== "object") return undefined;
  return {
    code: typeof error.code === "string" ? error.code : "unavailable",
    message: typeof error.message === "string" ? error.message : "request could not be completed",
  };
}

function wantsHtml(req: FastifyRequest): boolean {
  return typeof req.headers.accept === "string" && req.headers.accept.toLowerCase().includes("text/html");
}

function formString(form: Record<string, unknown>, key: string): string {
  const value = form[key];
  return typeof value === "string" ? value : "";
}

function formNumber(form: Record<string, unknown>, key: string): number {
  return Number(formString(form, key));
}

function indexedStrings(form: Record<string, unknown>, prefix: string): string[] {
  const found: { index: number; value: string }[] = [];
  for (const [key, value] of Object.entries(form)) {
    if (!key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    if (typeof value !== "string") continue;
    found.push({ index: Number(suffix), value });
  }
  return found.sort((a, b) => a.index - b.index).map((entry) => entry.value);
}

function parseBuildArgs(raw: string): Record<string, string> {
  const args: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    args[key] = trimmed.slice(eq + 1);
  }
  return args;
}

/** Failure answer for a compat POST: typed JSON, or a shell redirect for forms. */
function sendCompatError(
  req: FastifyRequest,
  reply: FastifyReply,
  target: string,
  error: UiTypedError,
  upstreamStatus?: number,
): unknown {
  if (wantsHtml(req)) {
    return reply.redirect(target + "?err=" + encodeURIComponent(`${error.message}（${error.code}）`));
  }
  const status = upstreamStatus === 403 || upstreamStatus === 404 || upstreamStatus === 409
    ? upstreamStatus
    : upstreamStatus === 400 || error.code === "invalid" ? 422 : 503;
  return reply.status(status).send({ ok: false, error });
}

function redirectToOperation(reply: FastifyReply, envId: string, opId: string): unknown {
  return reply.redirect(`/environments?id=${encodeURIComponent(envId)}` +
    (opId === "" ? "" : `&operation=${encodeURIComponent(opId)}`));
}

export const registerEnvironmentCompatPostRoutes: (
  app: FastifyInstance,
  ctx: Parameters<AdminRouteRegistrar>[1],
  deps: CompatPostDeps,
) => void = (app, ctx, deps) => {
  const { requireRole } = ctx;

  // -- Create (context upload → build) ----------------------------------------
  app.post("/environments/new", async (req, reply) => {
    const auth = requireRole("operator")(req, reply) as CompatAuth | undefined;
    if (!auth) return reply;
    const form = (req.body ?? {}) as Record<string, unknown>;
    const contextB64 = formString(form, "context_b64").trim();
    const dockerfilePath = formString(form, "dockerfile_path").trim();
    if (contextB64 === "" || dockerfilePath === "") {
      return sendCompatError(req, reply, "/environments?view=build",
        { code: "invalid", message: "缺少构建上下文（base64）或 Dockerfile 路径" }, 400);
    }
    const call = deps.api(auth, req);
    // ① real CTX1 context upload surface → CP-derived tenant-scoped context_ref
    const upload = await call("POST", "/api/v1/builds/context", {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      context_b64: contextB64,
      dockerfile_path: dockerfilePath,
    });
    if (upload.status !== 200) {
      return sendCompatError(req, reply, "/environments?view=build",
        uiTypedError(upload) ?? { code: "unavailable", message: "context upload failed" }, upload.status);
    }
    const uploaded = upload.body as {
      context_ref: string; context_hash: string; uploaded_by: string; dockerfile_path: string;
    };
    // ② build create with the uploaded reference (server derives tenant)
    const build = await call("POST", "/api/v1/builds", {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      idempotency_key: `ui-build-${randomUUID()}`,
      build: {
        request_id: `ui-req-${randomUUID()}`,
        source: {
          source_id: `ui-src-${randomUUID()}`,
          tenant: auth.user.tenant,
          context_ref: uploaded.context_ref,
          context_hash: uploaded.context_hash,
          dockerfile_path: uploaded.dockerfile_path,
          uploaded_by: uploaded.uploaded_by,
          source_revision: null,
        },
        target: formString(form, "target").trim() === "" ? null : formString(form, "target").trim(),
        args: parseBuildArgs(formString(form, "args")),
        platform: formString(form, "platform").trim() === "" ? "linux/amd64" : formString(form, "platform").trim(),
        secrets: [],
      },
    });
    if (build.status !== 200) {
      return sendCompatError(req, reply, "/environments?view=build",
        uiTypedError(build) ?? { code: "unavailable", message: "build create failed" }, build.status);
    }
    const buildId = (build.body as { operation?: { build_id?: unknown } }).operation?.build_id;
    if (typeof buildId !== "string") {
      return sendCompatError(req, reply, "/environments?view=build",
        { code: "unavailable", message: "build create returned no operation" }, 503);
    }
    // Redirect to the build detail deep link (progress renders ONLY from polls).
    return reply.redirect(`/environments?build=${encodeURIComponent(buildId)}`);
  });

  // -- Environment create (revision from a PUBLISHED build) --------------------
  app.post("/environments", async (req, reply) => {
    const auth = requireRole("operator")(req, reply) as CompatAuth | undefined;
    if (!auth) return reply;
    const form = (req.body ?? {}) as Record<string, unknown>;
    const revisionId = formString(form, "revision_id");
    const call = deps.api(auth, req);
    const res = await call("POST", "/api/v1/environments", {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      idempotency_key: `ui-create-${randomUUID()}`,
      revision_id: revisionId,
      workspace: UI_WORKSPACE_SUMMARY,
      compute: {
        cpu: Number(formString(form, "cpu") || "1"),
        memory_gib: Number(formString(form, "memory_gib") || "2"),
        max_seconds: Number(formString(form, "max_seconds") || "600"),
      },
      network: { egress_class: formString(form, "egress_class") || "registries" },
    });
    if (res.status === 200) {
      const operation = (res.body as { operation?: { op_id?: unknown; env_id?: unknown } }).operation;
      const opId = operation != null && typeof operation.op_id === "string" ? operation.op_id : "";
      const envId = operation != null && typeof operation.env_id === "string" ? operation.env_id : "";
      if (envId === "") return reply.redirect("/environments");
      return redirectToOperation(reply, envId, opId);
    }
    return sendCompatError(req, reply, "/environments",
      uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" }, res.status);
  });

  // -- Mutations (thin controllers over the API002 routes) ---------------------
  const lifecycleMutation = (
    uiAction: "save" | "release" | "resume" | "delete",
    apiAction: "save" | "save_then_release" | "resume_current" | "delete",
  ) => async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = requireRole("operator")(req, reply) as CompatAuth | undefined;
    if (!auth) return reply;
    const envId = String((req.params as { envId?: unknown }).envId ?? "");
    const form = (req.body ?? {}) as Record<string, unknown>;
    const call = deps.api(auth, req);
    const res = await call("POST", `/api/v1/environments/${encodeURIComponent(envId)}/${uiAction}`, {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      action: apiAction,
      env_id: envId,
      idempotency_key: `ui-${uiAction}-${randomUUID()}`,
      expected_generation: formNumber(form, "expected_generation"),
      expected_state_version: formNumber(form, "expected_state_version"),
    });
    if (res.status === 200) {
      const operation = (res.body as { operation?: { op_id?: unknown } }).operation;
      const opId = operation != null && typeof operation.op_id === "string" ? operation.op_id : "";
      return redirectToOperation(reply, envId, opId);
    }
    return sendCompatError(req, reply, `/environments?id=${encodeURIComponent(envId)}`,
      uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" }, res.status);
  };
  app.post("/environments/:envId/save", lifecycleMutation("save", "save"));
  app.post("/environments/:envId/release", lifecycleMutation("release", "save_then_release"));
  app.post("/environments/:envId/resume", lifecycleMutation("resume", "resume_current"));
  app.post("/environments/:envId/delete", lifecycleMutation("delete", "delete"));

  // -- Execute submit (thin controller over the API002 execute route) ----------
  app.post("/environments/:envId/execute", async (req, reply) => {
    const auth = requireRole("operator")(req, reply) as CompatAuth | undefined;
    if (!auth) return reply;
    const envId = String((req.params as { envId?: unknown }).envId ?? "");
    const form = (req.body ?? {}) as Record<string, unknown>;
    const command = indexedStrings(form, "command_").map((token) => token.trim()).filter((token) => token !== "");
    const env: Record<string, string> = {};
    const keys = indexedStrings(form, "env_key_").map((key) => key.trim());
    const vals = indexedStrings(form, "env_value_");
    keys.forEach((key, index) => {
      if (key !== "") env[key] = vals[index] ?? "";
    });
    const timeoutRaw = formString(form, "timeout_seconds").trim();
    const timeout = Number(timeoutRaw);
    const sideEffectsRaw = formString(form, "side_effects");
    const workdirRaw = formString(form, "workdir").trim();
    const fail = (message: string, status = 422) =>
      sendCompatError(req, reply, `/executions?id=${encodeURIComponent(envId)}`,
        { code: "invalid", message }, status);
    if (command.length < 1) return fail("至少需要一个 argv 令牌（spec.command 最少 1 项）");
    if (timeoutRaw === "" || !Number.isInteger(timeout) || timeout <= 0) {
      return fail("timeout_seconds 必填且为正整数（S0 无默认值）");
    }
    const call = deps.api(auth, req);
    const res = await call("POST", `/api/v1/environments/${encodeURIComponent(envId)}/execute`, {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      env_id: envId,
      idempotency_key: `ui-exec-${randomUUID()}`,
      expected_generation: formNumber(form, "expected_generation"),
      expected_state_version: formNumber(form, "expected_state_version"),
      spec: {
        command,
        timeout_seconds: timeout,
        side_effects: sideEffectsRaw === "idempotent" || sideEffectsRaw === "external" ? sideEffectsRaw : "none",
        env,
        workdir: workdirRaw === "" ? null : workdirRaw,
      },
    });
    if (res.status === 200) {
      const operation = (res.body as { operation?: { op_id?: unknown } }).operation;
      const opId = operation != null && typeof operation.op_id === "string" ? operation.op_id : "";
      // The accepted operation is the acceptance signal (never the POST body as
      // success); the SPA polls the operation route until terminal/ambiguous.
      return redirectToOperation(reply, envId, opId);
    }
    return sendCompatError(req, reply, `/executions?id=${encodeURIComponent(envId)}`,
      uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" }, res.status);
  });

  // -- W01 workload create (thin controller over the JFR route) ----------------
  app.post(WORKLOAD_CREATE_PATH, async (req, reply) => {
    const auth = requireRole("operator")(req, reply) as CompatAuth | undefined;
    if (!auth) return reply;
    const parsed = parseWorkloadCreateForm(req.body);
    const { form } = parsed;
    const call = deps.api(auth, req);
    // A stale browser form is never sufficient: recheck READY + owner.
    const truth = await readWorkloadRevisionTruth(call, form.revisionId, auth.user.tenant);
    let errorCode: string | undefined;
    let accepted: { jobId: string; created: boolean } | undefined;
    if (req.url.includes("?")) errorCode = "forbidden";
    else if (!parsed.ok) errorCode = parsed.errorCode;
    else if (truth.kind !== "ready") errorCode = truth.kind;
    else {
      const response = await call("POST", ADMIN_JFR_PATH, parsed.request as Record<string, unknown>);
      const body = response.body as Record<string, unknown> | undefined;
      if (response.status === 202 && body?.["ok"] === true) {
        const result = body["result"] as Record<string, unknown> | undefined;
        if (result && result["revision_id"] === form.revisionId &&
            result["idempotency_key"] === form.idempotencyKey &&
            typeof result["job_id"] === "string") {
          accepted = { jobId: result["job_id"], created: result["created"] === true };
        } else errorCode = "unavailable";
      } else if (body && typeof body === "object" && typeof (body["error"] as Record<string, unknown> | undefined)?.["code"] === "string") {
        errorCode = String((body["error"] as Record<string, unknown>)["code"]);
      } else errorCode = "unavailable";
    }
    if (accepted) {
      return reply.redirect(`/jobs?id=${encodeURIComponent(accepted.jobId)}`);
    }
    const status = errorCode === "invalid_request" ? 400 :
      errorCode === "not_visible" ? 404 : errorCode === "forbidden" ? 403 :
      errorCode === "not_ready" || errorCode === "conflict" ? 409 : 503;
    return sendCompatError(req, reply, "/jobs/new",
      { code: errorCode ?? "unavailable", message: errorCode ?? "unavailable" }, status);
  });
};

// Re-exported for the preserved U03 pure-oracle tests (previously via menu.ts).
export type { CompatAuth as UiAuth, CompatApiCall as UiApiCall };
export type { AuthCtx };
