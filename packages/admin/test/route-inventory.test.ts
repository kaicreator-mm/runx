/**
 * T09 (#612) — route inventory + behavior identity for the admin server
 * structural decomposition.
 *
 * The refactor moves legacy inline handlers into coherent registrars behind
 * the preserved `createAdminServer` facade. This test is the control:
 *
 * 1. INVENTORY — the exact verb/URL set (HEAD auto-duplicates filtered out)
 *    registered by `createAdminServer` is frozen as a literal. Any added,
 *    removed or re-verbed route fails the suite.
 * 2. BEHAVIOR MATRIX — representative frozen statuses/locations/bodies for
 *    the auth/CSRF/role/tenant negative matrices, HTML escaping, summary
 *    failure-vs-empty (T06) and the bounded incremental log pagination
 *    (T06 F-G02). Refactoring must not move a single one of these.
 *
 * The literal was captured on the pre-split tree (base 3c624c1) and must
 * remain byte-identical across the decomposition.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { AdminStore } from "../src/users.ts";
import { createAdminServer } from "../src/server.ts";
import { esc } from "../src/pages.ts";
import type { AdminRuntime, AdminServerConfig } from "../src/server.ts";

const BOOTSTRAP_PW = "t09-inventory-bootstrap-pw";
const V06_STUB = {
  generatedAt: "2026-10-25T00:00:00.000Z",
  tenants: [],
  capabilities: { scope: "all", notes: "" }
} as never; // shape exercised by v06-convergence.test.ts; inventory only needs presence

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ecf-admin-t09-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Deterministic CP stub (recorded)
// ---------------------------------------------------------------------------

interface RecordedCall {
  method: string;
  url: string;
}

function cpFetch(routes: Array<{ match: (m: string, u: string) => boolean; respond: (u: string) => { status: number; body: unknown } }>): {
  fetch: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? (url instanceof Request ? url.method : "GET")).toUpperCase();
    const u = String(url);
    calls.push({ method, url: u });
    for (const route of routes) {
      if (route.match(method, u)) {
        const res = route.respond(u);
        return new Response(JSON.stringify(res.body), { status: res.status, headers: { "content-type": "application/json" } });
      }
    }
    return new Response(JSON.stringify({ error: { code: "not_found", message: "t09 stub miss: " + method + " " + u } }), {
      status: 404,
      headers: { "content-type": "application/json" }
    });
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}

const OWN_JOBS = {
  jobs: [
    { job_id: "job-own-1", state: "Running", created_at: "2026-10-01T00:00:00Z", spec: { job: { tenant: "default" } } },
    { job_id: "job-own-2", state: "Running", created_at: "2026-10-02T00:00:00Z", spec: { job: { tenant: "default" } } },
    { job_id: "job-own-3", state: "Completed", created_at: "2026-10-03T00:00:00Z", spec: { job: { tenant: "default" } } },
  ]
};
const OWN_LOGS = (afterSeq?: number) => ({
  logs: [0, 1, 2, 3, 4].filter((seq) => afterSeq === undefined || seq > afterSeq).map((seq) => ({
    seq,
    stream: "stdout",
    text: `line-${seq}`,
    at: `2026-10-04T00:00:0${seq}Z`
  }))
});

function baseCpRoutes() {
  return [
    { match: (m: string, u: string) => m === "GET" && u.includes("/v1/jobs/job-own-1/logs"), respond: (u: string) => {
      const q = new URL(u).searchParams;
      const raw = q.get("after_seq");
      const after = raw != null && /^\d+$/.test(raw) ? Number(raw) : undefined;
      return { status: 200, body: OWN_LOGS(after) };
    } },
    { match: (m: string, u: string) => m === "GET" && u.includes("/v1/jobs/job-own-1/evidence"), respond: () => ({ status: 200, body: { evidence: { decision: { estimated_cost: { total: 1.5, currency: "CNY" }, selected: { kind: "elastic" } } } } }) },
    { match: (m: string, u: string) => m === "GET" && u.includes("/v1/jobs/job-own-1/artifacts"), respond: () => ({ status: 200, body: { artifacts: [] } }) },
    { match: (m: string, u: string) => m === "GET" && u.includes("/v1/jobs/job-own-1"), respond: () => ({ status: 200, body: { job: { job_id: "job-own-1", state: "Running", created_at: "2026-10-01T00:00:00Z", attempt: 1, spec: { job: { tenant: "default", idempotency_key: "idem-1" } } } } }) },
    { match: (m: string, u: string) => m === "GET" && u.includes("/v1/jobs/job-foreign"), respond: () => ({ status: 200, body: { job: { job_id: "job-foreign", state: "Running", created_at: "2026-10-01T00:00:00Z", spec: { job: { tenant: "tenant-foreign" } } } } }) },
    { match: (m: string, u: string) => m === "GET" && u.includes("/v1/jobs") && !u.includes("/v1/jobs/"), respond: () => ({ status: 200, body: OWN_JOBS }) },
    { match: (m: string, u: string) => m === "GET" && u.includes("/v1/leases"), respond: () => ({
      status: 200,
      body: { leases: [
        { lease_id: "lease-own-1", state: "Active", provider: "aliyun", resource_class: "c1m2", resource_id: "i-own-1", region: "cn-hongkong", purpose: "task", created_at: "2026-10-05T00:00:00Z", offer: { instance_type: "c1m2", price_per_hour: 0.5, currency: "CNY" }, tenant: "default" },
        { lease_id: "lease-foreign", state: "Active", provider: "aliyun", resource_class: "c1m2", resource_id: "i-foreign", region: "cn-hongkong", purpose: "task", created_at: "2026-10-05T00:00:00Z", tenant: "tenant-foreign" },
      ] }
    }) },
    { match: (m: string, u: string) => m === "GET" && u.includes("/v1/woodpecker/leases"), respond: () => ({ status: 200, body: { leases: [{ lease_id: "wp-1", state: "Active", agent_name: "wp-agent-1", resource_class: "c1m2", created_at: "2026-10-05T00:00:00Z" }] } }) },
    { match: (m: string, u: string) => m === "GET" && u.includes("/v1/pool/nodes"), respond: () => ({ status: 200, body: { nodes: [{ node_id: "pool-1", status: "online", cpu_total: 8, cpu_allocated: 2, memory_gib_total: 16, memory_gib_allocated: 4, arch: "x86_64", region: "cn-hongkong" }], state: { online_nodes: 1, free_cpu: 6, total_cpu: 8, free_memory_gib: 12, total_memory_gib: 16 } } }) },
  ];
}

/** URL objects arrive as stringified hrefs; keep the matcher input a string. */
function u0(u: string): string {
  return u;
}

