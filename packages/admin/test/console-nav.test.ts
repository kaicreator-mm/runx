/**
 * U01 — navigation oracle (SEP05 single-UI form).
 *
 * The old six-menu SSR navigation (pages.ts layout + extraNav seam) was
 * REMOVED in the atomic cutover: layout() is now a non-presentational
 * compatibility stub and the frozen Product IA lives exclusively in the
 * Admin-Web SPA (6 groups / 21 Chinese destinations, oracle-locked by
 * packages/admin-web/test/navigation.test.ts and the final real-browser E3).
 *
 * Converted oracles (SSR assertions became single-UI assertions):
 * - no <nav>/disclosure/SSR chrome is renderable anymore;
 * - the old SSR GET links are NOT registered routes (the shell owns them);
 * - escaping helpers used by preserved owners stay correct.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { esc, layout } from "../src/pages.ts";
import { createAdminServer } from "../src/server.ts";

const OLD_SSR_GET_LINKS = ["/jobs", "/leases", "/network", "/storage", "/environments", "/woodpecker", "/settings", "/users", "/tokens", "/audit", "/reports"]; // /nodes stays as the JSON-only compat read

function routes(app: FastifyInstance): string[] {
  const tree = app.printRoutes({ commonPrefix: false });
  const rows: string[] = [];
  const stack: string[] = [];
  for (const rawLine of tree.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const marker = line.search(/[├└]/);
    if (marker < 0) continue;
    const level = marker / 4;
    const rest = line.slice(marker + 4);
    const match = /^(\S+) \(([^)]*)\)$/.exec(rest);
    if (!match) throw new Error("unparsed route tree line: " + JSON.stringify(rawLine));
    stack.length = level;
    stack.push(match[1] as string);
    const joined = stack.join("").replace(/\/{2,}/g, "/");
    const routePath = joined.startsWith("/") ? joined : "/" + joined;
    for (const method of (match[2] as string).split(", ")) {
      if (method !== "HEAD") rows.push(method + " " + routePath);
    }
  }
  return rows.sort();
}

describe("U01 single-UI navigation — SSR chrome removed", () => {
  it("layout() renders no navigation, disclosure groups or extraNav anymore", () => {
    const html = layout(
      { title: "t", extraNav: [{ href: "/x", label: "\"><script>alert(1)</script>", key: "x" }] },
      "<p>body</p>",
    );
    expect(html).not.toContain("<nav");
    expect(html).not.toContain("<details");
    expect(html).not.toContain("<script>");
    expect(html).toContain("<main><p>body</p></main>");
  });

  it("escaping helpers used by preserved owners remain correct", () => {
    expect(esc("<a href=\"x\">")).toBe("&lt;a href=&quot;x&quot;&gt;");
    expect(layout({ title: "<script>" }, "")).not.toContain("<script>");
  });

  it("old SSR GET links are not registered routes; the shell owns browser GETs", () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-u01-nav-"));
    const { app, store } = createAdminServer({
      dbPath: join(dir, "nav.sqlite"),
      bootstrapPassword: "u01-nav-password",
      effectiveTenant: "default",
      adminWebDistDir: join(dir, "missing-dist"),
    });
    try {
      const registered = routes(app);
      for (const link of OLD_SSR_GET_LINKS) {
        expect(registered, link).not.toContain("GET " + link);
      }
      // The six-group/21-item IA itself is oracle-locked in admin-web.
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
