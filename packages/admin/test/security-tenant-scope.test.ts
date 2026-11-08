/**
 * S01 (#275) — Admin effective-tenant security scoping (fail-first).
 *
 * Product Amendment §2 ST-SEC01 / L2 §4 (single-tenant deployment): every
 * admin principal (session user OR Bearer API token) is pinned to its own
 * stored tenant as the immutable deployment-effective tenant. The admin role
 * no longer widens tenant reach at the admin plane. Target objects and their
 * current state are authorized BEFORE any privileged effect; denies are typed
 * and produce ZERO control-plane/worker side effects; a CP outage fails
 * closed (never a fake-empty success, never known/unknown/timeout converted
 * to 0).
 *
 * Every test names its bound oracle from issue #275 (mandatory #261 P2):
 * - foreign list/submit: GET /jobs?tenant=foreign, POST /jobs FORM + raw JSON
 * - API002: cross-tenant selection denied BEFORE signing; signed-mutation
 *   foreign tenant fields rejected pre-sign; pinned tenant in every envelope
 * - UI: no tenant selector even for admin; local-owner positives still work
 * - users/tokens: create/rotate/revoke with foreign tenant fields rejected
 * - guessed foreign Job detail/cancel, Lease release, WebSSH, sensitive
 *   object GET/POST: zero CP/worker side effects
 * - session POST CSRF/role discipline, no API bearer bypass, no plaintext
 *   token in redirects, no Woodpecker/agent secret echoes
 * - frozen S0 contract bytes unchanged (version pin + strictness)
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { AdminStore } from "../src/users.ts";
import { createAdminServer } from "../src/server.ts";
import type { AdminRuntime, AdminServerConfig, NodeImageAdminHandle, SshAccessControl, WebSshHandle, WebSshSessionInfo } from "../src/server.ts";
import { APPLICATION_API_CONTRACT_VERSION, AdminControlPlaneAssertionSchema } from "@ecf/contracts";

const BOOTSTRAP_PW = "s01-tenant-scope-bootstrap-pw";
const OWN = "default"; // the admin principal's pinned (deployment-effective) tenant
const FOREIGN = "tenant-foreign";
const ASSERTION_SECRET = "s01-assertion-channel-secret-0123456789abcdef";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ecf-admin-s01-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Recorded CP stub: every fetch is recorded so tests can assert ZERO calls.
// ---------------------------------------------------------------------------

interface RecordedCall {
  method: string;
  url: string;
  body: string | null;
}

function recordedFetch(routes: Array<{ match: (method: string, url: string) => boolean; respond: (call: RecordedCall) => { status: number; body: unknown } }>): {
  fetch: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? (url instanceof Request ? url.method : "GET")).toUpperCase();
    const u = String(url);
    const body = typeof init?.body === "string" ? init.body : null;
    const call: RecordedCall = { method, url: u, body };
    calls.push(call);
    for (const route of routes) {
      if (route.match(method, u)) {
        const res = route.respond(call);
        return new Response(JSON.stringify(res.body), { status: res.status, headers: { "content-type": "application/json" } });
      }
    }
    return new Response(JSON.stringify({ error: { code: "not_found", message: "s01 stub miss: " + method + " " + u } }), {
      status: 404,
      headers: { "content-type": "application/json" }
    });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls };
}

const LEGACY_CP_ROUTES = (extra: Array<{ match: (method: string, url: string) => boolean; respond: (call: RecordedCall) => { status: number; body: unknown } }> = []) => [
  {
    match: (m: string, url: string) => m === "GET" && url.includes("/v1/jobs") && !url.includes("/v1/jobs/"),
    respond: () => ({ status: 200, body: { jobs: [{ job_id: "job-own-1", state: "Running", created_at: "2026-10-01T00:00:00Z", spec: { job: { tenant: OWN } } }] } })
  },
  ...extra,
];

function makeServer(
  opts: Partial<AdminServerConfig> = {},
  runtime: AdminRuntime = {}
): { app: FastifyInstance; store: AdminStore } {
  const server = createAdminServer(
    {
      bootstrapPassword: BOOTSTRAP_PW,
      dbPath: join(dir, `srv-${Math.random().toString(36).slice(2)}.sqlite`),
      controlPlaneUrl: "http://cp-stub",
      reportsDir: join(dir, "reports"),
      applicationAssertionSecret: ASSERTION_SECRET,
      ...opts
    },
    runtime
  );
  return { app: server.app, store: server.store };
}

async function login(
  app: FastifyInstance,
  store: AdminStore,
  username: string,
  password: string,
  role: "admin" | "operator" | "viewer" = "admin",
  tenant = OWN
): Promise<{ cookie: string; csrf: string }> {
  store.createUser(username, password, role, tenant);
  const resp = await app.inject({ method: "POST", url: "/login", payload: { username, password } });
  expect(resp.statusCode).toBe(302);
  const cookie = (resp.headers["set-cookie"] as string).split(";")[0] as string;
  const session = store.getSession(decodeURIComponent(cookie.split("=")[1] as string));
  return { cookie, csrf: session?.csrf ?? "" };
}

async function injectJson(
  app: FastifyInstance,
  actor: { session?: { cookie: string; csrf: string }; bearer?: string },
  method: "GET" | "POST",
  url: string,
  payload?: Record<string, unknown>
): Promise<{ statusCode: number; body: string; json: () => any; headers: Record<string, unknown> }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (actor.bearer != null) headers.authorization = `Bearer ${actor.bearer}`;
  if (actor.session != null) headers.cookie = actor.session.cookie;
  const finalPayload = actor.session != null && method === "POST" ? { ...(payload ?? {}), _csrf: actor.session.csrf } : payload;
  const response = await app.inject({ method, url, payload: finalPayload == null ? undefined : JSON.stringify(finalPayload), headers });
  return { statusCode: response.statusCode, body: response.body, json: () => response.json(), headers: response.headers };
}

const ownJob = { job_id: "job-own-1", state: "Running", created_at: "2026-10-01T00:00:00Z", spec: { job: { tenant: OWN, idempotency_key: "own-job" } } };
const foreignJob = { job_id: "job-fgn-9", state: "Running", created_at: "2026-10-01T00:00:00Z", spec: { job: { tenant: FOREIGN, idempotency_key: "foreign-job" } } };
const ownLease = { lease_id: "l-own-1", state: "Active", provider: "aliyun", resource_class: "elastic", resource_id: "i-own", region: "r1", tenant: OWN };
const foreignLease = { lease_id: "l-fgn-9", state: "Active", provider: "aliyun", resource_class: "elastic", resource_id: "i-fgn", region: "r1", tenant: FOREIGN };

function webSshFake(): { handle: WebSshHandle; opened: string[]; closed: string[] } {
  const opened: string[] = [];
  const closed: string[] = [];
  const handle: WebSshHandle = {
    open: async (input) => {
      opened.push(input.lease_id);
      const session: WebSshSessionInfo = { slot: 1, url: "http://127.0.0.1:7681/s01-slot", user: "u", pass: "p", expiresAt: "2026-10-11T00:15:00Z" };
      return session;
    },
    list: () => [],
    close: (leaseId) => {
      closed.push(leaseId);
    }
  };
  return { handle, opened, closed };
}

function sshAccessFake(): { handle: SshAccessControl; opened: string[]; closed: string[] } {
  const opened: string[] = [];
  const closed: string[] = [];
  return {
    handle: {
      open: async (input) => {
        opened.push(input.lease_id);
        return { publicIp: "203.0.113.9", port: 2222, eipAttached: false };
      },
      close: async (input) => {
        closed.push(input.lease_id);
      }
    },
    opened,
    closed
  };
}

// ---------------------------------------------------------------------------
// Legacy jobs/leases: the deployment-effective tenant pin (admin included).
// ---------------------------------------------------------------------------

describe("S01 legacy jobs tenant pin", () => {
  it("GET /jobs?tenant=foreign (admin) performs no foreign-tenant CP lookup and renders no foreign rows", async () => {
    const stub = recordedFetch(
      LEGACY_CP_ROUTES([
        {
          match: (_m, url) => url.includes("/v1/leases"),
          respond: () => ({ status: 200, body: { leases: [ownLease] } })
        },
        {
          match: (_m, url) => url.includes("/v1/pool/nodes"),
          respond: () => ({ status: 200, body: { nodes: [] } })
        },
      ])
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "GET", url: "/jobs?tenant=" + FOREIGN, headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["content-type"]).toContain("text/html");
      expect(resp.body).toContain('id="app"');
      // No CP lookup may carry the foreign tenant — the query parameter is dead.
      for (const call of stub.calls) {
        expect(call.url).not.toContain(`tenant=${FOREIGN}`);
      }
      // No foreign rows can render.
      expect(resp.body).not.toContain(FOREIGN);
      expect(resp.body).not.toContain("job-fgn-9");
      // The JSON boundary rejects a cross-tenant selection outright.
      const rejected = await app.inject({ method: "GET", url: "/api/v2/admin/jobs?tenant=" + FOREIGN, headers: { cookie } });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toMatchObject({ ok: false, error: { code: "invalid_query" } });
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("admin /jobs page no longer renders a tenant filter input, /jobs/new no tenant input", async () => {
    const stub = recordedFetch(LEGACY_CP_ROUTES());
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const list = await app.inject({ method: "GET", url: "/jobs", headers: { cookie } });
      expect(list.statusCode).toBe(200);
      expect(list.headers["content-type"]).toContain("text/html");
      expect(list.body).not.toContain('name="tenant"');
      const form = await app.inject({ method: "GET", url: "/jobs/new", headers: { cookie } });
      expect(form.statusCode).toBe(200);
      expect(form.body).not.toContain('name="tenant"');
      // the successor jobs JSON is pinned to the effective tenant
      const json = await app.inject({ method: "GET", url: "/api/v2/admin/jobs", headers: { cookie } });
      expect(json.statusCode).toBe(200);
      const body = JSON.stringify(json.json());
      expect(body).toContain("job-own-1");
      expect(body).not.toContain("job-fgn-9");
      expect(body).not.toContain(FOREIGN);
      void csrf;
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("POST /jobs FORM with a foreign tenant field is rejected with zero CP submit", async () => {
    const stub = recordedFetch(
      LEGACY_CP_ROUTES([
        {
          match: (m, url) => m === "POST" && url.includes("/v1/jobs"),
          respond: () => ({ status: 200, body: { job: { job_id: "job-should-not-exist" }, created: true } })
        },
      ])
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: { cookie },
        payload: { _csrf: csrf, mode: "form", tenant: FOREIGN, idempotency_key: "evil-1", cpu: 1, memory_gib: 1, timeout_seconds: 60, command: "true" }
      });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(stub.calls.filter((c) => c.method === "POST" && c.url.includes("/v1/jobs"))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("POST /jobs raw JSON with a foreign spec.job.tenant is rejected with zero CP submit", async () => {
    const stub = recordedFetch(
      LEGACY_CP_ROUTES([
        {
          match: (m, url) => m === "POST" && url.includes("/v1/jobs"),
          respond: () => ({ status: 200, body: { job: { job_id: "job-should-not-exist" }, created: true } })
        },
      ])
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const spec = {
        job: { idempotency_key: "evil-json", tenant: FOREIGN },
        compute: { cpu: 1, memory_gib: 1, max_seconds: 60 },
        runtime: { image: "registry.internal/example/node", digest: `sha256:${"a".repeat(64)}` },
        network: { egress_class: "registries" },
        execution: { command: ["true"], timeout_seconds: 30, side_effects: "none" }
      };
      const resp = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: { cookie },
        payload: { _csrf: csrf, mode: "json", spec: JSON.stringify(spec) }
      });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(stub.calls.filter((c) => c.method === "POST" && c.url.includes("/v1/jobs"))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("POST /jobs (form, no tenant field) pins the deployment-effective tenant (local-owner positive)", async () => {
    const submitted: unknown[] = [];
    const stub = recordedFetch(
      LEGACY_CP_ROUTES([
        {
          match: (m, url) => m === "POST" && url.includes("/v1/jobs"),
          respond: (call) => {
            submitted.push(JSON.parse(call.body ?? "{}"));
            return { status: 200, body: { job: { job_id: "job-ok" }, created: true } };
          }
        },
      ])
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: { cookie },
        payload: { _csrf: csrf, mode: "form", idempotency_key: "ok-1", cpu: 1, memory_gib: 1, timeout_seconds: 60, command: "true" }
      });
      expect(resp.statusCode).toBe(302);
      expect(resp.headers.location).toBe("/jobs/job-ok");
      expect((submitted[0] as { job: { tenant: string } }).job.tenant).toBe(OWN);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("a Bearer API token is pinned to its stored tenant on /jobs too", async () => {
    const stub = recordedFetch(LEGACY_CP_ROUTES());
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { token } = store.createApiToken("ci-bot", "operator", OWN);
      const resp = await app.inject({ method: "GET", url: "/jobs?tenant=" + FOREIGN, headers: { authorization: `Bearer ${token}` } });
      expect(resp.statusCode).toBe(200);
      for (const call of stub.calls) {
        expect(call.url).not.toContain(`tenant=${FOREIGN}`);
      }
      expect(resp.body).not.toContain(FOREIGN);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });
});

describe("S01 guessed-object effects (job detail/cancel)", () => {
  it("guessed foreign job detail denies before further reads and renders no foreign facts", async () => {
    const stub = recordedFetch([
      {
        match: (_m, url) => url.endsWith("/v1/jobs/job-fgn-9"),
        respond: () => ({ status: 200, body: { job: foreignJob } })
      },
      {
        match: (_m, url) => url.includes("/v1/jobs/job-fgn-9/logs") || url.includes("/v1/jobs/job-fgn-9/evidence") || url.includes("/v1/jobs/job-fgn-9/artifacts"),
        respond: () => ({ status: 200, body: { logs: [], artifacts: [] } })
      },
    ]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "root", "pw-12345678", "admin");
      // SEP05: the page itself is the shell; the tenant pin denies at the JSON boundary.
      const resp = await app.inject({ method: "GET", url: "/jobs/job-fgn-9", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["content-type"]).toContain("text/html");
      expect(resp.body).not.toContain("foreign-job");
      expect(resp.body).not.toContain("job-fgn-9");
      const detail = await app.inject({ method: "GET", url: "/api/v2/admin/jobs/job-fgn-9", headers: { cookie } });
      expect(detail.statusCode).toBe(404);
      expect(detail.json()).toMatchObject({ ok: false });
      // deny BEFORE the fan-out reads: no logs/evidence/artifacts lookups
      expect(stub.calls.filter((c) => /\/(logs|evidence|artifacts)/.test(c.url))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("guessed foreign job cancel has zero CP side effects", async () => {
    const stub = recordedFetch([
      {
        match: (m, url) => m === "GET" && url.endsWith("/v1/jobs/job-fgn-9"),
        respond: () => ({ status: 200, body: { job: foreignJob } })
      },
      {
        match: (m, url) => m === "POST" && url.includes("/v1/jobs/job-fgn-9/cancel"),
        respond: () => ({ status: 200, body: { ok: true } })
      },
    ]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "POST", url: "/jobs/job-fgn-9/cancel", headers: { cookie }, payload: { _csrf: csrf } });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(stub.calls.filter((c) => c.method === "POST" && c.url.includes("/cancel"))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("CP outage during the cancel pre-check fails closed: typed error, no cancel, no fake success", async () => {
    const stub = recordedFetch([
      {
        match: (m, url) => m === "GET" && url.endsWith("/v1/jobs/job-own-1"),
        respond: () => ({ status: 503, body: { error: { code: "unavailable", message: "cp down" } } })
      },
      {
        match: (m, url) => m === "POST" && url.includes("/v1/jobs/job-own-1/cancel"),
        respond: () => ({ status: 200, body: { ok: true } })
      },
    ]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "POST", url: "/jobs/job-own-1/cancel", headers: { cookie }, payload: { _csrf: csrf } });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(stub.calls.filter((c) => c.method === "POST" && c.url.includes("/cancel"))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("same-tenant job detail still renders (local-owner positive)", async () => {
    const stub = recordedFetch([
      { match: (_m, url) => url.endsWith("/v1/jobs/job-own-1"), respond: () => ({ status: 200, body: { job: ownJob } }) },
      { match: (_m, url) => url.includes("/v1/jobs/job-own-1/logs"), respond: () => ({ status: 200, body: { logs: [] } }) },
      { match: (_m, url) => url.includes("/v1/jobs/job-own-1/evidence"), respond: () => ({ status: 200, body: {} }) },
      { match: (_m, url) => url.includes("/v1/jobs/job-own-1/artifacts"), respond: () => ({ status: 200, body: { artifacts: [] } }) },
    ]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "GET", url: "/jobs/job-own-1", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["content-type"]).toContain("text/html");
      // local-owner positive via the JSON boundary the shell reads:
      const detail = await app.inject({ method: "GET", url: "/api/v2/admin/jobs/job-own-1", headers: { cookie } });
      expect(detail.statusCode).toBe(200);
      expect(JSON.stringify(detail.json())).toContain("job-own-1");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });
});

describe("S01 lease effects (release / webssh / ssh) and visibility", () => {
  const leaseRoutes = [
    {
      match: (_m: string, url: string) => url.includes("/v1/leases") && !url.includes("/release"),
      respond: () => ({ status: 200, body: { leases: [ownLease, foreignLease] } })
    },
    {
      match: (m: string, url: string) => m === "POST" && url.includes("/v1/leases/l-fgn-9/release"),
      respond: () => ({ status: 200, body: { ok: true } })
    },
    {
      match: (m: string, url: string) => m === "POST" && url.includes("/v1/leases/l-own-1/release"),
      respond: () => ({ status: 200, body: { ok: true } })
    },
  ];

  it("guessed foreign lease release has zero CP side effects (typed error, not a silent success)", async () => {
    const stub = recordedFetch(leaseRoutes);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "POST", url: "/leases/l-fgn-9/release", headers: { cookie }, payload: { _csrf: csrf, reason: "evil" } });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(stub.calls.filter((c) => c.method === "POST" && c.url.includes("/release"))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("same-tenant lease release still works (local-owner positive)", async () => {
    const stub = recordedFetch(leaseRoutes);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "POST", url: "/leases/l-own-1/release", headers: { cookie }, payload: { _csrf: csrf, reason: "done" } });
      expect(resp.statusCode).toBe(302);
      expect(resp.headers.location).toBe("/leases");
      expect(stub.calls.filter((c) => c.method === "POST" && c.url.includes("/v1/leases/l-own-1/release"))).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("CP outage during the release pre-check fails closed: no release, no fake success", async () => {
    const stub = recordedFetch([
      {
        match: (_m, url) => url.includes("/v1/leases") && !url.includes("/release"),
        respond: () => ({ status: 503, body: { error: { code: "unavailable", message: "cp down" } } })
      },
      {
        match: (m, url) => m === "POST" && url.includes("/v1/leases/l-own-1/release"),
        respond: () => ({ status: 200, body: { ok: true } })
      },
    ]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "POST", url: "/leases/l-own-1/release", headers: { cookie }, payload: { _csrf: csrf, reason: "done" } });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(stub.calls.filter((c) => c.method === "POST" && c.url.includes("/release"))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("guessed foreign WebSSH open has zero worker side effects", async () => {
    const webSsh = webSshFake();
    const stub = recordedFetch(leaseRoutes);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer({}, { webSsh: webSsh.handle });
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "POST", url: "/leases/l-fgn-9/webssh", headers: { cookie }, payload: { _csrf: csrf } });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(webSsh.opened).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("same-tenant WebSSH open still works (local-owner positive)", async () => {
    const webSsh = webSshFake();
    const stub = recordedFetch(leaseRoutes);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer({}, { webSsh: webSsh.handle });
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "POST", url: "/leases/l-own-1/webssh", headers: { cookie }, payload: { _csrf: csrf } });
      expect(resp.statusCode).toBe(302);
      expect(resp.headers.location).toContain("7681");
      expect(webSsh.opened).toEqual(["l-own-1"]);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("foreign WebSSH close is denied too (authorize before the effect)", async () => {
    const webSsh = webSshFake();
    const stub = recordedFetch(leaseRoutes);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer({}, { webSsh: webSsh.handle });
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "POST", url: "/leases/l-fgn-9/webssh-close", headers: { cookie }, payload: { _csrf: csrf } });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(webSsh.closed).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("foreign break-glass SSH open/close is denied (admin-only effect, pinned target)", async () => {
    const sshAccess = sshAccessFake();
    const stub = recordedFetch(leaseRoutes);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer({}, { sshAccess: sshAccess.handle });
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const open = await app.inject({ method: "POST", url: "/leases/l-fgn-9/ssh-open", headers: { cookie }, payload: { _csrf: csrf, source_ip: "203.0.113.5" } });
      expect(decodeURIComponent(open.headers.location ?? "")).toContain("err=");
      expect(sshAccess.opened).toHaveLength(0);
      const close = await app.inject({ method: "POST", url: "/leases/l-fgn-9/ssh-close", headers: { cookie }, payload: { _csrf: csrf } });
      expect(decodeURIComponent(close.headers.location ?? "")).toContain("err=");
      expect(sshAccess.closed).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("GET /leases (admin) shows only pinned-tenant leases; foreign instance page renders not-found", async () => {
    const stub = recordedFetch(leaseRoutes);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "root", "pw-12345678", "admin");
      const list = await app.inject({ method: "GET", url: "/leases", headers: { cookie } });
      expect(list.statusCode).toBe(200);
      expect(list.headers["content-type"]).toContain("text/html");
      // feed pin via the same-origin JSON API:
      const leases = await app.inject({ method: "GET", url: "/api/v2/admin/leases", headers: { cookie } });
      expect(leases.statusCode).toBe(200);
      const body = JSON.stringify(leases.json());
      expect(body).toContain("l-own-1");
      expect(body).not.toContain("l-fgn-9");
      expect(body).not.toContain("i-fgn");
      const instance = await app.inject({ method: "GET", url: "/instances/i-fgn", headers: { cookie } });
      expect(instance.statusCode).toBe(200);
      expect(instance.headers["content-type"]).toContain("text/html");
      expect(instance.body).not.toContain(FOREIGN);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Users / tokens: foreign-tenant mutations rejected.
// ---------------------------------------------------------------------------

describe("S01 user/token foreign-tenant mutations", () => {
  it("user create with a foreign tenant field is rejected with zero store write", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({
        method: "POST",
        url: "/users",
        headers: { cookie },
        payload: { _csrf: csrf, username: "eve", password: "pw-12345678", role: "viewer", tenant: FOREIGN }
      });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(store.findUser("eve")).toBeUndefined();
    } finally {
      store.close();
      await app.close();
    }
  });

  it("user create pinned to the deployment-effective tenant still works (positive)", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({
        method: "POST",
        url: "/users",
        headers: { cookie },
        payload: { _csrf: csrf, username: "local1", password: "pw-12345678", role: "viewer", tenant: OWN }
      });
      expect(resp.statusCode).toBe(302);
      expect(resp.headers.location).toContain("ok=");
      expect(store.findUser("local1")?.tenant).toBe(OWN);
    } finally {
      store.close();
      await app.close();
    }
  });

  it("disable/enable and password rotate of a foreign-tenant user are rejected", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      store.createUser("mallory", "pw-12345678", "viewer", FOREIGN);
      const disable = await app.inject({ method: "POST", url: "/users/mallory/disable", headers: { cookie }, payload: { _csrf: csrf } });
      expect(decodeURIComponent(disable.headers.location ?? "")).toContain("err=");
      expect(store.findUser("mallory")?.disabled).toBeFalsy();
      const rotate = await app.inject({ method: "POST", url: "/users/mallory/password", headers: { cookie }, payload: { _csrf: csrf, password: "new-pw-12345" } });
      expect(decodeURIComponent(rotate.headers.location ?? "")).toContain("err=");
      expect(store.authenticate("mallory", "pw-12345678")).toBeDefined();
      expect(store.authenticate("mallory", "new-pw-12345")).toBeUndefined();
    } finally {
      store.close();
      await app.close();
    }
  });

  it("token create with a foreign tenant field is rejected with zero store write", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({
        method: "POST",
        url: "/tokens",
        headers: { cookie },
        payload: { _csrf: csrf, name: "evil-bot", role: "operator", tenant: FOREIGN }
      });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(store.listApiTokens().some((t) => t.tenant === FOREIGN)).toBe(false);
    } finally {
      store.close();
      await app.close();
    }
  });

  it("token revoke of a foreign-tenant token is rejected (token stays active)", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const { token, info } = store.createApiToken("foreign-bot", "operator", FOREIGN);
      const resp = await app.inject({ method: "POST", url: `/tokens/${info.id}/revoke`, headers: { cookie }, payload: { _csrf: csrf } });
      expect(resp.statusCode).toBe(302);
      expect(decodeURIComponent(resp.headers.location ?? "")).toContain("err=");
      expect(store.resolveApiToken(token)).toBeDefined();
    } finally {
      store.close();
      await app.close();
    }
  });

  it("same-tenant token create/revoke still works (positive)", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const create = await app.inject({
        method: "POST",
        url: "/tokens",
        headers: { cookie },
        payload: { _csrf: csrf, name: "local-bot", role: "operator", tenant: OWN }
      });
      // S01: the one-time plaintext is rendered in THIS response only — never in
      // a redirect Location (no token material in any URL).
      expect(create.statusCode).toBe(200);
      expect(create.headers.location).toBeUndefined();
      const minted = store.listApiTokens().find((t) => t.name === "local-bot");
      expect(minted?.tenant).toBe(OWN);
      const revoke = await app.inject({ method: "POST", url: `/tokens/${minted?.id}/revoke`, headers: { cookie }, payload: { _csrf: csrf } });
      expect(revoke.statusCode).toBe(302);
      expect(revoke.headers.location).toBe("/tokens");
    } finally {
      store.close();
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// API002: pre-sign effective-tenant scope.
// ---------------------------------------------------------------------------

describe("S01 API002 pre-sign effective-tenant scope", () => {
  const invokeOk = {
    match: (_m: string, url: string) => url.includes("/v1/application/invoke"),
    respond: () => ({ status: 200, body: { ok: true, result: { environments: [] } } })
  };

  it("admin cross-tenant selection WITH audit reason is denied BEFORE signing: zero assertion calls, no audit row, no foreign rows", async () => {
    const stub = recordedFetch([invokeOk]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await injectJson(app, { session: { cookie, csrf } }, "GET", `/api/v1/environments?tenant=${FOREIGN}&audit_reason=inspection`);
      expect(resp.statusCode).toBe(403);
      expect((resp.json() as { error: { code: string } }).error.code).toBe("forbidden");
      // the deny happened BEFORE any assertion was signed/sent
      expect(stub.calls.filter((c) => c.url.includes("/v1/application/invoke"))).toHaveLength(0);
      // and no audited cross-tenant row was written
      expect(store.listAudit(200).some((e) => e.action === "application.cross_tenant")).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("same-tenant API002 read still signs with the PINNED tenant (positive; envelope audited)", async () => {
    const envelopes: Record<string, unknown>[] = [];
    const stub = recordedFetch([
      {
        match: (_m, url) => url.includes("/v1/application/invoke"),
        respond: (call) => {
          envelopes.push(JSON.parse(call.body ?? "{}"));
          return { status: 200, body: { ok: true, result: { environments: [] } } };
        }
      },
    ]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await injectJson(app, { session: { cookie, csrf } }, "GET", "/api/v1/environments");
      expect(resp.statusCode).toBe(200);
      expect(envelopes).toHaveLength(1);
      const assertion = AdminControlPlaneAssertionSchema.parse((envelopes[0] as { assertion: unknown }).assertion);
      expect(assertion.payload.tenant).toBe(OWN);
      // a same-tenant explicit selection stays a non-event (no cross-tenant row)
      const own = await injectJson(app, { session: { cookie, csrf } }, "GET", `/api/v1/environments?tenant=${OWN}&audit_reason=own-list`);
      expect(own.statusCode).toBe(200);
      expect(store.listAudit(200).some((e) => e.action === "application.cross_tenant")).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("signed build mutation with a foreign source tenant is rejected PRE-SIGN (zero assertion calls)", async () => {
    const stub = recordedFetch([invokeOk]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await injectJson(app, { session: { cookie, csrf } }, "POST", "/api/v1/builds", {
        api_version: APPLICATION_API_CONTRACT_VERSION,
        idempotency_key: "s01-build-foreign",
        build: {
          request_id: "s01-req",
          source: { source_id: "s01-src", tenant: FOREIGN, context_ref: "contexts/s01.tar", context_hash: "hash-s01", dockerfile_path: "Dockerfile", uploaded_by: "root" },
          platform: "linux/amd64"
        }
      });
      expect(resp.statusCode).toBe(403);
      expect((resp.json() as { error: { code: string } }).error.code).toBe("forbidden");
      expect(stub.calls.filter((c) => c.url.includes("/v1/application/invoke"))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("a mutation body carrying an unknown foreign tenant field fails S0 strict validation pre-sign (400, zero CP)", async () => {
    const stub = recordedFetch([invokeOk]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await injectJson(app, { session: { cookie, csrf } }, "POST", "/api/v1/environments/env-own/save", {
        api_version: APPLICATION_API_CONTRACT_VERSION,
        action: "save",
        env_id: "env-own",
        idempotency_key: "s01-save-x",
        expected_generation: 1,
        expected_state_version: 0,
        tenant: FOREIGN
      });
      expect(resp.statusCode).toBe(400);
      expect((resp.json() as { error: { code: string } }).error.code).toBe("invalid");
      expect(stub.calls.filter((c) => c.url.includes("/v1/application/invoke"))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("guessed foreign environment mutation surfaces the CP typed not_visible; assertion stays pinned (never converted to 0/success)", async () => {
    const envelopes: Record<string, unknown>[] = [];
    const stub = recordedFetch([
      {
        match: (_m, url) => url.includes("/v1/application/invoke"),
        respond: (call) => {
          envelopes.push(JSON.parse(call.body ?? "{}"));
          return { status: 404, body: { ok: false, error: { code: "not_visible", message: "resource not visible", operation_id: null, retryable: false } } };
        }
      },
    ]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await injectJson(app, { session: { cookie, csrf } }, "POST", "/api/v1/environments/env-fgn-9/delete", {
        api_version: APPLICATION_API_CONTRACT_VERSION,
        action: "delete",
        env_id: "env-fgn-9",
        idempotency_key: "s01-del-fgn",
        expected_generation: 1,
        expected_state_version: 0
      });
      expect(resp.statusCode).toBe(404);
      expect((resp.json() as { error: { code: string } }).error.code).toBe("not_visible");
      const assertion = AdminControlPlaneAssertionSchema.parse((envelopes[0] as { assertion: unknown }).assertion);
      expect(assertion.payload.tenant).toBe(OWN);
      void store;
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("GET /environments page (admin) renders NO tenant selector; foreign query params never reach the API; local-owner positives work", async () => {
    const envelopes: Record<string, unknown>[] = [];
    const stub = recordedFetch([
      {
        match: (_m, url) => url.includes("/v1/application/invoke"),
        respond: (call) => {
          envelopes.push(JSON.parse(call.body ?? "{}"));
          return {
            status: 200,
            body: {
              ok: true,
              result: {
                environments: [
                  {
                    environment: { env_id: "env-own-1", tenant: OWN, state: "READY", revision_id: "rev-1", generation: 1, state_version: 0, active_operation_id: null, deleted_at: null, compute: { cpu: 1, memory_gib: 2, max_seconds: 600 } },
                    allocation: { allocated: false },
                    checkpoint: { status: "absent", current_checkpoint: null },
                    purge_pending: false,
                    workspace: { root: "/workspace", summary: "w" }
                  },
                ]
              }
            }
          };
        }
      },
    ]);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const plain = await app.inject({ method: "GET", url: "/environments", headers: { cookie } });
      expect(plain.statusCode).toBe(200);
      expect(plain.headers["content-type"]).toContain("text/html");
      expect(plain.body).toContain('id="app"');
      // the environment list JSON is pinned to the operator tenant
      const list = await app.inject({ method: "GET", url: "/api/v1/environments", headers: { cookie } });
      expect(list.statusCode).toBe(200);
      expect(JSON.stringify(list.json())).toContain("env-own-1");

      const foreign = await app.inject({ method: "GET", url: `/environments?tenant=${FOREIGN}&audit_reason=x`, headers: { cookie } });
      expect(foreign.statusCode).toBe(200);
      expect(foreign.headers["content-type"]).toContain("text/html");
      expect(foreign.body).not.toContain(FOREIGN);
      // the shell never forwarded the foreign selection: every API002 envelope
      // URL/query is tenant-free and every assertion tenant is the pinned one
      for (const envelope of envelopes) {
        expect(JSON.stringify(envelope)).not.toContain(FOREIGN);
        const assertion = AdminControlPlaneAssertionSchema.parse((envelope as { assertion: unknown }).assertion);
        expect(assertion.payload.tenant).toBe(OWN);
      }
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Session/bearer discipline + secrets + S0 bytes.
// ---------------------------------------------------------------------------

describe("S01 session/bearer discipline and secrets", () => {
  it("session POST without CSRF is 403; viewer role cannot submit jobs; viewer bearer cannot bypass the role ceiling", async () => {
    const stub = recordedFetch(
      LEGACY_CP_ROUTES([
        {
          match: (m, url) => m === "POST" && url.includes("/v1/jobs"),
          respond: () => ({ status: 200, body: { job: { job_id: "job-nope" }, created: true } })
        },
      ])
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const noCsrf = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: { cookie },
        payload: { mode: "form", idempotency_key: "x", cpu: 1, memory_gib: 1, timeout_seconds: 60, command: "true" }
      });
      expect(noCsrf.statusCode).toBe(403);
      const viewerSession = await login(app, store, "watcher", "pw-12345678", "viewer");
      const viewerPost = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: { cookie: viewerSession.cookie },
        payload: { _csrf: viewerSession.csrf, mode: "form", idempotency_key: "x2", cpu: 1, memory_gib: 1, timeout_seconds: 60, command: "true" }
      });
      expect(viewerPost.statusCode).toBe(403);
      const viewerToken = store.createApiToken("readonly-bot", "viewer", OWN).token;
      const bearerPost = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" },
        payload: { mode: "form", idempotency_key: "x3", cpu: 1, memory_gib: 1, timeout_seconds: 60, command: "true" }
      });
      expect(bearerPost.statusCode).toBe(403);
      // nothing reached the CP
      expect(stub.calls.filter((c) => c.method === "POST" && c.url.includes("/v1/jobs"))).toHaveLength(0);
      const anon = await app.inject({ method: "GET", url: "/api/v1/me" });
      expect(anon.statusCode).toBe(401);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("no plaintext token in any redirect: token mint response renders inline (no Location), /tokens list never re-shows it", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const create = await app.inject({
        method: "POST",
        url: "/tokens",
        headers: { cookie },
        payload: { _csrf: csrf, name: "one-time-bot", role: "viewer", tenant: OWN }
      });
      expect(create.statusCode).toBe(200);
      expect(create.headers.location).toBeUndefined();
      const minted = store.listApiTokens().find((t) => t.name === "one-time-bot");
      expect(minted).toBeDefined();
      const row = store.db.prepare("SELECT token_hash FROM api_tokens WHERE id = ?").get(minted?.id ?? -1) as { token_hash: string };
      // reconstruct nothing: assert the response page shows it exactly once and
      // the tokens LIST page (a later GET) never does.
      const plaintext = /ecf-[A-Za-z0-9_-]{32}/.exec(create.body)?.[0] ?? "";
      expect(plaintext.startsWith("ecf-")).toBe(true);
      const hash = (await import("node:crypto")).createHash("sha256").update(plaintext).digest("hex");
      expect(hash).toBe(row.token_hash);
      const list = await app.inject({ method: "GET", url: "/tokens", headers: { cookie } });
      expect(list.body).not.toContain(plaintext);
    } finally {
      store.close();
      await app.close();
    }
  });

  it("Woodpecker/agent secrets are never echoed back by GET /woodpecker, and blank re-saves preserve stored secrets", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "root", "pw-12345678", "admin");
      const save = await app.inject({
        method: "POST",
        url: "/woodpecker/settings",
        headers: { cookie },
        payload: { _csrf: csrf, serverUrl: "http://wp-host:8000", agentServerUrl: "", apiToken: "wp-secret-token-abc", agentImage: "", preProvisionedTokens: "agent-secret-a\nagent-secret-b" }
      });
      expect(save.statusCode).toBe(302);
      expect((save.headers.location as string ?? "")).not.toContain("wp-secret-token-abc");
      const page = await app.inject({ method: "GET", url: "/woodpecker", headers: { cookie } });
      expect(page.statusCode).toBe(200);
      expect(page.body).not.toContain("wp-secret-token-abc");
      expect(page.body).not.toContain("agent-secret-a");
      expect(page.body).not.toContain("agent-secret-b");
      // blank secret fields on re-save keep the stored credentials (function
      // preserved; the echo removal must not wipe the pool)
      const resave = await app.inject({
        method: "POST",
        url: "/woodpecker/settings",
        headers: { cookie },
        payload: { _csrf: csrf, serverUrl: "http://wp-host:8000", agentServerUrl: "", apiToken: "", agentImage: "", preProvisionedTokens: "" }
      });
      expect(resave.statusCode).toBe(302);
      const stored = JSON.parse(store.getSetting("woodpecker") ?? "{}") as { apiToken: string; preProvisionedTokens: string[] };
      expect(stored.apiToken).toBe("wp-secret-token-abc");
      expect(stored.preProvisionedTokens).toEqual(["agent-secret-a", "agent-secret-b"]);
    } finally {
      store.close();
      await app.close();
    }
  });

  it("frozen S0 contract bytes: version pin unchanged and the assertion payload schema is still strict", async () => {
    expect(APPLICATION_API_CONTRACT_VERSION).toBe("0.4.0-api001-r1");
    const base = {
      key_id: "k",
      payload: {
        method: "GET",
        path: "/api/v1/environments",
        body_sha256: "a".repeat(64),
        tenant: "default",
        role: "viewer",
        issued_at: "2026-10-11T00:00:00.000Z",
        expires_at: "2026-10-11T00:02:00.000Z",
        nonce: "n",
        operation_key: "environment:list"
      },
      proof: "p"
    };
    expect(() => AdminControlPlaneAssertionSchema.parse(base)).not.toThrow();
    expect(() => AdminControlPlaneAssertionSchema.parse({ ...base, payload: { ...base.payload, extra_field: "x" } as object })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// F293-01 / F293-03 (#293 fresh review): display-feed pins.
//
// The dashboard `/` and `/nodes` "running cloud instances" sections consume
// cp.listLeases() UNFILTERED, and GET /users / GET /tokens list every
// historical store row — foreign-tenant instance/provider/region/cost
// metadata, usernames and token names leak to any viewer. Every display feed
// site must render ONLY the caller's deployment-effective tenant rows (any
// role, session or Bearer), and a CP outage on a lease feed must fail closed
// with an explicit unknown state — never a silent 0/empty success.
// ---------------------------------------------------------------------------

const feedOwnLease = {
  lease_id: "l-feed-own",
  state: "Active",
  provider: "aliyun",
  resource_class: "ecs.small",
  resource_id: "i-feed-own",
  region: "cn-own-1",
  tenant: OWN,
  purpose: "任务",
  created_at: "2026-10-10T00:00:00Z",
  offer: { price_per_hour: 0.12, currency: "CNY" }
};
const feedForeignLease = {
  lease_id: "l-feed-fgn",
  state: "Active",
  provider: "aws-overseas",
  resource_class: "ecs.big-foreign",
  resource_id: "i-feed-fgn",
  region: "cn-foreign-9",
  tenant: FOREIGN,
  purpose: "woodpecker",
  created_at: "2026-10-10T01:00:00Z",
  offer: { price_per_hour: 9.99, currency: "USD" }
};
// Legacy row predating tenant fields: leaseTenant() pins it to "default" (= OWN).
const feedLegacyLease = {
  lease_id: "l-feed-legacy",
  state: "Active",
  provider: "aliyun",
  resource_class: "ecs.tiny",
  resource_id: "i-feed-legacy",
  tenant: OWN,
  purpose: "任务",
  region: "cn-own-2",
  created_at: "2026-10-10T02:00:00Z"
};

function mixedLeaseFeedRoutes(extra: Array<{ match: (method: string, url: string) => boolean; respond: (call: RecordedCall) => { status: number; body: unknown } }> = []) {
  return [
    {
      match: (_m: string, url: string) => url.includes("/v1/pool/nodes"),
      respond: () => ({ status: 200, body: { nodes: [] } })
    },
    {
      match: (m: string, url: string) => m === "GET" && url.includes("/v1/leases") && !url.includes("/v1/leases/"),
      respond: () => ({ status: 200, body: { leases: [feedOwnLease, feedForeignLease, feedLegacyLease] } })
    },
    ...extra,
  ];
}

function leaseOutageRoutes() {
  return [
    {
      match: (_m: string, url: string) => url.includes("/v1/pool/nodes"),
      respond: () => ({ status: 200, body: { nodes: [] } })
    },
    {
      match: (m: string, url: string) => m === "GET" && url.includes("/v1/leases") && !url.includes("/v1/leases/"),
      respond: () => ({ status: 500, body: { error: { code: "cp_down", message: "control plane storage unavailable" } } })
    },
  ];
}

async function expectNoForeignLeaseDisclosure(app: FastifyInstance, store: AdminStore, url: string, role: "admin" | "operator" | "viewer"): Promise<void> {
  const { cookie } = await login(app, store, `feed-${role}`, "pw-12345678", role);
  // SEP05 single-UI: browser pages are the Admin-Web shell; the feed pin is
  // enforced by the same-origin JSON API the shell reads (nothing foreign is
  // rendered server-side anymore).
  const resp = await app.inject({ method: "GET", url, headers: { cookie } });
  expect(resp.statusCode).toBe(200);
  expect(resp.headers["content-type"]).toContain("text/html");
  expect(resp.body).toContain('id="app"');
  const leases = await app.inject({ method: "GET", url: "/api/v2/admin/resources/leases", headers: { cookie } });
  expect(leases.statusCode).toBe(200);
  const body = JSON.stringify(leases.json());
  // current-tenant positives still visible (explicit tenant + legacy default row)
  expect(body).toContain("i-feed-own");
  expect(body).toContain("i-feed-legacy");
  // zero foreign disclosure: instance id, lease id, provider, region, spec, cost
  expect(body).not.toContain("i-feed-fgn");
  expect(body).not.toContain("l-feed-fgn");
  expect(body).not.toContain("aws-overseas");
  expect(body).not.toContain("cn-foreign-9");
  expect(body).not.toContain("ecs.big-foreign");
  expect(body).not.toContain("9.99");
  expect(body).not.toContain(FOREIGN);
}

describe("S01 display feed pins — dashboard / lease section (F293-01)", () => {
  it("GET / (admin) renders only pinned-tenant leases in the running-instances section", async () => {
    const stub = recordedFetch(mixedLeaseFeedRoutes(LEGACY_CP_ROUTES()));
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      await expectNoForeignLeaseDisclosure(app, store, "/", "admin");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("GET / (operator) renders only pinned-tenant leases", async () => {
    const stub = recordedFetch(mixedLeaseFeedRoutes(LEGACY_CP_ROUTES()));
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      await expectNoForeignLeaseDisclosure(app, store, "/", "operator");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("GET / (viewer) renders only pinned-tenant leases", async () => {
    const stub = recordedFetch(mixedLeaseFeedRoutes(LEGACY_CP_ROUTES()));
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      await expectNoForeignLeaseDisclosure(app, store, "/", "viewer");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("GET / fails closed on a CP lease-feed outage: explicit unknown state, never a silent 0/empty success", async () => {
    const stub = recordedFetch(leaseOutageRoutes());
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "feed-root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "GET", url: "/", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["content-type"]).toContain("text/html");
      // The outage must stay UNKNOWN at the JSON boundary (never 0/empty):
      expect(resp.body).toContain('id="app"');
      const leases = await app.inject({ method: "GET", url: "/api/v2/admin/leases", headers: { cookie } });
      expect(leases.statusCode).toBe(503);
      expect(leases.json()).toMatchObject({ ok: false, error: { code: "control_plane_unavailable" } });
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });
});

describe("S01 display feed pins — /nodes lease section (F293-01)", () => {
  it("GET /nodes (admin) renders only pinned-tenant leases", async () => {
    const stub = recordedFetch(mixedLeaseFeedRoutes());
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      await expectNoForeignLeaseDisclosure(app, store, "/nodes", "admin");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("GET /nodes (viewer) renders only pinned-tenant leases", async () => {
    const stub = recordedFetch(mixedLeaseFeedRoutes());
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      await expectNoForeignLeaseDisclosure(app, store, "/nodes", "viewer");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("GET /nodes fails closed on a CP lease-feed outage: explicit unknown state, never a silent 0/empty success", async () => {
    const stub = recordedFetch(leaseOutageRoutes());
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "feed-root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "GET", url: "/nodes", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["content-type"]).toContain("text/html");
      expect(resp.body).toContain('id="app"');
      const leases = await app.inject({ method: "GET", url: "/api/v2/admin/leases", headers: { cookie } });
      expect(leases.statusCode).toBe(503);
      expect(leases.json()).toMatchObject({ ok: false, error: { code: "control_plane_unavailable" } });
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });
});

describe("S01 display feed pins — GET /users and GET /tokens listings (F293-03)", () => {
  it("GET /users (admin) lists only the pinned tenant's rows; foreign usernames never render", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      store.createUser("feed-local-user", "pw-12345678", "viewer", OWN);
      store.createUser("feed-foreign-user", "pw-12345678", "viewer", FOREIGN);
      const { cookie, csrf } = await login(app, store, "feed-root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "GET", url: "/users", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["content-type"]).toContain("text/html");
      const users = await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { cookie } });
      expect(users.statusCode).toBe(200);
      const body = JSON.stringify(users.json());
      expect(body).toContain("feed-local-user");
      expect(body).not.toContain("feed-foreign-user");
      expect(body).not.toContain(FOREIGN);
      // no existence-oracle regression: foreign and absent users share one err message
      const foreignDisable = await app.inject({ method: "POST", url: "/users/feed-foreign-user/disable", headers: { cookie }, payload: { _csrf: csrf } });
      expect(foreignDisable.statusCode).toBe(302);
      expect(decodeURIComponent(foreignDisable.headers.location ?? "")).toContain("用户不存在或不可见");
      const absentDisable = await app.inject({ method: "POST", url: "/users/no-such-user/disable", headers: { cookie }, payload: { _csrf: csrf } });
      expect(absentDisable.headers.location).toBe(foreignDisable.headers.location);
    } finally {
      store.close();
      await app.close();
    }
  });

  it("GET /users via a Bearer admin API token is pinned to the token's stored tenant", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      store.createUser("feed-local-user", "pw-12345678", "viewer", OWN);
      store.createUser("feed-foreign-user", "pw-12345678", "viewer", FOREIGN);
      const { token } = store.createApiToken("feed-admin-token", "admin", OWN);
      const resp = await app.inject({ method: "GET", url: "/users", headers: { authorization: `Bearer ${token}` } });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["content-type"]).toContain("text/html");
      const users = await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { authorization: `Bearer ${token}` } });
      expect(users.statusCode).toBe(200);
      const body = JSON.stringify(users.json());
      expect(body).toContain("feed-local-user");
      expect(body).not.toContain("feed-foreign-user");
      expect(body).not.toContain(FOREIGN);
    } finally {
      store.close();
      await app.close();
    }
  });

  it("GET /tokens (operator) lists only the pinned tenant's tokens; foreign token names never render", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      store.createApiToken("feed-own-bot", "operator", OWN);
      store.createApiToken("feed-fgn-bot", "operator", FOREIGN);
      const { cookie } = await login(app, store, "feed-operator", "pw-12345678", "operator");
      const resp = await app.inject({ method: "GET", url: "/tokens", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["content-type"]).toContain("text/html");
      const tokens = await app.inject({ method: "GET", url: "/api/v2/admin/tokens", headers: { cookie } });
      expect(tokens.statusCode).toBe(200);
      const body = JSON.stringify(tokens.json());
      expect(body).toContain("feed-own-bot");
      expect(body).not.toContain("feed-fgn-bot");
      expect(body).not.toContain(FOREIGN);
    } finally {
      store.close();
      await app.close();
    }
  });

  it("GET /tokens (admin session) lists only the pinned tenant's tokens; a Bearer admin token sees the same pin", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      store.createApiToken("feed-own-bot", "viewer", OWN);
      store.createApiToken("feed-fgn-bot", "viewer", FOREIGN);
      const { cookie } = await login(app, store, "feed-root", "pw-12345678", "admin");
      const sessionResp = await app.inject({ method: "GET", url: "/tokens", headers: { cookie } });
      expect(sessionResp.statusCode).toBe(200);
      expect(sessionResp.headers["content-type"]).toContain("text/html");
      const { token } = store.createApiToken("feed-admin-token", "admin", OWN);
      for (const headers of [{ cookie }, { authorization: `Bearer ${token}` }]) {
        const tokens = await app.inject({ method: "GET", url: "/api/v2/admin/tokens", headers });
        expect(tokens.statusCode).toBe(200);
        const body = JSON.stringify(tokens.json());
        expect(body).toContain("feed-own-bot");
        expect(body).not.toContain("feed-fgn-bot");
        expect(body).not.toContain(FOREIGN);
      }
    } finally {
      store.close();
      await app.close();
    }
  });
});


// ---------------------------------------------------------------------------
// F299-01: the remaining legacy metadata/render and image-build write guards.
// These use a mixed historical tenant feed to ensure that S01 pins both
// reads and effects BEFORE any cross-tenant value escapes.
// ---------------------------------------------------------------------------

function nodeImageStub() {
  const builds: Array<{ provider: string; region: string; instance_id: string; name: string }> = [];
  const handle: NodeImageAdminHandle = {
    revisions: () => [],
    activeRevisionId: () => null,
    builds: () => [],
    buildFromInstance: async (input) => {
      builds.push(input);
      return {
        id: "b-s01", provider: input.provider, region: input.region,
        instance_id: input.instance_id, name: input.name,
        image_id: null, state: "creating", error: null,
        started_at: "2026-10-11T00:00:00Z", revision_id: null
      };
    },
    bakeFull: async () => { throw new Error("unexpected bakeFull"); },
    register: async () => { throw new Error("unexpected register"); }
  };
  return { handle, builds };
}

describe("S01 F299-01 — remaining legacy /topo, /network, /images tenancy", () => {
  for (const url of ["/topo", "/network"]) {
    it(`GET ${url} hides all foreign lease and Job metadata for viewer`, async () => {
      const stub = recordedFetch(mixedLeaseFeedRoutes([
        {
          match: (method, path) => method === "GET" && path.includes("/v1/jobs") && !path.includes("/v1/jobs/"),
          respond: () => ({ status: 200, body: { jobs: [ownJob, foreignJob] } })
        },
      ]));
      const realFetch = globalThis.fetch;
      globalThis.fetch = stub.fetch;
      const { app, store } = makeServer();
      try {
        await app.ready();
        const { cookie } = await login(app, store, `f299-${url.slice(1)}`, "pw-12345678", "viewer");
        const resp = await app.inject({ method: "GET", url, headers: { cookie } });
        expect(resp.statusCode).toBe(200);
        expect(resp.headers["content-type"]).toContain("text/html");
        expect(resp.body).toContain('id="app"');
        // the feed pin lives at the JSON boundary the screens read:
        const leases = await app.inject({ method: "GET", url: "/api/v2/admin/resources/leases", headers: { cookie } });
        expect(leases.statusCode).toBe(200);
        const body = JSON.stringify(leases.json());
        expect(body).not.toContain("i-feed-fgn");
        expect(body).not.toContain("cn-foreign-9");
        expect(body).not.toContain("aws-overseas");
        expect(body).not.toContain(FOREIGN);
        expect(body).toContain("i-feed-own");
        const jobs = await app.inject({ method: "GET", url: "/api/v2/admin/jobs", headers: { cookie } });
        expect(jobs.statusCode).toBe(503);
        // The v2 jobs API fails closed on any unverifiable row: foreign
        // metadata never reaches a renderer (S01 pin, JSON boundary).
        expect(jobs.json()).toMatchObject({ ok:false, error:{ code:"unverified_tenant" } });
      } finally {
        globalThis.fetch = realFetch;
        store.close();
        await app.close();
      }
    });
  }

  it("GET /images admin only offers current-tenant active lease targets", async () => {
    const stub = recordedFetch(mixedLeaseFeedRoutes());
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const images = nodeImageStub();
    const { app, store } = makeServer({}, { nodeImages: images.handle });
    try {
      await app.ready();
      const { cookie } = await login(app, store, "f299-images-root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "GET", url: "/images", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["content-type"]).toContain("text/html");
      // build candidates derive client-side from the pinned lease feed:
      const leases = await app.inject({ method: "GET", url: "/api/v2/admin/resources/leases", headers: { cookie } });
      expect(leases.statusCode).toBe(200);
      const body = JSON.stringify(leases.json());
      expect(body).toContain("i-feed-own");
      expect(body).not.toContain("i-feed-fgn");
      expect(body).not.toContain(FOREIGN);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("POST /images/build denies guessed foreign AND absent IDs before cloud mutation", async () => {
    const stub = recordedFetch(mixedLeaseFeedRoutes());
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    const images = nodeImageStub();
    const { app, store } = makeServer({}, { nodeImages: images.handle });
    try {
      await app.ready();
      const session = await login(app, store, "f299-image-build", "pw-12345678", "admin");
      for (const instanceId of ["i-feed-fgn", "i-nonexistent"]) {
        const resp = await injectJson(app, { session }, "POST", "/images/build", {
          instance: `aws-overseas|cn-foreign-9|${instanceId}`, name: "f299-image"
        });
        expect(resp.statusCode).toBe(302);
        expect(decodeURIComponent(String(resp.headers.location ?? ""))).toContain("实例不存在或不可见");
        expect(images.builds).toHaveLength(0);
      }
      const allowed = await injectJson(app, { session }, "POST", "/images/build", {
        instance: "aliyun|cn-own-1|i-feed-own", name: "f299-owned-image"
      });
      expect(allowed.statusCode).toBe(302);
      expect(images.builds).toEqual([{
        provider: "aliyun", region: "cn-own-1", instance_id: "i-feed-own", name: "f299-owned-image"
      }]);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  for (const url of ["/topo", "/network", "/images"]) {
    it(`GET ${url} on CP lease failure does not return a false success page`, async () => {
      const stub = recordedFetch(leaseOutageRoutes());
      const realFetch = globalThis.fetch;
      globalThis.fetch = stub.fetch;
      const images = nodeImageStub();
      const { app, store } = makeServer({}, { nodeImages: images.handle });
      try {
        await app.ready();
        const { cookie } = await login(app, store, `f299-outage-${url.slice(1)}`, "pw-12345678", "admin");
        const resp = await app.inject({ method: "GET", url, headers: { cookie } });
        expect(resp.statusCode).toBe(200);
        expect(resp.headers["content-type"]).toContain("text/html");
        expect(resp.body).toContain('id="app"');
        // the pinned lease feed fails closed typed (never a silent zero/healthy);
        // the images inventory itself is runtime-backed and stays available.
        const leases = await app.inject({ method: "GET", url: "/api/v2/admin/leases", headers: { cookie } });
        expect(leases.statusCode).toBe(503);
        expect(leases.json()).toMatchObject({ ok: false, error: { code: "control_plane_unavailable" } });
      } finally {
        globalThis.fetch = realFetch;
        store.close();
        await app.close();
      }
    });
  }
});
