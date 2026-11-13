/** T01 (#604) admin security fail-closed regressions.
 * F-A01: API-token roles are runtime-validated at mint / readback / authorization;
 *        legacy invalid-role tokens are refused (no privilege escalation).
 * F-A02: login `next` redirect accepts local absolute paths only.
 * F-A03: /api/v1/summary fails closed on CP error; the client preserves failure
 *        indicators on unknown data.
 * F-A04: login abuse protection — async bounded hashing + bounded per-username
 *        backoff; valid-login semantics preserved.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { AdminStore, hashToken } from "../src/users.ts";
import { createAdminServer } from "../src/server.ts";
import { layout } from "../src/pages.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ecf-admin-t01-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const TEST_BOOTSTRAP_PASSWORD = "test-bootstrap-secret-7f3a";

function stubCpFetch(responses: Record<string, unknown>): typeof fetch {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    for (const [suffix, body] of Object.entries(responses)) {
      if (u.includes(suffix)) {
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }
    }
    return new Response(JSON.stringify({ error: { code: "not_found", message: "stub miss: " + u } }), {
      status: 404,
      headers: { "content-type": "application/json" }
    });
  }) as unknown as typeof fetch;
}

function makeServer() {
  return createAdminServer({
    bootstrapPassword: TEST_BOOTSTRAP_PASSWORD,
    dbPath: join(dir, "srv.sqlite"),
    controlPlaneUrl: "http://cp-stub",
    reportsDir: join(dir, "reports")
  });
}

async function login(
  app: FastifyInstance,
  store: AdminStore,
  username: string,
  password: string,
  role: "admin" | "operator" | "viewer" = "admin",
  tenant = "default",
  next?: string
): Promise<{ cookie: string; csrf: string }> {
  store.createUser(username, password, role, tenant);
  const resp = await app.inject({
    method: "POST",
    url: "/login",
    payload: { username, password, ...(next === undefined ? {} : { next }) }
  });
  expect(resp.statusCode).toBe(302);
  const cookie = (resp.headers["set-cookie"] as string).split(";")[0] as string;
  const session = store.getSession(decodeURIComponent(cookie.split("=")[1] as string));
  return { cookie, csrf: session?.csrf ?? "" };
}

/** Plant a legacy api_tokens row with an invalid role directly in the DB. */
function plantLegacyInvalidToken(store: AdminStore, name: string, role: string, tenant = "default"): string {
  const token = "ecf-legacy-invalid-role-token";
  store.db
    .prepare("INSERT INTO api_tokens (token_hash, name, role, tenant, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(hashToken(token), name, role, tenant, new Date().toISOString());
  return token;
}

describe("T01 F-A01 API-token role fail-closed", () => {
  it("mint with an unknown role is refused with a typed error and no token is stored", async () => {
    const { app, store } = makeServer();
    await app.ready();
    const a = await login(app, store, "a1", "pw-12345678", "admin");
    const resp = await app.inject({
      method: "POST",
      url: "/tokens",
      headers: { cookie: a.cookie },
      payload: { name: "evil-bot", role: "superadmin", _csrf: a.csrf }
    });
    expect(resp.statusCode).toBe(400);
    expect(resp.json()).toMatchObject({ error: { code: "validation" } });
    expect(store.listApiTokens()).toHaveLength(0);
    store.close();
    await app.close();
  });

  it("legacy invalid-role token is refused at readback with a typed error", async () => {
    const { app, store } = makeServer();
    await app.ready();
    const token = plantLegacyInvalidToken(store, "legacy", "superadmin");
    let thrown: unknown;
    try {
      store.resolveApiToken(token);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect((thrown as { code?: string }).code).toBe("invalid_admin_role");
    store.close();
    await app.close();
  });

  it("legacy invalid-role token cannot access /users nor create an admin user; operator 403; admin 200", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({}) as unknown as typeof fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const legacy = plantLegacyInvalidToken(store, "legacy", "superadmin");
      const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${legacy}` } });
      expect(me.statusCode).toBe(401);
      const usersGet = await app.inject({ method: "GET", url: "/users", headers: { authorization: `Bearer ${legacy}` } });
      // SEP05: the browser page is the public shell (200, zero data); the
      // legacy invalid token is refused at the JSON boundary like no token.
      expect(usersGet.statusCode).toBe(200);
      expect(String(usersGet.headers["content-type"])).toContain("text/html");
      const usersJson = await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { authorization: `Bearer ${legacy}` } });
      expect([302, 401]).toContain(usersJson.statusCode);
      const createAdmin = await app.inject({
        method: "POST",
        url: "/users",
        headers: { authorization: `Bearer ${legacy}` },
        payload: { username: "escalated", password: "pw-12345678", role: "admin" }
      });
      expect(createAdmin.statusCode).toBe(401);
      expect(store.findUser("escalated")).toBeUndefined();

      // Ordinary VALID operator token still gets 403 on the admin-only route.
      const { token: opToken } = store.createApiToken("op", "operator", "default");
      const opUsers = await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { authorization: `Bearer ${opToken}` } });
      expect(opUsers.statusCode).toBe(403);

      // Valid admin token works.
      const { token: adminToken } = store.createApiToken("adm", "admin", "default");
      // SEP05 single-UI: role gates live at the JSON boundary (browser GETs
      // are the public shell).
      const adminUsers = await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { authorization: `Bearer ${adminToken}` } });
      expect(adminUsers.statusCode).toBe(200);
      const operatorToken = store.createApiToken("op", "operator", "default").token;
      const operatorUsers = await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { authorization: `Bearer ${operatorToken}` } });
      expect(operatorUsers.statusCode).toBe(403);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });
});

describe("T01 F-A02 login redirect local absolute paths only", () => {
  it.each([
    ["//evil.example/x", "/"],
    ["///evil.example/x", "/"],
    ["/\\evil.example/x", "/"],
    [String.raw`/\evil.example`, "/"],
    ["%2f%2fevil.example/x", "/"],
    ["/%5cevil.example", "/"],
    ["/jobs\nLocation:https://evil.example", "/"],
    ["/jobs\t/x", "/"],
    ["https://evil.example/x", "/"],
    ["\\evil.example", "/"],
  ])("rejects external redirect target %j -> /", async (next, expected) => {
    const { app, store } = makeServer();
    await app.ready();
    store.createUser("u1", "pw-12345678", "viewer");
    const ok = await app.inject({ method: "POST", url: "/login", payload: { username: "u1", password: "pw-12345678", next } });
    expect(ok.statusCode).toBe(302);
    expect(ok.headers.location).toBe(expected);
    store.close();
    await app.close();
  });

  it("keeps normal local absolute paths (incl. query strings)", async () => {
    const { app, store } = makeServer();
    await app.ready();
    store.createUser("u2", "pw-12345678", "viewer");
    for (const next of ["/jobs?state=Failed", "/", "/jobs/abc?tab=logs"]) {
      const resp = await app.inject({ method: "POST", url: "/login", payload: { username: "u2", password: "pw-12345678", next } });
      expect(resp.statusCode).toBe(302);
      expect(resp.headers.location).toBe(next);
    }
    store.close();
    await app.close();
  });
});

describe("T01 F-A03 summary fails closed on CP error", () => {
  it("CP outage returns 503 unavailable, never an empty job set", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("cp down");
    }) as unknown as typeof fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "s1", "pw-12345678", "viewer");
      const resp = await app.inject({ method: "GET", url: "/api/v1/summary", headers: { cookie } });
      expect(resp.statusCode).toBe(503);
      expect(resp.json()).toMatchObject({ ok: false, error: { code: "unavailable" } });
      expect(resp.json().jobs_total).toBeUndefined();
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("a genuine empty job set still returns 200 with jobs_total 0", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({ "/v1/jobs": { jobs: [] } }) as unknown as typeof fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "s2", "pw-12345678", "viewer");
      const resp = await app.inject({ method: "GET", url: "/api/v1/summary", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.json()).toMatchObject({ jobs_total: 0, by_state: {} });
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("summary JSON fails closed on unknown data shapes (the old fail-dot poller is gone with the SSR UI)", async () => {
    // SEP05: the fail-dot script lived in the removed SSR chrome. The oracle
    // it enforced — a malformed/outage summary must never read as healthy —
    // now lives at the JSON boundary and in the Admin-Web requireData gate.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("<html>not json</html>", { status: 200 })) as unknown as typeof fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const a = await login(app, store, "fa3", "pw-12345678", "viewer");
      const summary = await app.inject({ method: "GET", url: "/api/v1/summary", headers: { cookie: a.cookie } });
      expect(summary.statusCode).toBe(503);
      expect(summary.json()).toMatchObject({ ok: false });
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
    void layout;
  });
});

describe("T01 F-A04 bounded login abuse protection", () => {
  it("valid login still succeeds", async () => {
    const { app, store } = makeServer();
    await app.ready();
    const { cookie } = await login(app, store, "v1", "pw-12345678", "viewer");
    expect(cookie).toContain("ecf_session=");
    store.close();
    await app.close();
  });

  it("same-client failures back off, but another client's valid login is never blocked", async () => {
    const { app, store } = makeServer();
    await app.ready();
    store.createUser("b1", "pw-12345678", "viewer");
    const attacker = "10.99.0.1";
    const other = "10.99.0.2";
    for (let i = 0; i < 5; i++) {
      const bad = await app.inject({ method: "POST", url: "/login", payload: { username: "b1", password: "wrong" }, remoteAddress: attacker });
      expect(bad.statusCode).toBe(401);
    }
    // The SAME client is refused even with the correct password (backoff,
    // zero hash work) — but this is NOT a global account lockout.
    const fromAttacker = await app.inject({ method: "POST", url: "/login", payload: { username: "b1", password: "pw-12345678" }, remoteAddress: attacker });
    expect(fromAttacker.statusCode).toBe(401);
    // Another client logs in fine with the same account.
    const fromOther = await app.inject({ method: "POST", url: "/login", payload: { username: "b1", password: "pw-12345678" }, remoteAddress: other });
    expect(fromOther.statusCode).toBe(302);
    store.close();
    await app.close();
  });

  it("authenticateAsync verifies known users and fails closed for unknown users", async () => {
    const store = new AdminStore(join(dir, "async.sqlite"));
    store.createUser("w1", "pw-12345678", "operator", "team-a");
    expect((await store.authenticateAsync("w1", "pw-12345678"))?.role).toBe("operator");
    expect(await store.authenticateAsync("w1", "wrong")).toBeUndefined();
    expect(await store.authenticateAsync("ghost", "pw-12345678")).toBeUndefined();
    store.close();
  });
});