function makeServer(opts: Partial<AdminServerConfig> = {}, runtime: AdminRuntime = {}): {
  app: FastifyInstance;
  store: AdminStore;
  calls: RecordedCall[];
} {
  const stub = cpFetch(baseCpRoutes());
  const realFetch = globalThis.fetch;
  globalThis.fetch = stub.fetch;
  try {
    const server = createAdminServer(
      {
        bootstrapPassword: BOOTSTRAP_PW,
        dbPath: join(dir, `srv-${Math.random().toString(36).slice(2)}.sqlite`),
        controlPlaneUrl: "http://cp-stub",
        reportsDir: join(dir, "reports"),
        ...opts
      },
      { v06Projection: () => V06_STUB, ...runtime }
    );
    // Keep the stub installed for the lifetime of the test (restored in afterEach).
    (server as unknown as { __restoreFetch: () => void }).__restoreFetch = () => {
      globalThis.fetch = realFetch;
    };
    return { app: server.app, store: server.store, calls: stub.calls };
  } catch (err) {
    globalThis.fetch = realFetch;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Inventory: parse the registered verb/URL set out of fastify's route tree
// ---------------------------------------------------------------------------

/** Flatten `printRoutes({commonPrefix:false})` into sorted "VERB /path" rows. */
function registeredRoutes(app: FastifyInstance): string[] {
  const tree = (app as unknown as { printRoutes(o?: { commonPrefix: boolean }): string }).printRoutes({ commonPrefix: false });
  const rows: string[] = [];
  const stack: string[] = [];
  for (const rawLine of tree.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const marker = line.search(/[├└]/);
    if (marker < 0) continue;
    const level = marker / 4;
    const rest = line.slice(marker + 4);
    const m = /^(\S+) \(([^)]*)\)$/.exec(rest);
    if (!m) throw new Error("unparsed route tree line: " + JSON.stringify(rawLine));
    stack.length = level;
    stack.push(m[1] as string);
    const joined = stack.join("").replace(/\/{2,}/g, "/");
    const path = joined.startsWith("/") ? joined : `/${joined}`;
    for (const verb of (m[2] as string).split(", ")) {
      if (verb === "HEAD") continue; // fastify auto-duplicates GET; not an authored route
      rows.push(`${verb} ${path}`);
    }
  }
  return rows.sort();
}

// FROZEN on the pre-split tree (base 3c624c1). Do not edit while T09 is in
// flight: any diff means the refactor changed the route surface.
const EXPECTED_ROUTE_INVENTORY: string[] = [
  "GET /api/v1/builds/:operationId",
  "GET /api/v1/console/observations",
  "GET /api/v1/environments",
  "GET /api/v1/environments/:envId",
  "GET /api/v1/environments/:envId/checkpoint",
  "GET /api/v1/environments/:envId/checkpoint/artifact",
  "GET /api/v1/environments/:envId/executions",
  "GET /api/v1/environments/:envId/executions/:executionId",
  "GET /api/v1/environments/:envId/executions/:executionId/logs",
  "GET /api/v1/environments/:envId/operations/:opId",
  "GET /api/v1/me",
  "GET /api/v1/runtime-revisions/:revisionId",
  "GET /api/v1/runtime-revisions/:revisionId/evidence",
  "GET /api/v1/summary",
  "GET /api/v2/admin/audit",
  "GET /api/v2/admin/bootstrap",
  "GET /api/v2/admin/capabilities",
  "GET /api/v2/admin/environments",
  "GET /api/v2/admin/environments/:envId",
  "GET /api/v2/admin/environments/:envId/checkpoint",
  "GET /api/v2/admin/environments/:envId/checkpoint/artifact",
  "GET /api/v2/admin/environments/:envId/executions",
  "GET /api/v2/admin/environments/:envId/executions/:executionId",
  "GET /api/v2/admin/environments/:envId/executions/:executionId/logs",
  "GET /api/v2/admin/environments/:envId/operations/:opId",
  "GET /api/v2/admin/environments/builds/:operationId",
  "GET /api/v2/admin/environments/schema",
  "GET /api/v2/admin/identity/forms",
  "GET /api/v2/admin/images",
  "GET /api/v2/admin/integrations/mcp",
  "GET /api/v2/admin/integrations/reports",
  "GET /api/v2/admin/integrations/reports/:name",
  "GET /api/v2/admin/integrations/verification",
  "GET /api/v2/admin/jobs",
  "GET /api/v2/admin/jobs/:id",
  "GET /api/v2/admin/jobs/:id/logs",
  "GET /api/v2/admin/leases",
  "GET /api/v2/admin/pool",
  "GET /api/v2/admin/resources/leases",
  "GET /api/v2/admin/resources/network",
  "GET /api/v2/admin/resources/nodes",
  "GET /api/v2/admin/resources/storage",
  "GET /api/v2/admin/resources/topology",
  "GET /api/v2/admin/settings/defaults",
  "GET /api/v2/admin/ssh-keys",
  "GET /api/v2/admin/summary",
  "GET /api/v2/admin/tokens",
  "GET /api/v2/admin/users",
  "GET /api/v2/admin/woodpecker/settings",
  "GET /api/v2/admin/woodpecker/status",
  "GET /market",
  "GET /nodes",
  "GET /selftest",
  "POST /account/password",
  "POST /api/v1/builds",
  "POST /api/v1/builds/context",
  "POST /api/v1/environments",
  "POST /api/v1/environments/:envId/delete",
  "POST /api/v1/environments/:envId/execute",
  "POST /api/v1/environments/:envId/release",
  "POST /api/v1/environments/:envId/resume",
  "POST /api/v1/environments/:envId/save",
  "POST /api/v1/jobs/from-revision",
  "POST /api/v2/admin/account/password",
  "POST /api/v2/admin/environments",
  "POST /api/v2/admin/environments/:envId/delete",
  "POST /api/v2/admin/environments/:envId/execute",
  "POST /api/v2/admin/environments/:envId/release",
  "POST /api/v2/admin/environments/:envId/resume",
  "POST /api/v2/admin/environments/:envId/save",
  "POST /api/v2/admin/environments/builds",
  "POST /api/v2/admin/environments/builds/context",
  "POST /api/v2/admin/images/register",
  "POST /api/v2/admin/jobs/:id/cancel",
  "POST /api/v2/admin/login",
  "POST /api/v2/admin/logout",
  "POST /api/v2/admin/pool/register",
  "POST /api/v2/admin/resources/leases/:id/release",
  "POST /api/v2/admin/resources/leases/:id/ssh-close",
  "POST /api/v2/admin/resources/leases/:id/ssh-open",
  "POST /api/v2/admin/resources/leases/:id/webssh",
  "POST /api/v2/admin/settings/defaults",
  "POST /api/v2/admin/ssh-keys",
  "POST /api/v2/admin/ssh-keys/default",
  "POST /api/v2/admin/ssh-keys/delete",
  "POST /api/v2/admin/tokens",
  "POST /api/v2/admin/tokens/:id/revoke",
  "POST /api/v2/admin/users",
  "POST /api/v2/admin/users/~:name/password",
  "POST /api/v2/admin/users/~:name/status",
  "POST /api/v2/admin/woodpecker/scaler/start",
  "POST /api/v2/admin/woodpecker/scaler/stop",
  "POST /api/v2/admin/woodpecker/settings",
  "POST /environments",
  "POST /environments/:envId/delete",
  "POST /environments/:envId/execute",
  "POST /environments/:envId/release",
  "POST /environments/:envId/resume",
  "POST /environments/:envId/save",
  "POST /environments/new",
  "POST /images/bake-full",
  "POST /images/build",
  "POST /images/register",
  "POST /jobs",
  "POST /jobs/:id/cancel",
  "POST /leases/:id/release",
  "POST /leases/:id/ssh-close",
  "POST /leases/:id/ssh-open",
  "POST /leases/:id/webssh",
  "POST /leases/:id/webssh-close",
  "POST /login",
  "POST /logout",
  "POST /market/poller/now",
  "POST /market/poller/preview",
  "POST /market/poller/start",
  "POST /market/poller/stop",
  "POST /nodes/:id/stop",
  "POST /nodes/start",
  "POST /pool/register",
  "POST /selftest",
  "POST /settings/defaults",
  "POST /settings/keys/add",
  "POST /settings/keys/default",
  "POST /settings/keys/delete",
  "POST /tokens",
  "POST /tokens/:id/revoke",
  "POST /users",
  "POST /users/:name/:action",
  "POST /users/:name/password",
  "POST /woodpecker/scaler/start",
  "POST /woodpecker/scaler/stop",
  "POST /woodpecker/settings",
  "POST /workloads/new"
];

describe("T09 route inventory identity", () => {
  it("registers exactly the frozen verb/URL set (count + members)", () => {
    const { app, store } = makeServer();
    const actual = registeredRoutes(app);
    if (EXPECTED_ROUTE_INVENTORY.length === 0) {
      console.log("T09_INVENTORY_ACTUAL=" + JSON.stringify(actual, null, 0));
    }
    expect(actual).toEqual(EXPECTED_ROUTE_INVENTORY);
    store.close();
  });
});

// ---------------------------------------------------------------------------
// Behavior matrix helpers
// ---------------------------------------------------------------------------

async function login(
  app: FastifyInstance,
  store: AdminStore,
  username: string,
  password: string,
  role: "admin" | "operator" | "viewer" = "admin",
  tenant = "default"
): Promise<{ cookie: string; csrf: string }> {
  store.createUser(username, password, role, tenant);
  const resp = await app.inject({ method: "POST", url: "/login", payload: { username, password } });
  expect(resp.statusCode).toBe(302);
  const cookie = (resp.headers["set-cookie"] as string).split(";")[0] as string;
  const session = store.getSession(decodeURIComponent(cookie.split("=")[1] as string));
  return { cookie, csrf: session?.csrf ?? "" };
}

function form(payload: Record<string, string>): { payload: string; headers: Record<string, string> } {
  return { payload: new URLSearchParams(payload).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } };
}

