import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionSpecSchema } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import { createAdminAuthPolicy } from "../src/auth-policy.ts";
import type { ApplicationInvokeRequest, ApplicationInvokeResponse } from "../src/application-api.ts";

const API_VERSION = "0.4.0-api001-r1";

type AuthorityRequest = {
  operationKey: string; method: string; path: string; body?: string;
  principal: { tenant: string; role: string; subject?: unknown };
  effectiveTenant: string;
};

function makeAccepted(envId: string, kind: string, opId = `op-${kind}-1`) {
  return {
    api_version: API_VERSION,
    operation: {
      op_id: opId, env_id: envId, expected_generation: 1, expected_state_version: 2,
      kind, idempotency_key: "idem-1", input_hash: "hash-1", phase: "ADMITTED",
      effect_ids: []
    },
    outcome: { operation_id: opId, state: "accepted", terminal: false, error: null }
  };
}

function makePoll(envId: string, opId: string, phase: string, state: string, envState: string, error: unknown = null) {
  return {
    api_version: API_VERSION,
    operation: {
      op_id: opId, env_id: envId, expected_generation: 1, expected_state_version: 2,
      kind: "EXECUTE", idempotency_key: "idem-1", input_hash: "hash-1", phase,
      effect_ids: [], error: phase === "FAILED" ? "boom" : null
    },
    outcome: { operation_id: opId, state, terminal: state === "succeeded" || state === "failed", error },
    environment_state: envState
  };
}

const unavailable = {
  status: 503,
  body: { ok: false as const, error: { code: "unavailable", message: "cp down", operation_id: null, retryable: true } }
};

interface Harness {
  app: Awaited<ReturnType<typeof createAdminServer>>["app"];
  store: Awaited<ReturnType<typeof createAdminServer>>["store"];
  invoke: ReturnType<typeof vi.fn>;
  cookie: string;
  csrf: string;
  dir: string;
  viewerCookie: string;
  operatorCookie: string;
  operatorCsrf: string;
}

async function startHarness(
  script: (request: ApplicationInvokeRequest) => ApplicationInvokeResponse | Promise<ApplicationInvokeResponse>
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "runx-env-v2-mut-"));
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: "env-v2-password",
    applicationAssertionSecret: "env-v2-assertion-channel-secret",

    effectiveTenant: "default"
  });
  store.createUser("viewer-1", "viewer-password", "viewer", "default");
  store.createUser("operator-1", "operator-password", "operator", "default");
  const invoke = vi.fn(async (request: ApplicationInvokeRequest): Promise<ApplicationInvokeResponse> =>
    script(request));
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    const envelope = JSON.parse(String(init?.body)) as {
      assertion: { payload: { operation_key: string } };
      principal: { tenant: string; role: string; subject: string };
      request: { method: string; path: string; body?: string };
      query?: string;
    };
    const result = await invoke({
      method: envelope.request.method as "GET" | "POST",
      path: envelope.request.path,
      body: envelope.request.body,
      query: envelope.query,
      operationKey: envelope.assertion.payload.operation_key,
      effectiveTenant: envelope.principal.tenant,
      principal: {
        role: envelope.principal.role as "viewer" | "operator" | "admin",
        tenant: envelope.principal.tenant,
        subject: envelope.principal.subject as unknown as { kind: "user"; subject_id: string; username?: string | null },
      },
    });
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { "content-type": "application/json" } });
  }));
  await app.ready();
  const login = async (username: string, password: string) => {
    const res = await app.inject({
      method: "POST", url: "/api/v2/admin/login",
      headers: { origin: "http://localhost:80" },
      payload: { username, password }
    });
    expect(res.statusCode).toBe(200);
    return String(res.headers["set-cookie"]).split(";")[0]!;
  };
  const cookie = await login("admin", "env-v2-password");
  const viewerCookie = await login("viewer-1", "viewer-password");
  const operatorCookie = await login("operator-1", "operator-password");
  const boot = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie } });
  const csrf = boot.json().csrfToken as string;
  const operatorBoot = await app.inject({
    method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie: operatorCookie }
  });
  const operatorCsrf = operatorBoot.json().csrfToken as string;
  return { app, store, invoke, cookie, csrf, dir, viewerCookie, operatorCookie, operatorCsrf };
}

