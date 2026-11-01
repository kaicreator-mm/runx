import { describe, expect, it } from "vitest";
import { IMAGE_REGISTER_REVISION, imageRegisterDefinition, parseImageRegister, renderImageRegister } from "../../src/ui-v2/images/register.ts";

const providers = [{ name: "aliyun" }, { name: "tencent" }, { name: "aliyun" }];
const form = { _csrf: "csrf", _form_revision: IMAGE_REGISTER_REVISION, provider: "aliyun", region: "cn-hongkong", image_id: "img-existing" };

describe("UX03 image registration bound to actual provider capability", () => {
  it("renders known provider choices, exact POST and session CSRF", () => {
    const html = renderImageRegister({ providers, role: "admin", authVia: "session", csrf: "real" });
    expect(html).toContain('action="/images/register"');
    expect(html).toContain('name="_csrf"');
    expect(html).toContain('name="image_id"');
    expect(html).toContain('value="aliyun"');
    expect(html).toContain('value="tencent"');
    expect((html.match(/value="aliyun"/g) ?? []).length).toBe(1);
  });
  it("fails closed with no configured cloud account; no fake provider options", () => {
    const html = renderImageRegister({ providers: [], role: "admin", authVia: "session", csrf: "token" });
    expect(html).not.toContain('type="submit"');
    expect(html).toContain("没有可用云厂商");
    expect(html).not.toContain('value="aliyun"');
    expect(imageRegisterDefinition([]).fields[0]?.kind).toBe("select");
  });
  it("viewer and token-only sessions cannot write", () => {
    for (const [role, authVia] of [["viewer","session"],["admin","token"]] as const) {
      const html = renderImageRegister({ providers, role, authVia, csrf: "csrf" });
      expect(html).not.toContain('type="submit"');
      expect(html).not.toContain('name="_csrf"');
    }
  });
  it("validates existing POST wire fields, even without UI version metadata", () => {
    expect(parseImageRegister(providers, form)).toEqual({
      ok: true, value: { provider: "aliyun", region: "cn-hongkong", image_id: "img-existing" },
    });
    const { _form_revision: _, ...legacy } = form;
    expect(parseImageRegister(providers, legacy).ok).toBe(true);
  });
  it("rejects unknown provider, invalid revision, unexpected fields and type confusion", () => {
    for (const input of [
      { ...form, provider: "not-configured" },
      { ...form, _form_revision: "old" },
      { ...form, tenant: "foreign" },
      { ...form, image_id: "" },
      { ...form, region: "x".repeat(97) },
      { ...form, provider: ["aliyun","tencent"] },
    ]) {
      expect(parseImageRegister(providers, input).ok).toBe(false);
    }
  });
});
