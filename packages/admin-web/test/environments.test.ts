import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiFailure } from "../src/api.js";
import { environmentsApi } from "../src/screens/environments/client/mod.js";
import { readyRevisionForBuild } from "../src/screens/environments/projection/mod.js";

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("SEP04-B environments v2 browser client", () => {
  it("stays on the same-origin environment boundary and rejects foreign/HTML paths", async () => {
    const fetchMock = vi.fn(async () => json({ ok: true, environments: [], observedAt: "2026-11-03T00:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(environmentsApi.list()).resolves.toMatchObject({ ok: true, environments: [] });
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/environments",
      expect.objectContaining({ credentials: "same-origin", redirect: "error", cache: "no-store" }));
    const secondMock = vi.fn(async () => json({ ok: true }));
    vi.stubGlobal("fetch", secondMock);
    // Traversal attempts are percent-encoded into one path segment; the
    // server-side env-id validation (not the URL shape) is what rejects them.
    await environmentsApi.detail("../escape");
    expect(secondMock).toHaveBeenCalledWith("/api/v2/admin/environments/%2E%2E%2Fescape",
      expect.anything());
  });

  it("rejects HTML success responses and surfaces typed error codes with operation provenance", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("<html>legacy</html>", { status: 200, headers: { "content-type": "text/html" } })));
    await expect(environmentsApi.list()).rejects.toMatchObject({ code: "non_json_response" });
    vi.stubGlobal("fetch", vi.fn(async () => json(
      { ok: false, error: { code: "ambiguous", operation_id: "op-9" } }, 409)));
    try {
      await environmentsApi.save("env-1", { _csrf: "x" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ApiFailure);
      expect((error as ApiFailure).code).toBe("ambiguous");
      expect((error as ApiFailure & { operationId?: string | null }).operationId).toBe("op-9");
    }
  });

  it("sends create and lifecycle payloads with CSRF and exact contract fields", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (typeof body["expected_generation"] === "number") {
        return json({
          ok: true, accepted: true, observedAt: "2026-11-03T00:00:00Z",
          operation: { op_id: "op-1", env_id: "env-1", kind: "SAVE", phase: "ADMITTED" },
          outcome: { operation_id: "op-1", state: "accepted", terminal: false },
        }, 202);
      }
      return json({
        ok: true, accepted: true, observedAt: "2026-11-03T00:00:00Z",
        operation: { op_id: "op-2", env_id: "env-new", kind: "CREATE", phase: "ADMITTED" },
        outcome: { operation_id: "op-2", state: "accepted", terminal: false },
      }, 202);
    });
    vi.stubGlobal("fetch", fetchMock);
    await environmentsApi.create({
      _csrf: "csrf-1", revision: "environment-create-json-v1",
      revision_id: "rev-1", cpu: 2, memory_gib: 4, max_seconds: 600, egress_class: "internal",
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/environments",
      expect.objectContaining({ method: "POST", body: expect.stringContaining("\"_csrf\":\"csrf-1\"") }));
    await environmentsApi.delete("env-1", {
      _csrf: "csrf-1", revision: "environment-lifecycle-json-v1", action: "delete",
      expected_generation: 1, expected_state_version: 2, confirm: true,
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/environments/env-1/delete",
      expect.objectContaining({ method: "POST" }));
    const lastBody = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body));
    expect(lastBody).toMatchObject({ action: "delete", confirm: true });
    expect(fetchMock.mock.calls[1]![0]).toBe("/api/v2/admin/environments/env-1/delete");
  });

  it("uses the bounded build context/create/poll endpoints without a direct CP call", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json({
      ok: true, uploaded: true, context_ref: "ref", context_hash: "hash", uploaded_by: "user:1",
      dockerfile_path: "Dockerfile", observedAt: "t",
    }));
    vi.stubGlobal("fetch", fetchMock);
    await environmentsApi.uploadBuildContext({
      _csrf: "csrf-1", revision: "environment-build-json-v1",
      context_b64: "aGVsbG8=", dockerfile_path: "Dockerfile",
    });
    await environmentsApi.createBuild({
      _csrf: "csrf-1", revision: "environment-build-json-v1",
      context_ref: "ref", context_hash: "hash", uploaded_by: "user:1",
      dockerfile_path: "Dockerfile", platform: "linux/amd64", args: "",
    });
    await environmentsApi.buildStatus("build.1");
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "/api/v2/admin/environments/builds/context",
      "/api/v2/admin/environments/builds",
      "/api/v2/admin/environments/builds/build%2E1",
    ]);
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/environments/builds",
      expect.objectContaining({ method: "POST", body: expect.stringContaining("\"_csrf\":\"csrf-1\"") }));
  });

  it("encodes dotted and special ids in every path segment", async () => {
    const fetchMock = vi.fn(async (_url?: string, _init?: RequestInit) => json({
      ok: true, operation: { op_id: "p", phase: "ADMITTED" },
      outcome: { state: "accepted", terminal: false }, environment_state: "READY", observedAt: "t",
    }));
    vi.stubGlobal("fetch", fetchMock);
    await environmentsApi.poll("env.1", "op.2");
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/v2/admin/environments/env%2E1/operations/op%2E2");
  });
});


describe("SEP04-B RT001 publication readiness projection", () => {
  it("offers a revision only when READY, PUBLISHED and fully published/platform-verified", () => {
    const ready = {
      operation: { phase: "PUBLISHED" },
      runtime_revision: {
        revision_id: "revision-1",
        state: "READY",
        publication: { complete: true, platform_verified: true },
      },
    };
    expect(readyRevisionForBuild(ready)).toBe("revision-1");
    expect(readyRevisionForBuild({
      ...ready,
      runtime_revision: { ...ready.runtime_revision, publication: { complete: false, platform_verified: true } },
    })).toBeNull();
    expect(readyRevisionForBuild({
      ...ready,
      runtime_revision: { ...ready.runtime_revision, publication: { complete: true, platform_verified: false } },
    })).toBeNull();
    expect(readyRevisionForBuild({ ...ready, operation: { phase: "BUILDING" } })).toBeNull();
  });
});