async function stopHarness(h: Harness): Promise<void> {
  h.store.close();
  await h.app.close();
  rmSync(h.dir, { recursive: true, force: true });
}

afterEach(() => vi.restoreAllMocks());

describe("SEP04-B environments v2: create/execute mutations, idempotency and CSRF", () => {
  it("create validates the S0 contract, mints deterministic idempotency keys and returns 202 acceptance only", async () => {
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments") return { status: 200, body: { ok: true, result: makeAccepted("env-new", "CREATE", "op-create-1") } };
      return unavailable;
    });
    const { app, invoke, cookie, csrf } = h;
    try {
      const anon = await app.inject({
        method: "POST", url: "/api/v2/admin/environments",
        payload: { revision: "environment-create-json-v1", revision_id: "rev-1", cpu: 2, memory_gib: 4, max_seconds: 600, egress_class: "internal" }
      });
      expect(anon.statusCode).toBe(401);
      const viewer = await app.inject({
        method: "POST", url: "/api/v2/admin/environments", headers: { cookie: h.viewerCookie },
        payload: { _csrf: csrf, revision: "environment-create-json-v1", revision_id: "rev-1", cpu: 2, memory_gib: 4, max_seconds: 600, egress_class: "internal" }
      });
      expect(viewer.statusCode).toBe(403);
      const noCsrf = await app.inject({
        method: "POST", url: "/api/v2/admin/environments", headers: { cookie },
        payload: { revision: "environment-create-json-v1", revision_id: "rev-1", cpu: 2, memory_gib: 4, max_seconds: 600, egress_class: "internal" }
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(invoke).not.toHaveBeenCalled();

      const payload = {
        _csrf: csrf, revision: "environment-create-json-v1", revision_id: "rev-1",
        cpu: 2, memory_gib: 4, max_seconds: 600, egress_class: "internal",
        provider: "aliyun", regions: "cn-hangkong, ap-southeast-1"
      };
      const forged = await app.inject({ method: "POST", url: "/api/v2/admin/environments", headers: { cookie }, payload: { ...payload, tenant: "foreign" } });
      expect(forged.statusCode).toBe(400);
      const badRevision = await app.inject({ method: "POST", url: "/api/v2/admin/environments", headers: { cookie }, payload: { ...payload, revision: "evil-v1" } });
      expect(badRevision.statusCode).toBe(400);
      const badRegion = await app.inject({ method: "POST", url: "/api/v2/admin/environments", headers: { cookie }, payload: { ...payload, regions: "bad region!" } });
      expect(badRegion.statusCode).toBe(422);
      expect(invoke).not.toHaveBeenCalled();

      const first = await app.inject({ method: "POST", url: "/api/v2/admin/environments", headers: { cookie }, payload });
      expect(first.statusCode).toBe(202);
      expect(first.json()).toMatchObject({
        ok: true, accepted: true,
        operation: { op_id: "op-create-1", kind: "CREATE", phase: "ADMITTED" },
        outcome: { state: "accepted", terminal: false }
      });
      // Replay of the identical form observes the same idempotency key (no second op admitted).
      const replay = await app.inject({ method: "POST", url: "/api/v2/admin/environments", headers: { cookie }, payload });
      expect(replay.statusCode).toBe(202);
      expect(invoke).toHaveBeenCalledTimes(2);
      const bodies = invoke.mock.calls.map((call) => JSON.parse((call[0] as AuthorityRequest).body ?? "{}"));
      expect(bodies[0].idempotency_key).toBe(bodies[1].idempotency_key);
      expect(bodies[0].idempotency_key).toMatch(/^envv2-[0-9a-f]{48}$/);
      expect(bodies[0].api_version).toBe(API_VERSION);
      expect(bodies[0].workspace).toEqual({
        root: "/workspace",
        excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"]
      });
      expect(bodies[0].compute).toMatchObject({ cpu: 2, memory_gib: 4, max_seconds: 600, provider: "aliyun", regions: ["cn-hangkong", "ap-southeast-1"] });
      // The assertion is signed for the pinned deployment tenant, never a request-supplied one.
      for (const call of invoke.mock.calls) {
        expect((call[0] as AuthorityRequest).effectiveTenant).toBe("default");
        expect(((call[0] as AuthorityRequest).principal.subject as unknown as { subject_id?: unknown }).subject_id).toBeDefined(); // tenant rides effectiveTenant (S0 envelope)
        expect((call[0] as AuthorityRequest).operationKey).toBe("environment:create");
      }
      expect(JSON.stringify(first.json())).not.toContain("csrf");
      const auditRow = h.store.listAudit().find((entry) => entry.action === "environment.create");
      expect(auditRow).toBeDefined();
    } finally { await stopHarness(h); }
  });

  it("execute carries the generation/state_version fence and never reports acceptance as completion", async () => {
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments/env-1/execute") return { status: 200, body: { ok: true, result: makeAccepted("env-1", "EXECUTE", "op-exec-1") } };
      return unavailable;
    });
    const { app, invoke, operatorCookie, operatorCsrf } = h;
    try {
      const okPayload = {
        _csrf: operatorCsrf, revision: "environment-execute-json-v1",
        expected_generation: 1, expected_state_version: 2,
        command: "echo\nhello", timeout_seconds: 60, side_effects: "none", workdir: "/workspace"
      };
      const accepted = await app.inject({ method: "POST", url: "/api/v2/admin/environments/env-1/execute", headers: { cookie: operatorCookie }, payload: okPayload });
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toMatchObject({
        ok: true, accepted: true,
        operation: { op_id: "op-exec-1", kind: "EXECUTE" },
        outcome: { state: "accepted", terminal: false }
      });
      const body = JSON.parse((invoke.mock.calls[0]![0] as AuthorityRequest).body ?? "{}");
      expect(body).toMatchObject({
        api_version: API_VERSION, env_id: "env-1",
        expected_generation: 1, expected_state_version: 2,
        spec: { command: ["echo", "hello"], timeout_seconds: 60, side_effects: "none", workdir: "/workspace" }
      });
      expect((invoke.mock.calls[0]![0] as AuthorityRequest).operationKey).toBe("environment:execute");

      // Stale fence surfaces as a typed conflict from the authority, zero invented success.
      invoke.mockImplementationOnce(async () => ({
        status: 409,
        body: { ok: false as const, error: { code: "conflict", message: "generation fence", operation_id: null, retryable: false } }
      }));
      const stale = await app.inject({ method: "POST", url: "/api/v2/admin/environments/env-1/execute", headers: { cookie: operatorCookie }, payload: { ...okPayload, expected_generation: 0 } });
      expect(stale.statusCode).toBe(400);
      const staleOk = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/execute", headers: { cookie: operatorCookie },
        payload: { ...okPayload, expected_generation: 99, expected_state_version: 99 }
      });
      expect(staleOk.statusCode).toBe(409);
      expect(staleOk.json().error.code).toBe("conflict");

      // Malformed command and mismatched action revision fail before any CP byte.
      const emptyCommand = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/execute", headers: { cookie: operatorCookie },
        payload: { ...okPayload, command: "   " }
      });
      expect(emptyCommand.statusCode).toBe(422);
      const badEnv = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/../execute", headers: { cookie: operatorCookie }, payload: okPayload
      });
      expect([400, 404]).toContain(badEnv.statusCode);
    } finally { await stopHarness(h); }
  });
});