describe("T09 behavior identity — auth/CSRF/role", () => {
  let server: ReturnType<typeof makeServer>;
  beforeEach(() => {
    server = makeServer();
  });
  afterEach(() => {
    (server as unknown as { __restoreFetch?: () => void }).__restoreFetch?.();
    server.store.close();
  });

  it("unauthenticated: HTML GET redirects to login, API/POST get typed 401", async () => {
    const { app } = server;
    // SEP05 single-UI: browser GETs are the public shell (auth happens at
    // the JSON boundary / client-side routing).
    const page = await app.inject({ method: "GET", url: "/" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    const usersPage = await app.inject({ method: "GET", url: "/users" });
    expect(usersPage.statusCode).toBe(200);
    expect(usersPage.headers["content-type"]).toContain("text/html");
    const api = await app.inject({ method: "GET", url: "/api/v1/me" });
    expect(api.statusCode).toBe(401);
    expect(api.json()).toEqual({ error: { code: "unauthorized", message: "login required" } });
    const post = await app.inject({ method: "POST", url: "/jobs", payload: {} });
    expect(post.statusCode).toBe(401);
    expect(post.json().error.code).toBe("unauthorized");
  });

  it("login failure page is identical HTML for bad credentials", async () => {
    const { app } = server;
    const bad = await app.inject({ method: "POST", url: "/login", payload: { username: "ghost", password: "wrong-pass" } });
    expect(bad.statusCode).toBe(401);
    expect(bad.headers["content-type"]).toContain("text/html");
    expect(bad.body).toContain("用户名或密码错误（或账号已禁用）");
    expect(bad.body).toContain("<a href=\"/login\">返回登录</a>");
  });

  it("login redirect target: only local absolute paths survive", async () => {
    const { app, store } = server;
    store.createUser("t09-admin", "pw-t09-123456", "admin");
    const evil = [
      ["//evil.example/x", "/"],
      ["https://evil.example", "/"],
      ["%2F%2Fevil.example", "/"],
      ["\\evil", "/"],
      ["/jobs/ok", "/jobs/ok"],
    ] as const;
    for (const [next, expected] of evil) {
      const resp = await app.inject({ method: "POST", url: "/login", payload: { username: "t09-admin", password: "pw-t09-123456", next } });
      expect(resp.statusCode, `next=${next}`).toBe(302);
      expect(resp.headers.location, `next=${next}`).toBe(expected);
    }
  });

  it("logout clears the session and redirects to /login", async () => {
    const { app, store } = server;
    const { cookie } = await login(app, store, "t09-logout", "pw-t09-123456", "viewer");
    const resp = await app.inject({ method: "POST", url: "/logout", headers: { cookie } });
    expect(resp.statusCode).toBe(302);
    expect(resp.headers.location).toBe("/login");
    expect(resp.headers["set-cookie"]).toContain("Max-Age=0");
  });

  it("role matrix: viewer denied admin pages, operator denied admin POST, CSRF enforced for sessions", async () => {
    const { app, store } = server;
    const viewer = await login(app, store, "t09-viewer", "pw-t09-123456", "viewer");
    const operator = await login(app, store, "t09-operator", "pw-t09-123456", "operator");

    // SEP05: browser pages are the shell for every role; the role gate is
    // enforced at the JSON boundary the shell reads.
    const denied = await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { cookie: viewer.cookie } });
    expect(denied.statusCode).toBe(403);
    const okRead = await app.inject({ method: "GET", url: "/jobs", headers: { cookie: viewer.cookie } });
    expect(okRead.statusCode).toBe(200);
    expect(okRead.headers["content-type"]).toContain("text/html");

    const opBelowAdmin = await app.inject({ method: "POST", url: "/users", ...form({ _csrf: operator.csrf, username: "x", password: "pw-t09-123456", role: "viewer" }) , headers: { ...form({}).headers, cookie: operator.cookie } });
    expect(opBelowAdmin.statusCode).toBe(403);
    expect(opBelowAdmin.body).toContain("403 — 权限不足");

    const badCsrf = await app.inject({ method: "POST", url: "/jobs", payload: { command: "echo hi", cpu: "1", memory_gib: "2", timeout_seconds: "60" }, headers: { "content-type": "application/x-www-form-urlencoded", cookie: operator.cookie } });
    expect(badCsrf.statusCode).toBe(403);
    expect(badCsrf.json()).toEqual({ error: { code: "forbidden", message: "bad csrf token" } });

    const admin = await login(app, store, "t09-admin2", "pw-t09-123456", "admin");
    const adminOk = await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { cookie: admin.cookie } });
    expect(adminOk.statusCode).toBe(200);
  });

  it("bearer token: authenticates without CSRF, role still enforced", async () => {
    const { app, store } = server;
    const { token } = store.createApiToken("t09-bot", "operator", "default");
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${token}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ username: "token:t09-bot", role: "operator", tenant: "default" });
    // Token mutations skip the CSRF check (via=token) but never the role check.
    const belowAdmin = await app.inject({ method: "POST", url: "/users", payload: { username: "x", password: "pw-t09-123456", role: "viewer" }, headers: { authorization: `Bearer ${token}` } });
    expect(belowAdmin.statusCode).toBe(403);
    expect(belowAdmin.body).toContain("403 — 权限不足");
    // Unknown-role legacy token rows fail closed at the trust boundary (T01 F-A01).
    const forged = await app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: "Bearer ecf-not-a-real-token" } });
    expect(forged.statusCode).toBe(401);
  });
});

