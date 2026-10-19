import { describe, expect, it } from "vitest";
import { renderV06ProductPage } from "../src/v06-product-page.ts";

describe("U01 v0.6 Admin truthful projection", () => {
  it("renders configured-but-unqualified capability truthfully and escapes refs", () => {
    const html = renderV06ProductPage({
      deployment_id: "dep-a",
      effective_tenant: "tenant-a",
      public_exposure_enabled: false,
      ingress_provider: "cloudflare",
      approved_cell_ingress_identity_ref: "guard-a",
      capabilities: [
        {
          label: "NFS Workspace",
          configured: true,
          qualification: "BLOCKED_MISSING_EVIDENCE",
          health: "UNKNOWN",
          profile_ref: "workspace<profile>",
          evidence_ref: null,
        },
        {
          label: "Native Runtime",
          configured: false,
          qualification: "NOT_QUALIFIED_DISABLED",
          health: "UNKNOWN",
        },
      ],
    });
    expect(html).toContain("缺少验证证据");
    expect(html).toContain("未资格化 / 已禁用");
    expect(html).toContain("workspace&lt;profile&gt;");
    expect(html).not.toContain("workspace<profile>");
    expect(html).toContain("Public Exposure 已禁用");
  });

  it("does not infer health from configuration and states per-action public confirmation", () => {
    const html = renderV06ProductPage({
      deployment_id: "dep-a",
      effective_tenant: "tenant-a",
      public_exposure_enabled: true,
      ingress_provider: "cloudflare",
      approved_cell_ingress_identity_ref: "guard-a",
      capabilities: [{
        label: "Ingress",
        configured: true,
        qualification: "QUALIFIED",
        health: "UNAVAILABLE",
        profile_ref: "cf-profile-01",
        evidence_ref: "evidence-01",
      }],
    });
    expect(html).toContain("不可用");
    expect(html).not.toContain("已资格化 / 可用</td>");
    expect(html).toContain("每次发布仍必须进行显式确认");
  });

  it("accepts only projection facts; there is no secret/path/raw-command surface in page input", () => {
    const html = renderV06ProductPage({
      deployment_id: "dep-a",
      effective_tenant: "tenant-a",
      public_exposure_enabled: false,
      capabilities: [],
    });
    expect(html).not.toMatch(/api.?token|password|nfs.?path|proxy.?command/i);
  });
});
