/**
 * SEP04-C (#730) — Admin-Web identity boundary: canonical username lifecycle,
 * security negatives and safe session invalidation.
 *
 * P2 boundary contract: the canonical username `[A-Za-z0-9_.-]{2,48}`
 * (authority: users.ts createUser) — a 2-character user can be
 * enabled/disabled and admin-reset; 1-character and 49-character path names
 * are rejected with 404 and ZERO Store/audit side effects.
 *
 * P2 repair (#730 comment 6610492683, SEP04-C-P2-USERNAME-DOT-SEGMENT):
 * identity action routes carry the name as `~:name`. A bare `:name` segment
 * equal to ".." is removed by WHATWG URL dot-segment normalization before
 * the browser sends the request (percent-encoding dots fails identically),
 * so the client builds "/api/v2/admin/users/~" + encodeURIComponent(name) +
 * "/<action>"; the "~" sentinel makes the segment opaque to normalization.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import { createAdminServer } from "../src/server.ts";

const BOOT_PASSWORD = "valid-test-bootstrap-password";

/** Mirrors packages/admin-web/src/api.ts adminUserActionPath (the client). */
function clientUserActionPath(name: string, action: "status" | "password"): string {
  return "/api/v2/admin/users/~" + encodeURIComponent(name) + "/" + action;
}

/** The path the browser actually puts on the wire after WHATWG URL parsing. */
function wirePath(clientPath: string): string {
  return new URL(clientPath, "http://localhost/").pathname;
}

interface Session {
  cookie: string;
  csrf: string;
}

function start() {
  const dir = mkdtempSync(join(tmpdir(), "runx-identity-"));
  const server = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: BOOT_PASSWORD,
    enableAdminWebJsonRoutes: true,
  });
  return { dir, ...server };
}

async function login(app: FastifyInstance, username: string, password: string): Promise<Session> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v2/admin/login",
    headers: { origin: "http://localhost:80" },
    payload: { username, password },
  });
  expect(res.statusCode, `login ${username}`).toBe(200);
  const cookie = String(res.headers["set-cookie"]).split(";")[0]!;
  const boot = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie } });
  expect(boot.statusCode).toBe(200);
  return { cookie, csrf: boot.json().csrfToken as string };
}

function post(app: FastifyInstance, url: string, session: Session, payload: Record<string, unknown>) {
  return app.inject({ method: "POST", url, headers: { cookie: session.cookie }, payload });
}