describe("SEP04-B environments v2: accepted-operation identity fails closed (#729 LOCAL_REPAIR)", () => {
  it("wrong-env acceptance and outcome/op identity mismatch are refused: 503, never 202, no success audit", async () => {
    let executePayload: unknown = makeAccepted("env-other", "EXECUTE", "op-exec-1");
    let savePayload: unknown = makeAccepted("env-other", "SAVE", "op-save-1");
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments/env-1/execute") {
        return { status: 200, body: { ok: true, result: executePayload } };
      }
      if (path.endsWith("/save")) return { status: 200, body: { ok: true, result: savePayload } };
      return unavailable;
    });
    const { app, cookie, csrf, store } = h;
    try {
      const execPayload = {
        _csrf: csrf, revision: "environment-execute-json-v1",
        expected_generation: 1, expected_state_version: 2,
        command: "echo hi", timeout_seconds: 60, side_effects: "none"
      };

      // Structurally valid acceptance bound to a different environment is not projected.
      const wrongEnv = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/execute",
        headers: { cookie }, payload: execPayload
      });
      expect(wrongEnv.statusCode).toBe(503);
      expect(wrongEnv.statusCode).not.toBe(202);
      expect(wrongEnv.json().error.code).toBe("object_mismatch");

      // An outcome referencing a different durable operation than the admitted one fails closed.
      executePayload = {
        ...makeAccepted("env-1", "EXECUTE", "op-exec-2"),
        outcome: { operation_id: "op-other", state: "accepted", terminal: false, error: null }
      };
      const mismatchedOp = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/execute",
        headers: { cookie }, payload: execPayload
      });
      expect(mismatchedOp.statusCode).toBe(503);
      expect(mismatchedOp.statusCode).not.toBe(202);
      expect(mismatchedOp.json().error.code).toBe("invalid_authority_response");

      // Lifecycle mutations bind the accepted operation to the requested :envId as well.
      const save = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/save", headers: { cookie },
        payload: {
          _csrf: csrf, revision: "environment-lifecycle-json-v1", action: "save",
          expected_generation: 1, expected_state_version: 2
        }
      });
      expect(save.statusCode).toBe(503);
      expect(save.statusCode).not.toBe(202);
      expect(save.json().error.code).toBe("object_mismatch");

      // No negative case may emit an acceptance body or leave a success audit trail.
      expect(store.listAudit().filter((entry) => entry.action.startsWith("environment."))).toHaveLength(0);
    } finally { await stopHarness(h); }
  });
});

