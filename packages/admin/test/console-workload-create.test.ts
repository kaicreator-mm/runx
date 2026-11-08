/**
 * U03 #283 — verified-READY workload creation oracles (SEP05 single-UI form).
 *
 * The SSR kernel was REMOVED in the cutover; the pure parsing/READY-truth
 * helpers moved to src/ui/workload-create-form.ts and are still oracle-tested
 * here unchanged. The W01 POST compatibility action (/workloads/new) is
 * exercised end-to-end through createAdminServer with a stubbed control
 * plane: role gates, CSRF, READY recheck, strict C01 body, idempotency and
 * never-terminal acceptance are preserved; only the HTML rendering oracles
 * were converted to redirect/JSON shell contracts (SSR pages no longer exist).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JOB_FROM_REVISION_CONTRACT_VERSION,
  jobFromRevisionIntentFingerprint,
  parseJobFromRevisionRequest
} from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import {
  ADMIN_JFR_PATH, WORKLOAD_CREATE_PATH,
  parseWorkloadCreateForm, readVerifiedWorkloadRevision,
  verifiedReadyRevision
} from "../src/ui/workload-create-form.ts";

const TENANT = "default";
const FOREIGN = "tenant-foreign";
const now = "2026-10-11T10:30:00Z";
const ownReady = {
  revision_id: "rev-u03-ready", tenant: TENANT, state: "READY",
  publication: { complete: true, platform_verified: true, verified_at: now },
  repository: "example.invalid/private", manifest_digest: "sha256:" + "a".repeat(64)
};

afterEach(() => vi.unstubAllGlobals());

function goodForm(extra: Record<string, unknown> = {}) {
  return {
    revision_id: ownReady.revision_id,
    idempotency_key: "u03-keep-key-1",
    cpu: "2", memory_gib: "4", max_seconds: "900", timeout_seconds: "600",
    argv: "node\n--version",
    ...extra
  };
}

function validAccepted(body: Record<string, unknown>, extras: Record<string, unknown> = {}) {
  const parsed = parseJobFromRevisionRequest(body);
  if (!parsed.ok) throw new Error("expected valid C01 request");
  return {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: parsed.request.revision_id,
    idempotency_key: parsed.request.idempotency_key,
    job_id: "job-u03-admitted",
    fingerprint: jobFromRevisionIntentFingerprint(parsed.request),
    created: true,
    accepted_at: now,
    ...extras
  };
}

describe("U03 verified readiness is always CP-derived, not browser asserted", () => {
  const denied = [
    { ...ownReady, state: "BUILDING" },
    { ...ownReady, state: "FAILED" },
    { ...ownReady, state: "PUBLICATION_AMBIGUOUS" },
    { ...ownReady, publication: { ...ownReady.publication, complete: false } },
    { ...ownReady, publication: { ...ownReady.publication, platform_verified: false } },
    { ...ownReady, publication: { ...ownReady.publication, verified_at: "invalid" } },
    { ...ownReady, tenant: FOREIGN },
  ];
  for (const revision of denied) {
    it(`fails closed state=${revision.state}, tenant=${revision.tenant}, publication=${JSON.stringify(revision.publication)}`, () => {
      expect(verifiedReadyRevision({ runtime_revision: revision }, TENANT)).toBeNull();
    });
  }
  it("READY of correct authenticated tenant with verified published evidence is visible", () => {
    expect(verifiedReadyRevision({ runtime_revision: ownReady }, TENANT)?.revision_id).toBe(ownReady.revision_id);
  });
  it("GET revision rejects untrusted revision-id paths without CP effects", async () => {
    const calls: string[] = [];
    const api = async (_method: string, url: string) => {
      calls.push(url);
      return { status: 200, body: { runtime_revision: ownReady } };
    };
    expect(await readVerifiedWorkloadRevision(api, "../foreign?tenant=1", TENANT)).toBeNull();
    expect(calls).toHaveLength(0);
    expect(await readVerifiedWorkloadRevision(api, ownReady.revision_id, TENANT)).not.toBeNull();
    expect(calls).toHaveLength(1);
  });
  it("stale/unavailable CP revision is not guessed READY or false empty success", async () => {
    expect(await readVerifiedWorkloadRevision(async () => ({ status: 503, body: {} }), ownReady.revision_id, TENANT)).toBeNull();
    expect(await readVerifiedWorkloadRevision(async () => { throw Error("network down"); }, ownReady.revision_id, TENANT)).toBeNull();
  });
});

describe("U03 workload input contract", () => {
  it("returns exactly strict C01 compute/execution intent with no raw OCI authority", () => {
    const parsed = parseWorkloadCreateForm(goodForm());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.request["revision_id"]).toBe(ownReady.revision_id);
    expect(parsed.request["execution"]).toMatchObject({
      command: ["node", "--version"], side_effects: "none"
    });
    expect(Object.keys(parsed.request)).not.toContain("tenant");
    expect(Object.keys(parsed.request)).not.toContain("digest");
  });
  for (const field of ["tenant", "role", "isAdmin", "image", "digest", "runtime", "repository", "publication", "subject"]) {
    it(`denies an attempted forged ${field} form field`, () => {
      expect(parseWorkloadCreateForm(goodForm({ [field]: "foreign" })).ok).toBe(false);
    });
  }
  it("rejects empty argv, unsafe numeric fractions, and excessive command count", () => {
    expect(parseWorkloadCreateForm(goodForm({ argv: " \n " })).ok).toBe(false);
    expect(parseWorkloadCreateForm(goodForm({ cpu: "1.5" })).ok).toBe(false);
    expect(parseWorkloadCreateForm(goodForm({ max_seconds: "0" })).ok).toBe(false);
    expect(parseWorkloadCreateForm(goodForm({ argv: Array(22).fill("x").join("\n") })).ok).toBe(false);
  });
});

/** Compat-POST harness: real createAdminServer, stubbed control-plane fetch. */
async function harness(options: {
  role?: "viewer" | "operator" | "admin";
  password?: string;
  revision?: Record<string, unknown>;
  cpDown?: boolean;
  accept?: boolean;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runx-u03-compat-"));
  const calls: Array<{ url: string; envelope?: Record<string, unknown> }> = [];
  const password = options.password ?? "u03-test-password";
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: password,
    effectiveTenant: TENANT,
    applicationAssertionSecret: "u03-assertion-channel-secret",
    controlPlaneUrl: "http://cp-stub.test",
  });
  await app.ready();
  if (options.role && options.role !== "admin") {
    store.createUser("actor", "u03-actor-password", options.role, TENANT);
  }
  const actorPassword = options.role && options.role !== "admin" ? "u03-actor-password" : password;
  const login = await app.inject({
    method: "POST", url: "/api/v2/admin/login",
    headers: { origin: "http://localhost:80" },
    payload: { username: options.role && options.role !== "admin" ? "actor" : "admin", password: actorPassword },
  });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const bootstrap = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie } });
  const csrf = bootstrap.json().csrfToken as string;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, envelope: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined });
    if (options.cpDown) return new Response(JSON.stringify({ ok: false, error: { code: "unavailable" } }), { status: 503, headers: { "content-type": "application/json" } });
    if (url.endsWith("/v1/application/invoke")) {
      const envelope = calls[calls.length - 1]!.envelope!;
      const path = (envelope.request as { path: string }).path;
      if (path.startsWith("/api/v1/runtime-revisions/")) {
        return new Response(JSON.stringify({ ok: true, result: { runtime_revision: options.revision ?? ownReady } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: false, error: { code: "not_found" } }), { status: 404, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/v1/job-from-revision/invoke")) {
      const wire = JSON.parse(String(init?.body)) as { request?: { body?: string } };
      const body = wire.request?.body ? JSON.parse(wire.request.body) as Record<string, unknown> : {};
      if (options.accept === false) {
        return new Response(JSON.stringify({ ok: false, failure: { code: "conflict" } }), { status: 409, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, result: validAccepted(body) }), { status: 202, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: false, error: { code: "not_found" } }), { status: 404, headers: { "content-type": "application/json" } });
  }));
  const post = (payload: Record<string, unknown>, accept?: string) => app.inject({
    method: "POST", url: WORKLOAD_CREATE_PATH,
    headers: { cookie, "content-type": "application/json", ...(accept ? { accept } : {}) },
    payload: { ...payload, _csrf: csrf },
  });
  return {
    app, store, calls, post, cookie, csrf,
    close: async () => { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("U03 POST /workloads/new compatibility action (single-UI composition)", () => {
  it("viewer is denied before any control-plane call", async () => {
    const h = await harness({ role: "viewer" });
    try {
      const res = await h.post(goodForm());
      expect(res.statusCode).toBe(403);
      expect(h.calls).toHaveLength(0);
    } finally { await h.close(); }
  });
  it("operator without CSRF is rejected with zero CP effects", async () => {
    const h = await harness({ role: "operator" });
    try {
      const res = await h.app.inject({
        method: "POST", url: WORKLOAD_CREATE_PATH,
        headers: { cookie: h.cookie, "content-type": "application/json" },
        payload: goodForm(),
      });
      expect(res.statusCode).toBe(403);
      expect(h.calls.filter((c) => c.url.includes("invoke"))).toHaveLength(0);
    } finally { await h.close(); }
  });
  it("POST rechecks current READY and sends only the strict C01 body to the CP", async () => {
    const h = await harness({ role: "operator" });
    try {
      const res = await h.post(goodForm());
      // Success is a redirect into the SPA route model (accepted, not terminal).
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toContain("/jobs?id=job-u03-admitted");
      const revisionRead = h.calls.find((c) => c.envelope != null &&
        (c.envelope.request as { path: string }).path === `/api/v1/runtime-revisions/${ownReady.revision_id}`);
      expect(revisionRead).toBeDefined();
      const jfr = h.calls.find((c) => c.url.endsWith("/v1/job-from-revision/invoke"));
      expect(jfr).toBeDefined();
      const wire = jfr!.envelope as { request?: { body?: string } };
      const body = JSON.parse(wire.request?.body ?? "{}") as Record<string, unknown>;
      expect(body["idempotency_key"]).toBe("u03-keep-key-1");
      expect(body["runtime"]).toBeUndefined();
      expect(body["tenant"]).toBeUndefined();
    } finally { await h.close(); }
  });
  it("POST with stale/unready revision has zero job-admission CP calls", async () => {
    const h = await harness({ role: "operator", revision: { ...ownReady, state: "BUILDING" } });
    try {
      const res = await h.post(goodForm());
      expect(res.statusCode).toBe(409);
      expect(h.calls.some((c) => c.url.endsWith("/v1/job-from-revision/invoke"))).toBe(false);
    } finally { await h.close(); }
  });
  it("CP unavailable is neither accepted nor projected as empty", async () => {
    const h = await harness({ role: "operator", cpDown: true });
    try {
      const res = await h.post(goodForm());
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ ok: false });
      expect(h.calls.some((c) => c.url.endsWith("/v1/job-from-revision/invoke"))).toBe(false);
    } finally { await h.close(); }
  });
  it("A01 conflict surfaces typed 409 and the client keeps the same idempotency key", async () => {
    const h = await harness({ role: "operator", accept: false });
    try {
      const res = await h.post(goodForm());
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ ok: false, error: { code: "conflict" } });
    } finally { await h.close(); }
  });
  it("text/html form posts receive a shell redirect with the error surfaced", async () => {
    const h = await harness({ role: "operator", revision: { ...ownReady, state: "BUILDING" } });
    try {
      const res = await h.post(goodForm(), "text/html");
      expect(res.statusCode).toBe(302);
      expect(String(res.headers.location)).toContain("/jobs/new?err=");
    } finally { await h.close(); }
  });
});
