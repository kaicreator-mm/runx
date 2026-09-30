import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { AdminStore, hashPassword, verifyPassword, hashToken } from "../src/users.ts";
import type { CiScalerHandle, LocalNodeManager, LocalNodeStatus, NodeImageAdminHandle, SshKeyHandle, WoodpeckerSettings } from "../src/server.ts";
import { createAdminServer, friendlyError } from "../src/server.ts";
import { CpClient } from "../src/cp-client.ts";
import type { FastifyInstance } from "fastify";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ecf-admin-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** S001: fresh admin DBs need an explicit bootstrap secret in every server test. */
const TEST_BOOTSTRAP_PASSWORD = "test-bootstrap-secret-7f3a";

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

  it("bootstrap admin created exactly once, without plaintext in the result", () => {
    const store = new AdminStore(join(dir, "d.sqlite"));
    const first = store.ensureBootstrapAdmin(TEST_BOOTSTRAP_PASSWORD);
    expect(first.created).toBe(true);
    expect(first.username).toBe("admin");
    expect("password" in first).toBe(false); // S001: no plaintext in the result object
    const second = store.ensureBootstrapAdmin(TEST_BOOTSTRAP_PASSWORD);
    expect(second.created).toBe(false);
    expect(store.authenticate("admin", TEST_BOOTSTRAP_PASSWORD)).toBeDefined();
    store.close();
  });

  it("audit log: addAudit writes, listAudit returns newest first", () => {
    const store = new AdminStore(join(dir, "e.sqlite"));
    store.addAudit("root", "node.start", "local-1", "启动本机节点");
    store.addAudit("root", "node.stop", "local-1");
    const rows = store.listAudit();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ actor: "root", action: "node.stop", target: "local-1", detail: "" });
    expect(rows[1]).toMatchObject({ action: "node.start", detail: "启动本机节点" });
    expect(rows[0]?.at).toBeTruthy();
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
  const server = createAdminServer({ bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "srv.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "reports") });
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

// ---------------------------------------------------------------------------
// S001: fail-closed admin bootstrap (Issue #33)
// ---------------------------------------------------------------------------

describe("S001 fail-closed bootstrap", () => {
  it("S-T01/S-T08: fresh DB + no secret fails server construction closed, for loopback and non-loopback hosts alike, creating zero users", () => {
    const db = join(dir, "fc.sqlite");
    for (const host of ["127.0.0.1", "0.0.0.0"]) {
      expect(() =>
        createAdminServer({ dbPath: db, controlPlaneUrl: "http://cp-stub", host, bootstrapPassword: undefined }),
      ).toThrowError(/ECF_ADMIN_BOOTSTRAP_PASSWORD/);
    }
    const store = new AdminStore(db);
    expect(store.hasUsers()).toBe(false);
    expect(store.listUsers()).toHaveLength(0);
    store.close();
  });

  it("S-T02: fresh DB + explicit secret creates exactly one admin that authenticates with it", async () => {
    const db = join(dir, "ok.sqlite");
    const { app, store } = createAdminServer({
      dbPath: db,
      controlPlaneUrl: "http://cp-stub",
      bootstrapPassword: TEST_BOOTSTRAP_PASSWORD,
    });
    expect(store.listUsers().map((u) => u.username)).toEqual(["admin"]);
    expect(store.authenticate("admin", TEST_BOOTSTRAP_PASSWORD)).toBeDefined();
    expect(store.authenticate("admin", "wrong")).toBeUndefined();
    store.close();
    await app.close();
  });

  it("S-T03: restart of an initialized DB without a secret starts and does not rerun bootstrap", async () => {
    const db = join(dir, "restart.sqlite");
    const first = createAdminServer({ dbPath: db, controlPlaneUrl: "http://cp-stub", bootstrapPassword: TEST_BOOTSTRAP_PASSWORD });
    first.store.close();
    await first.app.close();

    const second = createAdminServer({ dbPath: db, controlPlaneUrl: "http://cp-stub" }); // no secret needed now
    expect(second.store.listUsers()).toHaveLength(1);
    second.store.close();
    await second.app.close();
  });

  it("S-T04: empty or whitespace secrets are not accepted as bootstrap authority", () => {
    const store = new AdminStore(join(dir, "empty.sqlite"));
    for (const bad of ["", "   "] as const) {
      expect(() => store.ensureBootstrapAdmin(bad)).toThrowError(/ECF_ADMIN_BOOTSTRAP_PASSWORD/);
    }
    expect(store.hasUsers()).toBe(false);
    store.close();
  });

  it("S-T05: /login HTML never contains the bootstrap secret (before or after successful login)", async () => {
    const db = join(dir, "login.sqlite");
    const { app, store } = createAdminServer({ dbPath: db, controlPlaneUrl: "http://cp-stub", bootstrapPassword: TEST_BOOTSTRAP_PASSWORD });
    await app.ready();
    const before = await app.inject({ method: "GET", url: "/login" });
    expect(before.statusCode).toBe(200);
    expect(before.body).not.toContain(TEST_BOOTSTRAP_PASSWORD);
    expect(before.body).toContain("ECF_ADMIN_BOOTSTRAP_PASSWORD"); // non-secret first-boot hint only

    const resp = await app.inject({ method: "POST", url: "/login", payload: { username: "admin", password: TEST_BOOTSTRAP_PASSWORD } });
    expect(resp.statusCode).toBe(302);
    const after = await app.inject({ method: "GET", url: "/login" });
    expect(after.body).not.toContain(TEST_BOOTSTRAP_PASSWORD);
    store.close();
    await app.close();
  });

  it("S-T07: settings/audit/session/token tables and the users row hold no bootstrap plaintext (scrypt hash only)", () => {
    const store = new AdminStore(join(dir, "store.sqlite"));
    store.ensureBootstrapAdmin(TEST_BOOTSTRAP_PASSWORD);
    const row = store.db.prepare("SELECT pass_hash FROM users WHERE username = 'admin'").get() as { pass_hash: string };
    expect(row.pass_hash.startsWith("scrypt:")).toBe(true);
    for (const table of ["users", "settings", "audit_log", "sessions", "api_tokens"]) {
      const rows = JSON.stringify(store.db.prepare(`SELECT * FROM ${table}`).all());
      expect(rows).not.toContain(TEST_BOOTSTRAP_PASSWORD);
    }
    store.close();
  });

  it("error message is actionable without echoing a supplied-but-invalid secret", () => {
    const store = new AdminStore(join(dir, "msg.sqlite"));
    let message = "";
    try {
      store.ensureBootstrapAdmin("  ");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("ECF_ADMIN_BOOTSTRAP_PASSWORD");
    expect(message).not.toContain("admin/admin");
    store.close();
  });

  it("BOOTSTRAP_CONCURRENCY: two real OS processes on independent connections truly race ensureBootstrapAdmin and elect exactly one admin", async () => {
    const secret = "concurrent-bootstrap-probe-5d1f";
    const racePath = join(dir, "shared-admin.sqlite");
    // P2-2 (#69 R1): `ensureBootstrapAdmin` is fully synchronous, so two calls
    // scheduled on ONE JS event loop (Promise.all of sync callbacks, or two
    // AdminStore handles in this process) interleave nowhere — the first wins
    // before the second ever reads. To exercise the actual read/insert race
    // window we spawn TWO real child processes, each with its OWN connection
    // to the same fresh DB file, hold both at a barrier (both connected, both
    // past AdminStore construction, neither has read yet), then release them
    // simultaneously so the hasUsers()-read → createUser()-insert windows
    // genuinely overlap in time.
    const usersModuleUrl = pathToFileURL(fileURLToPath(new URL("../src/users.ts", import.meta.url))).href;
    const childScript = `
      const { AdminStore } = await import(process.env.S001_MOD_URL);
      // connection setup contention only: SCHEMA exec is idempotent
      // (CREATE TABLE IF NOT EXISTS), so retry until both connections exist.
      // The read/insert race under test starts strictly AFTER "READY".
      let store;
      for (let i = 0; i < 100 && !store; i++) {
        try { store = new AdminStore(process.env.S001_DB); }
        catch { await new Promise((r) => setTimeout(r, 50)); }
      }
      if (!store) throw new Error("could not open AdminStore");
      // per-connection busy timeout (test harness only): without it BOTH racers
      // can receive SQLITE_BUSY "database is locked" and neither bootstraps —
      // fail-closed, but it hides which losing path fires. With the wait, the
      // loser's INSERT lands after the winner's commit and deterministically
      // exercises the UNIQUE(username) backstop (or re-reads and skips).
      store.db.exec("PRAGMA busy_timeout = 5000");
      process.stdout.write("READY\\n");
      // barrier: block until the parent says GO — no read of the users table
      // happens before this point
      for await (const chunk of process.stdin) {
        if (String(chunk).includes("GO")) break;
      }
      try {
        const r = store.ensureBootstrapAdmin(process.env.S001_SECRET);
        process.stdout.write("RESULT " + JSON.stringify({ ok: true, created: r.created }) + "\\n");
      } catch (e) {
        process.stdout.write("RESULT " + JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }) + "\\n");
      }
      store.close();
    `;
    const spawnRacer = () => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
        env: { ...process.env, S001_MOD_URL: usersModuleUrl, S001_DB: racePath, S001_SECRET: secret },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const lines: string[] = [];
      const done = new Promise<{ ready: boolean; result?: { ok: boolean; created?: boolean; error?: string } }>((resolve) => {
        let buf = "";
        child.stdout.on("data", (c: Buffer) => {
          buf += c.toString();
          for (const line of buf.split("\n")) {
            if (line === "READY") lines.push("READY");
            if (line.startsWith("RESULT ")) {
              lines.push(line);
              resolve({ ready: lines.includes("READY"), result: JSON.parse(line.slice(7)) });
            }
          }
        });
        child.stderr.on("data", (c: Buffer) => lines.push("stderr: " + c.toString()));
        child.on("close", () => resolve({ ready: lines.includes("READY") }));
      });
      const ready = new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("racer never became READY: " + lines.join(" | "))), 30_000);
        child.stdout.on("data", (c: Buffer) => {
          if (c.toString().includes("READY")) { clearTimeout(t); resolve(); }
        });
        child.on("error", reject);
      });
      return { child, ready, done, lines };
    };

    const r1 = spawnRacer();
    const r2 = spawnRacer();
    try {
      await Promise.all([r1.ready, r2.ready]); // barrier: both connected, neither has read
      r1.child.stdin.write("GO\n");
      r2.child.stdin.write("GO\n");
      const [out1, out2] = await Promise.all([r1.done, r2.done]);
      const results = [out1.result, out2.result];

      // exactly one racer created the privileged identity
      const winners = results.filter((r) => r?.ok && r.created === true);
      expect(winners).toHaveLength(1);
      // the loser failed CLOSED: either it re-read and skipped (created:false),
      // or its losing insertion was rejected by the UNIQUE(username) backstop /
      // SQLite busy ("database is locked", SQLITE_BUSY) — never a fallback
      // identity, never a second admin.
      const loser = results.find((r) => r !== winners[0]);
      expect(loser).toBeDefined();
      if (loser!.ok) {
        expect(loser!.created).toBe(false);
      } else {
        expect(loser!.error ?? "").toMatch(/UNIQUE|BUSY|locked/i);
      }
      // no plaintext leak through either racer's IPC surface
      expect(JSON.stringify(results)).not.toContain(secret);

      // post-race invariants on a third connection
      const verifier = new AdminStore(racePath);
      try {
        const users = verifier.listUsers();
        expect(users).toHaveLength(1);
        expect(users[0]?.username).toBe("admin");
        expect(users[0]?.role).toBe("admin");
        expect(verifier.authenticate("admin", secret)?.role).toBe("admin");
        expect(verifier.authenticate("admin", "not-the-secret")).toBeUndefined();
        // bootstrap re-check does not re-create or fall back
        expect(verifier.ensureBootstrapAdmin(secret).created).toBe(false);
      } finally {
        verifier.close();
      }
    } finally {
      // kill and WAIT for exit so no child still holds the DB file when the
      // shared tmp dir is removed (Windows EPERM otherwise)
      for (const r of [r1, r2]) {
        r.child.kill();
        await new Promise<void>((resolve) => (r.child.exitCode !== null ? resolve() : r.child.once("close", () => resolve())));
      }
    }

    // SQLite-level race window: when two processes both pass the "no users"
    // check before either inserts, the UNIQUE(username) constraint fails the
    // losing insertion closed instead of assigning a fallback identity.
    const windowPath = join(dir, "shared-admin-race.sqlite");
    const s1 = new AdminStore(windowPath);
    const s2 = new AdminStore(windowPath);
    try {
      expect(s1.hasUsers()).toBe(false);
      expect(s2.hasUsers()).toBe(false); // both observed the same fresh DB
      s1.createUser("admin", secret, "admin", "default"); // winner commits
      expect(() => s2.createUser("admin", secret, "admin", "default")).toThrowError(/UNIQUE/i); // loser fails closed
      expect(s2.hasUsers()).toBe(true); // the failed insert left no partial state
      expect(s2.listUsers()).toHaveLength(1); // exactly the winner's row
      const second = s2.ensureBootstrapAdmin(secret); // re-checked bootstrap skips
      expect(second.created).toBe(false);
      expect(s2.authenticate("admin", secret)?.role).toBe("admin");
    } finally {
      s1.close();
      s2.close();
    }
  }, 60_000);
});

