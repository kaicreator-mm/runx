/**
 * UX002 Execution / History — single-UI compat oracles (SEP05 #732).
 *
 * The server-rendered execution/history page oracles were converted when the
 * SSR UI was removed. The execute compatibility action's validation matrix
 * and forwarding contract are oracle-locked here and in
 * ui-browser-execution.test.ts; execution READ authority (result/logs,
 * bounded output) is oracle-locked by admin-web-environments-execution.test.ts
 * against the API002 routes and by the Admin-Web SPA suites.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminServer } from "../src/server.ts";

afterEach(() => vi.unstubAllGlobals());

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), "runx-ux002-exec-"));
  const dist = join(dir, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><main id=\"admin-web-shell\"></main>");
  const envelopes: Array<Record<string, unknown>> = [];
  const password = "ux002-exec-password";
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: password,
    effectiveTenant: "default",
    applicationAssertionSecret: "ux002-exec-assertion-secret",
    controlPlaneUrl: "http://cp-stub.test",
    adminWebDistDir: dist,
  });
  await app.ready();
  const login = await app.inject({
    method: "POST", url: "/api/v2/admin/login",
    headers: { origin: "http://localhost:80" },
    payload: { username: "admin", password },
  });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const bootstrap = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie } });
  const csrf = bootstrap.json().csrfToken as string;
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    const envelope = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    envelopes.push(envelope);
    return new Response(JSON.stringify({ ok: true, result: { ok: true, operation: { op_id: "op-x-1", env_id: "env-e3-1" } } }), { status: 200, headers: { "content-type": "application/json" } });
  }));
  const post = (payload: Record<string, unknown>, accept?: string) => app.inject({
    method: "POST", url: "/environments/env-e3-1/execute",
    headers: { cookie, "content-type": "application/json", ...(accept ? { accept } : {}) },
    payload: { ...payload, _csrf: csrf },
  });
  return {
    app, store, envelopes, post,
    close: async () => { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("UX002 execute validation matrix (single-UI composition)", () => {
  it("defaults side_effects to none for unknown values (never widened)", async () => {
    const h = await harness();
    try {
      const res = await h.post({ command_0: "echo hi", timeout_seconds: "30", side_effects: "rm-rf", expected_generation: "1", expected_state_version: "2" });
      expect(res.statusCode).toBe(302);
      const body = JSON.parse((h.envelopes[0]!.request as { body: string }).body) as Record<string, unknown>;
      expect((body["spec"] as Record<string, unknown>)["side_effects"]).toBe("none");
    } finally { await h.close(); }
  });
  it("keeps an explicitly authorized side_effects value", async () => {
    const h = await harness();
    try {
      const res = await h.post({ command_0: "echo hi", timeout_seconds: "30", side_effects: "idempotent", expected_generation: "1", expected_state_version: "2" });
      expect(res.statusCode).toBe(302);
      const body = JSON.parse((h.envelopes[0]!.request as { body: string }).body) as Record<string, unknown>;
      expect((body["spec"] as Record<string, unknown>)["side_effects"]).toBe("idempotent");
    } finally { await h.close(); }
  });
  it("empty workdir becomes null; a set workdir is forwarded", async () => {
    const h = await harness();
    try {
      await h.post({ command_0: "pwd", timeout_seconds: "30", workdir: "", expected_generation: "1", expected_state_version: "2" });
      let body = JSON.parse((h.envelopes[0]!.request as { body: string }).body) as Record<string, unknown>;
      expect((body["spec"] as Record<string, unknown>)["workdir"]).toBeNull();
      await h.post({ command_0: "pwd", timeout_seconds: "30", workdir: "/workspace", expected_generation: "1", expected_state_version: "2" });
      body = JSON.parse((h.envelopes[1]!.request as { body: string }).body) as Record<string, unknown>;
      expect((body["spec"] as Record<string, unknown>)["workdir"]).toBe("/workspace");
    } finally { await h.close(); }
  });
  it("indexed argv tokens keep their order and blank tokens drop out", async () => {
    const h = await harness();
    try {
      const res = await h.post({ command_0: "node", command_2: "--version", command_1: " ", timeout_seconds: "30", expected_generation: "1", expected_state_version: "2" });
      expect(res.statusCode).toBe(302);
      const body = JSON.parse((h.envelopes[0]!.request as { body: string }).body) as Record<string, unknown>;
      expect((body["spec"] as Record<string, unknown>)["command"]).toEqual(["node", "--version"]);
    } finally { await h.close(); }
  });
  it("text/html execute failure redirects to the SPA executions deep link", async () => {
    const h = await harness();
    try {
      const res = await h.post({ timeout_seconds: "30" }, "text/html");
      expect(res.statusCode).toBe(302);
      expect(String(res.headers.location)).toContain("/executions?id=env-e3-1");
      expect(String(res.headers.location)).toContain("err=");
    } finally { await h.close(); }
  });
});
