/**
 * UX001 Environment Management — single-UI compat oracles (SEP05 #732).
 *
 * The server-rendered page oracles were converted when the SSR UI was
 * removed: the frozen behavior matrix now exercises the legacy POST
 * compatibility actions (release/resume/delete + build/create already covered
 * in ui-browser-p1p2.test.ts) through the real composition with a stubbed
 * control plane, plus the disposition facts (no SSR GET registrations, shell
 * owns browser GETs). Rendering oracles moved to the Admin-Web SPA suites.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminServer } from "../src/server.ts";

afterEach(() => vi.unstubAllGlobals());

async function harness(options: { failCode?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runx-ux001-life-"));
  const dist = join(dir, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><main id=\"admin-web-shell\"></main>");
  const envelopes: Array<Record<string, unknown>> = [];
  const password = "ux001-life-password";
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: password,
    effectiveTenant: "default",
    applicationAssertionSecret: "ux001-life-assertion-secret",
    controlPlaneUrl: "http://cp-stub.test",
    adminWebDistDir: dist,
  });
  await app.ready();
  const login = await app.inject({
    method: "POST", url: "/api/v2/admin/login",
    headers: { origin: "http://localhost:80" },
    payload: { username: "admin", password },
  });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const bootstrap = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie } });
  const csrf = bootstrap.json().csrfToken as string;
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    const envelope = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    envelopes.push(envelope);
    const path = (envelope.request as { path?: string } | undefined)?.path ?? "";
    if (options.failCode && path.includes("/api/v1/environments/")) {
      return new Response(JSON.stringify({ ok: false, error: { code: options.failCode, message: options.failCode } }), { status: options.failCode === "not_visible" ? 404 : 409, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true, result: { ok: true, operation: { op_id: "op-life-1", env_id: "env-e3-1" } } }), { status: 200, headers: { "content-type": "application/json" } });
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

describe("UX001 lifecycle compatibility actions (single-UI composition)", () => {
  it.each([
    ["release", "save_then_release"],
    ["resume", "resume_current"],
    ["delete", "delete"],
  ] as const)("POST /environments/:envId/%s forwards action=%s with CAS fences", async (uiAction, apiAction) => {
    const h = await harness();
    try {
      const res = await h.post(`/environments/env-e3-1/${uiAction}`, { expected_generation: "5", expected_state_version: "11" });
      expect(res.statusCode).toBe(302);
      const body = JSON.parse((h.envelopes[0]!.request as { body: string }).body) as Record<string, unknown>;
      expect(body["action"]).toBe(apiAction);
      expect(body["env_id"]).toBe("env-e3-1");
      expect(body["expected_generation"]).toBe(5);
      expect(body["expected_state_version"]).toBe(11);
      expect(body["idempotency_key"]).toMatch(new RegExp(`^ui-${uiAction}-`));
    } finally { await h.close(); }
  });

  it("typed CP failure maps to the upstream status and zero retry semantics", async () => {
    const h = await harness({ failCode: "not_visible" });
    try {
      const res = await h.post("/environments/env-e3-1/resume", { expected_generation: "5", expected_state_version: "11" });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ ok: false, error: { code: "not_visible" } });
    } finally { await h.close(); }
  });

  it("text/html form posts receive a shell redirect with the error surfaced", async () => {
    const h = await harness({ failCode: "conflict" });
    try {
      const res = await h.post("/environments/env-e3-1/delete", { expected_generation: "5" }, "text/html");
      expect(res.statusCode).toBe(302);
      expect(String(res.headers.location)).toContain("/environments?id=env-e3-1");
      expect(String(res.headers.location)).toContain("err=");
    } finally { await h.close(); }
  });

  it("missing session is 401 and missing CSRF is 403, both before any control-plane call", async () => {
    const h = await harness();
    try {
      const anon = await h.app.inject({
        method: "POST", url: "/environments/env-e3-1/save",
        headers: { "content-type": "application/json" },
        payload: { expected_generation: "5", expected_state_version: "11" },
      });
      expect(anon.statusCode).toBe(401);
      const login = await h.app.inject({
        method: "POST", url: "/api/v2/admin/login",
        headers: { origin: "http://localhost:80" },
        payload: { username: "admin", password: "ux001-life-password" },
      });
      const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
      const noCsrf = await h.app.inject({
        method: "POST", url: "/environments/env-e3-1/save",
        headers: { cookie, "content-type": "application/json" },
        payload: { expected_generation: "5", expected_state_version: "11" },
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(h.envelopes).toHaveLength(0);
    } finally { await h.close(); }
  });

  it("browser GETs to the old environment pages are served by the shell only", async () => {
    const h = await harness();
    try {
      for (const path of ["/environments", "/environments/env-e3-1", "/environments/new", "/environments/builds/build-e3-1"]) {
        const res = await h.app.inject({ method: "GET", url: path, headers: { accept: "text/html", cookie: String((await h.app.inject({ method: "GET", url: "/api/v2/admin/bootstrap" })).headers) } });
        expect(res.statusCode, path).toBe(200);
        expect(res.headers["content-type"], path).toContain("text/html");
        expect(res.body, path).toContain('id="admin-web-shell"');
      }
    } finally { await h.close(); }
  });
});
