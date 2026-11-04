/** SEP04-D (#731): integrations screens — pure projections stay truthful
 * (unknown/unavailable is never rendered healthy/zero) and screen sources
 * keep the browser boundary (no direct fetch, no HTML sinks). */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectMcpView } from "../src/screens/integrations/mcp.js";
import { projectReportListView, formatReportDetail } from "../src/screens/integrations/reports.js";
import { projectVerificationView } from "../src/screens/integrations/verification.js";

describe("MCP screen projection", () => {
  it("unknown state never renders healthy and an unknown catalogue is not zero", () => {
    const view = projectMcpView({
      ok: true, state: "unknown", source: null,
      observedAt: "2026-11-03T00:00:00.000Z", healthy: null, tools: null,
      reason: "no_authoritative_mcp_source",
    });
    expect(view.state).toBe("unknown");
    expect(view.healthyLabel).toBe("未知");
    expect(view.toolsKnown).toBe(false);
    expect(view.toolNames).toEqual([]);
    expect(view.observedAt).toBeNull();
  });

  it("unavailable state never renders healthy even if a snapshot is attached", () => {
    const view = projectMcpView({
      ok: true, state: "unavailable", source: "cp-mcp",
      observedAt: "2026-11-03T00:00:00.000Z", healthy: null, tools: null,
      reason: "mcp_status_unavailable",
    });
    expect(view.healthyLabel).toBe("未知");
    expect(view.toolsKnown).toBe(false);
  });

  it("ready state reflects the authoritative healthy flag verbatim", () => {
    expect(projectMcpView({
      ok: true, state: "ready", source: "cp-mcp",
      observedAt: "2026-11-03T00:00:00.000Z", healthy: true, tools: [{ name: "a" }],
    }).healthyLabel).toBe("健康");
    expect(projectMcpView({
      ok: true, state: "ready", source: "cp-mcp",
      observedAt: "2026-11-03T00:00:00.000Z", healthy: false, tools: [],
    }).healthyLabel).toBe("不可用");
    expect(projectMcpView({
      ok: true, state: "ready", source: "cp-mcp",
      observedAt: "2026-11-03T00:00:00.000Z", healthy: null, tools: null,
    }).healthyLabel).toBe("未知");
  });
});

describe("reports/verification screen projections", () => {
  it("truncated/unavailable scans keep knownCount null and carry a warning", () => {
    const truncated = projectReportListView({
      ok: true, state: "truncated", reports: [{ name: "a.json", summary: "PASS" }],
      examined: 9, reason: "report entry limit exhausted", observedAt: "t",
    });
    expect(truncated.knownCount).toBeNull();
    expect(truncated.warning).toContain("不完整");
    const unavailable = projectVerificationView({
      ok: true, state: "unavailable", results: [], examined: 0,
      reason: "report directory is unavailable or unsafe", observedAt: "t",
    });
    expect(unavailable.knownCount).toBeNull();
    expect(unavailable.warning).toBeTruthy();
  });

  it("complete scans expose the exact count and no warning", () => {
    const view = projectVerificationView({
      ok: true, state: "complete",
      results: [{ name: "a.json", verification: "PASS" }, { name: "b.json", verification: "" }],
      examined: 2, reason: null, observedAt: "t",
    });
    expect(view.knownCount).toBe(2);
    expect(view.warning).toBeNull();
  });

  it("formatReportDetail is display-only text and survives hostile/circular input", () => {
    expect(formatReportDetail({ x: "</script><img onerror=1>" }))
      .toContain("</script>"); // text only — never assigned to innerHTML
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatReportDetail(circular)).toBe("（报告内容无法序列化展示）");
  });
});

describe("integrations screen browser boundary", () => {
  const root = fileURLToPath(new URL("../src/screens/integrations/", import.meta.url));
  for (const file of ["mcp.ts", "reports.ts", "verification.ts"]) {
    it(`${file} uses no direct fetch and no HTML interpolation sinks`, () => {
      const source = readFileSync(join(root, file), "utf8");
      expect(source).not.toMatch(/fetch\s*\(/);
      expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
      expect(source).not.toMatch(/eval\s*\(|new Function/);
      expect(source).not.toMatch(/node:/);
      // All API traffic goes through the audited same-origin JSON client.
      expect(source).toContain("../../api.js");
    });
  }
});
