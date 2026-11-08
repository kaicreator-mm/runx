/** CQ09-P1: uncertain mutation outcomes cannot be swallowed by Admin redirects. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdminServer } from "../src/server.ts";
import { CpError } from "../src/cp-client.ts";

const BOOTSTRAP_PW = "cq09-unknown-outcome-bootstrap";
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "runx-cq09-ui-")); });
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

function makeFetch() {
  const calls: Array<{ method: string; path: string }> = [];
  const stub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(init?.method ?? "GET").toUpperCase();
    const path = new URL(String(url)).pathname;
    calls.push({ method, path });
    if (method === "GET" && path === "/v1/jobs/job-own") {
      return new Response(JSON.stringify({ job: { job_id: "job-own", state: "Running", tenant: "default" } }), { status: 200 });
    }
    if (method === "GET" && path === "/v1/jobs") {
      return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
    }
    if (method === "GET" && path === "/v1/leases") {
      return new Response(JSON.stringify({ leases: [
        { lease_id: "lease-own", tenant: "default", state: "Active", provider: "aliyun", resource_class: "small" },
      ] }), { status: 200 });
    }
    if (method === "POST" && ["/v1/jobs/job-own/cancel", "/v1/leases/lease-own/release"].includes(path)) {
      throw new CpError(504, "OUTCOME_UNKNOWN", "remote effect may have committed");
    }
    return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
  }) as unknown as typeof fetch;
  return { stub, calls };
}

describe("CQ09-P1 user-visible uncertain mutation", () => {
  it.each([
    { path: "/jobs/job-own/cancel", landing: "/jobs?err=", mutation: "/v1/jobs/job-own/cancel", list: "/jobs" },
    { path: "/leases/lease-own/release", landing: "/leases?err=", mutation: "/v1/leases/lease-own/release", list: "/leases" },
  ])("$path exposes OUTCOME_UNKNOWN and does not retry", async ({ path, landing, mutation, list }) => {
    const { stub, calls } = makeFetch();
    vi.stubGlobal("fetch", stub);
    const { app, store } = createAdminServer({
      dbPath: join(dir, "admin.sqlite"), bootstrapPassword: BOOTSTRAP_PW, controlPlaneUrl: "http://cp-stub"
    });
    try {
      const login = await app.inject({ method: "POST", url: "/login",
        payload: { username: "admin", password: BOOTSTRAP_PW } });
      expect(login.statusCode).toBe(302);
      const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
      const token = decodeURIComponent(cookie.split("=")[1]!);
      const csrf = store.getSession(token)?.csrf;
      expect(csrf).toBeTruthy();
      const beforeAudit = store.listAudit().length;
      const result = await app.inject({ method: "POST", url: path, headers: {
        cookie, "content-type": "application/json"
      }, payload: JSON.stringify({ _csrf: csrf, reason: "manual release" }) });
      expect(result.statusCode).toBe(302);
      const location = String(result.headers.location);
      expect(location.startsWith(landing)).toBe(true);
      expect(decodeURIComponent(location)).toContain("OUTCOME_UNKNOWN");
      expect(decodeURIComponent(location)).toContain("勿直接重复提交");
      expect(calls.filter(c => c.method === "POST" && c.path === mutation)).toHaveLength(1);
      expect(store.listAudit().length).toBe(beforeAudit);

      // SEP05: the landing page is the Admin-Web shell; the typed error
      // rides the redirect query and is surfaced by the SPA via textContent
      // (never rendered server-side, never the raw CP message).
      const rendered = await app.inject({ method: "GET", url: location, headers: { cookie } });
      expect(rendered.statusCode).toBe(200);
      expect(rendered.body).not.toContain("remote effect may have committed");

      // Missing/invalid CSRF is refused before any second CP mutation.
      const denied = await app.inject({ method: "POST", url: path, headers: {
        cookie, "content-type": "application/json"
      }, payload: JSON.stringify({ _csrf: "invalid" }) });
      expect([302,403]).toContain(denied.statusCode);
      expect(calls.filter(c => c.method === "POST" && c.path === mutation)).toHaveLength(1);
    } finally {
      await app.close();
      store.close();
    }
  });
});
