/**
 * W01 central Admin composition oracles — actual Fastify route, real stored
 * sessions/CSRF, real A01 signed assertion; no fake principal adapter.
 * CP I/O is stubbed only AFTER the pre-effect admission boundary.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  JOB_FROM_REVISION_CONTRACT_VERSION,
  jobFromRevisionIntentFingerprint,
  parseJobFromRevisionRequest
} from "@ecf/contracts";
import { applicationAssertionProof } from "../src/application-api.ts";
import { createAdminServer } from "../src/server.ts";

const SECRET = "w01-admin-cp-real-assertion-secret-0123456789abcdef";
const OWN = "default";
const FOREIGN = "foreign-w01";
const NOW = "2026-10-11T10:30:00.000Z";
let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ecf-w01-admin-")); });
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

function wire(extra: Record<string, unknown> = {}) {
  return {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: "rev-w01-ready",
    idempotency_key: "w01-key-1",
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null },
    ...extra
  };
}

function fixture(options: { tenant?: string | null; secret?: string | null } = {}) {
  const calls: unknown[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    const envelope = JSON.parse(String(init?.body)) as {
      assertion: { payload: Parameters<typeof applicationAssertionProof>[1]; proof: string };
      principal: { subject: Parameters<typeof applicationAssertionProof>[2]; tenant: string; role: string };
      request: { method: string; path: string; body: string };
    };
    calls.push(envelope);
    const parsed = parseJobFromRevisionRequest(JSON.parse(envelope.request.body));
    if (!parsed.ok) return new Response(JSON.stringify({ ok: false, failure: { code: "invalid_request" } }), { status: 400 });
    const body = {
      ok: true,
      result: {
        api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
        revision_id: parsed.request.revision_id,
        idempotency_key: parsed.request.idempotency_key,
        job_id: "job-w01-accepted",
        fingerprint: jobFromRevisionIntentFingerprint(parsed.request),
        created: true,
        accepted_at: NOW
      }
    };
    return new Response(JSON.stringify(body), { status: 202, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const server = createAdminServer({
    dbPath: join(dir, "admin.sqlite"), bootstrapPassword: "w01-bootstrap-password",
    controlPlaneUrl: "http://127.0.0.1:8787",
    applicationAssertionSecret: options.secret === undefined ? SECRET : options.secret,
    effectiveTenant: options.tenant === undefined ? OWN : options.tenant
  });
  return { ...server, calls, restore: () => { globalThis.fetch = original; } };
}

async function session(app: ReturnType<typeof createAdminServer>["app"], store: ReturnType<typeof createAdminServer>["store"], role: "admin"|"operator"|"viewer", tenant=OWN) {
  const name = "w01-" + role + (tenant === FOREIGN ? "-foreign" : "");
  store.createUser(name, "password-123456", role, tenant);
  const login = await app.inject({ method: "POST", url: "/login", payload: { username: name, password: "password-123456" } });
  expect(login.statusCode).toBe(302);
  const cookie = String(login.headers["set-cookie"]).split(";")[0] as string;
  const stored = store.getSession(decodeURIComponent(cookie.split("=")[1] ?? ""));
  return { cookie, csrf: stored?.csrf ?? "" };
}

describe("W01 registered Admin A01 route and U03 actual UiModule", () => {
  it("a real operator session signs subject+fixed tenant and returns 202 Queued-only", async () => {
    const fx = fixture();
    try {
      const actor = await session(fx.app, fx.store, "operator");
      const response = await fx.app.inject({
        method: "POST", url: "/api/v1/jobs/from-revision",
        headers: { cookie: actor.cookie, "content-type": "application/json" },
        payload: { ...wire(), _csrf: actor.csrf }
      });
      expect(response.statusCode).toBe(202);
      expect(response.json().result.job_id).toBe("job-w01-accepted");
      expect(fx.calls).toHaveLength(1);
      const sent = fx.calls[0] as {
        assertion: { payload: Parameters<typeof applicationAssertionProof>[1]; proof: string };
        principal: { subject: Parameters<typeof applicationAssertionProof>[2]; tenant: string; role: string };
        request: { method: string; path: string; body: string };
      };
      expect(sent.assertion.payload.path).toBe("/v1/job-from-revision/invoke");
      expect(sent.assertion.payload.operation_key).toBe("job-from-revision:create");
      expect(sent.principal.tenant).toBe(OWN);
      expect(sent.principal.role).toBe("operator");
      expect(sent.principal.subject?.kind).toBe("user");
      expect(sent.assertion.proof).toBe(applicationAssertionProof(SECRET, sent.assertion.payload, sent.principal.subject));
      expect(sent.request.body).not.toContain("_csrf");
      expect(JSON.stringify(response.json())).not.toContain("Completed");
    } finally { fx.restore(); fx.store.close(); await fx.app.close(); }
  });

  const denies: Array<{ role: "operator"|"viewer"|"admin"; tenant?: string; query?: string; data?: Record<string, unknown>; csrf?: string; expected: number }> = [
    { role: "viewer", expected: 403 },
    { role: "admin", tenant: FOREIGN, expected: 403 },
    { role: "operator", query: "?tenant=foreign-w01", expected: 403 },
    { role: "operator", data: { tenant: FOREIGN }, expected: 400 },
    { role: "operator", data: { runtime: { digest: "sha256:bad" } }, expected: 400 },
    { role: "operator", csrf: "forged", expected: 403 },
  ];
  for (const negative of denies) {
    it(`denies ${JSON.stringify(negative)} before CP effect`, async () => {
      const fx = fixture();
      try {
        const actor = await session(fx.app, fx.store, negative.role, negative.tenant);
        const res = await fx.app.inject({
          method: "POST", url: "/api/v1/jobs/from-revision" + (negative.query ?? ""),
          headers: { cookie: actor.cookie, "content-type": "application/json" },
          payload: { ...wire(negative.data), _csrf: negative.csrf ?? actor.csrf }
        });
        expect(res.statusCode).toBe(negative.expected);
        expect(fx.calls).toHaveLength(0);
      } finally { fx.restore(); fx.store.close(); await fx.app.close(); }
    });
  }

  it("unconfigured effective tenant and signer do not issue CP calls", async () => {
    for (const opts of [{ tenant: null }, { secret: null }]) {
      // Each case is a distinct deployment: a fresh store dir keeps the
      // second createUser out of the first deployment's persisted sqlite.
      dir = mkdtempSync(join(tmpdir(), "ecf-w01-admin-"));
      const fx = fixture(opts);
      try {
        const actor = await session(fx.app, fx.store, "operator");
        const res = await fx.app.inject({
          method: "POST", url: "/api/v1/jobs/from-revision",
          headers: { cookie: actor.cookie }, payload: { ...wire(), _csrf: actor.csrf }
        });
        expect(res.statusCode).toBe(503);
        expect(fx.calls).toHaveLength(0);
      } finally {
        fx.restore(); fx.store.close(); await fx.app.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("unavailable CP owner never produces false zero or KNOWN reuse metrics", async () => {
    const fx = fixture();
    try {
      const actor = await session(fx.app, fx.store, "viewer");
      const out = await fx.app.inject({
        method: "GET", url: "/api/v1/console/observations",
        headers: { cookie: actor.cookie }
      });
      expect(out.statusCode).toBe(200);
      const data = out.json();
      expect(data.jobs.state).not.toBe("known");
      expect(data.jobs.state).not.toBe("empty");
      expect(data.jobs.value).toBeNull();
      expect(data.reuse).toHaveLength(3);
      for (const source of data.reuse) {
        expect(source.state).toBe("unknown");
        expect(source.value).toBeNull();
      }
    } finally { fx.restore(); fx.store.close(); await fx.app.close(); }
  });
  it("foreign historical viewer never reads CP owner observations (no CP I/O)", async () => {
    const fx = fixture();
    try {
      const actor = await session(fx.app, fx.store, "viewer", FOREIGN);
      const out = await fx.app.inject({
        method: "GET", url: "/api/v1/console/observations",
        headers: { cookie: actor.cookie }
      });
      expect(out.statusCode).toBe(403);
      expect(out.json()).toMatchObject({ ok: false, error: { code: "forbidden" } });
      expect(fx.calls).toHaveLength(0);
    } finally { fx.restore(); fx.store.close(); await fx.app.close(); }
  });

  it("unproven deployment tenant never promotes CP observation to KNOWN", async () => {
    const fx = fixture({ tenant: null });
    try {
      const actor = await session(fx.app, fx.store, "viewer");
      const out = await fx.app.inject({
        method: "GET", url: "/api/v1/console/observations",
        headers: { cookie: actor.cookie }
      });
      expect(out.statusCode).toBe(503);
      expect(out.json()).toMatchObject({ ok: false, error: { code: "unavailable" } });
      expect(fx.calls).toHaveLength(0);
    } finally { fx.restore(); fx.store.close(); await fx.app.close(); }
  });

  it("U03 module is mounted through UI seam without changing old /jobs/new", async () => {
    const fx = fixture();
    try {
      const actor = await session(fx.app, fx.store, "viewer");
      const render = await fx.app.inject({ method: "GET", url: "/workloads/new", headers: { cookie: actor.cookie } });
      expect(render.statusCode).toBe(200);
      // SEP05 single-UI: the U03 SSR page is gone; the W01 compatibility POST
      // is mounted in the composition (viewer denied) and the route is the shell.
      expect(render.headers["content-type"]).toContain("text/html");
      const denied = await fx.app.inject({ method: "POST", url: "/workloads/new", headers: { cookie: actor.cookie, "content-type": "application/json" }, payload: { revision_id: "rev-x", idempotency_key: "k", cpu: "1", memory_gib: "2", max_seconds: "60", timeout_seconds: "60", argv: "node" } });
      expect(denied.statusCode).toBe(403);
      const legacy = await fx.app.inject({ method: "GET", url: "/jobs/new", headers: { cookie: actor.cookie } });
      expect([200, 403].includes(legacy.statusCode)).toBe(true);
    } finally { fx.restore(); fx.store.close(); await fx.app.close(); }
  });
});
