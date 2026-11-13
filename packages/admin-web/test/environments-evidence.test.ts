import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { environmentsApi } from "../src/screens/environments/client/mod.js";
import { safeArtifactUrl } from "../src/screens/environments/pages/mod.js";

afterEach(() => vi.unstubAllGlobals());

describe("SEP04-B execution/artifact evidence frontend", () => {
  it("accepts only network artifact URLs and rejects script/userinfo forms", () => {
    expect(safeArtifactUrl("https://storage.invalid/archive?signature=short-lived"))
      .toBe("https://storage.invalid/archive?signature=short-lived");
    expect(safeArtifactUrl("http://localhost:8333/archive?signature=short-lived"))
      .toBe("http://localhost:8333/archive?signature=short-lived");
    expect(safeArtifactUrl("http://127.0.0.1:8333/archive?signature=short-lived"))
      .toBe("http://127.0.0.1:8333/archive?signature=short-lived");
    expect(safeArtifactUrl("http://[::1]:8333/archive?signature=short-lived"))
      .toBe("http://[::1]:8333/archive?signature=short-lived");
    expect(safeArtifactUrl("http://storage.invalid/archive?signature=REMOTE_HTTP")).toBeNull();
    expect(safeArtifactUrl("javascript:alert(1)")).toBeNull();
    expect(safeArtifactUrl("data:text/html,secret")).toBeNull();
    expect(safeArtifactUrl("https://user:password@storage.invalid/archive")).toBeNull();
    expect(safeArtifactUrl("not a url")).toBeNull();
  });

  it("loads a deep-linked execution by exact ID even when it is outside the current history page", () => {
    const pages = readFileSync(new URL("../src/screens/environments/pages/mod.ts", import.meta.url), "utf8");
    expect(pages).toContain("await renderExecutionEvidence(executionDetail, id, selection.executionId);");
    expect(pages).not.toContain("projected.rows.find((row) => row.id === selection.executionId)");
    expect(pages).toContain("result.execution.execution_id !== executionId || result.execution.env_id !== envId");
  });

  it("reads result/log/artifact evidence only through same-origin environment wrappers", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
      ok: true,
      checkpoint_id: "cp-1",
      artifact: {
        durable_ref: "checkpoint:cp-1",
        signed_url: "https://storage.invalid/archive?signature=short-lived",
        expires_at: "2026-11-04T01:00:00.000Z",
      },
      observedAt: "2026-11-04T00:00:00.000Z",
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await environmentsApi.executionResult("env.1", "exec.2");
    await environmentsApi.executionLogs("env.1", "exec.2");
    await environmentsApi.checkpointArtifact("env.1");
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "/api/v2/admin/environments/env%2E1/executions/exec%2E2",
      "/api/v2/admin/environments/env%2E1/executions/exec%2E2/logs",
      "/api/v2/admin/environments/env%2E1/checkpoint/artifact",
    ]);
    for (const call of fetchMock.mock.calls) {
      expect(call[1]).toMatchObject({ credentials: "same-origin", redirect: "error", cache: "no-store" });
    }
  });
});
