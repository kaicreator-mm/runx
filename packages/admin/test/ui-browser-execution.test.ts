/**
 * UX002 browser pass — RETIRED in the SEP05 (#732) single-UI cutover.
 *
 * The old headless-chromium pass drove the SSR execution/history pages, which
 * no longer exist. The UX002 behavior oracles it recorded now live in the SPA
 * tests (packages/admin-web/test/environments*.test.ts), the API002 execution
 * suites (admin-web-environments-execution.test.ts) and this file's
 * replacement: the POST /environments/:envId/execute COMPATIBILITY action is
 * exercised through the real composition with a stubbed control plane (role
 * gate, CSRF, strict spec forwarding, CAS 409, never-terminal acceptance
 * redirect into the SPA operation deep link).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminServer } from "../src/server.ts";

afterEach(() => vi.unstubAllGlobals());

async function harness(options: { role?: "viewer" | "operator" | "admin"; casStale?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runx-ux002-compat-"));
  const envelopes: Array<Record<string, unknown>> = [];
  const password = "ux002-test-password";
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: password,
    effectiveTenant: "default",
    applicationAssertionSecret: "ux002-assertion-channel-secret",
    controlPlaneUrl: "http://cp-stub.test",
  });
  await app.ready();
  if (options.role && options.role !== "admin") store.createUser("actor", "ux002-actor-password", options.role, "default");
  const login = await app.inject({
    method: "POST", url: "/api/v2/admin/login",
    headers: { origin: "http://localhost:80" },
    payload: {
      username: options.role && options.role !== "admin" ? "actor" : "admin",
      password: options.role && options.role !== "admin" ? "ux002-actor-password" : password,
    },
  });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const bootstrap = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie } });
  const csrf = bootstrap.json().csrfToken as string;
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    const envelope = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    envelopes.push(envelope);
    const path = (envelope.request as { path?: string } | undefined)?.path ?? "";
    if (options.casStale && path.endsWith("/execute")) {
      return new Response(JSON.stringify({ ok: false, error: { code: "conflict", message: "stale generation" } }), { status: 409, headers: { "content-type": "application/json" } });
    }
    if (path.endsWith("/execute")) {
      return new Response(JSON.stringify({ ok: true, result: { ok: true, operation: { op_id: "op-exec-1", env_id: "env-e3-1" } } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: false, error: { code: "not_found" } }), { status: 404, headers: { "content-type": "application/json" } });
  }));
  const post = (payload: Record<string, unknown>) => app.inject({
    method: "POST", url: "/environments/env-e3-1/execute",
    headers: { cookie, "content-type": "application/json" },
    payload: { ...payload, _csrf: csrf },
  });
  return {
    app, store, envelopes, post,
    close: async () => { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("UX002 execute compatibility action (single-UI composition)", () => {
  it("viewer is denied before any control-plane call", async () => {
    const h = await harness({ role: "viewer" });
    try {
      const res = await h.post({ command_0: "echo", timeout_seconds: "60" });
      expect(res.statusCode).toBe(403);
      expect(h.envelopes).toHaveLength(0);
    } finally { await h.close(); }
  });
  it("rejects an empty argv without control-plane effects", async () => {
    const h = await harness({ role: "operator" });
    try {
      const res = await h.post({ timeout_seconds: "60" });
      expect(res.statusCode).toBe(422);
      expect(h.envelopes).toHaveLength(0);
    } finally { await h.close(); }
  });
  it("rejects a non-positive timeout (S0 has no default)", async () => {
    const h = await harness({ role: "operator" });
    try {
      const res = await h.post({ command_0: "echo", timeout_seconds: "0" });
      expect(res.statusCode).toBe(422);
      expect(h.envelopes).toHaveLength(0);
    } finally { await h.close(); }
  });
  it("forwards the strict spec and CAS fences, then redirects to the SPA operation deep link", async () => {
    const h = await harness({ role: "operator" });
    try {
      const res = await h.post({
        command_0: "node", command_1: "--version",
        env_key_0: "MODE", env_value_0: "e3",
        timeout_seconds: "120", side_effects: "none",
        expected_generation: "3", expected_state_version: "7",
      });
      expect(res.statusCode).toBe(302);
      expect(String(res.headers.location)).toContain("/environments?id=env-e3-1");
      expect(String(res.headers.location)).toContain("operation=op-exec-1");
      const envelope = h.envelopes[0]!;
      const body = JSON.parse((envelope.request as { body?: string }).body ?? "{}") as Record<string, unknown>;
      expect(body["expected_generation"]).toBe(3);
      expect(body["expected_state_version"]).toBe(7);
      expect(body["idempotency_key"]).toMatch(/^ui-exec-/);
      const spec = body["spec"] as Record<string, unknown>;
      expect(spec["command"]).toEqual(["node", "--version"]);
      expect(spec["env"]).toEqual({ MODE: "e3" });
      expect(spec["side_effects"]).toBe("none");
    } finally { await h.close(); }
  });
  it("CAS-stale 409 is surfaced typed and never auto-retried", async () => {
    const h = await harness({ role: "operator", casStale: true });
    try {
      const res = await h.post({ command_0: "node", timeout_seconds: "60", expected_generation: "3", expected_state_version: "7" });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(h.envelopes).toHaveLength(1);
    } finally { await h.close(); }
  });
});