describe("SEP04-C Admin-Web identity boundary (#730)", () => {
  it("2-char user full lifecycle; 1-char and 49-char names 404 with zero side effects (P2)", async () => {
    const { app, store, dir } = start();
    try {
      // 2-character canonical username is valid in the authority (users.ts).
      store.createUser("ab", "old-ab-password", "viewer", "default");
      store.createUser("foreign", "old-foreign-password", "viewer", "other");
      const admin = await login(app, "admin", BOOT_PASSWORD);

      // Status enable/disable under session+RBAC+CSRF+audit.
      const statusBody = { _csrf: admin.csrf, revision: "user-status-json-v1", disabled: true, expectedDisabled: false };
      const disabled = await post(app, clientUserActionPath("ab","status"), admin, statusBody);
      expect(disabled.statusCode).toBe(200);
      expect(disabled.json()).toEqual({ ok: true, disabled: true });
      expect(Boolean(store.findUser("ab")?.disabled)).toBe(true);
      const enabled = await post(app, clientUserActionPath("ab","status"), admin,
        { ...statusBody, disabled: false, expectedDisabled: true });
      expect(enabled.statusCode).toBe(200);
      expect(Boolean(store.findUser("ab")?.disabled)).toBe(false);

      // Admin password reset of the 2-char user; sessions revoked; no echo.
      const abSession = await login(app, "ab", "old-ab-password");
      const reset = await post(app, clientUserActionPath("ab","password"), admin,
        { _csrf: admin.csrf, revision: "user-password-json-v1", password: "new-ab-password" });
      expect(reset.statusCode).toBe(200);
      expect(reset.body).not.toContain("new-ab-password");
      expect(store.authenticate("ab", "new-ab-password")).toBeDefined();
      expect(store.authenticate("ab", "old-ab-password")).toBeUndefined();
      // The target's live session is gone (safe session invalidation).
      const stale = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie: abSession.cookie } });
      expect(stale.statusCode).toBe(401);

      // 1-char and 49-char path names: 404, one shared deny, zero side effects.
      const auditBefore = store.listAudit().length;
      const usersBefore = store.listUsers().length;
      // Core P2 boundaries: exact typed 404 from the identity registrar.
      for (const name of ["a", "u".repeat(49)]) {
        const res = await post(app, clientUserActionPath(name,"status"), admin, statusBody);
        expect(res.statusCode, `status ${JSON.stringify(name)}`).toBe(404);
        expect(res.json().error.code).toBe("not_found");
        const pw = await post(app, clientUserActionPath(name,"password"), admin,
          { _csrf: admin.csrf, revision: "user-password-json-v1", password: "whatever-password" });
        expect(pw.statusCode, `password ${JSON.stringify(name)}`).toBe(404);
        expect(pw.json().error.code).toBe("not_found");
      }
      // Other non-canonical shapes (space, slash) also fail closed at 404.
      for (const name of ["ab cd", "ab/cd"]) {
        const res = await post(app, clientUserActionPath(name,"status"), admin, statusBody);
        expect(res.statusCode, `status ${JSON.stringify(name)}`).toBe(404);
        expect((await post(app, clientUserActionPath(name,"password"), admin,
          { _csrf: admin.csrf, revision: "user-password-json-v1", password: "whatever-password" })).statusCode).toBe(404);
      }
      expect(store.listAudit().length, "no audit rows for non-canonical names").toBe(auditBefore);
      expect(store.listUsers().length, "no store writes for non-canonical names").toBe(usersBefore);
      expect(store.findUser("a")).toBeUndefined();
      expect(store.findUser("u".repeat(49))).toBeUndefined();
      // The valid 2-char user was untouched by the denied attempts.
      expect(store.authenticate("ab", "new-ab-password")).toBeDefined();
    } finally {
      await app.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("canonical '..' username reaches the :name handler through the real browser URL path (P2 dot-segment repair)", async () => {
    const { app, store, dir } = start();
    try {
      // Hazard anchor: percent-encoding cannot deliver ".." either — WHATWG
      // URL parsing removes the dot segment before fetch, so the valid
      // canonical username never reached the old :name route.
      expect(new URL("/api/v2/admin/users/%2E%2E/status", "http://localhost/").pathname)
        .toBe("/api/v2/admin/status");

      // The canonical contract admits ".."; the Store authority accepts it.
      store.createUser("..", "old-dot-password", "viewer", "default");
      store.createUser("a.b", "old-adotb-password", "viewer", "default");
      const admin = await login(app, "admin", BOOT_PASSWORD);

      for (const name of ["..", "a.b"]) {
        const clientPath = clientUserActionPath(name, "status");
        // The "~" sentinel survives WHATWG URL parsing byte-for-byte...
        expect(wirePath(clientPath)).toBe(clientPath);
        // ...so the exact canonical name lands in the :name handler.
        const statusBody = { _csrf: admin.csrf, revision: "user-status-json-v1", disabled: true, expectedDisabled: false };
        const res = await post(app, wirePath(clientPath), admin, statusBody);
        expect(res.statusCode, `status ${name}`).toBe(200);
        expect(res.json()).toEqual({ ok: true, disabled: true });
        expect(Boolean(store.findUser(name)?.disabled)).toBe(true);
        // Re-enable (authenticate refuses disabled users; the reset below
        // verifies the new password through the Store authority).
        const reEnable = await post(app, wirePath(clientPath), admin,
          { ...statusBody, disabled: false, expectedDisabled: true });
        expect(reEnable.statusCode, `re-enable ${name}`).toBe(200);
        const pw = await post(app, wirePath(clientUserActionPath(name, "password")), admin,
          { _csrf: admin.csrf, revision: "user-password-json-v1", password: `new-${name}-password` });
        expect(pw.statusCode, `password ${name}`).toBe(200);
        expect(pw.body).not.toContain(`new-${name}-password`);
        expect(store.authenticate(name, `new-${name}-password`)).toBeDefined();
      }

      // A canonical-but-unknown name still denies 404 with zero side effects.
      const auditBefore = store.listAudit().length;
      const missing = await post(app, wirePath(clientUserActionPath("..x", "status")), admin,
        { _csrf: admin.csrf, revision: "user-status-json-v1", disabled: true, expectedDisabled: false });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBe("not_found");
      expect(store.listAudit().length).toBe(auditBefore);
      // The legitimate ".." user's writes above are audited with the exact name.
      expect(store.listAudit().some((e) => e.target === "..")).toBe(true);
    } finally {
      await app.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("security negatives: CSRF, foreign tenant, self-op, stale/unchanged, RBAC, session-only writes", async () => {
    const { app, store, dir } = start();
    try {
      store.createUser("target", "old-target-password", "viewer", "default");
      store.createUser("foreign", "old-foreign-password", "viewer", "other");
      const admin = await login(app, "admin", BOOT_PASSWORD);
      const url = clientUserActionPath("target","status");
      const body = { _csrf: admin.csrf, revision: "user-status-json-v1", disabled: true, expectedDisabled: false };

      // CSRF: session POST without the per-session token is refused.
      const badCsrf = await post(app, url, admin, { ...body, _csrf: "bad" });
      expect(badCsrf.statusCode).toBe(403);
      expect(badCsrf.json().error.code).toBe("csrf_forbidden");
      expect(Boolean(store.findUser("target")?.disabled)).toBe(false);

      // Foreign tenant: one shared deny (404 not_found), no existence oracle.
      const foreign = await post(app, clientUserActionPath("foreign","status"), admin, body);
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json().error.code).toBe("not_found");
      const foreignPw = await post(app, clientUserActionPath("foreign","password"), admin,
        { _csrf: admin.csrf, revision: "user-password-json-v1", password: "new-foreign-password" });
      expect(foreignPw.statusCode).toBe(404);
      expect(store.authenticate("foreign", "old-foreign-password")).toBeDefined();

      // Self-operation on status is forbidden.
      const self = await post(app, clientUserActionPath("admin","status"), admin,
        { ...body, disabled: true, expectedDisabled: false });
      expect(self.statusCode).toBe(403);
      expect(self.json().error.code).toBe("self_status_forbidden");
      // Self password reset must go through /account/password (current password).
      const selfPw = await post(app, clientUserActionPath("admin","password"), admin,
        { _csrf: admin.csrf, revision: "user-password-json-v1", password: "new-admin-password" });
      expect(selfPw.statusCode).toBe(403);
      expect(selfPw.json().error.code).toBe("use_account_password");

      // Stale-state 409 (expectedDisabled mismatch) and unchanged-state 409.
      const stale = await post(app, url, admin, { ...body, expectedDisabled: true });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.code).toBe("stale_user_state");
      expect((await post(app, url, admin, body)).statusCode).toBe(200);
      const unchanged = await post(app, url, admin, { ...body, expectedDisabled: true });
      expect(unchanged.statusCode).toBe(409);
      expect(unchanged.json().error.code).toBe("unchanged_user_state");
      const reEnable = await post(app, url, admin, { ...body, disabled: false, expectedDisabled: true });
      expect(reEnable.statusCode).toBe(200);

      // Strict body contracts: unknown keys / wrong revisions fail closed 400.
      const extraKey = await post(app, url, admin, { ...body, tenant: "other" });
      expect(extraKey.statusCode).toBe(400);
      const badRevision = await post(app, url, admin, { ...body, revision: "user-status-json-v0" });
      expect(badRevision.statusCode).toBe(400);
      const shortPw = await post(app, clientUserActionPath("target","password"), admin,
        { _csrf: admin.csrf, revision: "user-password-json-v1", password: "short" });
      expect(shortPw.statusCode).toBe(400);

      // RBAC: viewer/operator cannot list users or mutate status.
      store.createUser("viewer1", "old-viewer-password", "viewer", "default");
      const viewer = await login(app, "viewer1", "old-viewer-password");
      expect((await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { cookie: viewer.cookie } })).statusCode).toBe(403);
      expect((await post(app, url, viewer, body)).statusCode).toBe(403);
      store.createUser("operator1", "old-operator-password", "operator", "default");
      const operator = await login(app, "operator1", "old-operator-password");
      expect((await post(app, url, operator, body)).statusCode).toBe(403);

      // Admin list is tenant-pinned and never leaks password hashes.
      const list = await app.inject({ method: "GET", url: "/api/v2/admin/users", headers: { cookie: admin.cookie } });
      expect(list.statusCode).toBe(200);
      const listed = list.json();
      expect(listed.tenant).toBe("default");
      expect(listed.users.map((u: { username: string }) => u.username)).not.toContain("foreign");
      expect(listed.users.map((u: { username: string }) => u.username))
        .toEqual(expect.arrayContaining(["admin", "target"]));
      expect(JSON.stringify(listed)).not.toContain("pass_hash");

      // Bearer tokens authenticate but identity WRITES are session-only.
      const { token } = store.createApiToken("ci-bot", "admin", "default");
      const bearer = { authorization: `Bearer ${token}` };
      expect((await app.inject({ method: "GET", url: "/api/v2/admin/identity/forms", headers: bearer })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url, headers: bearer, payload: { ...body, _csrf: "" } })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: "/api/v2/admin/account/password", headers: bearer,
        payload: { _csrf: "", revision: "account-password-json-v1", oldPassword: "x", newPassword: "yyyyyyyy" } })).statusCode).toBe(403);

      // Forms: admin sees the reset form; viewer only the account form.
      const adminForms = await app.inject({ method: "GET", url: "/api/v2/admin/identity/forms", headers: { cookie: admin.cookie } });
      expect(adminForms.statusCode).toBe(200);
      expect(adminForms.json().account.revision).toBe("account-password-json-v1");
      expect(adminForms.json().reset?.revision).toBe("user-password-json-v1");
      const viewerForms = await app.inject({ method: "GET", url: "/api/v2/admin/identity/forms", headers: { cookie: viewer.cookie } });
      expect(viewerForms.statusCode).toBe(200);
      expect(viewerForms.json().reset).toBeUndefined();

      // Audit trail: every success above is recorded with actor and target.
      const actions = store.listAudit().map((e) => `${e.actor}:${e.action}:${e.target}`);
      expect(actions).toContain(`admin:user.disable:target`);
      expect(actions).toContain(`admin:user.enable:target`);
    } finally {
      await app.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("account password change verifies the old password and revokes the own session", async () => {
    const { app, store, dir } = start();
    try {
      const admin = await login(app, "admin", BOOT_PASSWORD);
      const url = "/api/v2/admin/account/password";
      const body = { _csrf: admin.csrf, revision: "account-password-json-v1", oldPassword: "wrong-password", newPassword: "new-account-password" };
      const wrong = await post(app, url, admin, body);
      expect(wrong.statusCode).toBe(403);
      expect(wrong.json().error.code).toBe("invalid_current_password");
      const changed = await post(app, url, admin, { ...body, oldPassword: BOOT_PASSWORD });
      expect(changed.statusCode).toBe(200);
      expect(changed.body).not.toContain("new-account-password");
      // Own session revoked: the old cookie no longer bootstraps.
      const stale = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie: admin.cookie } });
      expect(stale.statusCode).toBe(401);
      expect(store.authenticate("admin", "new-account-password")).toBeDefined();
      expect(store.listAudit().some((e) => e.actor === "admin" && e.action === "account.password" && e.target === "admin")).toBe(true);
    } finally {
      await app.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("SEP04-C user-create parity follow-up (#784)", () => {
  it("creates only inside the caller tenant, returns no secret, and rejects invalid/duplicate/unauthorized writes", async () => {
    const { app, store, dir } = start();
    try {
      const admin = await login(app, "admin", BOOT_PASSWORD);
      const adminForms = await app.inject({
        method: "GET", url: "/api/v2/admin/identity/forms", headers: { cookie: admin.cookie },
      });
      expect(adminForms.statusCode).toBe(200);
      expect(adminForms.json().create?.revision).toBe("user-create-json-v1");
      expect(adminForms.json().create.fields.map((field: { name: string; kind: string }) => [field.name, field.kind]))
        .toEqual([["username", "text"], ["password", "password"], ["role", "select"]]);
      expect(adminForms.json().create.fields.some((field: { name: string }) => field.name === "tenant")).toBe(false);

      const created = await post(app, "/api/v2/admin/users", admin, {
        _csrf: admin.csrf, revision: "user-create-json-v1",
        username: "new-user", password: "new-user-password", role: "operator",
      });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({
        ok: true,
        user: { username: "new-user", role: "operator", tenant: "default", disabled: false },
      });
      expect(created.body).not.toContain("new-user-password");
      expect(created.body).not.toContain("pass_hash");
      expect(store.authenticate("new-user", "new-user-password")).toBeDefined();
      expect(store.findUser("new-user")?.tenant).toBe("default");
      expect(store.listAudit().filter((entry) => entry.action === "user.create" && entry.target === "new-user")).toHaveLength(1);

      const auditBeforeDenied = store.listAudit().length;
      const usersBeforeDenied = store.listUsers().length;
      const duplicate = await post(app, "/api/v2/admin/users", admin, {
        _csrf: admin.csrf, revision: "user-create-json-v1",
        username: "new-user", password: "new-user-password", role: "viewer",
      });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.code).toBe("user_exists");

      const badCsrf = await post(app, "/api/v2/admin/users", admin, {
        _csrf: "bad", revision: "user-create-json-v1",
        username: "another-user", password: "another-password", role: "viewer",
      });
      expect(badCsrf.statusCode).toBe(403);
      const extraTenant = await post(app, "/api/v2/admin/users", admin, {
        _csrf: admin.csrf, revision: "user-create-json-v1",
        username: "another-user", password: "another-password", role: "viewer", tenant: "other",
      });
      expect(extraTenant.statusCode).toBe(400);
      const invalidUsername = await post(app, "/api/v2/admin/users", admin, {
        _csrf: admin.csrf, revision: "user-create-json-v1",
        username: "x", password: "another-password", role: "viewer",
      });
      expect(invalidUsername.statusCode).toBe(400);
      const invalidPassword = await post(app, "/api/v2/admin/users", admin, {
        _csrf: admin.csrf, revision: "user-create-json-v1",
        username: "another-user", password: "short", role: "viewer",
      });
      expect(invalidPassword.statusCode).toBe(400);
      const invalidRole = await post(app, "/api/v2/admin/users", admin, {
        _csrf: admin.csrf, revision: "user-create-json-v1",
        username: "another-user", password: "another-password", role: "root",
      });
      expect(invalidRole.statusCode).toBe(400);
      expect(store.listUsers()).toHaveLength(usersBeforeDenied);
      expect(store.listAudit()).toHaveLength(auditBeforeDenied);

      store.createUser("tenant-admin", "tenant-admin-password", "admin", "tenant-x");
      const tenantAdmin = await login(app, "tenant-admin", "tenant-admin-password");
      const tenantCreated = await post(app, "/api/v2/admin/users", tenantAdmin, {
        _csrf: tenantAdmin.csrf, revision: "user-create-json-v1",
        username: "tenant-user", password: "tenant-user-password", role: "viewer",
      });
      expect(tenantCreated.statusCode).toBe(201);
      expect(tenantCreated.json().user.tenant).toBe("tenant-x");
      expect(store.findUser("tenant-user")?.tenant).toBe("tenant-x");

      store.createUser("operator1", "operator-password", "operator", "default");
      const operator = await login(app, "operator1", "operator-password");
      const deniedRole = await post(app, "/api/v2/admin/users", operator, {
        _csrf: operator.csrf, revision: "user-create-json-v1",
        username: "operator-created", password: "operator-created-password", role: "viewer",
      });
      expect(deniedRole.statusCode).toBe(403);
      expect(store.findUser("operator-created")).toBeUndefined();

      const viewerForms = await app.inject({
        method: "GET", url: "/api/v2/admin/identity/forms", headers: { cookie: operator.cookie },
      });
      expect(viewerForms.statusCode).toBe(200);
      expect(viewerForms.json().create).toBeUndefined();
    } finally {
      await app.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
