import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminServer } from "../src/server.ts";

const leases = {
  leases: [
    {
      lease_id: "lease-owned", state: "Active", provider: "aliyun",
      resource_class: "ecs", resource_id: "i-owned", region: "ap-southeast-1",
      tenant: "default",
    },
    {
      lease_id: "lease-foreign", state: "Active", provider: "aliyun",
      resource_class: "ecs", resource_id: "i-foreign", region: "ap-southeast-1",
      tenant: "tenant-other",
    },
  ],
};

afterEach(() => vi.unstubAllGlobals());

async function startHarness() {
  const dir = mkdtempSync(join(tmpdir(), "runx-legacy-image-actions-"));
  const cpFetch = vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith("/v1/leases")) {
      return new Response(JSON.stringify(leases), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: { code: "not_found" } }), {
      status: 404, headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", cpFetch);

  const buildFromInstance = vi.fn(async (input: {
    provider: string; region: string; instance_id: string; name: string;
  }) => ({ ...input, image_id: "img-created", state: "creating" as const, error: null }));
  const bakeFull = vi.fn(async (input: {
    provider: string; region: string; zone?: string; name: string;
    script?: string; waitSeconds: number;
  }) => ({ id: "bake-created", ...input, state: "creating" as const, error: null }));
  const register = vi.fn(() => ({
    revision_id: "rev-created", created_at: "2026-11-05T00:00:00.000Z",
    build_source: "register", notes: "", images: [],
  }));
  const nodeImages = {
    revisions: () => [],
    activeRevisionId: () => null,
    builds: () => [],
    register,
    buildFromInstance,
    bakeFull,
  };
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: "test-password",
    effectiveTenant: "default",
    enableAdminWebJsonRoutes: true,
  }, {
    nodeImages,
    providers: [{ name: "aliyun", real: true }],
  } as never);
  store.createUser("viewer-1", "viewer-password", "viewer", "default");
  await app.ready();
  const login = async (username: string, password: string): Promise<string> => {
    const response = await app.inject({
      method: "POST", url: "/api/v2/admin/login",
      headers: { origin: "http://localhost:80" },
      payload: { username, password },
    });
    return String(response.headers["set-cookie"]).split(";")[0]!;
  };
  const cookie = await login("admin", "test-password");
  const viewerCookie = await login("viewer-1", "viewer-password");
  const bootstrap = await app.inject({
    method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie },
  });
  return {
    app, store, dir, cookie, viewerCookie, csrf: bootstrap.json().csrfToken as string,
    register, buildFromInstance, bakeFull, cpFetch,
    close: async () => {
      store.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("legacy image build/bake compatibility actions", () => {
  it("requires a configured provider and bounded image identity for legacy registration", async () => {
    const h = await startHarness();
    try {
      const headers = { cookie: h.cookie, origin: "http://localhost:80" };
      const unconfigured = await h.app.inject({
        method: "POST", url: "/images/register", headers,
        payload: { _csrf: h.csrf, provider: "other", region: "ap-southeast-1", image_id: "img-test" },
      });
      expect(unconfigured.statusCode).toBe(302);
      expect(h.register).not.toHaveBeenCalled();

      const malformed = await h.app.inject({
        method: "POST", url: "/images/register", headers,
        payload: { _csrf: h.csrf, provider: "aliyun", region: "../foreign", image_id: "img-test" },
      });
      expect(malformed.statusCode).toBe(302);
      expect(h.register).not.toHaveBeenCalled();

      const accepted = await h.app.inject({
        method: "POST", url: "/images/register", headers,
        payload: { _csrf: h.csrf, provider: "aliyun", region: "ap-southeast-1", image_id: "img-test" },
      });
      expect(accepted.statusCode).toBe(302);
      expect(String(accepted.headers.location)).toContain("ok=");
      expect(h.register).toHaveBeenCalledTimes(1);
      expect(h.register).toHaveBeenCalledWith({
        provider: "aliyun", region: "ap-southeast-1", image_id: "img-test",
      });
      expect(h.store.listAudit().map((entry) => entry.action)).toContain("image.register");
    } finally {
      await h.close();
    }
  });

  it("does not reflect provider or control-plane exception text in legacy image redirects", async () => {
    const h = await startHarness();
    try {
      h.register.mockImplementationOnce(() => { throw new Error("provider token image-register-secret"); });
      const failedRegister = await h.app.inject({
        method: "POST", url: "/images/register",
        headers: { cookie: h.cookie, origin: "http://localhost:80" },
        payload: { _csrf: h.csrf, provider: "aliyun", region: "ap-southeast-1", image_id: "img-test" },
      });
      expect(failedRegister.statusCode).toBe(302);
      expect(String(failedRegister.headers.location)).not.toContain("image-register-secret");
      expect(new URL(String(failedRegister.headers.location), "http://localhost").searchParams.get("err"))
        .toBe("镜像登记结果未确认；请刷新镜像列表");

      h.cpFetch.mockRejectedValueOnce(new Error("control-plane bearer cp-lease-secret"));
      const unavailableLease = await h.app.inject({
        method: "POST", url: "/images/build",
        headers: { cookie: h.cookie, origin: "http://localhost:80" },
        payload: { _csrf: h.csrf, instance: "aliyun|ap-southeast-1|i-owned", name: "ni-test" },
      });
      expect(unavailableLease.statusCode).toBe(302);
      expect(String(unavailableLease.headers.location)).not.toContain("cp-lease-secret");
      expect(new URL(String(unavailableLease.headers.location), "http://localhost").searchParams.get("err"))
        .toBe("无法确认实例归属；未发起构建");
      expect(h.buildFromInstance).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it("requires session CSRF and an active lease owned by the effective tenant before image build", async () => {
    const h = await startHarness();
    try {
      const noCsrf = await h.app.inject({
        method: "POST", url: "/images/build",
        headers: { cookie: h.cookie, origin: "http://localhost:80" },
        payload: { instance: "aliyun|ap-southeast-1|i-owned", name: "ni-test" },
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(h.buildFromInstance).not.toHaveBeenCalled();

      const foreign = await h.app.inject({
        method: "POST", url: "/images/build",
        headers: { cookie: h.cookie, origin: "http://localhost:80" },
        payload: { _csrf: h.csrf, instance: "aliyun|ap-southeast-1|i-foreign", name: "ni-test" },
      });
      expect(foreign.statusCode).toBe(302);
      expect(String(foreign.headers.location)).toContain("err=");
      expect(h.buildFromInstance).not.toHaveBeenCalled();

      const absent = await h.app.inject({
        method: "POST", url: "/images/build",
        headers: { cookie: h.cookie, origin: "http://localhost:80" },
        payload: { _csrf: h.csrf, instance: "aliyun|ap-southeast-1|i-absent", name: "ni-test" },
      });
      expect(absent.statusCode).toBe(302);
      expect(absent.headers.location).toBe(foreign.headers.location);
      expect(h.buildFromInstance).not.toHaveBeenCalled();

      const viewerBuild = await h.app.inject({
        method: "POST", url: "/images/build",
        headers: { cookie: h.viewerCookie, origin: "http://localhost:80" },
        payload: { instance: "aliyun|ap-southeast-1|i-owned", name: "ni-test" },
      });
      expect(viewerBuild.statusCode).toBe(403);
      expect(h.buildFromInstance).not.toHaveBeenCalled();

      const malformed = await h.app.inject({
        method: "POST", url: "/images/build",
        headers: { cookie: h.cookie, origin: "http://localhost:80" },
        payload: { _csrf: h.csrf, instance: "aliyun|ap-southeast-1|i-owned|extra", name: "ni-test" },
      });
      expect(malformed.statusCode).toBe(302);
      expect(h.buildFromInstance).not.toHaveBeenCalled();

      h.buildFromInstance.mockRejectedValueOnce(new Error("provider token image-build-secret"));
      const uncertainBuild = await h.app.inject({
        method: "POST", url: "/images/build",
        headers: { cookie: h.cookie, origin: "http://localhost:80" },
        payload: { _csrf: h.csrf, instance: "aliyun|ap-southeast-1|i-owned", name: "ni-test" },
      });
      expect(uncertainBuild.statusCode).toBe(302);
      expect(String(uncertainBuild.headers.location)).not.toContain("image-build-secret");
      expect(new URL(String(uncertainBuild.headers.location), "http://localhost").searchParams.get("err"))
        .toBe("构建结果未确认；请刷新镜像状态");
      expect(h.buildFromInstance).toHaveBeenCalledTimes(1);

      const accepted = await h.app.inject({
        method: "POST", url: "/images/build",
        headers: { cookie: h.cookie, origin: "http://localhost:80" },
        payload: { _csrf: h.csrf, instance: "aliyun|ap-southeast-1|i-owned", name: "ni-test" },
      });
      expect(accepted.statusCode).toBe(302);
      expect(String(accepted.headers.location)).toContain("ok=");
      expect(h.buildFromInstance).toHaveBeenCalledTimes(2);
      expect(h.buildFromInstance).toHaveBeenLastCalledWith({
        provider: "aliyun", region: "ap-southeast-1", instance_id: "i-owned", name: "ni-test",
      });
      expect(h.store.listAudit().map((entry) => entry.action)).toContain("image.build");
    } finally {
      await h.close();
    }
  });

  it("rejects malformed bake parameters before the provider runtime and audits only accepted work", async () => {
    const h = await startHarness();
    try {
      const headers = { cookie: h.cookie, origin: "http://localhost:80" };
      const noCsrf = await h.app.inject({
        method: "POST", url: "/images/bake-full", headers,
        payload: { provider: "aliyun", region: "ap-southeast-1", name: "ni-test", wait_minutes: "5" },
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(h.bakeFull).not.toHaveBeenCalled();

      const viewerBake = await h.app.inject({
        method: "POST", url: "/images/bake-full",
        headers: { cookie: h.viewerCookie, origin: "http://localhost:80" },
        payload: { provider: "aliyun", region: "ap-southeast-1", name: "ni-test", wait_minutes: "5" },
      });
      expect(viewerBake.statusCode).toBe(403);
      expect(h.bakeFull).not.toHaveBeenCalled();

      const fractional = await h.app.inject({
        method: "POST", url: "/images/bake-full", headers,
        payload: { _csrf: h.csrf, provider: "aliyun", region: "ap-southeast-1",
          name: "ni-test", wait_minutes: "2.5" },
      });
      expect(fractional.statusCode).toBe(302);
      expect(h.bakeFull).not.toHaveBeenCalled();

      const unconfigured = await h.app.inject({
        method: "POST", url: "/images/bake-full", headers,
        payload: { _csrf: h.csrf, provider: "other", region: "ap-southeast-1",
          name: "ni-test", wait_minutes: "5" },
      });
      expect(unconfigured.statusCode).toBe(302);
      expect(h.bakeFull).not.toHaveBeenCalled();

      h.bakeFull.mockRejectedValueOnce(new Error("provider token image-bake-secret"));
      const uncertainBake = await h.app.inject({
        method: "POST", url: "/images/bake-full", headers,
        payload: { _csrf: h.csrf, provider: "aliyun", region: "ap-southeast-1",
          name: "ni-test", wait_minutes: "5" },
      });
      expect(uncertainBake.statusCode).toBe(302);
      expect(String(uncertainBake.headers.location)).not.toContain("image-bake-secret");
      expect(new URL(String(uncertainBake.headers.location), "http://localhost").searchParams.get("err"))
        .toBe("一键构建结果未确认；请刷新镜像状态");
      expect(h.bakeFull).toHaveBeenCalledTimes(1);

      const accepted = await h.app.inject({
        method: "POST", url: "/images/bake-full", headers,
        payload: { _csrf: h.csrf, provider: "aliyun", region: "ap-southeast-1",
          zone: "ap-southeast-1a", name: "ni-test", script: "echo safe-fixture",
          wait_minutes: "5" },
      });
      expect(accepted.statusCode).toBe(302);
      expect(String(accepted.headers.location)).toContain("ok=");
      expect(h.bakeFull).toHaveBeenCalledTimes(2);
      expect(h.bakeFull).toHaveBeenLastCalledWith({
        provider: "aliyun", region: "ap-southeast-1", zone: "ap-southeast-1a",
        name: "ni-test", script: "echo safe-fixture", waitSeconds: 300,
      });
      expect(h.store.listAudit().map((entry) => entry.action)).toContain("image.bakeFull");
    } finally {
      await h.close();
    }
  });
});