describe("SEP04-B environments v2: lifecycle mutations with destructive confirmation", () => {
  it("save/resume proceed with fences; release/delete require explicit confirm and map authority conflicts", async () => {
    const h = await startHarness(async ({ path }) => {
      if (path.endsWith("/save")) return { status: 200, body: { ok: true, result: makeAccepted("env-1", "SAVE", "op-save-1") } };
      if (path.endsWith("/resume")) return { status: 200, body: { ok: true, result: makeAccepted("env-1", "RESUME", "op-resume-1") } };
      if (path.endsWith("/release")) return { status: 200, body: { ok: true, result: makeAccepted("env-1", "RELEASE", "op-release-1") } };
      if (path.endsWith("/delete")) return {
        status: 409,
        body: { ok: false as const, error: { code: "conflict", message: "stale generation", operation_id: null, retryable: false } }
      };
      return unavailable;
    });
    const { app, invoke, cookie, csrf } = h;
    try {
      const base = {
        _csrf: csrf, revision: "environment-lifecycle-json-v1",
        expected_generation: 1, expected_state_version: 2
      };
      const actionMismatch = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/save", headers: { cookie },
        payload: { ...base, action: "delete" }
      });
      expect(actionMismatch.statusCode).toBe(400);
      expect(actionMismatch.json().error.code).toBe("action_route_mismatch");

      const save = await app.inject({ method: "POST", url: "/api/v2/admin/environments/env-1/save", headers: { cookie }, payload: { ...base, action: "save" } });
      expect(save.statusCode).toBe(202);
      expect(save.json()).toMatchObject({ operation: { kind: "SAVE" }, outcome: { state: "accepted" } });
      const saveBody = JSON.parse((invoke.mock.calls[0]![0] as AuthorityRequest).body ?? "{}");
      expect(saveBody).toMatchObject({ action: "save", env_id: "env-1", expected_generation: 1 });

      const resume = await app.inject({ method: "POST", url: "/api/v2/admin/environments/env-1/resume", headers: { cookie }, payload: { ...base, action: "resume_current" } });
      expect(resume.statusCode).toBe(202);

      // Destructive without confirmation: rejected before the authority is touched.
      const noConfirm = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/delete", headers: { cookie },
        payload: { ...base, action: "delete" }
      });
      expect(noConfirm.statusCode).toBe(409);
      expect(noConfirm.json().error.code).toBe("confirmation_required");
      const releaseNoConfirm = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/release", headers: { cookie },
        payload: { ...base, action: "save_then_release" }
      });
      expect(releaseNoConfirm.statusCode).toBe(409);
      expect(releaseNoConfirm.json().error.code).toBe("confirmation_required");
      expect(invoke.mock.calls.filter((call) => (call[0] as AuthorityRequest).method === "POST")).toHaveLength(2);

      const release = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/release", headers: { cookie },
        payload: { ...base, action: "save_then_release", confirm: true }
      });
      expect(release.statusCode).toBe(202);
      expect(JSON.parse((invoke.mock.calls[2]![0] as AuthorityRequest).body ?? "{}").action).toBe("save_then_release");

      // Authority conflict (stale fence) surfaces as 409, never as success.
      const del = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/delete", headers: { cookie },
        payload: { ...base, action: "delete", confirm: true }
      });
      expect(del.statusCode).toBe(409);
      expect(del.json().error.code).toBe("conflict");

      // Bearer token authenticates but cannot drive session-bound mutations.
      const bearer = h.store.createApiToken("ops-token", "operator", "default").token;
      const bearerTry = await app.inject({
        method: "POST", url: "/api/v2/admin/environments/env-1/save",
        headers: { authorization: `Bearer ${bearer}` },
        payload: { ...base, action: "save" }
      });
      expect(bearerTry.statusCode).toBe(403);
      expect(bearerTry.json().error.code).toBe("session_required");
    } finally { await stopHarness(h); }
  });
});

