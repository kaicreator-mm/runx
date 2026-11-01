import { describe, expect, it } from "vitest";
import { renderV06ProductBody } from "../../src/v06-product-page.ts";

const base = {
  deployment_id: "deployment-1",
  effective_tenant: "tenant-a",
  public_exposure_enabled: false,
  ingress_provider: null,
  capabilities: [],
} as const;

describe("UX03 v0.6 capability overview: authoritative evidence", () => {
  it("an empty projection is unknown, not an assumed healthy deployment", () => {
    const html = renderV06ProductBody({ ...base, capabilities: [] });
    expect(html).toContain("未收到能力投影记录");
    expect(html).toContain("不能据此推断能力可用");
    expect(html).toContain("已资格化且健康");
    expect(html).toContain("Public Exposure 已禁用");
    expect(html).toContain("当前部署的权威只读能力投影");
  });
  it("only configured, qualified and healthy capabilities count as available", () => {
    const html = renderV06ProductBody({ ...base, capabilities: [
      { label: "Cell", configured: true, qualification: "QUALIFIED" as const, health: "HEALTHY" as const },
      { label: "MCP", configured: true, qualification: "BLOCKED_MISSING_EVIDENCE" as const, health: "UNKNOWN" as const },
      { label: "Agent", configured: true, qualification: "NOT_QUALIFIED_DISABLED" as const, health: "UNAVAILABLE" as const },
    ] });
    expect(html).toContain("已资格化 / 可用");
    expect(html).toContain("缺少验证证据");
    expect(html).toContain("未资格化 / 已禁用");
    expect(html).toContain(">UNKNOWN</td>");
    expect(html).toContain("未知 / 证据不足 / 未配置");
  });
  it("escapes all projection strings and exposes no mutate controls", () => {
    const html = renderV06ProductBody({ ...base, deployment_id: '<svg onload="x">',
      capabilities: [{ label: '<img src=x onerror="x">', configured: false,
        qualification: "BLOCKED_MISSING_EVIDENCE", health: "UNKNOWN",
        profile_ref: '<script>x</script>', evidence_ref: 'e1' }],
    });
    expect(html).not.toContain('<svg onload="x">');
    expect(html).not.toContain('<img src=x onerror="x">');
    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(html).not.toContain('type="submit"');
  });
});
