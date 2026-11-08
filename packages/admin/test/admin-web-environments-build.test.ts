import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applicationPrincipalSubjectRef } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import { createAdminAuthPolicy } from "../src/auth-policy.ts";
import type { ApplicationInvokeRequest, ApplicationInvokeResponse } from "../src/application-api.ts";

const API_VERSION = "0.4.0-api001-r1";
const CONTEXT_B64 = "aGVsbG8=";
const CONTEXT_HASH = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const CONTEXT_REF = `build-contexts/tenants/default/sha256/${CONTEXT_HASH}/context.bin`;

function makeRuntimeRevision(overrides: Record<string, unknown> = {}) {
  return {
    contract_version: "0.4.0-rt001-r1",
    revision_id: "revision-1",
    tenant: "default",
    visibility: "tenant",
    source_kind: "dockerfile",
    source_id: "source-1",
    build_id: "build-1",
    prebuilt_index: null,
    platform: "linux/amd64",
    repository: "registry.invalid/runx",
    manifest_digest: `sha256:${"a".repeat(64)}`,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    config_image_id: null,
    requirements: { kernel_min: null, libc: null },
    provenance_ref: null,
    evidence_ref: null,
    created_at: "2026-11-04T00:00:00.000Z",
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: "2026-11-04T00:00:00.000Z" },
    build_token: null,
    input_fingerprint: null,
    error: null,
    ...overrides
  };
}

function makeBuild(
  buildId: string,
  requestId: string,
  sourceId: string,
  phase = "BUILDING",
  runtimeRevision: unknown = null
) {
  return {
    api_version: API_VERSION,
    operation: {
      build_id: buildId,
      source_id: sourceId,
      request_id: requestId,
      input_fingerprint: "sha256:input",
      target: null,
      args: { PUBLIC_VALUE: "visible" },
      platform: "linux/amd64",
      backend_id: "buildkit",
      backend_version: "1",
      frontend: "dockerfile",
      operation_token: "operation-token",
      phase,
      private_log_refs: [],
      private_evidence_ref: null,
      result: null,
      error: phase === "FAILED" ? "sanitized build failure" : null
    },
    runtime_revision: runtimeRevision,
    private_evidence: null
  };
}

interface Harness {
  app: Awaited<ReturnType<typeof createAdminServer>>["app"];
  store: Awaited<ReturnType<typeof createAdminServer>>["store"];
  invoke: ReturnType<typeof vi.fn>;
  cookie: string;
  csrf: string;
  dir: string;
  viewerCookie: string;
}

async function startHarness(
  script: (request: ApplicationInvokeRequest) => ApplicationInvokeResponse | Promise<ApplicationInvokeResponse>
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "runx-env-v2-build-"));
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: "env-v2-password",
    applicationAssertionSecret: "env-v2-assertion-channel-secret",

    effectiveTenant: "default"
  });
  store.createUser("viewer-1", "viewer-password", "viewer", "default");
  const invoke = vi.fn(async (request: ApplicationInvokeRequest): Promise<ApplicationInvokeResponse> => script(request));
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    const envelope = JSON.parse(String(init?.body)) as {
      assertion: { payload: { operation_key: string } };
      principal: { tenant: string; role: string; subject?: unknown };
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
        subject: envelope.principal.subject as { kind: "user"; subject_id: string; username?: string | null },
      },
    });
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { "content-type": "application/json" } });
  }));
  await app.ready();
  const login = async (username: string, password: string) => {
    const response = await app.inject({
      method: "POST", url: "/api/v2/admin/login", headers: { origin: "http://localhost:80" },
      payload: { username, password }
    });
    expect(response.statusCode).toBe(200);
    return String(response.headers["set-cookie"]).split(";")[0]!;
  };
  const cookie = await login("admin", "env-v2-password");
  const viewerCookie = await login("viewer-1", "viewer-password");
  const boot = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie } });
  return { app, store, invoke, cookie, viewerCookie, csrf: boot.json().csrfToken as string, dir };
}

