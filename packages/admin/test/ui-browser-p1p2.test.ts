/**
 * UX001 browser pass — RETIRED in the SEP05 (#732) single-UI cutover.
 *
 * The old headless-chromium pass (P1 build→READY→create, P2 detail/poll)
 * drove SSR pages that no longer exist. The P1/P2 behavior oracles now live
 * in the SPA tests (packages/admin-web/test/environments*.test.ts), the API002
 * suites (admin-web-environments*.test.ts) and this file's replacement: the
 * legacy POST compatibility actions (context upload → build, environment
 * create, save lifecycle) exercised through the real composition with a
 * stubbed control plane.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminServer } from "../src/server.ts";

afterEach(() => vi.unstubAllGlobals());

async function harness(options: { role?: "viewer" | "operator" | "admin" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runx-ux001-compat-"));
  const envelopes: Array<Record<string, unknown>> = [];
  const password = "ux001-test-password";
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: password,
    effectiveTenant: "default",
    applicationAssertionSecret: "ux001-assertion-channel-secret",
    controlPlaneUrl: "http://cp-stub.test",
  });
  await app.ready();
  if (options.role && options.role !== "admin") store.createUser("actor", "ux001-actor-password", options.role, "default");
  const login = await app.inject({
    method: "POST", url: "/api/v2/admin/login",
    headers: { origin: "http://localhost:80" },
    payload: {
      username: options.role && options.role !== "admin" ? "actor" : "admin",
      password: options.role && options.role !== "admin" ? "ux001-actor-password" : password,
    },
  });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const bootstrap = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie } });
  const csrf = bootstrap.json().csrfToken as string;
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    const envelope = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    envelopes.push(envelope);
    const path = (envelope.request as { path?: string } | undefined)?.path ?? "";
    if (path === "/api/v1/builds/context") {
      return new Response(JSON.stringify({ ok: true, result: { ok: true, context_ref: "ctx-e3-1", context_hash: "sha256:e3", uploaded_by: "admin", dockerfile_path: "Dockerfile" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/api/v1/builds") {
      return new Response(JSON.stringify({ ok: true, result: { ok: true, operation: { build_id: "build-e3-1", phase: "QUEUED" } } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/api/v1/environments") {
      return new Response(JSON.stringify({ ok: true, result: { ok: true, operation: { op_id: "op-create-1", env_id: "env-e3-1" } } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path.endsWith("/save")) {
      return new Response(JSON.stringify({ ok: true, result: { ok: true, operation: { op_id: "op-save-1", env_id: "env-e3-1" } } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: false, error: { code: "not_found" } }), { status: 404, headers: { "content-type": "application/json" } });
  }));
  const post = (url: string, payload: Record<string, unknown>, accept?: string) => app.inject({
    method: "POST", url,
    headers: { cookie, "content-type": "application/json", ...(accept ? { accept } : {}) },
    payload: { ...payload, _csrf: csrf },
  });
  return {
    app, store, envelopes, post,
    close: async () => { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("UX001 build/create/save compatibility actions (single-UI composition)", () => {
  it("viewer cannot upload a build context (zero CP effects)", async () => {
    const h = await harness({ role: "viewer" });
    try {
      const res = await h.post("/environments/new", { context_b64: "YQ==", dockerfile_path: "Dockerfile" });
      expect(res.statusCode).toBe(403);
      expect(h.envelopes).toHaveLength(0);
    } finally { await h.close(); }
  });
  it("missing context fails closed before any upload", async () => {
    const h = await harness({ role: "operator" });
    try {
      const res = await h.post("/environments/new", { context_b64: " ", dockerfile_path: "Dockerfile" });
      expect(res.statusCode).toBe(422);
      expect(h.envelopes).toHaveLength(0);
    } finally { await h.close(); }
  });
  it("context upload then build create then redirect to the SPA build deep link", async () => {
    const h = await harness({ role: "operator" });
    try {
      const res = await h.post("/environments/new", { context_b64: "YQ==", dockerfile_path: "Dockerfile", platform: "", target: "", args: "A=1\nBAD LINE\nB=two" });
      expect(res.statusCode).toBe(302);
      expect(String(res.headers.location)).toContain("/environments?build=build-e3-1");
      const paths = h.envelopes.map((e) => (e.request as { path: string }).path);
      expect(paths[0]).toBe("/api/v1/builds/context");
      expect(paths[1]).toBe("/api/v1/builds");
      const buildBody = JSON.parse((h.envelopes[1]!.request as { body: string }).body) as Record<string, unknown>;
      const build = buildBody["build"] as Record<string, unknown>;
      expect(build["args"]).toEqual({ A: "1", B: "two" });
      expect(build["platform"]).toBe("linux/amd64");
      expect(build["secrets"]).toEqual([]);
    } finally { await h.close(); }
  });
  it("environment create forwards the READY revision and redirects with the operation deep link", async () => {
    const h = await harness({ role: "operator" });
    try {
      const res = await h.post("/environments", { revision_id: "rev-e3-ready", cpu: "2", memory_gib: "4", max_seconds: "900", egress_class: "registries" });
      expect(res.statusCode).toBe(302);
      expect(String(res.headers.location)).toContain("/environments?id=env-e3-1");
      expect(String(res.headers.location)).toContain("operation=op-create-1");
      const body = JSON.parse((h.envelopes[0]!.request as { body: string }).body) as Record<string, unknown>;
      expect(body["revision_id"]).toBe("rev-e3-ready");
      expect(body["idempotency_key"]).toMatch(/^ui-create-/);
      expect((body["compute"] as Record<string, unknown>)["cpu"]).toBe(2);
    } finally { await h.close(); }
  });
  it("save lifecycle forwards CAS fences and redirects to the operation deep link", async () => {
    const h = await harness({ role: "operator" });
    try {
      const res = await h.post("/environments/env-e3-1/save", { expected_generation: "4", expected_state_version: "9" });
      expect(res.statusCode).toBe(302);
      expect(String(res.headers.location)).toContain("operation=op-save-1");
      const body = JSON.parse((h.envelopes[0]!.request as { body: string }).body) as Record<string, unknown>;
      expect(body["action"]).toBe("save");
      expect(body["expected_generation"]).toBe(4);
      expect(body["expected_state_version"]).toBe(9);
    } finally { await h.close(); }
  });
});
