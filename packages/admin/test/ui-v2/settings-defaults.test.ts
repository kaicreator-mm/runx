import { describe, expect, it } from "vitest";
import {
  parseSubmitDefaultsSettings, renderSubmitDefaultsSettings, submitDefaultsDefinition,
  SUBMIT_DEFAULTS_FORM_REVISION,
} from "../../src/ui-v2/settings/submit-defaults.ts";

const providers = [{ name: "aliyun" }, { name: "tencent" }, { name: "aliyun" }];
const valid = {
  _csrf: "c", _form_revision: SUBMIT_DEFAULTS_FORM_REVISION,
  provider: "aliyun", regions: "cn-shanghai, ap-southeast-1",
};
const render = (role: string, authVia: "session" | "token" = "session") => renderSubmitDefaultsSettings({
  providers, role, authVia, csrf: "csrf",
  defaults: { provider: "aliyun", regions: ["cn-shanghai"] },
});

describe("UX03 Settings real SSR migration", () => {
  it("rendering a real Admin setting preserves action, fields, current values and CSRF", () => {
    const html = render("admin");
    expect(html).toContain('action="/settings/defaults"');
    expect(html).toContain('name="provider"');
    expect(html).toContain('name="regions"');
    expect(html).toContain('value="cn-shanghai"');
    expect(html).toContain('name="_csrf"');
    expect(html).toContain('value="csrf"');
    expect(html).toContain('value="aliyun" selected');
    expect(html).toContain("保存设置");
  });
  it("read-only viewer and bearer-only admin cannot submit an HTML session form", () => {
    for (const html of [render("viewer"), render("operator"), render("admin", "token")]) {
      expect(html).not.toContain('type="submit"');
      expect(html).not.toContain('name="_csrf"');
      expect(html).toContain("仅具有交互式会话的管理员");
    }
  });
  it("provider choices are real configured backends, deduplicated, not fabricated", () => {
    const empty = submitDefaultsDefinition([]);
    expect(empty.fields[0]?.kind).toBe("select");
    if (empty.fields[0]?.kind !== "select") throw Error("expected select");
    expect(empty.fields[0].options).toHaveLength(0);
    expect(renderSubmitDefaultsSettings({
      providers: [], role: "viewer", authVia: "session", csrf: "",
      defaults: { provider: "", regions: [] },
    })).not.toContain('value="tencent"');
    const known = submitDefaultsDefinition(providers).fields[0];
    if (known?.kind !== "select") throw Error("expected select");
    expect(known.options.map((p) => p.value)).toEqual(["aliyun", "tencent"]);
  });
  it("invalid stored provider is disclosed without introducing a fabricated valid option", () => {
    const html = renderSubmitDefaultsSettings({
      providers, role: "admin", authVia: "session", csrf: "token",
      defaults: { provider: "<stale>", regions: [] },
    });
    expect(html).toContain("已不在可用列表");
    expect(html).toContain("&lt;stale&gt;");
    expect(html).not.toContain('value="<stale>"');
  });
  it("preserves provider/regions save contract via typed view input", () => {
    expect(parseSubmitDefaultsSettings(providers, valid)).toEqual({
      ok: true, value: { provider: "aliyun", regions: ["cn-shanghai", "ap-southeast-1"] },
    });
    expect(parseSubmitDefaultsSettings(providers, {
      _csrf: "c", _form_revision: SUBMIT_DEFAULTS_FORM_REVISION,
      provider: "", regions: "",
    })).toEqual({ ok: true, value: { provider: "", regions: [] } });
  });
  it("keeps legacy versionless Admin POST compatible without weakening validation", () => {
    const { _form_revision: _old, ...legacy } = valid;
    expect(parseSubmitDefaultsSettings(providers, legacy)).toEqual({ ok: true, value: { provider: "aliyun", regions: ["cn-shanghai", "ap-southeast-1"] } });
    expect(parseSubmitDefaultsSettings(providers, { ...legacy, tenant: "foreign" })).toEqual({ ok: false, code: "unknown_field" });
  });
  it("rejects stale form, provider forgery and unexpected tenant fields", () => {
    expect(parseSubmitDefaultsSettings(providers, { ...valid, _form_revision: "old" }))
      .toEqual({ ok: false, code: "stale_form" });
    expect(parseSubmitDefaultsSettings(providers, { ...valid, provider: "invented" }))
      .toEqual({ ok: false, code: "invalid_value" });
    expect(parseSubmitDefaultsSettings(providers, { ...valid, tenant: "other" }))
      .toEqual({ ok: false, code: "unknown_field" });
  });
  it("stale stored provider requires explicit owner confirmation before replacement", () => {
    const shown = renderSubmitDefaultsSettings({
      providers, role: "admin", authVia: "session", csrf: "csrf",
      defaults: { provider: "retired", regions: [] },
    });
    expect(shown).toContain('name="confirm_replace_stale"');
    expect(shown).toContain("我确认替换当前已失效的云厂商配置");
    expect(parseSubmitDefaultsSettings(providers, { ...valid, provider: "" }, "retired"))
      .toEqual({ ok: false, code: "confirmation_required" });
    expect(parseSubmitDefaultsSettings(providers, { ...valid, provider: "", confirm_replace_stale: "on" }, "retired"))
      .toEqual({ ok: true, value: { provider: "", regions: ["cn-shanghai", "ap-southeast-1"] } });
  });
  it("rejects oversized and nested field values (prevents unsafe persistence)", () => {
    expect(parseSubmitDefaultsSettings(providers, { ...valid, regions: "x".repeat(1025) }))
      .toEqual({ ok: false, code: "out_of_range" });
    expect(parseSubmitDefaultsSettings(providers, { ...valid, provider: ["aliyun", "tencent"] }))
      .toEqual({ ok: false, code: "invalid_type" });
  });
});