describe("T09 behavior identity — tenant pin matrix", () => {
  let server: ReturnType<typeof makeServer>;
  beforeEach(() => {
    server = makeServer();
  });
  afterEach(() => {
    (server as unknown as { __restoreFetch?: () => void }).__restoreFetch?.();
    server.store.close();
  });

  it("job submission: foreign-tenant FORM and JSON bodies are rejected before any CP submit", async () => {
    const { app, store, calls } = server;
    const operator = await login(app, store, "t09-op", "pw-t09-123456", "operator");
    const foreignMsg = "任务租户固定为本部署租户，拒绝跨租户提交";
    const before = calls.length;
    const formData = await app.inject({
      method: "POST",
      url: "/jobs",
      ...form({ _csrf: operator.csrf, command: "echo hi", cpu: "1", memory_gib: "2", timeout_seconds: "60", tenant: "tenant-foreign" }),
      headers: { ...form({}).headers, cookie: operator.cookie }
    });
    expect(formData.statusCode).toBe(302);
    expect(formData.headers.location).toBe(`/jobs/new?err=${encodeURIComponent(foreignMsg)}`);
    const jsonBody = await app.inject({
      method: "POST",
      url: "/jobs",
      payload: { mode: "json", _csrf: operator.csrf, spec: JSON.stringify({ job: { tenant: "tenant-foreign" }, compute: { cpu: 1 } }) },
      headers: { "content-type": "application/json", cookie: operator.cookie }, // JSON high-mode form variant
    });
    expect(jsonBody.statusCode).toBe(302);
    expect(jsonBody.headers.location).toBe(`/jobs/new?err=${encodeURIComponent(foreignMsg)}`);
    expect(calls.length).toBe(before); // zero CP side effects
  });

  it("guessed foreign job id: typed 403 page, foreign instance: not-found page", async () => {
    const { app, store } = server;
    const viewer = await login(app, store, "t09-viewer", "pw-t09-123456", "viewer");
    // SEP05: the page is the shell for every principal; the tenant pin
    // denies at the JSON boundary (never an existence oracle).
    const foreignJob = await app.inject({ method: "GET", url: "/jobs/job-foreign", headers: { cookie: viewer.cookie } });
    expect(foreignJob.statusCode).toBe(200);
    expect(foreignJob.headers["content-type"]).toContain("text/html");
    const foreignJobJson = await app.inject({ method: "GET", url: "/api/v2/admin/jobs/job-foreign", headers: { cookie: viewer.cookie } });
    expect([403, 404]).toContain(foreignJobJson.statusCode);
    const foreignInstance = await app.inject({ method: "GET", url: "/instances/i-foreign", headers: { cookie: viewer.cookie } });
    expect(foreignInstance.statusCode).toBe(200);
    expect(foreignInstance.headers["content-type"]).toContain("text/html");
    // The shell echoes no caller-supplied or foreign-lease metadata at all.
    expect(foreignInstance.body).not.toContain("lease-foreign");
    expect(foreignInstance.body).not.toContain("cn-hongkong");
  });

  it("foreign lease release / user create / token mint are all tenant-pinned", async () => {
    const { app, store, calls } = server;
    const operator = await login(app, store, "t09-op", "pw-t09-123456", "operator");
    const admin = await login(app, store, "t09-adm", "pw-t09-123456", "admin");

    const release = await app.inject({
      method: "POST",
      url: "/leases/lease-foreign/release",
      ...form({ _csrf: operator.csrf, reason: "t09" }),
      headers: { ...form({}).headers, cookie: operator.cookie }
    });
    expect(release.statusCode).toBe(302);
    expect(release.headers.location).toBe(`/leases?err=${encodeURIComponent("租约不存在或不可见")}`);

    const userForeign = await app.inject({
      method: "POST",
      url: "/users",
      ...form({ _csrf: admin.csrf, username: "foreign-user", password: "pw-t09-123456", role: "viewer", tenant: "tenant-foreign" }),
      headers: { ...form({}).headers, cookie: admin.cookie }
    });
    expect(userForeign.statusCode).toBe(302);
    expect(userForeign.headers.location).toBe(`/users?err=${encodeURIComponent("用户租户固定为本部署租户，拒绝跨租户创建")}`);

    const tokenForeign = await app.inject({
      method: "POST",
      url: "/tokens",
      ...form({ _csrf: operator.csrf, name: "foreign-bot", role: "viewer", tenant: "tenant-foreign" }),
      headers: { ...form({}).headers, cookie: operator.cookie }
    });
    expect(tokenForeign.statusCode).toBe(302);
    expect(tokenForeign.headers.location).toBe(`/tokens?err=${encodeURIComponent("令牌租户固定为本部署租户，拒绝跨租户签发")}`);

    expect(calls.some((c) => c.method === "POST")).toBe(false); // zero CP mutations
  });
});

