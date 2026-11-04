/**
 * SEP04-A (#728) — resource-domain registrar and projection contract tests.
 * The domain module is exercised on its own Fastify app (central composition
 * is deferred to #760): deterministic positives, security negatives with zero
 * unauthorized side effects, and exact route/method uniqueness coverage.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { AdminStore } from "../src/users.ts";
import { createAdminAuthPolicy, canOperate } from "../src/auth-policy.ts";
import type { AdminCpPorts, AdminRouteRegistrar, AdminServerContext } from "../src/server-context.ts";
import type { AdminRuntime, AdminServerConfig } from "../src/server-types.ts";
import { CpError } from "../src/cp-client.ts";
import {
  buildResourceTopology,
  projectResourceLeases,
  unknownPlaneEvidence,
  UNKNOWN_PLANES,
  TERMINAL_LEASE_STATES,
} from "../src/api-v2/resources/projection.ts";
import { registerAdminWebResourceRoutes } from "../src/api-v2/resources/registrar.ts";

const TENANT = "owner-a";
const OTHER = "owner-b";

interface LeaseSeed {
  lease_id: string;
  state: string;
  tenant: string;
  provider: string;
  resource_class: string;
  region?: string | null;
  resource_id?: string | null;
  purpose?: string;
  expires_at?: string | null;
  created_at?: string | null;
  offer?: unknown;
}

function lease(seed: Partial<LeaseSeed> = {}): LeaseSeed {
  return {
    lease_id: "lease-1", state: "Bound", tenant: TENANT, provider: "aliyun",
    resource_class: "ecs", region: "cn-hongkong", resource_id: "i-instance-1",
    purpose: "jobs", expires_at: null, created_at: "2026-11-01T00:00:00Z",
    offer: { instance_type: "ecs.g6.large", price_per_hour: 0.35, currency: "CNY" },
    ...seed,
  };
}

type MockFn = ReturnType<typeof vi.fn>;
type MockCp = { [K in keyof AdminCpPorts]: MockFn };

interface Harness {
  app: FastifyInstance;
  store: AdminStore;
  cp: MockCp;
  dir: string;
  cookies: Record<string, string>;
  csrf: Record<string, string>;
}

function cpStub(): MockCp {
  return {
    listJobs: vi.fn(async () => ({ jobs: [] })),
    listLeases: vi.fn(async () => ({ leases: [] })),
    listPoolNodes: vi.fn(async () => ({ nodes: [] })),
    listWoodpeckerLeases: vi.fn(async () => []),
    getJob: vi.fn(async () => null),
    getJobLogs: vi.fn(async () => ({ logs: [] })),
    getJobEvidence: vi.fn(async () => null),
    getJobArtifacts: vi.fn(async () => null),
    submitJob: vi.fn(async () => ({ ok: true })),
    cancelJob: vi.fn(async () => ({ ok: true })),
    releaseLease: vi.fn(async () => ({ ok: true })),
    registerPoolNode: vi.fn(async () => ({ ok: true })),
  };
}

async function buildHarness(opts: {
  effectiveTenant?: string;
  runtime?: AdminRuntime;
  cp?: MockCp;
} = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "runx-resources-api-"));
  const store = new AdminStore(join(dir, "a.sqlite"));
  const policy = createAdminAuthPolicy(store);
  const cookies: Record<string, string> = {};
  const csrf: Record<string, string> = {};
  for (const [key, username, role] of [["admin", "boss", "admin"], ["viewer", "looky", "viewer"], ["operator", "oper", "operator"]] as const) {
    const user = store.createUser(username, "test-password", role, TENANT);
    const session = store.createSession(user.id);
    cookies[key] = `ecf_session=${session.token}`;
    csrf[key] = session.csrf;
  }
  const cp = opts.cp ?? cpStub();
  const ctx: AdminServerContext = {
    config: { effectiveTenant: opts.effectiveTenant } as unknown as AdminServerConfig,
    store,
    runtime: opts.runtime ?? {},
    cp: cp as unknown as AdminCpPorts,
    requireRole: policy.requireRole,
    requireJsonRole: policy.requireJsonRole,
    tenantFilter: policy.tenantFilter,
    canOperate,
    page: () => "",
    page403: policy.page403,
    csrfField: policy.csrfField,
    audit: policy.audit,
  };
  const app = Fastify();
  (registerAdminWebResourceRoutes as AdminRouteRegistrar)(app, ctx);
  await app.ready();
  return { app, store, cp, dir, cookies, csrf };
}

function registeredRoutes(app: FastifyInstance): string[] {
  const tree = (app as unknown as { printRoutes(o: { commonPrefix: boolean }): string }).printRoutes({ commonPrefix: false });
  const rows: string[] = [];
  const stack: string[] = [];
  for (const rawLine of tree.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) continue;
    const marker = line.search(/[├└]/);
    if (marker < 0) continue;
    const level = marker / 4;
    const rest = line.slice(marker + 4);
    const match = /^(\S+) \(([^)]*)\)$/.exec(rest);
    if (!match) throw Error("unparsed_route_tree");
    stack.length = level;
    stack.push(match[1]!);
    const joined = stack.join("").replace(/\/{2,}/g, "/");
    const path = joined.startsWith("/") ? joined : "/" + joined;
    for (const verb of match[2]!.split(", ")) if (verb !== "HEAD") rows.push(verb + " " + path);
  }
  return rows.sort();
}

const EXPECTED_DOMAIN_ROUTES = [
  "GET /api/v2/admin/resources/leases",
  "GET /api/v2/admin/resources/network",
  "GET /api/v2/admin/resources/nodes",
  "GET /api/v2/admin/resources/storage",
  "GET /api/v2/admin/resources/topology",
  "POST /api/v2/admin/resources/leases/:id/release",
  "POST /api/v2/admin/resources/leases/:id/ssh-close",
  "POST /api/v2/admin/resources/leases/:id/ssh-open",
  "POST /api/v2/admin/resources/leases/:id/webssh",
].sort();

afterEach(() => vi.restoreAllMocks());

describe("resource-domain projections", () => {
  it("pins leases to the verified tenant and carries extended, secret-free fields", () => {
    const out = projectResourceLeases({ leases: [
      lease(),
      lease({ lease_id: "foreign-secret", tenant: OTHER, resource_id: "i-foreign" }),
    ] }, TENANT);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.leases).toHaveLength(1);
    expect(out.leases[0]).toEqual({
      id: "lease-1", state: "Bound", provider: "aliyun", resourceClass: "ecs",
      region: "cn-hongkong", resourceId: "i-instance-1", purpose: "jobs",
      expiresAt: null, createdAt: "2026-11-01T00:00:00Z",
      offer: { instanceType: "ecs.g6.large", pricePerHour: 0.35, currency: "CNY" },
      terminal: false,
    });
    expect(JSON.stringify(out)).not.toContain("i-foreign");
  });
  it("marks terminal leases and fails closed on ownerless or malformed rows", () => {
    for (const state of ["Released", "Failed", "Lost"]) {
      const out = projectResourceLeases({ leases: [lease({ state })] }, TENANT);
      expect(out.ok && out.leases[0]!.terminal).toBe(true);
    }
    for (const bad of [null, {}, { leases: null }, { leases: [null] },
      { leases: [lease({ tenant: "" })] }, { leases: [lease({ tenant: null as unknown as string })] },
      { leases: [lease({ region: 123 as unknown as string })] },
      { leases: [lease({ offer: { price_per_hour: "cheap" } })] },
      { leases: [lease({ resource_id: 42 as unknown as string })] }] as unknown[]) {
      expect(projectResourceLeases(bad, TENANT).ok).toBe(false);
    }
    expect(projectResourceLeases({ leases: [lease()] }, "").ok).toBe(false);
  });
  it("builds topology only from projected evidence and never invents planes", () => {
    const leases = projectResourceLeases({ leases: [
      lease(), lease({ lease_id: "lease-2", state: "Running", purpose: "woodpecker" }),
      lease({ lease_id: "lease-3", state: "Released" }),
      lease({ lease_id: "foreign", tenant: OTHER }),
    ] }, TENANT);
    expect(leases.ok).toBe(true);
    if (!leases.ok) return;
    const topo = buildResourceTopology(leases.leases,
      [{ id: "pool-1", status: "online" }, { id: "pool-2", status: "offline" }], "2026-11-03T00:00:00Z");
    expect(topo).toMatchObject({
      generatedAt: "2026-11-03T00:00:00Z",
      leases: { total: 3, active: 2, terminal: 1, byState: { Bound: 1, Running: 1, Released: 1 }, woodpeckerExecutors: 1 },
      poolNodes: { total: 2, byStatus: { online: 1, offline: 1 } },
    });
    expect(topo.provenance.map((p) => p.source)).toEqual(["control_plane_leases", "control_plane_pool_nodes"]);
    expect(topo.provenance.every((p) => p.at === "2026-11-03T00:00:00Z")).toBe(true);
  });
  it("represents network/storage as unknown with null evidence, never zero/healthy", () => {
    for (const plane of UNKNOWN_PLANES) {
      const rep = unknownPlaneEvidence(plane, "2026-11-03T00:00:00Z");
      expect(rep).toMatchObject({ plane, status: "unknown", evidence: null });
      expect(rep.note.length).toBeGreaterThan(0);
    }
    expect(TERMINAL_LEASE_STATES.size).toBe(3);
  });
});

describe("resource-domain registrar: route/method uniqueness", () => {
  it("registers exactly the documented domain routes with no duplicates", async () => {
    const h = await buildHarness();
    try {
      const routes = registeredRoutes(h.app);
      expect(routes).toEqual(EXPECTED_DOMAIN_ROUTES);
      expect(new Set(routes).size).toBe(routes.length);
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
});

describe("resource-domain leases read path", () => {
  it("requires auth, pins tenants, rejects unknown query and fails closed on bad feeds", async () => {
    const h = await buildHarness();
    try {
      h.cp.listLeases.mockResolvedValue({ leases: [lease(), lease({ lease_id: "x", tenant: OTHER })] });
      expect((await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/leases" })).statusCode).toBe(401);
      const ok = await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/leases", headers: { cookie: h.cookies.viewer! } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().leases).toHaveLength(1);
      expect(JSON.stringify(ok.json())).not.toContain("owner-b");
      const badQuery = await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/leases?all=1", headers: { cookie: h.cookies.viewer! } });
      expect(badQuery.statusCode).toBe(400);
      h.cp.listLeases.mockRejectedValueOnce(new Error("cp down"));
      expect((await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/leases", headers: { cookie: h.cookies.viewer! } })).statusCode).toBe(503);
      h.cp.listLeases.mockResolvedValueOnce({ leases: [lease({ tenant: "" })] });
      const ownerless = await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/leases", headers: { cookie: h.cookies.viewer! } });
      expect(ownerless.statusCode).toBe(503);
      expect(ownerless.json()).toMatchObject({ error: { code: "unverified_lease_tenant" } });
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
});

describe("resource-domain lease release: bounded authority, zero unauthorized effects", () => {
  it("denies viewer/token/bad-csrf/malformed and never touches the CP", async () => {
    const h = await buildHarness();
    try {
      h.cp.listLeases.mockResolvedValue({ leases: [lease()] });
      const url = "/api/v2/admin/resources/leases/lease-1/release";
      const body = { confirm: true, expectedState: "Bound" };
      expect((await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.viewer! }, payload: { ...body, _csrf: h.csrf.viewer! } })).statusCode).toBe(403);
      // Bearer token authenticates but cannot drive session-only mutations.
      const { token } = h.store.createApiToken("op", "operator", TENANT);
      const viaToken = await h.app.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload: body });
      expect(viaToken.statusCode).toBe(403);
      expect(viaToken.json()).toMatchObject({ error: { code: "session_required" } });
      const noCsrf = await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload: body });
      expect(noCsrf.statusCode).toBe(403);
      expect(noCsrf.json()).toMatchObject({ error: { code: "csrf_forbidden" } });
      const noConfirm = await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload: { _csrf: h.csrf.operator!, confirm: false, expectedState: "Bound" } });
      expect(noConfirm.statusCode).toBe(400);
      const extra = await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload: { _csrf: h.csrf.operator!, confirm: true, expectedState: "Bound", tenant: OTHER } });
      expect(extra.statusCode).toBe(400);
      expect(h.cp.releaseLease).not.toHaveBeenCalled();
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
  it("authorizes the lease before release: foreign/absent 404, stale state 409, terminal 409", async () => {
    const h = await buildHarness();
    try {
      const url = "/api/v2/admin/resources/leases/lease-1/release";
      const payload = { _csrf: h.csrf.operator!, confirm: true, expectedState: "Bound" };
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ tenant: OTHER })] });
      expect((await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload })).statusCode).toBe(404);
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ state: "Running" })] });
      const stale = await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ error: { code: "stale_lease_state" } });
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ state: "Released" })] });
      expect((await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload })).statusCode).toBe(409);
      expect(h.cp.releaseLease).not.toHaveBeenCalled();
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
  it("releases an owned lease with audit, and surfaces OUTCOME_UNKNOWN without optimism", async () => {
    const h = await buildHarness();
    try {
      h.cp.listLeases.mockResolvedValue({ leases: [lease()] });
      const url = "/api/v2/admin/resources/leases/lease-1/release";
      const ok = await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! },
        payload: { _csrf: h.csrf.operator!, confirm: true, expectedState: "Bound", reason: "done" } });
      expect(ok.statusCode).toBe(202);
      expect(ok.json()).toMatchObject({ ok: true, code: "release_requested" });
      expect(h.cp.releaseLease).toHaveBeenCalledWith("lease-1", "done");
      expect(h.store.listAudit().some((a) => a.action === "lease.release" && a.target === "lease-1")).toBe(true);
      h.cp.listLeases.mockResolvedValue({ leases: [lease()] });
      h.cp.releaseLease.mockRejectedValueOnce(new CpError(500, "OUTCOME_UNKNOWN", "timeout"));
      const unknown = await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! },
        payload: { _csrf: h.csrf.operator!, confirm: true, expectedState: "Bound" } });
      expect(unknown.statusCode).toBe(503);
      expect(unknown.json()).toMatchObject({ error: { code: "outcome_unknown" } });
      h.cp.listLeases.mockResolvedValue({ leases: [lease()] });
      h.cp.releaseLease.mockRejectedValueOnce(new Error("boom"));
      expect((await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! },
        payload: { _csrf: h.csrf.operator!, confirm: true, expectedState: "Bound" } })).statusCode).toBe(503);
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
});

describe("resource-domain nodes/topology: deployment fence and truthful evidence", () => {
  const node = { node_id: "pool-1", status: "online", cpu_total: 8, cpu_allocated: 2,
    memory_gib_total: 16, memory_gib_allocated: 4, arch: "x86_64", region: "local", last_heartbeat: null };
  it("refuses the tenant-less pool feed without a deployment tenant", async () => {
    const h = await buildHarness();
    try {
      expect((await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/nodes", headers: { cookie: h.cookies.viewer! } })).statusCode)
        .toBe(503);
      expect(h.cp.listPoolNodes).not.toHaveBeenCalled();
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
  it("serves pool nodes as membership-only inventory and topology from real feeds", async () => {
    const h = await buildHarness({ effectiveTenant: TENANT });
    try {
      h.cp.listPoolNodes.mockResolvedValue({ nodes: [node] });
      h.cp.listLeases.mockResolvedValue({ leases: [lease(), lease({ lease_id: "f", tenant: OTHER, purpose: "woodpecker" })] });
      const nodes = await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/nodes", headers: { cookie: h.cookies.viewer! } });
      expect(nodes.statusCode).toBe(200);
      expect(nodes.json()).toMatchObject({ ok: true, kind: "fixed_pool", nodes: [{ id: "pool-1" }] });
      expect(nodes.json().lifecycleNote).toContain("Worker");
      const topo = await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/topology", headers: { cookie: h.cookies.viewer! } });
      expect(topo.statusCode).toBe(200);
      const body = topo.json();
      expect(body.topology.leases.total).toBe(1);
      expect(body.topology.leases.byProvider).toEqual({ aliyun: 1 });
      expect(body.topology.poolNodes.byStatus).toEqual({ online: 1 });
      // Network/storage planes stay unknown with null evidence.
      expect(body.network).toMatchObject({ plane: "network", status: "unknown", evidence: null });
      expect(body.storage).toMatchObject({ plane: "storage", status: "unknown", evidence: null });
      expect(JSON.stringify(body)).not.toContain("owner-b");
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
  it("fails closed when either topology feed is malformed", async () => {
    const h = await buildHarness({ effectiveTenant: TENANT });
    try {
      h.cp.listPoolNodes.mockResolvedValue({ nodes: [{ node_id: "broken" }] });
      h.cp.listLeases.mockResolvedValue({ leases: [lease()] });
      const topo = await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/topology", headers: { cookie: h.cookies.viewer! } });
      expect(topo.statusCode).toBe(503);
      expect(topo.json()).toMatchObject({ error: { code: "invalid_pool_response" } });
      h.cp.listPoolNodes.mockResolvedValue({ nodes: [node] });
      h.cp.listLeases.mockRejectedValue(new Error("cp down"));
      expect((await h.app.inject({ method: "GET", url: "/api/v2/admin/resources/topology", headers: { cookie: h.cookies.viewer! } })).statusCode).toBe(503);
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
});

describe("resource-domain network/storage planes", () => {
  it("answers unknown with null evidence, never fabricated segments or counts", async () => {
    const h = await buildHarness();
    try {
      for (const plane of ["network", "storage"]) {
        expect((await h.app.inject({ method: "GET", url: `/api/v2/admin/resources/${plane}` })).statusCode).toBe(401);
        const ok = await h.app.inject({ method: "GET", url: `/api/v2/admin/resources/${plane}`, headers: { cookie: h.cookies.viewer! } });
        expect(ok.statusCode).toBe(200);
        expect(ok.json()).toMatchObject({ ok: true, plane, status: "unknown", evidence: null });
        expect(ok.json()).not.toHaveProperty("segments");
        expect(ok.json()).not.toHaveProperty("healthy");
        const bad = await h.app.inject({ method: "GET", url: `/api/v2/admin/resources/${plane}?detail=1`, headers: { cookie: h.cookies.viewer! } });
        expect(bad.statusCode).toBe(400);
      }
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
});

describe("resource-domain SSH/WebSSH actions: explicit confirm, bounded authority, audit", () => {
  const webSsh = { open: vi.fn(async () => ({ slot: 3, url: "http://ttyd.local/secret-token", user: "u", pass: "p", expiresAt: "2026-11-03T01:00:00Z" })),
    list: () => [], close: vi.fn() };
  const sshAccess = { open: vi.fn(async () => ({ publicIp: "47.1.2.3", port: 41234, eipAttached: true })),
    close: vi.fn(async () => {}) };
  function runtime(): AdminRuntime { return { webSsh: webSsh as never, sshAccess: sshAccess as never }; }

  it("webssh: lease verified first, relay secrets never reflected, audited on success", async () => {
    const h = await buildHarness({ runtime: runtime() });
    try {
      const url = "/api/v2/admin/resources/leases/lease-1/webssh";
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ tenant: OTHER })] });
      expect((await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload: { _csrf: h.csrf.operator!, confirm: true } })).statusCode).toBe(404);
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ resource_id: null })] });
      expect((await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload: { _csrf: h.csrf.operator!, confirm: true } })).statusCode).toBe(409);
      h.cp.listLeases.mockResolvedValue({ leases: [lease()] });
      const noConfirm = await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload: { _csrf: h.csrf.operator! } });
      expect(noConfirm.statusCode).toBe(400);
      expect(webSsh.open).not.toHaveBeenCalled();
      const ok = await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.operator! }, payload: { _csrf: h.csrf.operator!, confirm: true } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ ok: true, slot: 3, url: "http://ttyd.local/secret-token", expiresAt: "2026-11-03T01:00:00Z" });
      // Relay credentials (user/pass) must never appear in the JSON body.
      const raw = JSON.stringify(ok.json());
      expect(raw).not.toContain('"pass"');
      expect(raw).not.toContain('"user"');
      expect(webSsh.open).toHaveBeenCalledWith({ provider: "aliyun", region: "cn-hongkong", lease_id: "lease-1", instance_id: "i-instance-1" });
      expect(h.store.listAudit().some((a) => a.action === "webssh.open")).toBe(true);
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it("webssh without injected runtime is unavailable, not fabricated", async () => {
    const h = await buildHarness();
    try {
      h.cp.listLeases.mockResolvedValue({ leases: [lease()] });
      const r = await h.app.inject({ method: "POST", url: "/api/v2/admin/resources/leases/lease-1/webssh",
        headers: { cookie: h.cookies.operator! }, payload: { _csrf: h.csrf.operator!, confirm: true } });
      expect(r.statusCode).toBe(503);
      expect(r.json()).toMatchObject({ error: { code: "webssh_unavailable" } });
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it("ssh-open is admin-only with validated source IP; ssh-close revokes and audits", async () => {
    const h = await buildHarness({ runtime: runtime() });
    try {
      const open = "/api/v2/admin/resources/leases/lease-1/ssh-open";
      h.cp.listLeases.mockResolvedValue({ leases: [lease()] });
      const opDenied = await h.app.inject({ method: "POST", url: open, headers: { cookie: h.cookies.operator! },
        payload: { _csrf: h.csrf.operator!, confirm: true, sourceIp: "1.2.3.4" } });
      expect(opDenied.statusCode).toBe(403);
      const badIp = await h.app.inject({ method: "POST", url: open, headers: { cookie: h.cookies.admin! },
        payload: { _csrf: h.csrf.admin!, confirm: true, sourceIp: "999.1.1.1" } });
      expect(badIp.statusCode).toBe(400);
      expect(sshAccess.open).not.toHaveBeenCalled();
      const ok = await h.app.inject({ method: "POST", url: open, headers: { cookie: h.cookies.admin! },
        payload: { _csrf: h.csrf.admin!, confirm: true, sourceIp: "1.2.3.4" } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ ok: true, publicIp: "47.1.2.3", port: 41234, eipAttached: true });
      expect(sshAccess.open).toHaveBeenCalledWith({ provider: "aliyun", region: "cn-hongkong", lease_id: "lease-1", instance_id: "i-instance-1", source_ip: "1.2.3.4" });
      expect(h.store.listAudit().some((a) => a.action === "ssh.open" && a.target === "lease-1")).toBe(true);
      const close = "/api/v2/admin/resources/leases/lease-1/ssh-close";
      const closed = await h.app.inject({ method: "POST", url: close, headers: { cookie: h.cookies.admin! },
        payload: { _csrf: h.csrf.admin!, confirm: true } });
      expect(closed.statusCode).toBe(200);
      expect(sshAccess.close).toHaveBeenCalledWith({ provider: "aliyun", region: "cn-hongkong", lease_id: "lease-1", instance_id: "i-instance-1" });
      expect(h.store.listAudit().some((a) => a.action === "ssh.close")).toBe(true);
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ tenant: OTHER })] });
      expect((await h.app.inject({ method: "POST", url: close, headers: { cookie: h.cookies.admin! },
        payload: { _csrf: h.csrf.admin!, confirm: true } })).statusCode).toBe(404);
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it("terminal-lease ssh-close: owner-verified cleanup with durable identity, zero effect otherwise", async () => {
    const h = await buildHarness({ runtime: runtime() });
    try {
      const close = "/api/v2/admin/resources/leases/lease-1/ssh-close";
      const payload = { _csrf: h.csrf.admin!, confirm: true };
      // Release/WebSSH/SSH-open stay blocked for terminal leases.
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ state: "Released" })] });
      for (const [method, url] of [["POST", "/api/v2/admin/resources/leases/lease-1/release"]] as const) {
        const r = await h.app.inject({ method, url, headers: { cookie: h.cookies.operator! },
          payload: { _csrf: h.csrf.operator!, confirm: true, expectedState: "Released" } });
        expect(r.statusCode).toBe(409);
        expect(r.json()).toMatchObject({ error: { code: "lease_terminal" } });
      }
      for (const url of ["/api/v2/admin/resources/leases/lease-1/webssh",
        "/api/v2/admin/resources/leases/lease-1/ssh-open"]) {
        const r = await h.app.inject({ method: "POST", url, headers: { cookie: h.cookies.admin! },
          payload: url.endsWith("ssh-open")
            ? { ...payload, sourceIp: "1.2.3.4" } : { ...payload } });
        expect(r.statusCode).toBe(409);
        expect(r.json()).toMatchObject({ error: { code: "lease_terminal" } });
      }
      expect(sshAccess.close).not.toHaveBeenCalled();
      expect(webSsh.open).not.toHaveBeenCalled();
      expect(sshAccess.open).not.toHaveBeenCalled();
      // Owner-verified terminal lease with durable identity: cleanup allowed, audited.
      const ok = await h.app.inject({ method: "POST", url: close, headers: { cookie: h.cookies.admin! }, payload });
      expect(ok.statusCode).toBe(200);
      expect(sshAccess.close).toHaveBeenCalledWith({ provider: "aliyun", region: "cn-hongkong", lease_id: "lease-1", instance_id: "i-instance-1" });
      expect(h.store.listAudit().some((a) => a.action === "ssh.close" && a.target === "lease-1")).toBe(true);
      sshAccess.close.mockClear();
      // Missing durable identity (no region / no instance) fails closed, typed.
      for (const seed of [{ region: null }, { resource_id: null }]) {
        h.cp.listLeases.mockResolvedValue({ leases: [lease({ state: "Failed", ...seed })] });
        const r = await h.app.inject({ method: "POST", url: close, headers: { cookie: h.cookies.admin! }, payload });
        expect(r.statusCode).toBe(409);
        expect(r.json()).toMatchObject({ error: { code: "cleanup_identity_missing" } });
      }
      expect(sshAccess.close).not.toHaveBeenCalled();
      // Foreign tenant terminal lease: not-found, zero effect.
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ state: "Lost", tenant: OTHER })] });
      expect((await h.app.inject({ method: "POST", url: close, headers: { cookie: h.cookies.admin! }, payload })).statusCode)
        .toBe(404);
      expect(sshAccess.close).not.toHaveBeenCalled();
      // Non-admin remains denied even for owner-verified terminal cleanup.
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ state: "Released" })] });
      expect((await h.app.inject({ method: "POST", url: close, headers: { cookie: h.cookies.operator! },
        payload: { _csrf: h.csrf.operator!, confirm: true } })).statusCode).toBe(403);
      expect(sshAccess.close).not.toHaveBeenCalled();
      // Cleanup attempt that cannot be confirmed reports unknown, never success.
      h.cp.listLeases.mockResolvedValue({ leases: [lease({ state: "Released" })] });
      sshAccess.close.mockRejectedValueOnce(new Error("provider timeout"));
      const unconfirmed = await h.app.inject({ method: "POST", url: close, headers: { cookie: h.cookies.admin! }, payload });
      expect(unconfirmed.statusCode).toBe(503);
      expect(unconfirmed.json()).toMatchObject({ error: { code: "ssh_close_unconfirmed" } });
    } finally { await h.app.close(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
});
