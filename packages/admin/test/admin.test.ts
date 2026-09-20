import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminStore, hashPassword, verifyPassword, hashToken } from "../src/users.ts";
import { createAdminServer } from "../src/server.ts";
import { CpClient } from "../src/cp-client.ts";
import type { FastifyInstance } from "fastify";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ecf-admin-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("AdminStore", () => {
  it("hashes and verifies passwords (scrypt)", () => {
    const h = hashPassword("secret-pw-123");
    expect(h.startsWith("scrypt:")).toBe(true);
    expect(verifyPassword("secret-pw-123", h)).toBe(true);
    expect(verifyPassword("wrong", h)).toBe(false);
    expect(verifyPassword("secret-pw-123", "garbage")).toBe(false);
  });

  it("creates users, authenticates, disables", () => {
    const store = new AdminStore(join(dir, "a.sqlite"));
    store.createUser("alice", "pw-123456", "operator", "team-a");
    expect(store.authenticate("alice", "pw-123456")?.role).toBe("operator");
    expect(store.authenticate("alice", "pw-123456")?.tenant).toBe("team-a");
    expect(store.authenticate("alice", "bad-pw")).toBeUndefined();
    store.setUserDisabled("alice", true);
    expect(store.authenticate("alice", "pw-123456")).toBeUndefined();
    store.close();
  });

  it("session lifecycle with expiry", () => {
    const store = new AdminStore(join(dir, "b.sqlite"));
    const u = store.createUser("bob", "pw-123456", "viewer");
    const s = store.createSession(u.id);
    const got = store.getSession(s.token);
    expect(got?.user.username).toBe("bob");
    expect(got?.csrf).toBe(s.csrf);
    store.deleteSession(s.token);
    expect(store.getSession(s.token)).toBeUndefined();
    store.close();
  });

  it("api tokens: plaintext shown once, hash resolves, revoke works", () => {
    const store = new AdminStore(join(dir, "c.sqlite"));
    const { token, info } = store.createApiToken("ci-bot", "operator", "default");
    expect(token.startsWith("ecf-")).toBe(true);
    expect(info.name).toBe("ci-bot");
    // only the hash is stored
    const row = store.db.prepare("SELECT token_hash FROM api_tokens WHERE id = ?").get(info.id) as { token_hash: string };
    expect(row.token_hash).toBe(hashToken(token));
    expect(row.token_hash).not.toBe(token);
    expect(store.resolveApiToken(token)?.role).toBe("operator");
    store.revokeApiToken(info.id);
    expect(store.resolveApiToken(token)).toBeUndefined();
    store.close();
  });

  it("bootstrap admin created exactly once", () => {
    const store = new AdminStore(join(dir, "d.sqlite"));
    const first = store.ensureBootstrapAdmin();
    expect(first.created).toBe(true);
    expect(first.username).toBe("admin");
    const second = store.ensureBootstrapAdmin();
    expect(second.created).toBe(false);
    expect(store.authenticate("admin", first.password)).toBeDefined();
    store.close();
  });
});

// ---------------------------------------------------------------------------
// HTTP layer: auth/RBAC/CSRF with a stubbed control plane
// ---------------------------------------------------------------------------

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
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

