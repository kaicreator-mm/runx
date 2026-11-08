/**
 * CQ05A (#566): least-authority read-only registrar context tests.
 *
 * Binding conditions under test (R-ARCH-ADMIN P2 clarifications, now hard
 * gates):
 * - AuthorizedReadPrincipal is server-minted opaque authority: forged or
 *   structurally-cast principals fail closed at runtime BEFORE any upstream
 *   CP call (denial first, zero side effects).
 * - listLeases has no tenant parameter and getJob/getJobEvidence are ID-based:
 *   rows with missing/inconsistent ownership are omitted/refused — never
 *   defaulted, never served speculatively.
 * - The route table is byte-identical to the pre-CQ05A build (fingerprint
 *   recorded from both builds; routes/auth/tenant/CSRF stay in server.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  AuthorizedReadPrincipal,
  createAdminReadContext,
  createAdminServer,
  ReadContextError
} from "../src/server.ts";
import {
  AuthorizedReadPrincipal as IndexAuthorizedReadPrincipal,
  createAdminReadContext as indexCreateAdminReadContext,
  ReadContextError as IndexReadContextError
} from "../src/index.ts";
import type { AdminReadSource } from "../src/routes/read-context.ts";
import type { AdminRole } from "../src/users.ts";
import type { AdminRuntime, AdminServerConfig } from "../src/server.ts";

const BOOTSTRAP_PW = "cq05a-read-context-bootstrap-pw";
const OWN = "tenant-own";
const FOREIGN = "tenant-foreign";
// Explicit test-only authenticated-request seam; production uses requireRole.
function testContext(source: AdminReadSource) {
  return createAdminReadContext(source, (request) =>
    (request as unknown as { checkedAuth?: { role: AdminRole; tenant: string } }).checkedAuth);
}
function mint(ctx: ReturnType<typeof testContext>, input: { role: AdminRole; tenant: string }) {
  return ctx.authorizeRequest({ checkedAuth: input } as never, {} as never, "viewer")!;
}


let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ecf-admin-cq05a-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface CountingSource extends AdminReadSource {
  calls: { method: string; id?: string; params?: unknown }[];
}

function makeSource(rows: { jobs?: unknown[]; leases?: unknown[]; jobById?: Record<string, unknown>; evidence?: unknown }): CountingSource {
  const calls: CountingSource["calls"] = [];
  return {
    calls,
    async listJobs(params) {
      calls.push({ method: "listJobs", params });
      return { jobs: rows.jobs ?? [] };
    },
    async listLeases(params) {
      calls.push({ method: "listLeases", params });
      return { leases: rows.leases ?? [] };
    },
    async getJob(id) {
      calls.push({ method: "getJob", id });
      const found = (rows.jobs ?? []).find(
        (j) => typeof j === "object" && j !== null && (j as Record<string, unknown>)["job_id"] === id
      );
      return found ?? null;
    },
    async getJobEvidence(id) {
      calls.push({ method: "getJobEvidence", id });
      return rows.evidence ?? { evidence: [] };
    }
  };
}

describe("CQ05A public export oracles", () => {
  it("read-context surface re-exports through server.ts facade and package index with identical bindings", () => {
    expect(indexCreateAdminReadContext).toBe(createAdminReadContext);
    expect(IndexAuthorizedReadPrincipal).toBe(AuthorizedReadPrincipal);
    expect(IndexReadContextError).toBe(ReadContextError);
  });

  it("legacy public type imports from server.ts still compile (type-level)", () => {
    // Compile-time oracle: these names were moved to server-types.ts; the
    // server.ts facade re-export keeps the legacy import path valid.
    const _cfg: AdminServerConfig | null = null;
    const _rt: AdminRuntime | null = null;
    expect(_cfg).toBeNull();
    expect(_rt).toBeNull();
  });
});

describe("CQ05A mint trustee boundary", () => {
  it("rejects unknown roles and empty tenants at mint time", () => {
    const ctx = testContext(makeSource({}));
    expect(() => mint(ctx, { role: "superadmin" as never, tenant: OWN })).toThrowError(ReadContextError);
    expect(() => mint(ctx, { role: "viewer", tenant: "" })).toThrowError(ReadContextError);
    expect(() => mint(ctx, { role: "viewer", tenant: "  " })).toThrowError(ReadContextError);
    try {
      mint(ctx, { role: "root" as never, tenant: OWN });
      expect.unreachable();
    } catch (err) {
      expect((err as ReadContextError).code).toBe("invalid_principal");
    }
  });

  it("mints a genuine opaque principal usable by reads", () => {
    const ctx = testContext(makeSource({}));
    const p = mint(ctx, { role: "viewer", tenant: OWN });
    expect(p).toBeInstanceOf(AuthorizedReadPrincipal);
    expect(p.role).toBe("viewer");
    expect(p.tenant).toBe(OWN);
  });
});

describe("CQ05A forged principals fail closed before any upstream call", () => {
  it("plain cast object is refused with zero source calls", async () => {
    const source = makeSource({ jobs: [{ job_id: "j1", tenant: OWN }] });
    const ctx = testContext(source);
    const forged = { role: "admin", tenant: OWN } as AuthorizedReadPrincipal;
    await expect(ctx.reads.listJobs(forged)).rejects.toMatchObject({ code: "forged_principal" });
    await expect(ctx.reads.listLeases(forged)).rejects.toMatchObject({ code: "forged_principal" });
    await expect(ctx.reads.getJob(forged, "j1")).rejects.toMatchObject({ code: "forged_principal" });
    await expect(ctx.reads.getJobEvidence(forged, "j1")).rejects.toMatchObject({ code: "forged_principal" });
    expect(source.calls).toEqual([]);
  });

  it("prototype-crafted instance without mint registry entry is refused", async () => {
    const source = makeSource({});
    const ctx = testContext(source);
    const crafted = Object.create(AuthorizedReadPrincipal.prototype) as AuthorizedReadPrincipal;
    expect(crafted).toBeInstanceOf(AuthorizedReadPrincipal);
    await expect(ctx.reads.listJobs(crafted)).rejects.toMatchObject({ code: "forged_principal" });
    expect(source.calls).toEqual([]);
  });

  it("constructor without the module-private mint token throws", () => {
    const Ctor = AuthorizedReadPrincipal as unknown as new (token: unknown, role: string, tenant: string) => unknown;
    expect(() => new Ctor(Symbol("fake"), "admin", OWN)).toThrowError(ReadContextError);
  });
});

describe("CQ05A tenant ownership is fail-closed", () => {
  it("listJobs forwards the principal tenant and omits ownership-unresolved rows", async () => {
    const jobs = [
      { job_id: "j-own-1", tenant: OWN },
      { job_id: "j-own-2", spec: { job: { tenant: OWN } } },
      { job_id: "j-foreign", tenant: FOREIGN },
      { job_id: "j-spec-foreign", tenant: OWN, spec: { job: { tenant: FOREIGN } } }, // inconsistent: spec wins
      { job_id: "j-unowned" }, // no tenant at all: omitted, never defaulted
    ];
    const ctx = testContext(makeSource({ jobs }));
    const p = mint(ctx, { role: "viewer", tenant: OWN });
    const rows = (await ctx.reads.listJobs(p)) as { job_id: string }[];
    expect(rows.map((r) => r.job_id).sort()).toEqual(["j-own-1", "j-own-2"]);
  });

  it("listLeases has no tenant parameter: strict post-filter, unresolved omitted", async () => {
    const leases = [
      { lease_id: "l-own", tenant: OWN },
      { lease_id: "l-foreign", tenant: FOREIGN },
      { lease_id: "l-unowned" },
    ];
    const source = makeSource({ leases });
    const ctx = testContext(source);
    const p = mint(ctx, { role: "operator", tenant: OWN });
    const rows = (await ctx.reads.listLeases(p)) as { lease_id: string }[];
    expect(rows.map((r) => r.lease_id)).toEqual(["l-own"]);
    const leaseCall = source.calls.find((c) => c.method === "listLeases");
    expect(leaseCall?.params).toEqual({}); // no tenant ever sent upstream
  });

  it("getJob returns the row only when ownership is proven; foreign/unresolved are existence-hiding null", async () => {
    const jobs = [
      { job_id: "j-own", tenant: OWN },
      { job_id: "j-foreign", tenant: FOREIGN },
      { job_id: "j-unowned" },
    ];
    const ctx = testContext(makeSource({ jobs }));
    const p = mint(ctx, { role: "viewer", tenant: OWN });
    expect((await ctx.reads.getJob(p, "j-own")) as Record<string, unknown>).toMatchObject({ job_id: "j-own" });
    await expect(ctx.reads.getJob(p, "j-foreign")).resolves.toBeNull();
    await expect(ctx.reads.getJob(p, "j-unowned")).resolves.toBeNull();
  });

  it("getJobEvidence proves ownership BEFORE the evidence read; denial skips the upstream evidence call", async () => {
    const jobs = [
      { job_id: "j-own", tenant: OWN },
      { job_id: "j-foreign", tenant: FOREIGN },
    ];
    const source = makeSource({ jobs, evidence: { evidence: ["e1"] } });
    const ctx = testContext(source);
    const p = mint(ctx, { role: "viewer", tenant: OWN });
    await expect(ctx.reads.getJobEvidence(p, "j-own")).resolves.toEqual({ evidence: ["e1"] });
    await expect(ctx.reads.getJobEvidence(p, "j-foreign")).resolves.toBeNull();
    const evidenceCalls = source.calls.filter((c) => c.method === "getJobEvidence");
    expect(evidenceCalls).toEqual([{ method: "getJobEvidence", id: "j-own" }]);
  });
});

describe("CQ05A server wiring: routes/auth untouched, context on composition root", () => {
  it("route table is byte-identical to the pre-CQ05A base build", () => {
    const { app, store } = createAdminServer({
      bootstrapPassword: BOOTSTRAP_PW,
      dbPath: join(dir, "routes.sqlite"),
      controlPlaneUrl: "http://cp-stub"
    });
    const printed = app.printRoutes();
    expect(printed.split("\n").filter(Boolean).length).toBe(198); // SEP05 single-UI route table (31 SSR GETs removed, 66 JSON routes added)
    expect(createHash("sha256").update(printed).digest("hex")).toBe(
      "64eae3d7b1cb5e4cf076061077f72df4a062ea0e070221fe6f929a0f00378682"
    );
    store.close();
  });

  it("real server rejects anonymous authority, and allows only session-authenticated tenant", async () => {
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url); seen.push(u);
      if (u.includes("/v1/jobs")) return new Response(
        JSON.stringify({ jobs: [{ job_id: "j-own", tenant: "default" }, { job_id: "j-foreign", tenant: FOREIGN }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
      return new Response(JSON.stringify({error:{code:"not_found",message:"miss"}}),{status:404,headers:{"content-type":"application/json"}});
    }) as typeof fetch;
    try {
      const { app, store, readContext } = createAdminServer({
        bootstrapPassword: BOOTSTRAP_PW, dbPath: join(dir, "ctx.sqlite"), controlPlaneUrl: "http://cp-stub"
      });
      app.get("/api/__cq05a_read_context_test", async (request, reply) => {
        const principal = readContext.authorizeRequest(request, reply, "viewer");
        if (principal === undefined) return reply;
        return reply.send(await readContext.reads.listJobs(principal));
      });
      const denied = await app.inject({method:"GET",url:"/api/__cq05a_read_context_test"});
      expect(denied.statusCode).toBe(401);
      expect(seen).toEqual([]);
      const login = await app.inject({method:"POST",url:"/login",payload:{username:"admin",password:BOOTSTRAP_PW}});
      expect(login.statusCode).toBe(302);
      const cookie=(login.headers["set-cookie"] as string).split(";")[0] as string;
      const allowed = await app.inject({method:"GET",url:"/api/__cq05a_read_context_test",headers:{cookie}});
      expect(allowed.statusCode).toBe(200);
      expect((allowed.json() as {job_id:string}[]).map(r=>r.job_id)).toEqual(["j-own"]);
      expect(seen.some(u=>u.includes("tenant=default"))).toBe(true);
      await app.close(); store.close();
    } finally { globalThis.fetch = realFetch; }
  });
});

describe("CQ05A R1 security repair negative oracles", () => {
  it("anonymous principal mint denies before any upstream CP call, unknown required role fails closed", () => {
    const source=makeSource({}); const ctx=testContext(source);
    expect(ctx.authorizeRequest({} as never, {} as never, "viewer")).toBeUndefined();
    expect(() => ctx.authorizeRequest({checkedAuth:{role:"admin",tenant:OWN}} as never,{} as never,"superadmin" as never)).toThrowError(ReadContextError);
    expect(source.calls).toEqual([]);
  });
  it("valid principal is runtime-frozen and cannot be retargeted after mint", async () => {
    const source=makeSource({jobs:[{job_id:"foreign",tenant:FOREIGN}]});
    const ctx=testContext(source), p=mint(ctx,{role:"viewer",tenant:OWN});
    expect(Object.isFrozen(p)).toBe(true);
    expect(Reflect.set(p,"tenant",FOREIGN)).toBe(false);
    expect(Reflect.set(p,"role","admin")).toBe(false);
    await expect(ctx.reads.getJob(p,"foreign")).resolves.toBeNull();
    expect(source.calls.filter(c=>c.method==="getJobEvidence")).toEqual([]);
  });
  it("principal from another read context cannot authorize this read context", async () => {
    const a=mint(testContext(makeSource({})),{role:"viewer",tenant:OWN});
    const source=makeSource({}); const b=testContext(source);
    await expect(b.reads.listJobs(a)).rejects.toMatchObject({code:"forged_principal"});
    expect(source.calls).toEqual([]);
  });
  it("conflicting row and spec tenant in either direction fail closed on list/get/evidence", async () => {
    const jobs=[
      {job_id:"a",tenant:FOREIGN,spec:{job:{tenant:OWN}}},
      {job_id:"b",tenant:OWN,spec:{job:{tenant:FOREIGN}}},
      {job_id:"c",tenant:OWN,spec:{job:{tenant:null}}},
    ];
    const source=makeSource({jobs,evidence:{privateData:true}});
    const ctx=testContext(source),p=mint(ctx,{role:"viewer",tenant:OWN});
    await expect(ctx.reads.listJobs(p)).resolves.toEqual([]);
    for(const job of jobs) {
      await expect(ctx.reads.getJob(p,job.job_id)).resolves.toBeNull();
      await expect(ctx.reads.getJobEvidence(p,job.job_id)).resolves.toBeNull();
    }
    expect(source.calls.filter(c=>c.method==="getJobEvidence")).toEqual([]);
  });
});