describe("SEP04-B environments v2: operation poll and execution reads stay truthful", () => {
  it("poll distinguishes accepted/running/succeeded/failed; ambiguous carries its operation id", async () => {
    let pollPayload: unknown = makePoll("env-1", "op-1", "ADMITTED", "accepted", "READY");
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments/env-1/operations/op-1") return { status: 200, body: { ok: true, result: pollPayload } };
      return unavailable;
    });
    const { app, cookie } = h;
    try {
      const accepted = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1", headers: { cookie } });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toMatchObject({ outcome: { state: "accepted", terminal: false }, environment_state: "READY" });

      pollPayload = makePoll("env-1", "op-1", "RUNNING", "running", "READY");
      const running = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1", headers: { cookie } });
      expect(running.json()).toMatchObject({ outcome: { state: "running", terminal: false } });

      pollPayload = makePoll("env-1", "op-1", "COMPLETED", "succeeded", "READY");
      const done = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1", headers: { cookie } });
      expect(done.json()).toMatchObject({ outcome: { state: "succeeded", terminal: true } });

      pollPayload = makePoll("env-1", "op-1", "FAILED", "failed", "READY",
        { code: "operation_failure", message: "boom", operation_id: "op-1", retryable: false });
      const failed = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1", headers: { cookie } });
      expect(failed.json()).toMatchObject({ outcome: { state: "failed", terminal: true } });

      // Viewer operation polling must not expose arbitrary execution failure details.
      const pollSecret = "POLL_FAILURE_SECRET_SENTINEL_788";
      const failedPoll = makePoll("env-1", "op-1", "FAILED", "failed", "READY", {
        code: "operation_failure", message: pollSecret, operation_id: "op-1", retryable: false
      });
      pollPayload = {
        ...failedPoll,
        operation: {
          ...failedPoll.operation,
          error: pollSecret,
          result: {
            executionId: "exec-1",
            exitCode: null,
            ambiguous: true,
            reason: pollSecret,
            output: pollSecret
          }
        }
      };
      const viewerPoll = await app.inject({
        method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1",
        headers: { cookie: h.viewerCookie }
      });
      expect(viewerPoll.statusCode).toBe(200);
      expect(viewerPoll.json().operation.error).toBe("[REDACTED]");
      expect(viewerPoll.json().operation.result).toEqual({ executionId: "exec-1", ambiguous: true });
      expect(viewerPoll.json().outcome.error.message).toBe("[REDACTED]");
      expect(JSON.stringify(viewerPoll.json())).not.toContain(pollSecret);

      const operatorPoll = await app.inject({
        method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1",
        headers: { cookie: h.operatorCookie }
      });
      expect(operatorPoll.statusCode).toBe(200);
      expect(operatorPoll.json().operation.error).toBe(pollSecret);
      expect(operatorPoll.json().operation.result.reason).toBe(pollSecret);
      expect(operatorPoll.json().outcome.error.message).toBe(pollSecret);

      // A terminal operation must never be re-labelled ambiguous by the authority.
      pollPayload = {
        ...makePoll("env-1", "op-1", "COMPLETED", "ambiguous", "READY"),
        outcome: { operation_id: "op-1", state: "ambiguous", terminal: false, error: { code: "ambiguous", message: "?", operation_id: "op-1", retryable: false } }
      };
      const forged = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1", headers: { cookie } });
      expect(forged.statusCode).toBe(503);
      expect(forged.json().error.code).toBe("invalid_authority_response");

      // Wrong-env operation is not projected.
      pollPayload = makePoll("env-other", "op-1", "ADMITTED", "accepted", "READY");
      const wrongEnv = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1", headers: { cookie } });
      expect(wrongEnv.statusCode).toBe(503);
      expect(wrongEnv.json().error.code).toBe("object_mismatch");

      // The operation envelope may be schema-valid and still belong to another URL object.
      pollPayload = makePoll("env-1", "op-other", "ADMITTED", "accepted", "READY");
      const wrongOperation = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1", headers: { cookie } });
      expect(wrongOperation.statusCode).toBe(503);
      expect(wrongOperation.json().error.code).toBe("object_mismatch");

      // Authority-side ambiguous error keeps the durable operation id for polling.
      const ambiguousError = {
        status: 409,
        body: { ok: false as const, error: { code: "ambiguous", message: "outcome unknown", operation_id: "op-1", retryable: false } }
      };
      h.invoke.mockImplementationOnce(async () => ambiguousError);
      pollPayload = makePoll("env-1", "op-1", "ADMITTED", "accepted", "READY");
      const ambiguous = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/operations/op-1", headers: { cookie } });
      expect(ambiguous.statusCode).toBe(409);
      expect(ambiguous.json().error).toMatchObject({ code: "ambiguous", operation_id: "op-1" });
    } finally { await stopHarness(h); }
  });

  it("redacts env values and argv in execution reads and fully redacts viewer log text", async () => {
    const envSecret = "ENV_SECRET_SENTINEL_788";
    const argvSecret = "ARGV_SECRET_SENTINEL_788";
    const logSecret = "LOG_SECRET_SENTINEL_788";
    const resultErrorSecret = "RESULT_ERROR_SECRET_SENTINEL_788";
    const writeSpec = {
      command: ["node", "--token", argvSecret],
      timeout_seconds: 60,
      side_effects: "none" as const,
      env: { API_TOKEN: envSecret },
      workdir: null
    };
    expect(ExecutionSpecSchema.parse(writeSpec)).toEqual(writeSpec);

    const execution = {
      execution_id: "exec-1", env_id: "env-1", owner_id: "owner-1", generation: 1,
      agent_incarnation_id: "agent-1", op_id: "op-exec-1",
      spec: writeSpec,
      status: "TERMINAL", gate_id: null, stdout_ref: "ref://stdout", stderr_ref: null,
      result: { exitCode: 0, output: envSecret, diagnostic: logSecret }
    };
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments/env-1/executions") {
        return { status: 200, body: { ok: true, result: { api_version: API_VERSION, env_id: "env-1", executions: [execution] } } };
      }
      if (path.endsWith("/executions/exec-1")) {
        return {
          status: 200,
          body: {
            ok: true,
            result: {
              api_version: API_VERSION,
              execution: {
                ...execution,
                result: { exitCode: 1, output: envSecret, diagnostic: resultErrorSecret }
              },
              outcome: {
                operation_id: "op-exec-1", state: "failed", terminal: true,
                error: {
                  code: "operation_failure",
                  message: resultErrorSecret,
                  operation_id: "op-exec-1",
                  retryable: false
                }
              }
            }
          }
        };
      }
      if (path.endsWith("/executions/exec-1/logs")) {
        return {
          status: 200,
          body: {
            ok: true,
            result: {
              api_version: API_VERSION,
              env_id: "env-1",
              execution_id: "exec-1",
              entries: [{ at: "2026-11-05T00:00:00Z", stream: "stdout", text: `output ${envSecret} ${argvSecret} ${logSecret}` }]
            }
          }
        };
      }
      return unavailable;
    });
    try {
      const history = await h.app.inject({
        method: "GET",
        url: "/api/v2/admin/environments/env-1/executions",
        headers: { cookie: h.viewerCookie }
      });
      expect(history.statusCode).toBe(200);
      expect(history.headers["cache-control"]).toBe("no-store");
      expect(history.json().executions[0].spec.env).toEqual({ API_TOKEN: "[REDACTED]" });
      expect(history.json().executions[0].spec.command).toEqual(["[REDACTED]", "[REDACTED]", "[REDACTED]"]);
      expect(history.json().executions[0].result).toEqual({ exitCode: 0 });
      expect(JSON.stringify(history.json())).not.toContain(envSecret);
      expect(JSON.stringify(history.json())).not.toContain(logSecret);
      expect(JSON.stringify(history.json())).not.toContain(argvSecret);

      const result = await h.app.inject({
        method: "GET",
        url: "/api/v2/admin/environments/env-1/executions/exec-1",
        headers: { cookie: h.viewerCookie }
      });
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.json().execution.spec.env).toEqual({ API_TOKEN: "[REDACTED]" });
      expect(result.json().execution.spec.command).toEqual(["[REDACTED]", "[REDACTED]", "[REDACTED]"]);
      expect(result.json().execution.result).toEqual({ exitCode: 1 });
      expect(result.json().outcome.error.message).toBe("[REDACTED]");
      expect(JSON.stringify(result.json())).not.toContain(envSecret);
      expect(JSON.stringify(result.json())).not.toContain(logSecret);
      expect(JSON.stringify(result.json())).not.toContain(argvSecret);
      expect(JSON.stringify(result.json())).not.toContain(resultErrorSecret);

      const operatorResult = await h.app.inject({
        method: "GET",
        url: "/api/v2/admin/environments/env-1/executions/exec-1",
        headers: { cookie: h.operatorCookie }
      });
      expect(operatorResult.statusCode).toBe(200);
      expect(operatorResult.json().outcome.error.message).toBe(resultErrorSecret);

      const viewerLogs = await h.app.inject({
        method: "GET",
        url: "/api/v2/admin/environments/env-1/executions/exec-1/logs",
        headers: { cookie: h.viewerCookie }
      });
      expect(viewerLogs.statusCode).toBe(200);
      expect(viewerLogs.headers["cache-control"]).toBe("no-store");
      expect(viewerLogs.json().entries).toEqual([
        { at: "2026-11-05T00:00:00Z", stream: "stdout", text: "[REDACTED]" },
      ]);
      const viewerJson = JSON.stringify(viewerLogs.json());
      expect(viewerJson).not.toContain(envSecret);
      expect(viewerJson).not.toContain(argvSecret);
      expect(viewerJson).not.toContain(logSecret);

      const operatorLogs = await h.app.inject({
        method: "GET",
        url: "/api/v2/admin/environments/env-1/executions/exec-1/logs",
        headers: { cookie: h.operatorCookie }
      });
      expect(operatorLogs.statusCode).toBe(200);
      expect(operatorLogs.json().entries[0].text).toContain(logSecret);
    } finally {
      await stopHarness(h);
    }
  });

  it("execution history/result/logs are env-pinned and never mixed across environments", async () => {
    let execution = {
      execution_id: "exec-1", env_id: "env-1", owner_id: "owner-1", generation: 1,
      agent_incarnation_id: "agent-1", op_id: "op-exec-1",
      spec: { command: ["echo", "hi"], timeout_seconds: 60, side_effects: "none", env: {}, workdir: null },
      status: "TERMINAL", gate_id: null, stdout_ref: "ref://stdout", stderr_ref: null, result: null
    };
    let logExecutionId = "exec-1";
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments/env-1/executions") return { status: 200, body: { ok: true, result: { api_version: API_VERSION, env_id: "env-1", executions: [execution] } } };
      if (path.endsWith("/executions/exec-1")) return { status: 200, body: { ok: true, result: { api_version: API_VERSION, execution, outcome: { operation_id: "op-exec-1", state: "succeeded", terminal: true, error: null } } } };
      if (path.endsWith("/executions/exec-1/logs")) return { status: 200, body: { ok: true, result: { api_version: API_VERSION, env_id: "env-1", execution_id: logExecutionId, entries: [{ at: "2026-11-03T00:00:00Z", stream: "stdout", text: "hi" }] } } };
      return unavailable;
    });
    const { app, cookie } = h;
    try {
      const history = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/executions", headers: { cookie } });
      expect(history.statusCode).toBe(200);
      expect(history.json().executions).toHaveLength(1);

      const result = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/executions/exec-1", headers: { cookie } });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ outcome: { state: "succeeded", terminal: true } });

      const logs = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/executions/exec-1/logs", headers: { cookie } });
      expect(logs.statusCode).toBe(200);
      expect(logs.json().entries).toEqual([{ at: "2026-11-03T00:00:00Z", stream: "stdout", text: "hi" }]);

      // Schema-valid rows/responses for another URL object fail closed instead of projecting beneath the request.
      execution = { ...execution, env_id: "env-other" };
      const foreignHistoryRow = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/executions", headers: { cookie } });
      expect(foreignHistoryRow.statusCode).toBe(503);
      expect(foreignHistoryRow.json().error.code).toBe("object_mismatch");

      execution = { ...execution, env_id: "env-1", execution_id: "exec-other" };
      const wrongResultId = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/executions/exec-1", headers: { cookie } });
      expect(wrongResultId.statusCode).toBe(503);
      expect(wrongResultId.json().error.code).toBe("object_mismatch");
      execution = { ...execution, execution_id: "exec-1" };

      logExecutionId = "exec-other";
      const wrongLogId = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/executions/exec-1/logs", headers: { cookie } });
      expect(wrongLogId.statusCode).toBe(503);
      expect(wrongLogId.json().error.code).toBe("object_mismatch");
      logExecutionId = "exec-1";

      // Cross-environment execution record is refused.
      const foreign = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-2/executions/exec-1", headers: { cookie } });
      expect(foreign.statusCode).toBe(503);
      expect(foreign.json().error.code).toBe("object_mismatch");

      const badId = await app.inject({ method: "GET", url: "/api/v2/admin/environments/bad%20id", headers: { cookie } });
      expect(badId.statusCode).toBe(400);
      expect(badId.json().error.code).toBe("invalid_env_id");
    } finally { await stopHarness(h); }
  });
});