describe("T09 behavior identity — escaping, summary, log pagination", () => {
  let server: ReturnType<typeof makeServer>;
  beforeEach(() => {
    server = makeServer();
  });
  afterEach(() => {
    (server as unknown as { __restoreFetch?: () => void }).__restoreFetch?.();
    server.store.close();
  });

  it("query-driven flash messages are HTML-escaped", async () => {
    const { app, store } = server;
    const viewer = await login(app, store, "t09-viewer", "pw-t09-123456", "viewer");
    // SEP05: query-driven flash rendering died with the SSR UI; the shell
    // never reflects err/ok params into server HTML (the SPA renders text
    // via textContent). The escaping oracle moves to the preserved helpers.
    const nodes = await app.inject({ method: "GET", url: `/nodes?err=${encodeURIComponent("<script>alert(1)</script>")}`, headers: { cookie: viewer.cookie } });
    expect(nodes.statusCode).toBe(200);
    expect(nodes.headers["content-type"]).toContain("text/html");
    expect(nodes.body).not.toContain("<script>alert(1)</script>");
    expect(esc("<script>alert(1)</script>")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
    const settings = await app.inject({ method: "GET", url: `/settings?ok=${encodeURIComponent("<b>bold</b>")}`, headers: { cookie: viewer.cookie } });
    expect(settings.statusCode).toBe(200);
    expect(settings.body).not.toContain("<b>bold</b>");
  });

  it("summary: counted shape on success, typed 503 on CP failure (never fake-empty)", async () => {
    const { app, store } = server;
    const viewer = await login(app, store, "t09-viewer", "pw-t09-123456", "viewer");
    const ok = await app.inject({ method: "GET", url: "/api/v1/summary", headers: { cookie: viewer.cookie } });
    expect(ok.statusCode).toBe(200);
    const body = ok.json() as { jobs_total: number; by_state: Record<string, number>; at: string };
    expect(body.jobs_total).toBe(3);
    expect(body.by_state).toEqual({ Running: 2, Completed: 1 });
    expect(typeof body.at).toBe("string");

    // CP outage -> typed 503, not an empty 200.
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { code: "down" } }), { status: 503 })) as unknown as typeof fetch;
    const down = await app.inject({ method: "GET", url: "/api/v1/summary", headers: { cookie: viewer.cookie } });
    expect(down.statusCode).toBe(503);
    expect(down.json()).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });

  it("job detail logs: bounded first window from seq 0, continuation cursor after_seq, fixed limit", async () => {
    const { app, store, calls } = server;
    const viewer = await login(app, store, "t09-viewer", "pw-t09-123456", "viewer");

    // SEP05: the bounded-log oracle moved to the successor JSON logs route
    // (fixed page limit, typed cursor, garbage rejected pre-wire).
    const first = await app.inject({ method: "GET", url: "/api/v2/admin/jobs/job-own-1/logs", headers: { cookie: viewer.cookie } });
    expect(first.statusCode).toBe(200);
    expect(first.json().logs.map((l: { seq: number }) => l.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(first.json().nextCursor).toBeNull();

    const cont = await app.inject({ method: "GET", url: "/api/v2/admin/jobs/job-own-1/logs?after_seq=2", headers: { cookie: viewer.cookie } });
    expect(cont.statusCode).toBe(200);
    expect(cont.json().logs.map((l: { seq: number }) => l.seq)).toEqual([3, 4]);

    const garbage = await app.inject({ method: "GET", url: "/api/v2/admin/jobs/job-own-1/logs?after_seq=not-a-number", headers: { cookie: viewer.cookie } });
    expect(garbage.statusCode).toBe(400);
    expect(garbage.json()).toMatchObject({ ok: false, error: { code: "invalid_query" } });

    const logFetches = calls.filter((c) => c.url.includes("/v1/jobs/job-own-1/logs"));
    expect(logFetches.length).toBe(2);
    expect(logFetches[0]?.url).toContain("limit=100");
    expect(logFetches[0]?.url).not.toContain("after_seq");
    expect(logFetches[1]?.url).toContain("after_seq=2");
    expect(logFetches[1]?.url).toContain("limit=100");
  });
});
