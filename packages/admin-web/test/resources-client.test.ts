import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiFailure } from "../src/api.js";
import { resourceApi } from "../src/screens/resources/screens.js";

afterEach(() => vi.unstubAllGlobals());

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("resource screen JSON client", () => {
  it("reads leases/nodes/topology/planes only through same-origin JSON", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, leases: [], observedAt: "2026-11-03T00:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(resourceApi.leases()).resolves.toMatchObject({ ok: true, leases: [] });
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/resources/leases",
      expect.objectContaining({ credentials: "same-origin", redirect: "error", cache: "no-store" }));
    for (const [call, path] of [
      [resourceApi.nodes, "/api/v2/admin/resources/nodes"],
      [resourceApi.topology, "/api/v2/admin/resources/topology"],
      [resourceApi.network, "/api/v2/admin/resources/network"],
      [resourceApi.storage, "/api/v2/admin/resources/storage"],
    ] as const) {
      await call();
      expect(fetchMock).toHaveBeenCalledWith(path,
        expect.objectContaining({ credentials: "same-origin", redirect: "error" }));
    }
    // Fail closed on HTML fallback: never accept the legacy SSR page as data.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>legacy</html>", {
      status: 200, headers: { "content-type": "text/html" } })));
    await expect(resourceApi.leases()).rejects.toBeInstanceOf(ApiFailure);
  });

  it("sends release confirmation, expected state, CSRF and reason in the POST body", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, accepted: true, code: "release_requested" }, 202));
    vi.stubGlobal("fetch", fetchMock);
    await expect(resourceApi.releaseLease("lease.7", {
      _csrf: "csrf-secret", confirm: true, expectedState: "Bound", reason: "done",
    })).resolves.toMatchObject({ code: "release_requested" });
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/resources/leases/lease%2E7/release",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ _csrf: "csrf-secret", confirm: true, expectedState: "Bound", reason: "done" }),
      }));
  });

  it("sends webssh/ssh actions with explicit confirm and bounded fields only", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/webssh")) return jsonResponse({ ok: true, slot: 1, url: "http://t/", expiresAt: "t", note: "n" });
      if (url.endsWith("/ssh-open")) return jsonResponse({ ok: true, publicIp: "1.2.3.4", port: 40000, eipAttached: false, note: "n" });
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    await resourceApi.openWebSsh("lease-1", "csrf-secret");
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/resources/leases/lease-1/webssh",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ _csrf: "csrf-secret", confirm: true }) }));
    await resourceApi.openSsh("lease-1", "csrf-secret", "1.2.3.4");
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/resources/leases/lease-1/ssh-open",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ _csrf: "csrf-secret", confirm: true, sourceIp: "1.2.3.4" }) }));
    await resourceApi.closeSsh("lease-1", "csrf-secret");
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/resources/leases/lease-1/ssh-close",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ _csrf: "csrf-secret", confirm: true }) }));
  });
});
