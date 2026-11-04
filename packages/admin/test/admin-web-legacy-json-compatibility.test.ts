import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAdminServer } from "../src/server.ts";

async function authenticatedServer(runtime: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runx-legacy-json-"));
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: "test-password",
    enableAdminWebJsonRoutes: true,
    effectiveTenant: "default",
  }, runtime as never);
  await app.ready();
  const login = await app.inject({
    method: "POST",
    url: "/api/v2/admin/login",
    headers: { origin: "http://localhost:80" },
    payload: { username: "admin", password: "test-password" },
  });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const bootstrap = await app.inject({
    method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie },
  });
  return {
    app, store, dir, cookie,
    csrf: bootstrap.json().csrfToken as string,
    close: async () => { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("bounded legacy JSON compatibility controls", () => {
  it("reports un-injected dev capabilities as unavailable without running actions", async () => {
    const server = await authenticatedServer();
    try {
      const headers = { cookie: server.cookie, accept: "application/json" };
      const market = await server.app.inject({ method: "GET", url: "/market", headers });
      const nodes = await server.app.inject({ method: "GET", url: "/nodes", headers });
      const selftest = await server.app.inject({ method: "GET", url: "/selftest", headers });
      expect(market.statusCode).toBe(200);
      expect(market.json()).toMatchObject({ ok: true, available: false, status: null });
      expect(nodes.statusCode).toBe(200);
      expect(nodes.json()).toMatchObject({ ok: true, available: false, nodes: null });
      expect(selftest.statusCode).toBe(200);
      expect(selftest.json()).toEqual({ ok: true, available: false });
    } finally {
      await server.close();
    }
  });

  it("preserves session/CSRF/audit authority and only invokes injected actions on explicit POST", async () => {
    const startMarket = vi.fn((_intervalMs: number) => {});
    const stopMarket = vi.fn(() => {});
    const pollNow = vi.fn(async () => {});
    const startNode = vi.fn(async (input: { node_id: string; cpu: number; memory_gib: number; arch?: string }) => ({
      node_id: input.node_id, cpu: input.cpu, memory_gib: input.memory_gib,
      arch: input.arch ?? "x86_64", running: true, started_at: "2026-11-05T00:00:00.000Z",
    }));
    const stopNode = vi.fn(async (_id: string) => {});
    const selfTest = vi.fn(async () => ({
      pass: true, checks: [{ name: "isolated-fixture", pass: true, detail: "no external effects" }],
    }));
    const runtime = {
      marketPoller: {
        status: () => ({
          running: false, intervalMs: 300000, runs: 0, lastRunAt: null,
          lastError: null, durationMs: null, regions: [], history: [],
        }),
        start: startMarket, stop: stopMarket, pollNow,
      },
      localNodes: {
        list: () => [{
          node_id: "local-1", cpu: 4, memory_gib: 8, arch: "x86_64",
          running: true, started_at: "2026-11-05T00:00:00.000Z",
        }],
        start: startNode, stop: stopNode,
      },
      selfTest,
    };
    const server = await authenticatedServer(runtime);
    try {
      const headers = { cookie: server.cookie, origin: "http://localhost:80", accept: "application/json" };
      const market = await server.app.inject({ method: "GET", url: "/market", headers });
      const nodes = await server.app.inject({ method: "GET", url: "/nodes", headers });
      const selftest = await server.app.inject({ method: "GET", url: "/selftest", headers });
      expect(market.json()).toMatchObject({ ok: true, available: true, status: { running: false, intervalMs: 300000 } });
      expect(nodes.json()).toMatchObject({ ok: true, available: true, nodes: [{ node_id: "local-1", running: true }] });
      expect(selftest.json()).toEqual({ ok: true, available: true });
      expect(startMarket).not.toHaveBeenCalled();
      expect(stopMarket).not.toHaveBeenCalled();
      expect(pollNow).not.toHaveBeenCalled();
      expect(startNode).not.toHaveBeenCalled();
      expect(stopNode).not.toHaveBeenCalled();
      expect(selfTest).not.toHaveBeenCalled();

      const noCsrf = await server.app.inject({
        method: "POST", url: "/market/poller/start", headers,
        payload: { interval_seconds: "60" },
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(startMarket).not.toHaveBeenCalled();

      const preview = await server.app.inject({
        method: "POST", url: "/market/poller/preview", headers,
        payload: { _csrf: server.csrf, _form_revision: "market-interval-ui-v2-r1",
          interval_mode: "custom", interval_seconds: "60" },
      });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ ok: true, mode: "custom", intervalSeconds: 60 });
      expect(startMarket).not.toHaveBeenCalled();
      const fractionalStart = await server.app.inject({
        method: "POST", url: "/market/poller/start", headers,
        payload: { _csrf: server.csrf, interval_seconds: "60.5" },
      });
      expect(fractionalStart.statusCode).toBe(422);
      expect(startMarket).not.toHaveBeenCalled();

      const start = await server.app.inject({
        method: "POST", url: "/market/poller/start", headers,
        payload: { _csrf: server.csrf, interval_seconds: "60" },
      });
      expect(start.statusCode).toBe(200);
      expect(start.json()).toMatchObject({ ok: true, accepted: true, intervalSeconds: 60 });
      expect(startMarket).toHaveBeenCalledWith(60000);

      const stop = await server.app.inject({
        method: "POST", url: "/market/poller/stop", headers, payload: { _csrf: server.csrf },
      });
      const now = await server.app.inject({
        method: "POST", url: "/market/poller/now", headers, payload: { _csrf: server.csrf },
      });
      expect(stop.statusCode).toBe(200);
      expect(now.statusCode).toBe(200);
      expect(stopMarket).toHaveBeenCalledTimes(1);
      expect(pollNow).toHaveBeenCalledTimes(1);

      const noNodeCsrf = await server.app.inject({
        method: "POST", url: "/nodes/start", headers,
        payload: { node_id: "local-no-csrf", cpu: 4, memory_gib: 8, arch: "x86_64" },
      });
      expect(noNodeCsrf.statusCode).toBe(403);
      expect(startNode).not.toHaveBeenCalled();
      const invalidNodeStart = await server.app.inject({
        method: "POST", url: "/nodes/start", headers,
        payload: { _csrf: server.csrf, node_id: "..", cpu: 4, memory_gib: 8, arch: "x86_64" },
      });
      expect(invalidNodeStart.statusCode).toBe(422);
      expect(startNode).not.toHaveBeenCalled();
      const infiniteMemory = await server.app.inject({
        method: "POST", url: "/nodes/start", headers,
        payload: { _csrf: server.csrf, node_id: "local-infinite", cpu: 4, memory_gib: "Infinity", arch: "x86_64" },
      });
      expect(infiniteMemory.statusCode).toBe(422);
      expect(startNode).not.toHaveBeenCalled();

      const nodeStart = await server.app.inject({
        method: "POST", url: "/nodes/start", headers,
        payload: { _csrf: server.csrf, node_id: "local-2", cpu: 4, memory_gib: 8, arch: "x86_64" },
      });
      expect(nodeStart.statusCode).toBe(200);
      expect(nodeStart.json()).toMatchObject({ ok: true, accepted: true, node: { node_id: "local-2" } });
      expect(startNode).toHaveBeenCalledTimes(1);

      const nodeStop = await server.app.inject({
        method: "POST", url: "/nodes/local-1/stop", headers, payload: { _csrf: server.csrf },
      });
      expect(nodeStop.statusCode).toBe(200);
      expect(nodeStop.json()).toMatchObject({ ok: true, accepted: true, nodeId: "local-1" });
      expect(stopNode).toHaveBeenCalledWith("local-1");

      const noSelfTestCsrf = await server.app.inject({
        method: "POST", url: "/selftest", headers, payload: {},
      });
      expect(noSelfTestCsrf.statusCode).toBe(403);
      expect(selfTest).not.toHaveBeenCalled();
      const run = await server.app.inject({
        method: "POST", url: "/selftest", headers, payload: { _csrf: server.csrf },
      });
      expect(run.statusCode).toBe(200);
      expect(run.json()).toMatchObject({ ok: true, pass: true, checks: [{ name: "isolated-fixture", pass: true }] });
      expect(selfTest).toHaveBeenCalledTimes(1);
      const runWithoutJsonAccept = await server.app.inject({
        method: "POST", url: "/selftest",
        headers: { cookie: server.cookie, origin: "http://localhost:80", accept: "text/html" },
        payload: { _csrf: server.csrf },
      });
      expect(runWithoutJsonAccept.statusCode).toBe(200);
      expect(runWithoutJsonAccept.headers["content-type"]).toContain("application/json");
      expect(runWithoutJsonAccept.json()).toMatchObject({ ok: true, pass: true });
      expect(selfTest).toHaveBeenCalledTimes(2);

      const auditActions = server.store.listAudit().map((event) => event.action);
      expect(auditActions).toContain("market.start");
      expect(auditActions).toContain("market.stop");
      expect(auditActions).toContain("node.start");
      expect(auditActions).toContain("node.stop");
    } finally {
      await server.close();
    }
  });
});
