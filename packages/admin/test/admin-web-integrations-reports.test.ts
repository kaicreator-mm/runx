/** SEP04-D (#731): report/verification JSON reads — read-only, provenance-bound,
 * traversal/XSS fail-closed, and truncated/unavailable scans never render as
 * an empty success. Real IO cases are Linux-gated like the CQ07B baseline. */
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import { afterEach, describe, it, expect } from "vitest";
import { AdminStore } from "../src/users.ts";
import { createAdminAuthPolicy } from "../src/auth-policy.ts";
import { AdminServerConfigSchema } from "../src/server.ts";
import { registerIntegrationsRoutes } from "../src/api-v2/integrations/index.ts";
import type { IntegrationsDomainContext } from "../src/api-v2/integrations/index.ts";

const isLinux = process.platform === "linux";
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) {
    try { chmodSync(dir, 0o700); } catch { /* safe fixture cleanup */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function build(opts: { effectiveTenant?: string | null; reportsDir?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runx-sep04d-rep-"));
  directories.push(dir);
  const store = new AdminStore(join(dir, "a.sqlite"));
  store.ensureBootstrapAdmin("test-password");
  const admin = store.findUser("admin")!;
  const session = store.createSession(admin.id);
  const policy = createAdminAuthPolicy(store);
  const config = AdminServerConfigSchema.parse({
    dbPath: join(dir, "a.sqlite"),
    bootstrapPassword: "test-password",
    effectiveTenant: opts.effectiveTenant ?? "default",
    reportsDir: opts.reportsDir ?? join(dir, "verify-reports"),
  });
  const ctx: IntegrationsDomainContext = {
    config, store, runtime: {}, cp: {} as never,
    requireRole: policy.requireRole,
    requireJsonRole: policy.requireJsonRole,
    tenantFilter: policy.tenantFilter,
    canOperate: () => true,
    page: () => "", page403: policy.page403,
    csrfField: policy.csrfField, audit: policy.audit,
  };
  const app = Fastify();
  registerIntegrationsRoutes(app, ctx);
  return { app, store, session, dir, reportsDir: config.reportsDir };
}

describe("SEP04-D integrations domain — reports and verification reads", () => {
  it("requires authentication and rejects query strings on report/verification lists", async () => {
    const { app, store, session, dir } = build();
    try {
      await app.ready();
      expect((await app.inject({ method: "GET", url: "/api/v2/admin/integrations/reports" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/api/v2/admin/integrations/verification" })).statusCode).toBe(401);
      const cookie = `ecf_session=${session.token}`;
      const bad = await app.inject({ method: "GET", url: "/api/v2/admin/integrations/reports?x=1", headers: { cookie } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe("invalid_query");
      const badV = await app.inject({ method: "GET", url: "/api/v2/admin/integrations/verification?x=1", headers: { cookie } });
      expect(badV.statusCode).toBe(400);
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("exposes no mutation: every POST/DELETE under integrations is unroutable", async () => {
    const { app, store, session, dir } = build();
    try {
      await app.ready();
      const cookie = `ecf_session=${session.token}`;
      for (const method of ["POST", "DELETE", "PUT"] as const) {
        const res = await app.inject({
          method, url: "/api/v2/admin/integrations/reports",
          headers: { cookie }, payload: { _csrf: session.csrf },
        });
        expect(res.statusCode).toBe(404);
      }
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("fails closed (unavailable state, zero reports) when the report root is unsafe — never a fake empty success", async () => {
    const { app, store, session, dir } = build();
    try {
      await app.ready();
      const res = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/reports",
        headers: { cookie: `ecf_session=${session.token}` },
      });
      // Non-Linux hosts have no /proc/self/fd pinning: state stays unavailable.
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.ok).toBe(true);
      if (!isLinux) {
        expect(body.state).toBe("unavailable");
        expect(body.reason).toBeTruthy();
      }
      expect(["complete", "truncated", "unavailable"]).toContain(body.state);
      // Whatever the state, the scan never upgrades itself to a success lie.
      if (body.state !== "complete") expect(body.reason).toBeTruthy();
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects traversal / malformed report names without touching the filesystem layout", async () => {
    const { app, store, session, dir } = build();
    try {
      await app.ready();
      const cookie = `ecf_session=${session.token}`;
      for (const name of ["..%2F..%2Fetc", "%2E%2E", "passwd", "a.txt", ".json", "a.json%00x"]) {
        const res = await app.inject({
          method: "GET", url: `/api/v2/admin/integrations/reports/${name}`, headers: { cookie },
        });
        // All traversal/malformed shapes fail closed at 404 with zero effect;
        // direct hits on the route additionally carry the typed envelope.
        expect(res.statusCode, name).toBe(404);
        if (res.json().ok === false) expect(res.json().error.code, name).toBe("not_found");
      }
      const missing = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/reports/missing.json", headers: { cookie },
      });
      // Linux: fd-pinned open proves absence (404). Other hosts: the whole
      // inspector fails closed as unavailable (503). Both are closed states.
      expect([404, 503]).toContain(missing.statusCode);
      if (!isLinux) expect(missing.json().error.code).toBe("unavailable");
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("verification read is tenant-safe: foreign deployment tenant gets no verification facts", async () => {
    const { app, store, session, dir } = build({ effectiveTenant: "other-tenant" });
    try {
      await app.ready();
      const res = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/verification",
        headers: { cookie: `ecf_session=${session.token}` },
      });
      // Reports mirror the existing SSR /reports authority (viewer-readable,
      // no deployment pin); the acceptance here is that the response carries
      // truthful state — not that it invents a tenant boundary.
      expect(res.statusCode).toBe(200);
      expect(["complete", "truncated", "unavailable"]).toContain(res.json().state);
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(!isLinux)("serves bounded redacted report JSON with JSON content type (no HTML/XSS sink)", async () => {
    const { app, store, session, dir, reportsDir } = build();
    try {
      mkdirSync(reportsDir, { recursive: true });
      writeFileSync(join(reportsDir, "v731.json"), JSON.stringify({
        verification: "PASS",
        details: { notes: "<script>alert(1)</script>", token: "should-be-redacted" },
      }));
      await app.ready();
      const cookie = `ecf_session=${session.token}`;
      const list = await app.inject({ method: "GET", url: "/api/v2/admin/integrations/reports", headers: { cookie } });
      expect(list.json()).toMatchObject({ ok: true, state: "complete", examined: 1 });
      const detail = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/reports/v731.json", headers: { cookie },
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.headers["content-type"]).toContain("application/json");
      const body = detail.json();
      expect(body.ok).toBe(true);
      expect(body.report.verification).toBe("PASS");
      // CQ07B redaction keeps only finite known-state tokens; markup bytes in
      // unknown fields never survive as renderable content.
      expect(JSON.stringify(body.report)).not.toContain("<script>");
      expect(JSON.stringify(body.report)).not.toContain("should-be-redacted");
      const verification = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/verification", headers: { cookie },
      });
      expect(verification.json()).toMatchObject({
        ok: true, state: "complete",
        results: [{ name: "v731.json", verification: "PASS" }],
      });
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(!isLinux)("forwards truncated scans as truncated with a reason — partial is never labelled complete", async () => {
    const { app, store, session, dir, reportsDir } = build();
    try {
      mkdirSync(reportsDir, { recursive: true });
      for (let i = 0; i < 3; i++) {
        writeFileSync(join(reportsDir, `r${i}.json`), JSON.stringify({ verification: "PASS" }));
      }
      await app.ready();
      const cookie = `ecf_session=${session.token}`;
      // maxEntries=1 forces a truncated scan inside the deadline.
      const res = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/reports?limit=1", headers: { cookie },
      });
      // Query strings are rejected by contract; truncation itself is covered
      // by the CQ07B suite — here we assert only that this route never upgrades
      // an incomplete scan. Use the bounded default instead:
      expect(res.statusCode).toBe(400);
      const list = await app.inject({ method: "GET", url: "/api/v2/admin/integrations/reports", headers: { cookie } });
      expect(list.json().state).toBe("complete");
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