async function stopHarness(h: Harness): Promise<void> {
  h.store.close();
  await h.app.close();
  rmSync(h.dir, { recursive: true, force: true });
}

afterEach(() => vi.restoreAllMocks());

describe("SEP04-B build context/create/status parity", () => {
  it("uploads durable context, creates replay-safe builds and polls their authoritative phase", async () => {
    let latestBuild: unknown = null;
    const h = await startHarness(async (request) => {
      if (request.path === "/api/v1/builds/context") {
        return {
          status: 200,
          body: {
            ok: true,
            result: {
              api_version: API_VERSION,
              context_ref: CONTEXT_REF,
              context_hash: CONTEXT_HASH,
              uploaded_by: applicationPrincipalSubjectRef(request.principal.subject),
              dockerfile_path: "Dockerfile"
            }
          }
        };
      }
      if (request.path === "/api/v1/builds" && request.method === "POST") {
        const body = JSON.parse(request.body ?? "{}") as {
          build: { request_id: string; source: { source_id: string } };
        };
        latestBuild = makeBuild("build-1", body.build.request_id, body.build.source.source_id);
        return { status: 200, body: { ok: true, result: latestBuild } };
      }
      if (request.path === "/api/v1/builds/build-1") {
        return { status: 200, body: { ok: true, result: latestBuild } };
      }
      return {
        status: 503,
        body: { ok: false, error: { code: "unavailable", message: "unexpected", operation_id: null, retryable: true } }
      };
    });
    try {
      const base = {
        _csrf: h.csrf,
        revision: "environment-build-json-v1",
        context_b64: CONTEXT_B64,
        dockerfile_path: "Dockerfile",
        source_revision: "src-rev-1",
        platform: "linux/amd64",
        target: "",
        args: "PUBLIC_VALUE=visible"
      };
      const viewer = await h.app.inject({
        method: "POST", url: "/api/v2/admin/environments/builds/context",
        headers: { cookie: h.viewerCookie }, payload: base
      });
      expect(viewer.statusCode).toBe(403);
      const noCsrf = await h.app.inject({
        method: "POST", url: "/api/v2/admin/environments/builds/context",
        headers: { cookie: h.cookie }, payload: { ...base, _csrf: undefined }
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(h.invoke).not.toHaveBeenCalled();

      const uploaded = await h.app.inject({
        method: "POST", url: "/api/v2/admin/environments/builds/context",
        headers: { cookie: h.cookie },
        payload: {
          _csrf: h.csrf,
          revision: "environment-build-json-v1",
          context_b64: CONTEXT_B64,
          dockerfile_path: "Dockerfile",
          source_revision: "src-rev-1"
        }
      });
      expect(uploaded.statusCode).toBe(200);
      expect(uploaded.json()).toMatchObject({
        ok: true, uploaded: true, context_ref: CONTEXT_REF, context_hash: CONTEXT_HASH,
        uploaded_by: "user:1", dockerfile_path: "Dockerfile"
      });
      const uploadAuthority = JSON.parse((h.invoke.mock.calls[0]![0] as ApplicationInvokeRequest).body ?? "{}");
      expect(uploadAuthority).toEqual({
        api_version: API_VERSION,
        context_b64: CONTEXT_B64,
        dockerfile_path: "Dockerfile",
        source_revision: "src-rev-1"
      });

      const buildPayload = {
        _csrf: h.csrf,
        revision: "environment-build-json-v1",
        context_ref: CONTEXT_REF,
        context_hash: CONTEXT_HASH,
        uploaded_by: "user:1",
        dockerfile_path: "Dockerfile",
        source_revision: "src-rev-1",
        platform: "linux/amd64",
        target: "",
        args: "PUBLIC_VALUE=visible"
      };
      const created = await h.app.inject({
        method: "POST", url: "/api/v2/admin/environments/builds",
        headers: { cookie: h.cookie }, payload: buildPayload
      });
      expect(created.statusCode).toBe(200);
      expect(created.json()).toMatchObject({
        ok: true,
        operation: { build_id: "build-1", phase: "BUILDING" },
        runtime_revision: null
      });
      const replay = await h.app.inject({
        method: "POST", url: "/api/v2/admin/environments/builds",
        headers: { cookie: h.cookie }, payload: buildPayload
      });
      expect(replay.statusCode).toBe(200);
      const buildCalls = h.invoke.mock.calls.filter((call) =>
        (call[0] as ApplicationInvokeRequest).path === "/api/v1/builds" &&
        (call[0] as ApplicationInvokeRequest).method === "POST");
      const firstBody = JSON.parse((buildCalls[0]![0] as ApplicationInvokeRequest).body ?? "{}");
      const replayBody = JSON.parse((buildCalls[1]![0] as ApplicationInvokeRequest).body ?? "{}");
      expect(firstBody.idempotency_key).toBe(replayBody.idempotency_key);
      expect(firstBody.build.request_id).toBe(replayBody.build.request_id);
      expect(firstBody.build.source).toMatchObject({
        tenant: "default", context_ref: CONTEXT_REF, context_hash: CONTEXT_HASH,
        uploaded_by: "user:1", source_revision: "src-rev-1"
      });
      expect(firstBody.build.secrets).toEqual([]);

      const status = await h.app.inject({
        method: "GET", url: "/api/v2/admin/environments/builds/build-1", headers: { cookie: h.viewerCookie }
      });
      expect(status.statusCode).toBe(200);
      expect(status.json().operation).toMatchObject({ build_id: "build-1", phase: "BUILDING" });
      expect(JSON.stringify(status.json())).not.toContain("_csrf");
      expect(h.store.listAudit().some((entry) => entry.action === "environment.build_context")).toBe(true);
      expect(h.store.listAudit().some((entry) => entry.action === "environment.build")).toBe(true);
    } finally {
      await stopHarness(h);
    }
  });

  it("fails closed on foreign upload/build identities and never reflects rejected evidence secrets", async () => {
    let uploadResult: unknown = null;
    let buildResult: unknown = null;
    const h = await startHarness(async (request) => {
      if (request.path === "/api/v1/builds/context") {
        return { status: 200, body: { ok: true, result: uploadResult } };
      }
      if (request.path === "/api/v1/builds" && request.method === "POST") {
        return { status: 200, body: { ok: true, result: buildResult } };
      }
      if (request.path === "/api/v1/builds/build-1") {
        return { status: 200, body: { ok: true, result: buildResult } };
      }
      return {
        status: 503,
        body: { ok: false, error: { code: "unavailable", message: "unexpected", operation_id: null, retryable: true } }
      };
    });
    try {
      uploadResult = {
        api_version: API_VERSION,
        context_ref: "build-contexts/tenants/foreign/sha256/" + CONTEXT_HASH + "/context.bin",
        context_hash: CONTEXT_HASH,
        uploaded_by: "user:1",
        dockerfile_path: "Dockerfile"
      };
      const foreignUpload = await h.app.inject({
        method: "POST", url: "/api/v2/admin/environments/builds/context",
        headers: { cookie: h.cookie },
        payload: {
          _csrf: h.csrf, revision: "environment-build-json-v1",
          context_b64: CONTEXT_B64, dockerfile_path: "Dockerfile"
        }
      });
      expect(foreignUpload.statusCode).toBe(503);
      expect(foreignUpload.json().error.code).toBe("object_mismatch");
      expect(JSON.stringify(foreignUpload.json())).not.toContain("foreign");

      const forgedContext = await h.app.inject({
        method: "POST", url: "/api/v2/admin/environments/builds",
        headers: { cookie: h.cookie },
        payload: {
          _csrf: h.csrf, revision: "environment-build-json-v1",
          context_ref: CONTEXT_REF, context_hash: CONTEXT_HASH, uploaded_by: "user:2",
          dockerfile_path: "Dockerfile", platform: "linux/amd64", args: ""
        }
      });
      expect(forgedContext.statusCode).toBe(403);
      expect(forgedContext.json().error.code).toBe("build_context_binding_mismatch");
      expect(h.invoke).toHaveBeenCalledTimes(1);

      buildResult = makeBuild("build-other", "request-other", "source-other");
      const mismatchedCreate = await h.app.inject({
        method: "POST", url: "/api/v2/admin/environments/builds",
        headers: { cookie: h.cookie },
        payload: {
          _csrf: h.csrf, revision: "environment-build-json-v1",
          context_ref: CONTEXT_REF, context_hash: CONTEXT_HASH, uploaded_by: "user:1",
          dockerfile_path: "Dockerfile", platform: "linux/amd64", args: ""
        }
      });
      expect(mismatchedCreate.statusCode).toBe(503);
      expect(mismatchedCreate.json().error.code).toBe("object_mismatch");
      expect(h.store.listAudit().filter((entry) => entry.action === "environment.build")).toHaveLength(0);

      buildResult = makeBuild("build-other", "request-1", "source-1");
      const mismatchedPoll = await h.app.inject({
        method: "GET", url: "/api/v2/admin/environments/builds/build-1", headers: { cookie: h.cookie }
      });
      expect(mismatchedPoll.statusCode).toBe(503);
      expect(mismatchedPoll.json().error.code).toBe("object_mismatch");

      const secretUrl = "https://storage.invalid/context?signature=DO_NOT_LEAK";
      buildResult = makeBuild("build-1", "request-1", "source-1");
      (buildResult as { operation: { private_log_refs: string[] } }).operation.private_log_refs = [secretUrl];
      const leakedEvidence = await h.app.inject({
        method: "GET", url: "/api/v2/admin/environments/builds/build-1", headers: { cookie: h.cookie }
      });
      expect(leakedEvidence.statusCode).toBe(503);
      expect(leakedEvidence.json().error.code).toBe("invalid_authority_response");
      expect(JSON.stringify(leakedEvidence.json())).not.toContain("DO_NOT_LEAK");

      const invalidArgs = await h.app.inject({
        method: "POST", url: "/api/v2/admin/environments/builds",
        headers: { cookie: h.cookie },
        payload: {
          _csrf: h.csrf, revision: "environment-build-json-v1",
          context_ref: CONTEXT_REF, context_hash: CONTEXT_HASH, uploaded_by: "user:1",
          dockerfile_path: "Dockerfile", platform: "linux/amd64", args: "NOT AN ASSIGNMENT"
        }
      });
      expect(invalidArgs.statusCode).toBe(422);
      expect(invalidArgs.json().error.code).toBe("invalid_build_args");
    } finally {
      await stopHarness(h);
    }
  });
});

describe("SEP04-B build runtime revision identity and publication readiness", () => {
  it("binds Dockerfile revisions to tenant/source/build and withholds incomplete publication", async () => {
    let latestBuild: ReturnType<typeof makeBuild> | null = null;
    const h = await startHarness(async (request) => {
      if (request.path === "/api/v1/builds" && request.method === "POST") {
        const body = JSON.parse(request.body ?? "{}") as {
          build: { request_id: string; source: { source_id: string } };
        };
        latestBuild = makeBuild(
          "build-1",
          body.build.request_id,
          body.build.source.source_id,
          "PUBLISHED",
          makeRuntimeRevision({ source_id: body.build.source.source_id, build_id: "build-1" })
        );
        return { status: 200, body: { ok: true, result: latestBuild } };
      }
      if (request.path === "/api/v1/builds/build-1" && latestBuild !== null) {
        return { status: 200, body: { ok: true, result: latestBuild } };
      }
      return {
        status: 503,
        body: { ok: false, error: { code: "unavailable", message: "unexpected", operation_id: null, retryable: true } }
      };
    });
    try {
      const created = await h.app.inject({
        method: "POST",
        url: "/api/v2/admin/environments/builds",
        headers: { cookie: h.cookie },
        payload: {
          _csrf: h.csrf,
          revision: "environment-build-json-v1",
          context_ref: CONTEXT_REF,
          context_hash: CONTEXT_HASH,
          uploaded_by: "user:1",
          dockerfile_path: "Dockerfile",
          platform: "linux/amd64",
          args: ""
        }
      });
      expect(created.statusCode, JSON.stringify(created.json())).toBe(200);
      expect(created.json().runtime_revision).toMatchObject({
        revision_id: "revision-1",
        tenant: "default",
        source_kind: "dockerfile",
        build_id: "build-1",
        publication: { complete: true, platform_verified: true }
      });

      const read = () => h.app.inject({
        method: "GET",
        url: "/api/v2/admin/environments/builds/build-1",
        headers: { cookie: h.viewerCookie }
      });
      const valid = await read();
      expect(valid.statusCode).toBe(200);
      expect(valid.json().runtime_revision.revision_id).toBe("revision-1");

      const original = latestBuild!;
      const revision = original.runtime_revision as Record<string, unknown>;
      for (const invalid of [
        { ...revision, tenant: "foreign" },
        { ...revision, source_id: "source-other" },
        { ...revision, build_id: "build-other" },
      ]) {
        latestBuild = { ...original, runtime_revision: invalid };
        const rejected = await read();
        expect(rejected.statusCode).toBe(503);
        expect(rejected.json().error.code).toBe("object_mismatch");
        expect(JSON.stringify(rejected.json())).not.toContain("revision-1");
      }

      for (const publication of [
        { complete: false, platform_verified: true, verified_at: null },
        { complete: true, platform_verified: false, verified_at: null },
      ]) {
        latestBuild = {
          ...original,
          runtime_revision: { ...revision, publication }
        };
        const unready = await read();
        expect(unready.statusCode).toBe(200);
        expect(unready.json().runtime_revision).toBeNull();
      }

      latestBuild = {
        ...original,
        operation: { ...original.operation, phase: "BUILDING" },
        runtime_revision: revision
      };
      const notPublished = await read();
      expect(notPublished.statusCode).toBe(200);
      expect(notPublished.json().runtime_revision).toBeNull();
    } finally {
      await stopHarness(h);
    }
  });
});

describe("SEP04-B build context HTTP ingress bound", () => {
  it("accepts a decoded context larger than Fastify's default 1 MiB at this route only", async () => {
    const hash = "d".repeat(64);
    const h = await startHarness(async (request) => {
      if (request.path !== "/api/v1/builds/context") {
        return {
          status: 503,
          body: { ok: false, error: { code: "unavailable", message: "unexpected", operation_id: null, retryable: true } }
        };
      }
      const body = JSON.parse(request.body ?? "{}") as { dockerfile_path: string; context_b64: string };
      return {
        status: 200,
        body: {
          ok: true,
          result: {
            api_version: API_VERSION,
            context_ref: `build-contexts/tenants/default/sha256/${hash}/context.bin`,
            context_hash: hash,
            uploaded_by: applicationPrincipalSubjectRef(request.principal.subject),
            dockerfile_path: body.dockerfile_path
          }
        }
      };
    });
    try {
      const contextB64 = Buffer.alloc(1_100_000, 0x61).toString("base64");
      const response = await h.app.inject({
        method: "POST",
        url: "/api/v2/admin/environments/builds/context",
        headers: { cookie: h.cookie },
        payload: {
          _csrf: h.csrf,
          revision: "environment-build-json-v1",
          context_b64: contextB64,
          dockerfile_path: "Dockerfile",
          source_revision: "large-context-test"
        }
      });
      expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      expect(response.json()).toMatchObject({ ok: true, uploaded: true, context_hash: hash });
      expect(h.invoke).toHaveBeenCalledTimes(1);
      const forwarded = JSON.parse((h.invoke.mock.calls[0]![0] as ApplicationInvokeRequest).body ?? "{}");
      expect(forwarded.context_b64).toBe(contextB64);
    } finally {
      await stopHarness(h);
    }
  });
});