describe("admin server auth + RBAC", () => {
  it("redirects unauthenticated users to /login and serves pages after login", async () => {
    const { app, store } = makeServer();
    // The dashboard fans out to the control plane; without a fetch stub the
    // test hits real DNS for http://cp-stub, which on some resolvers takes
    // seconds per lookup and blows the 5s test timeout.
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({
      "/v1/jobs": { jobs: [] },
      "/v1/leases": { leases: [] },
      "/v1/pool/nodes": { nodes: [] },
    }) as unknown as typeof fetch;
    try {
      await app.ready();
      const anon = await app.inject({ method: "GET", url: "/" });
      expect(anon.statusCode).toBe(302);
      expect(anon.headers.location).toContain("/login");

      // HTML pages must be served as text/html — Fastify defaults string
      // payloads to text/plain, which makes browsers show raw source.
      const loginPage = await app.inject({ method: "GET", url: "/login" });
      expect(loginPage.statusCode).toBe(200);
      expect(loginPage.headers["content-type"]).toContain("text/html");

      const { cookie } = await login(app, store, "root", "pw-12345678", "admin");
      const dash = await app.inject({ method: "GET", url: "/", headers: { cookie } });
      expect(dash.statusCode).toBe(200);
      expect(dash.body).toContain("概览");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("enforces role gates (viewer cannot submit, operator cannot manage users)", async () => {
    const { app, store } = makeServer();
    await app.ready();
    const v = await login(app, store, "v1", "pw-12345678", "viewer");
    const newJob = await app.inject({ method: "GET", url: "/jobs/new", headers: { cookie: v.cookie } });
    expect(newJob.statusCode).toBe(403);
    expect(newJob.headers["content-type"]).toContain("text/html");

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
    const { app, store, config } = createAdminServer({ bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "pg.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "reports") });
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
    const { app, store } = createAdminServer({ bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "jd.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "reports") });
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({
      "/v1/jobs/job-done/logs": { logs: [] },
      "/v1/jobs/job-done": { job: { job_id: "job-done", state: "Completed", created_at: "2026-09-20T09:59:00Z", spec: { job: { tenant: "default" }, compute: { cpu: 1, memory_gib: 1 } } } },
      "/v1/jobs/job-f/logs": { logs: [{ seq: 1, stream: "stderr", text: "boom", at: "2026-09-20T10:00:01Z" }] },
      "/v1/jobs/job-f": { job: { job_id: "job-f", state: "Failed", created_at: "2026-09-20T09:59:00Z", spec: { job: { tenant: "default" }, compute: { cpu: 2, memory_gib: 4 } } } },
      "/v1/jobs/job-1/logs": { logs: [{ seq: 1, stream: "stdout", text: "hello world", at: "2026-09-20T10:00:01Z" }] },
      "/v1/jobs/job-1/evidence": { decision: { selected: { kind: "fixed_pool" }, fallback_chain: ["fixed_pool_capacity"], estimated_cost: { total: 0.42, currency: "CNY" } } },
      "/v1/jobs/job-1/artifacts": { artifacts: [] },
      "/v1/jobs/job-1": { job: { job_id: "job-1", state: "Running", lease_id: "lease-xyz-789", created_at: "2026-09-20T09:59:00Z", spec: { job: { tenant: "default" }, compute: { cpu: 2, memory_gib: 4 }, runtime: { digest: "sha256:" + "c".repeat(64) } } } },
    }) as unknown as typeof fetch;
    try {
      await app.ready();
      const { cookie } = await login(app, store, "root", "pw-12345678", "admin");
      const resp = await app.inject({ method: "GET", url: "/jobs/job-1", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.body).toContain("hello world");
      expect(resp.body).toContain("Placement Evidence");
      expect(resp.body).toContain("fixed_pool");
      // 状态时间线：Running 态当前阶段高亮
      expect(resp.body).toContain('class="steps"');
      expect(resp.body).toContain("step current");
      // lease_id 变成指向 /leases 的链接且可复制
      expect(resp.body).toContain('<a href="/leases"');
      expect(resp.body).toContain("lease-xyz-789");
      expect(resp.body).toContain("data-copy");
      // 日志跟随：data-follow 标记 + 说明行
      expect(resp.body).toContain('data-follow="1"');
      expect(resp.body).toContain("日志 3 秒自动跟随");
      // 估算成本卡（evidence.decision.estimated_cost）
      expect(resp.body).toContain("估算成本");
      expect(resp.body).toContain("0.42 CNY");
      expect(resp.body).toContain("固定池");

      // Completed 态：末阶段高亮
      const done = await app.inject({ method: "GET", url: "/jobs/job-done", headers: { cookie } });
      expect(done.statusCode).toBe(200);
      expect(done.body).toContain("step current");
      expect(done.body).toContain("完成");

      // Failed 态：时间线出现红色失败标注，且没有绿色当前阶段
      const fail = await app.inject({ method: "GET", url: "/jobs/job-f", headers: { cookie } });
      expect(fail.statusCode).toBe(200);
      expect(fail.body).toContain('class="step fail"');
      expect(fail.body).not.toContain("step current");
      expect(fail.body).not.toContain("step done");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
    await app.close();
    }
  });
});

describe("admin dev runtime (injected via `ecf admin --dev`)", () => {
  function fakeManager(): { manager: LocalNodeManager; nodes: Map<string, LocalNodeStatus> } {
    const nodes = new Map<string, LocalNodeStatus>();
    return {
      nodes,
      manager: {
        list: () => [...nodes.values()],
        start: async (input) => {
          const s: LocalNodeStatus = {
            node_id: input.node_id,
            cpu: input.cpu,
            memory_gib: input.memory_gib,
            arch: input.arch ?? "x86_64",
            running: true,
            started_at: new Date().toISOString(),
          };
          nodes.set(input.node_id, s);
          return { ...s };
        },
        stop: async (id) => {
          nodes.delete(id);
        },
      },
    };
  }

  it("nodes page lists, starts and stops local agents", async () => {
    const { manager, nodes } = fakeManager();
    // The merged nodes page reads pool state from the control plane — stub fetch
    // so the test never waits on real DNS for http://cp-stub.
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({ "/v1/pool/nodes": { nodes: [] } }) as unknown as typeof fetch;
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "nd.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      { embedded: true, localNodes: manager },
    );
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "nd1", "pw-12345678", "admin");
      const empty = await app.inject({ method: "GET", url: "/nodes", headers: { cookie } });
      expect(empty.statusCode).toBe(200);
      expect(empty.body).toContain("启动本机节点");

      const start = await app.inject({
        method: "POST",
        url: "/nodes/start",
        headers: { cookie },
        payload: { _csrf: csrf, node_id: "local-1", cpu: 4, memory_gib: 8 },
      });
      expect(start.statusCode).toBe(302);
      expect(start.headers.location).toContain("/nodes?ok=");
      expect(nodes.get("local-1")?.running).toBe(true);

      const listed = await app.inject({ method: "GET", url: "/nodes", headers: { cookie } });
      expect(listed.body).toContain("local-1");

      const stop = await app.inject({
        method: "POST",
        url: "/nodes/local-1/stop",
        headers: { cookie },
        payload: { _csrf: csrf },
      });
      expect(stop.statusCode).toBe(302);
      expect(nodes.has("local-1")).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("audit page records state-changing actions and is admin-only", async () => {
    const { manager } = fakeManager();
    // /nodes/start 与 /audit 都不经过控制面，无需 fetch stub。
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "au.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      { localNodes: manager },
    );
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "au1", "pw-12345678", "admin");
      const start = await app.inject({
        method: "POST",
        url: "/nodes/start",
        headers: { cookie },
        payload: { _csrf: csrf, node_id: "local-9", cpu: 2, memory_gib: 4 },
      });
      expect(start.statusCode).toBe(302);

      const entries = store.listAudit();
      expect(entries[0]).toMatchObject({ actor: "au1", action: "node.start", target: "local-9" });

      const page = await app.inject({ method: "GET", url: "/audit", headers: { cookie } });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("审计日志");
      expect(page.body).toContain("node.start"); // action（pill）
      expect(page.body).toContain("local-9"); // target
      expect(page.body).toContain("本机节点已启动"); // detail

      // viewer / operator 访问被拒（requireRole：403 页面）
      const v = await login(app, store, "auv", "pw-12345678", "viewer");
      const deniedViewer = await app.inject({ method: "GET", url: "/audit", headers: { cookie: v.cookie } });
      expect(deniedViewer.statusCode).toBe(403);
      const o = await login(app, store, "auo", "pw-12345678", "operator");
      const deniedOperator = await app.inject({ method: "GET", url: "/audit", headers: { cookie: o.cookie } });
      expect(deniedOperator.statusCode).toBe(403);
    } finally {
      store.close();
      await app.close();
    }
  });

  it("nav shows the audit entry and no longer duplicates 本机节点", async () => {
    const { manager } = fakeManager();
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({ "/v1/pool/nodes": { nodes: [] } }) as unknown as typeof fetch;
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "nav.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      { localNodes: manager },
    );
    try {
      await app.ready();
      const { cookie } = await login(app, store, "nav1", "pw-12345678", "admin");
      const page = await app.inject({ method: "GET", url: "/nodes", headers: { cookie } });
      expect(page.statusCode).toBe(200);
      expect((page.body.match(/>本机节点</g) ?? []).length).toBe(0);
      expect(page.body).toContain(">审计</a>");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("submit form builds a full JobSpec from fields (command quoting respected)", async () => {
    const submitted: unknown[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/v1/jobs") && init?.method === "POST") {
        submitted.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ job: { job_id: "job-form-1" }, created: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "fs.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      {},
    );
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "fs1", "pw-12345678", "admin");
      const form = await app.inject({ method: "GET", url: "/jobs/new", headers: { cookie } });
      expect(form.statusCode).toBe(200);
      expect(form.body).toContain("JSON 高级模式");

      // 报价页「用此规格」跳进来的预填：q.cpu/q.mem 回填资源输入框
      const prefilled = await app.inject({ method: "GET", url: "/jobs/new?cpu=4&mem=8", headers: { cookie } });
      expect(prefilled.statusCode).toBe(200);
      expect(prefilled.body).toContain('name="cpu" type="number" min="1" value="4"');
      expect(prefilled.body).toContain('name="memory_gib" type="number" min="0.5" step="0.5" value="8"');
      // regions 查询参数预填不回归
      const withRegions = await app.inject({ method: "GET", url: "/jobs/new?cpu=4&mem=8&regions=cn-hongkong", headers: { cookie } });
      expect(withRegions.body).toContain('value="cn-hongkong"');

      const resp = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: { cookie },
        payload: {
          _csrf: csrf,
          mode: "form",
          idempotency_key: "form-key-1",
          cpu: 2,
          memory_gib: 4,
          timeout_seconds: 120,
          command: `node -e "console.log('hi')"`,
          image: "registry.internal/example/node",
          provider: "aliyun",
          regions: "cn-wulanchabu, cn-beijing",
        },
      });
      expect(resp.statusCode).toBe(302);
      expect(resp.headers.location).toBe("/jobs/job-form-1");
      const spec = submitted[0] as {
        job: { idempotency_key: string; tenant: string; source: string };
        compute: { cpu: number; memory_gib: number; provider?: string; regions?: string[] };
        execution: { command: string[]; timeout_seconds: number };
      };
      expect(spec.job.idempotency_key).toBe("form-key-1");
      expect(spec.compute.cpu).toBe(2);
      expect(spec.compute.memory_gib).toBe(4);
      expect(spec.compute.provider).toBe("aliyun");
      expect(spec.compute.regions).toEqual(["cn-wulanchabu", "cn-beijing"]);
      expect(spec.execution.command).toEqual(["node", "-e", "console.log('hi')"]);
      expect(spec.execution.timeout_seconds).toBe(120);

      // bad input bounces back with an error message
      const bad = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: { cookie },
        payload: { _csrf: csrf, mode: "form", cpu: 0, memory_gib: 1, command: "" },
      });
      expect(bad.statusCode).toBe(302);
      expect(decodeURIComponent(bad.headers.location ?? "")).toContain("err=");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("dashboard banner marks providers real vs simulated (embedded mode)", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({
      "/v1/jobs": { jobs: [] },
      "/v1/leases": { leases: [] },
      "/v1/pool/nodes": { nodes: [] },
    }) as unknown as typeof fetch;
    try {
      const { app: a1, store: s1 } = createAdminServer(
        { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "pv1.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
        { embedded: true, providers: [{ name: "fake", real: false }] },
      );
      await a1.ready();
      const { cookie: c1 } = await login(a1, s1, "pv1", "pw-12345678", "admin");
      const dash1 = await a1.inject({ method: "GET", url: "/", headers: { cookie: c1 } });
      expect(dash1.body).toContain("fake（模拟）");
      expect(dash1.body).toContain("仅弹性云溢出为模拟");
      s1.close();
      await a1.close();

      const { app: a2, store: s2 } = createAdminServer(
        { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "pv2.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
        { embedded: true, providers: [{ name: "aliyun", real: true }] },
      );
      await a2.ready();
      const { cookie: c2 } = await login(a2, s2, "pv2", "pw-12345678", "admin");
      const dash2 = await a2.inject({ method: "GET", url: "/", headers: { cookie: c2 } });
      expect(dash2.body).toContain("aliyun（真实云）");
      expect(dash2.body).not.toContain("仅弹性云溢出为模拟");
      s2.close();
      await a2.close();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("ci settings persist and drive the injected scaler (manual WOODPECKER_AGENT_SECRET pool)", async () => {
    const startedWith: WoodpeckerSettings[] = [];
    let running = false;
    const ciScaler: CiScalerHandle = {
      status: () => ({ running, started_at: running ? "2026-09-21T00:00:00Z" : null, last_error: null, audit: running ? ["tick: queue empty, 0 desired"] : [] }),
      start: async (cfg) => {
        startedWith.push(cfg);
        running = true;
      },
      stop: async () => {
        running = false;
      },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({ "/v1/woodpecker/leases": { leases: [] } }) as unknown as typeof fetch;
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "ci.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      { ciScaler },
    );
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "ci1", "pw-12345678", "admin");
      const page = await app.inject({ method: "GET", url: "/woodpecker", headers: { cookie } });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("连接配置");
      expect(page.body).toContain("尚未配置 Woodpecker 连接");
      // 未配置：details 展开引导
      expect(page.body).toContain('<details open><summary>连接配置</summary>');

      // start without settings bounces back with an error
      const early = await app.inject({ method: "POST", url: "/woodpecker/scaler/start", headers: { cookie }, payload: { _csrf: csrf } });
      expect(early.statusCode).toBe(302);
      expect(decodeURIComponent(early.headers.location ?? "")).toContain("err=");

      // save manual settings: server url + pre-provisioned agent secret pool
      const save = await app.inject({
        method: "POST",
        url: "/woodpecker/settings",
        headers: { cookie },
        payload: {
          _csrf: csrf,
          serverUrl: "http://wp-host:8000",
          agentServerUrl: "wp-host:9000",
          apiToken: "wp-api-token",
          agentImage: "woodpeckerci/woodpecker-agent:v3.8.0@sha256:" + "a".repeat(64),
          preProvisionedTokens: "secret-a\nsecret-b",
        },
      });
      expect(save.statusCode).toBe(302);
      expect(save.headers.location).toContain("ok=");
      expect(JSON.parse(store.getSetting("woodpecker") ?? "{}")).toMatchObject({ preProvisionedTokens: ["secret-a", "secret-b"] });

      const start = await app.inject({ method: "POST", url: "/woodpecker/scaler/start", headers: { cookie }, payload: { _csrf: csrf } });
      expect(start.statusCode).toBe(302);
      expect(start.headers.location).toContain("ok=");
      expect(startedWith[0]?.preProvisionedTokens).toEqual(["secret-a", "secret-b"]);
      expect(startedWith[0]?.agentServerUrl).toBe("wp-host:9000");

      const runningPage = await app.inject({ method: "GET", url: "/woodpecker", headers: { cookie } });
      expect(runningPage.body).toContain("tick: queue empty");
      // 已配置：连接配置收进可展开的 details（data-key 供局部刷新恢复开合状态），无 open 属性
      expect(runningPage.body).toContain('<details data-key="ci-settings">');
      expect(runningPage.body).not.toContain('<details data-key="ci-settings" open');

      const stop = await app.inject({ method: "POST", url: "/woodpecker/scaler/stop", headers: { cookie }, payload: { _csrf: csrf } });
      expect(stop.statusCode).toBe(302);
      expect(running).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("images page lists revisions and starts a build from a running lease instance", async () => {
    const started: { provider: string; region: string; instance_id: string; name: string }[] = [];
    const registered: { provider: string; region: string; image_id: string }[] = [];
    const handle: NodeImageAdminHandle = {
      revisions: () => [
        { revision_id: "ni-old", created_at: "2026-09-01T00:00:00Z", build_source: "manual", notes: "", images: [{ provider: "aliyun", region: "cn-wulanchabu", image_id: "m-old" }] },
      ],
      activeRevisionId: () => "ni-old",
      builds: () => [
        { id: "b-1", provider: "aliyun", region: "cn-wulanchabu", instance_id: "i-123", name: "ni-test", image_id: "m-new", state: "creating", error: null, started_at: "2026-09-21T00:00:00Z", revision_id: null },
      ],
      bakeFull: async () => { throw new Error("not used in this test"); },
      buildFromInstance: async (input) => {
        started.push(input);
        return { id: "b-2", ...input, image_id: "m-new", state: "creating", error: null, started_at: new Date().toISOString(), revision_id: null };
      },
      register: async (input) => {
        registered.push(input);
        return {
          revision_id: `ni-${input.provider}-manual`,
          created_at: new Date().toISOString(),
          build_source: "manual",
          notes: input.notes ?? "",
          images: [{ provider: input.provider, region: input.region, image_id: input.image_id }],
        };
      },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({
      "/v1/leases": {
        leases: [
          { lease_id: "l-1", state: "Active", provider: "aliyun", resource_class: "elastic", resource_id: "i-123", region: "cn-wulanchabu" },
          { lease_id: "l-2", state: "Released", provider: "tencent", resource_class: "elastic", resource_id: "ins-9", region: "ap-chengdu" },
        ],
      },
    }) as unknown as typeof fetch;
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "img.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      { nodeImages: handle },
    );
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "img1", "pw-12345678", "admin");
      const page = await app.inject({ method: "GET", url: "/images", headers: { cookie } });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("ni-old");
      expect(page.body).toContain("从运行实例构建镜像");
      // active elastic lease only (Released instance must not be offered)
      expect(page.body).toContain("i-123");
      expect(page.body).not.toContain("ins-9");

      const build = await app.inject({
        method: "POST",
        url: "/images/build",
        headers: { cookie },
        payload: { _csrf: csrf, instance: "aliyun|cn-wulanchabu|i-123", name: "ni-test" },
      });
      expect(build.statusCode).toBe(302);
      expect(build.headers.location).toContain("ok=");
      expect(started[0]).toMatchObject({ provider: "aliyun", region: "cn-wulanchabu", instance_id: "i-123", name: "ni-test" });

      const reg = await app.inject({
        method: "POST",
        url: "/images/register",
        headers: { cookie },
        payload: { _csrf: csrf, provider: "aliyun", region: "cn-hongkong", image_id: "img-ubuntu24" },
      });
      expect(reg.statusCode).toBe(302);
      expect(reg.headers.location).toContain("ok=");
      expect(registered[0]).toMatchObject({ provider: "aliyun", region: "cn-hongkong", image_id: "img-ubuntu24" });
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("leases page offers one-click SSH open/close via the injected control", async () => {
    const opened: { lease_id: string; instance_id: string; source_ip: string }[] = [];
    const closed: string[] = [];
    const sshAccess = {
      open: async (i: { lease_id: string; instance_id: string; source_ip: string }) => {
        opened.push(i);
        return { publicIp: "203.0.113.7", port: 35217, eipAttached: true };
      },
      close: async (i: { lease_id: string }) => {
        closed.push(i.lease_id);
      },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({
      "/v1/leases": {
        leases: [
          { lease_id: "l-ssh", state: "Active", provider: "aliyun", resource_class: "elastic", resource_id: "i-9", region: "cn-wulanchabu", tenant: "default" },
          { lease_id: "l-rel", state: "Released", provider: "aliyun", resource_class: "elastic", resource_id: "i-8", region: "cn-wulanchabu", tenant: "default" },
        ],
      },
    }) as unknown as typeof fetch;
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "ssh.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      { sshAccess },
    );
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "ssh1", "pw-12345678", "admin");
      const page = await app.inject({ method: "GET", url: "/leases", headers: { cookie } });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("l-ssh".slice(0, 14)); // active lease listed
      expect(page.body).toContain("ssh-open"); // SSH ▸ button only on active leases
      // 租约 ID 与实例 ID 均可一键复制
      expect(page.body).toContain('data-copy title="点击复制">l-ssh');
      expect(page.body).toContain('class="mono" title="实例详情">i-9');

      const bad = await app.inject({
        method: "POST",
        url: "/leases/l-ssh/ssh-open",
        headers: { cookie },
        payload: { _csrf: csrf, source_ip: "not-an-ip" },
      });
      expect(bad.statusCode).toBe(302);
      expect(decodeURIComponent(bad.headers.location ?? "")).toContain("err=");
      expect(opened).toHaveLength(0);

      const open = await app.inject({
        method: "POST",
        url: "/leases/l-ssh/ssh-open",
        headers: { cookie },
        payload: { _csrf: csrf, source_ip: "1.2.3.4" },
      });
      expect(open.statusCode).toBe(302);
      expect(decodeURIComponent(open.headers.location ?? "")).toContain("ssh root@203.0.113.7 -p 35217");
      expect(opened[0]).toMatchObject({ lease_id: "l-ssh", instance_id: "i-9", source_ip: "1.2.3.4" });

      const close = await app.inject({ method: "POST", url: "/leases/l-ssh/ssh-close", headers: { cookie }, payload: { _csrf: csrf } });
      expect(close.statusCode).toBe(302);
      expect(closed).toEqual(["l-ssh"]);
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("settings page manages ssh keys and submit defaults; the form prefills them", async () => {
    const keys: { name: string; publicKey: string; source: "manual" | "env"; isDefault: boolean }[] = [
      { name: "env-key", publicKey: "ssh-ed25519 AAAAENV env", source: "env", isDefault: false },
    ];
    const handle: SshKeyHandle = {
      list: () => keys.map((k) => ({ ...k })),
      add: async (name, publicKey) => {
        keys.push({ name, publicKey, source: "manual", isDefault: false });
      },
      remove: async (name) => {
        const i = keys.findIndex((k) => k.name === name && k.source === "manual");
        if (i >= 0) keys.splice(i, 1);
      },
      setDefault: async (name) => {
        for (const k of keys) k.isDefault = k.name === name;
      },
      resolvePublicKey: (name) => keys.find((k) => k.name === (name ?? keys.find((x) => x.isDefault)?.name))?.publicKey,
    };
    const submitted: unknown[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/v1/jobs") && init?.method === "POST") {
        submitted.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ job: { job_id: "job-key-1" }, created: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.includes("/v1/jobs")) return new Response(JSON.stringify({ jobs: [] }), { status: 200, headers: { "content-type": "application/json" } });
      if (u.includes("/v1/leases")) return new Response(JSON.stringify({ leases: [] }), { status: 200, headers: { "content-type": "application/json" } });
      if (u.includes("/v1/pool/nodes")) return new Response(JSON.stringify({ nodes: [] }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "set.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      { sshKeys: handle, providers: [{ name: "aliyun", real: true }, { name: "tencent", real: true }] },
    );
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "set1", "pw-12345678", "admin");

      // add a manual key and make it default
      const add = await app.inject({
        method: "POST",
        url: "/settings/keys/add",
        headers: { cookie },
        payload: { _csrf: csrf, name: "ops-2026", publicKey: "ssh-ed25519 AAAAOPS ops", makeDefault: "on" },
      });
      expect(add.statusCode).toBe(302);
      expect(keys.find((k) => k.name === "ops-2026")?.isDefault).toBe(true);

      // save submit defaults
      const def = await app.inject({
        method: "POST",
        url: "/settings/defaults",
        headers: { cookie },
        payload: { _csrf: csrf, provider: "aliyun", regions: "cn-wulanchabu" },
      });
      expect(def.statusCode).toBe(302);

      // the submit form prefills the defaults and offers the key select
      const form = await app.inject({ method: "GET", url: "/jobs/new", headers: { cookie } });
      expect(form.body).toContain('value="aliyun" selected');
      expect(form.body).toContain('value="cn-wulanchabu"');
      expect(form.body).toContain("ops-2026");

      // submitting carries the chosen ssh key into the JobSpec
      const job = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: { cookie },
        payload: { _csrf: csrf, mode: "form", cpu: 1, memory_gib: 1, timeout_seconds: 60, command: "echo hi", ssh_key: "ops-2026" },
      });
      expect(job.statusCode).toBe(302);
      expect((submitted[0] as { job: { ssh_key: string } }).job.ssh_key).toBe("ops-2026");

      // topology page renders the SVG overview
      const topo = await app.inject({ method: "GET", url: "/topo", headers: { cookie } });
      expect(topo.statusCode).toBe(200);
      expect(topo.body).toContain("系统拓扑");
      expect(topo.body).toContain("ECF 控制面");
      expect(topo.body).toContain("固定池节点");
      expect(topo.body).toContain("排队 0");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("market page drives the offer poller (adjustable interval, manual refresh)", async () => {
    const calls: string[] = [];
    let running = false;
    const handle = {
      status: () => ({
        running,
        intervalMs: 300_000,
        runs: calls.length,
        lastRunAt: running ? "2026-09-21T09:00:00Z" : null,
        lastError: null,
        durationMs: 120,
        regions: [
          { provider: "aliyun", region: "cn-hongkong", offers: 42, error: null, top: [{ instance_type: "ecs.e-c1m2.large", vcpu: 2, memory_gib: 4, billing: "spot", price_per_hour: 0.12, currency: "CNY", interruption_rate: 0.05 }] },
          { provider: "tencent", region: "ap-chengdu", offers: 0, error: "rate limited", top: [] },
        ],
        history: [
          { at: "2026-09-21T08:00:00Z", regions: [{ provider: "aliyun", region: "cn-hongkong", min_spot: 0.14 }, { provider: "tencent", region: "ap-chengdu", min_spot: null }] },
          { at: "2026-09-21T09:00:00Z", regions: [{ provider: "aliyun", region: "cn-hongkong", min_spot: 0.12 }, { provider: "tencent", region: "ap-chengdu", min_spot: 0.21 }] },
        ],
      }),
      start: (ms: number) => {
        calls.push(`start:${ms}`);
        running = true;
      },
      stop: () => {
        calls.push("stop");
        running = false;
      },
      pollNow: async () => {
        calls.push("now");
      },
    };
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "mkt.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      { marketPoller: handle },
    );
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "mkt1", "pw-12345678", "admin");
      const page = await app.inject({ method: "GET", url: "/market", headers: { cookie } });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("报价（云市场行情）");
      expect(page.body).toContain("ecs.e-c1m2.large");
      expect(page.body).toContain("rate limited");
      // 快照表带「最低 Spot 走势」sparkline：≥2 个有效点画折线，1 个有效点显示 —
      expect(page.body).toContain("最低 Spot 走势");
      expect(page.body).toContain("<polyline");
      // 每档报价带「用此规格」链接 → 预填提交表单（cpu/mem/regions）
      expect(page.body).toContain("用此规格");
      expect(page.body).toContain("/jobs/new?cpu=2&mem=4&regions=cn-hongkong");

      const bad = await app.inject({
        method: "POST",
        url: "/market/poller/start",
        headers: { cookie },
        payload: { _csrf: csrf, interval_seconds: "5" },
      });
      expect(bad.statusCode).toBe(302);
      expect(decodeURIComponent(bad.headers.location ?? "")).toContain("err=");

      const start = await app.inject({
        method: "POST",
        url: "/market/poller/start",
        headers: { cookie },
        payload: { _csrf: csrf, interval_seconds: "120" },
      });
      expect(start.statusCode).toBe(302);
      expect(calls).toContain("start:120000");
      expect(JSON.parse(store.getSetting("marketPoller") ?? "{}")).toEqual({ intervalSeconds: 120 });

      await app.inject({ method: "POST", url: "/market/poller/now", headers: { cookie }, payload: { _csrf: csrf } });
      expect(calls).toContain("now");
      await app.inject({ method: "POST", url: "/market/poller/stop", headers: { cookie }, payload: { _csrf: csrf } });
      expect(calls).toContain("stop");
    } finally {
      store.close();
      await app.close();
    }
  });

  it("selftest page runs injected checks and renders them", async () => {
    const calls: number[] = [];
    const { app, store } = createAdminServer(
      { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "st.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
      {
        selfTest: async () => {
          calls.push(1);
          return { pass: true, checks: [{ name: "ac1_fixed_pool", pass: true, detail: "job completed" }] };
        },
      },
    );
    try {
      await app.ready();
      const { cookie, csrf } = await login(app, store, "st1", "pw-12345678", "admin");
      const page = await app.inject({ method: "GET", url: "/selftest", headers: { cookie } });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("运行自检");

      const run = await app.inject({ method: "POST", url: "/selftest", headers: { cookie }, payload: { _csrf: csrf } });
      expect(run.statusCode).toBe(200);
      expect(run.body).toContain("ac1_fixed_pool");
      expect(calls).toHaveLength(1);
    } finally {
      store.close();
      await app.close();
    }
  });
});

describe("friendlyError", () => {
  it("maps known failure patterns to human messages with jump links", () => {
    // 连接类
    expect(friendlyError("fetch failed")).toEqual({ msg: "连接不上目标服务（拒绝/超时）" });
    expect(friendlyError("connect ECONNREFUSED 127.0.0.1:8787").msg).toBe("连接不上目标服务（拒绝/超时）");
    expect(friendlyError("getaddrinfo ENOTFOUND cp-host").msg).toContain("连接不上");
    expect(friendlyError("ETIMEDOUT after 5000ms").href).toBeUndefined();
    // 云镜像缺失
    const img = friendlyError("InvalidParameterValue: provider_image_id img-x not found");
    expect(img.msg).toContain("云开机镜像");
    expect(img.href).toBe("/images");
    expect(friendlyError("no node_image available").href).toBe("/images");
    // SSH 密钥
    expect(friendlyError("unknown ssh key: ops-2026").href).toBe("/settings");
    expect(friendlyError("SSH 密钥不存在").msg).toContain("设置页");
    // 幂等冲突
    expect(friendlyError("IdempotentParameterMismatch: request already exists").msg).toContain("幂等冲突");
    expect(friendlyError("ResourceConflict: already bound").href).toBeUndefined();
    // 限流
    const th = friendlyError("Throttling: RequestRateLimit exceeded");
    expect(th.msg).toContain("限流");
    expect(th.href).toBe("/market");
    expect(friendlyError("上游返回 429（rate limit）").href).toBe("/market");
    // 未命中 → 原样
    expect(friendlyError("随便一个自定义错误")).toEqual({ msg: "随便一个自定义错误" });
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

// ---------------------------------------------------------------------------
// 全局搜索 + 概览页新手引导
// ---------------------------------------------------------------------------

describe("global search", () => {
  it("renders the header search form and hops by ID prefix without touching the CP", async () => {
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "s0", "pw-12345678", "viewer");
      const hops: [string, string][] = [
        ["/search?q=job-abc", "/jobs"],
        ["/search?q=ni-20260921", "/images"],
        ["/search?q=m-9f2a", "/images"],
        ["/search?q=img-ubuntu24", "/images"],
        ["/search?q=l-1", "/leases"],
        ["/search?q=i-0abc123", "/leases"],
        ["/search?q=ins-9", "/leases"],
        ["/search?q=skey-ops", "/leases"],
        ["/search?q=local-1", "/nodes"],
        ["/search?q=node-a1", "/nodes"],
        ["/search?q=", "/"],
        ["/search", "/"],
      ];
      for (const [url, target] of hops) {
        const resp = await app.inject({ method: "GET", url, headers: { cookie } });
        expect(resp.statusCode).toBe(302);
        expect(resp.headers.location).toBe(target);
      }
    } finally {
      store.close();
      await app.close();
    }
  });

  it("text search matches jobs by idempotency key and links them", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({
      "/v1/jobs": {
        jobs: [
          { job_id: "job-b42", state: "Running", created_at: "2026-09-20T10:00:00Z", spec: { job: { idempotency_key: "build-42", tenant: "default" } } },
          { job_id: "job-other", state: "Queued", created_at: "2026-09-20T09:00:00Z", spec: { job: { idempotency_key: "deploy-7", tenant: "default" } } },
        ],
      },
      "/v1/leases": { leases: [] },
    }) as unknown as typeof fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "s1", "pw-12345678", "viewer");
      const resp = await app.inject({ method: "GET", url: "/search?q=build-42", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      // header 上的搜索表单(layout 层,所有页面都有)
      expect(resp.body).toContain('<form class="search" action="/search" method="get">');
      // 命中的任务出现在结果里,未命中的不出现
      expect(resp.body).toContain('href="/jobs/job-b42"');
      expect(resp.body).toContain("build-42");
      expect(resp.body).not.toContain("deploy-7");
      expect(resp.body).not.toContain("job-other");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("shows the prefix-jump guidance when nothing matches", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({ "/v1/jobs": { jobs: [] }, "/v1/leases": { leases: [] } }) as unknown as typeof fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "s2", "pw-12345678", "viewer");
      const resp = await app.inject({ method: "GET", url: "/search?q=zzz-no-match", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect(resp.body).toContain("没有匹配");
      expect(resp.body).toContain("job-");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("renders 控制面不可达 per section instead of 500 when the CP is down", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({}) as unknown as typeof fetch; // 所有 CP 请求 404
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "s3", "pw-12345678", "viewer");
      const resp = await app.inject({ method: "GET", url: "/search?q=whatever", headers: { cookie } });
      expect(resp.statusCode).toBe(200);
      expect((resp.body.match(/控制面不可达/g) ?? []).length).toBe(2); // 任务 + 租约两个分区
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });
});

describe("onboarding checklist", () => {
  const emptyCp = { "/v1/jobs": { jobs: [] }, "/v1/leases": { leases: [] }, "/v1/pool/nodes": { nodes: [] } };

  it("empty environment shows the guide card with 提交第一个任务", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch(emptyCp) as unknown as typeof fetch;
    const { app, store } = makeServer();
    try {
      await app.ready();
      const { cookie } = await login(app, store, "ob1", "pw-12345678", "admin");
      const dash = await app.inject({ method: "GET", url: "/", headers: { cookie } });
      expect(dash.statusCode).toBe(200);
      expect(dash.body).toContain("新手引导");
      expect(dash.body).toContain("0/5");
      expect(dash.body).toContain("提交第一个任务");
    } finally {
      globalThis.fetch = realFetch;
      store.close();
      await app.close();
    }
  });

  it("ticks Completed-job + running-local-node rows (3/5) and hides the card once all five are done", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = stubCpFetch({
      ...emptyCp,
      "/v1/jobs": { jobs: [{ job_id: "job-ok", state: "Completed", created_at: "2026-09-21T00:00:00Z", spec: { job: { tenant: "default" } } }] },
    }) as unknown as typeof fetch;
    const localNodes: LocalNodeManager = {
      list: () => [{ node_id: "local-1", cpu: 4, memory_gib: 8, arch: "x86_64", running: true, started_at: "2026-09-21T00:00:00Z" }],
      start: async (input) => ({ node_id: input.node_id, cpu: input.cpu, memory_gib: input.memory_gib, arch: input.arch ?? "x86_64", running: true, started_at: "2026-09-21T00:00:00Z" }),
      stop: async () => {},
    };
    const sshKeys: SshKeyHandle = {
      list: () => [{ name: "ops-1", publicKey: "ssh-ed25519 AAAA", source: "manual", isDefault: true }],
      add: async () => {},
      remove: async () => {},
      setDefault: async () => {},
      resolvePublicKey: () => "ssh-ed25519 AAAA",
    };
    try {
      // 部分完成:节点 + 首个任务 + Completed 任务打勾,CI/SSH 未完成
      const a = createAdminServer(
        { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "ob2.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
        { localNodes },
      );
      await a.app.ready();
      const ca = await login(a.app, a.store, "ob2", "pw-12345678", "admin");
      const dashA = await a.app.inject({ method: "GET", url: "/", headers: { cookie: ca.cookie } });
      expect(dashA.statusCode).toBe(200);
      expect(dashA.body).toContain("3/5");
      expect(dashA.body).toContain("✓");
      expect(dashA.body).toContain("配置 CI 集成");
      a.store.close();
      await a.app.close();

      // 全部完成:引导卡完全不渲染
      const b = createAdminServer(
        { bootstrapPassword: TEST_BOOTSTRAP_PASSWORD, dbPath: join(dir, "ob3.sqlite"), controlPlaneUrl: "http://cp-stub", reportsDir: join(dir, "r") },
        { localNodes, sshKeys },
      );
      b.store.setSetting("woodpecker", JSON.stringify({ serverUrl: "http://wp:8000" }));
      await b.app.ready();
      const cb = await login(b.app, b.store, "ob3", "pw-12345678", "admin");
      const dashB = await b.app.inject({ method: "GET", url: "/", headers: { cookie: cb.cookie } });
      expect(dashB.statusCode).toBe(200);
      expect(dashB.body).not.toContain("新手引导");
      b.store.close();
      await b.app.close();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