function makeServer(cpResponses: Record<string, unknown> = {}) {
  const server = createAdminServer({ dbPath: join(dir, "srv.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "reports") });
  // rewire the cp client fetch to the stub
  (server as unknown as { app: FastifyInstance }).app;
  return server;
}

async function login(app: FastifyInstance, store: AdminStore, username: string, password: string, role: "admin" | "operator" | "viewer" = "admin", tenant = "default"): Promise<{ cookie: string; csrf: string }> {
  store.createUser(username, password, role, tenant);
  const resp = await app.inject({ method: "POST", url: "/login", payload: { username, password } });
  expect(resp.statusCode).toBe(302);
  const cookie = (resp.headers["set-cookie"] as string).split(";")[0] as string;
  const session = store.getSession(decodeURIComponent(cookie.split("=")[1] as string));
  return { cookie, csrf: session?.csrf ?? "" };
}

describe("admin server auth + RBAC", () => {
  it("redirects unauthenticated users to /login and serves pages after login", async () => {
    const { app, store } = makeServer();
    await app.ready();
    const anon = await app.inject({ method: "GET", url: "/" });
    expect(anon.statusCode).toBe(302);
    expect(anon.headers.location).toContain("/login");

    const { cookie } = await login(app, store, "root", "pw-12345678", "admin");
    const dash = await app.inject({ method: "GET", url: "/", headers: { cookie } });
    expect(dash.statusCode).toBe(200);
    expect(dash.body).toContain("Dashboard");
    store.close();
    await app.close();
  });

  it("enforces role gates (viewer cannot submit, operator cannot manage users)", async () => {
    const { app, store } = makeServer();
    await app.ready();
    const v = await login(app, store, "v1", "pw-12345678", "viewer");
    const newJob = await app.inject({ method: "GET", url: "/jobs/new", headers: { cookie: v.cookie } });
    expect(newJob.statusCode).toBe(403);

    const o = await login(app, store, "o1", "pw-12345678", "operator");
    const users = await app.inject({ method: "GET", url: "/users", headers: { cookie: o.cookie } });
    expect(users.statusCode).toBe(403);
    store.close();
    await app.close();
  });

  it("requires CSRF on session-authenticated POSTs", async () => {
    const { app, store } = makeServer();
    await app.ready();
    const a = await login(app, store, "a1", "pw-12345678", "admin");
    const noCsrf = await app.inject({
      method: "POST",
      url: "/users",
      headers: { cookie: a.cookie },
      payload: { username: "x1", password: "pw-12345678", role: "viewer" },
    });
    expect(noCsrf.statusCode).toBe(403);
    const withCsrf = await app.inject({
      method: "POST",
      url: "/users",
      headers: { cookie: a.cookie },
      payload: { username: "x1", password: "pw-12345678", role: "viewer", _csrf: a.csrf },
    });
    expect(withCsrf.statusCode).toBe(302);
    expect(store.findUser("x1")).toBeDefined();
    store.close();
    await app.close();
  });

  it("authenticates API tokens as bearer and honors revocation", async () => {
    const { app, store } = makeServer();
    await app.ready();
    const { token, info } = store.createApiToken("bot", "viewer", "default");
    const ok = await app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${token}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().username).toBe("token:bot");
    store.revokeApiToken(info.id);
    const revoked = await app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${token}` } });
    expect(revoked.statusCode).toBe(401);
    store.close();
    await app.close();
  });
});

describe("admin pages with stubbed control plane", () => {
  it("renders dashboard counts and jobs list from CP data", async () => {
    const jobsBody = {
      jobs: [
        { job_id: "job-111", state: "Running", created_at: "2026-09-20T10:00:00Z", spec: { job: { tenant: "default", source: "generic" }, compute: { cpu: 2, memory_gib: 4 }, runtime: { digest: "sha256:" + "a".repeat(64) } } },
        { job_id: "job-222", state: "Completed", created_at: "2026-09-20T09:00:00Z", spec: { job: { tenant: "default", source: "woodpecker" }, compute: { cpu: 1, memory_gib: 1 }, runtime: { digest: "sha256:" + "b".repeat(64) } } },
      ],
    };
    const { app, store, config } = createAdminServer({ dbPath: join(dir, "pg.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "reports") });
    // swap in the stubbed fetch by rebuilding the cp client is non-trivial post-construction;
    // instead run with a config pointing at a live fetch stub via createAdminServer dependency — simplest: patch global fetch for this test.
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({
      "/v1/jobs": jobsBody,
      "/v1/leases": { leases: [] },
      "/v1/pool/nodes": { nodes: [{ node_id: "n1", status: "online", cpu_total: 4, cpu_allocated: 1, memory_gib_total: 8, memory_gib_allocated: 1 }] },
      "/v1/health": { ok: true },
    }) as unknown as typeof fetch;
    try {
      await app.ready();
      const { cookie } = await login(app, store, "root", "pw-12345678", "admin");
      const dash = await app.inject({ method: "GET", url: "/", headers: { cookie } });
      expect(dash.statusCode).toBe(200);
      expect(dash.body).toContain("job-111");
      const jobs = await app.inject({ method: "GET", url: "/jobs", headers: { cookie } });
      expect(jobs.body).toContain("job-222");
      expect(config.port).toBe(8788);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
    await app.close();
    }
  });

  it("job detail page shows evidence and logs sections", async () => {
    const { app, store } = createAdminServer({ dbPath: join(dir, "jd.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "reports") });
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({
      "/v1/jobs/job-1/logs": { logs: [{ seq: 1, stream: "stdout", text: "hello world", at: "2026-09-20T10:00:01Z" }] },
      "/v1/jobs/job-1/evidence": { decision: { selected: { kind: "fixed_pool" }, fallback_chain: ["fixed_pool_capacity"] } },
      "/v1/jobs/job-1/artifacts": { artifacts: [] },
      "/v1/jobs/job-1": { job: { job_id: "job-1", state: "Running", spec: { job: { tenant: "default" }, compute: { cpu: 2, memory_gib: 4 }, runtime: { digest: "sha256:" + "c".repeat(64) } } } },
    }) as unknown as typeof fetch;
    try {
      await app.ready();
      const { cookie } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "GET", url: "/jobs/job-1", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.body).toContain("hello world");
      expect(resp.body).toContain("Placement Evidence");
      expect(resp.body).toContain("fixed_pool");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
    await app.close();
    }
  });
});

describe("CpClient", () => {
  it("sends bearer auth and maps error bodies", async () => {
    const calls: { url: string; auth?: string }[] = [];
    const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url, auth: init?.headers?.authorization });
      return new Response(JSON.stringify({ error: { code: "conflict", message: "bad transition" } }), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const cp = new CpClient("http://cp", { fetchImpl, adminToken: "adm" });
    await expect(cp.cancelJob("job-1")).rejects.toMatchObject({ status: 409, code: "conflict" });
    expect(calls[0]?.auth).toBe("Bearer adm");
  });

  it("omits content-type on empty-body POSTs (Fastify rejects empty JSON bodies)", async () => {
    const calls: { ct?: string; hasBody: boolean }[] = [];
    const fetchImpl = (async (_url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ ct: init?.headers?.["content-type"], hasBody: init?.body !== undefined });
      return new Response(JSON.stringify({ job: { job_id: "job-1", state: "Cancelled" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const cp = new CpClient("http://cp", { fetchImpl, adminToken: "t" });
    await cp.cancelJob("job-1");
    expect(calls[0]).toEqual({ ct: undefined, hasBody: false });
    await cp.releaseLease("lease-1", "manual");
    expect(calls[1]?.ct).toBe("application/json");
    expect(calls[1]?.hasBody).toBe(true);
  });
});
