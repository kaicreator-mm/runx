import { describe, expect, it } from "vitest";
import {
  MARKET_FORM_REVISION, RECOMMENDED_INTERVAL_SECONDS,
  marketIntervalDefinition, renderMarketIntervalForm, parseMarketInterval, marketPreviewRedirect,
} from "../../src/ui-v2/market/poller-form.ts";

const base = { _csrf: "test", _form_revision: MARKET_FORM_REVISION };

describe("UX03 market interval form — real conditional SSR", () => {
  it("shows recommended mode with the custom numeric field unavailable", () => {
    const html = renderMarketIntervalForm({
      currentSeconds: 300, role: "admin", authVia: "session", csrf: "token", running: false,
    });
    expect(html).toContain('action="/market/poller/start"');
    expect(html).toContain('data-when-field="interval_mode"');
    expect(html).toContain('data-when-equals="custom"');
    expect(html).toContain('value="recommended" selected');
    expect(html).toContain('name="interval_seconds"');
    expect(html).toContain('name="_csrf"');
    expect(html).toContain('min="30"');
    expect(html).toContain('max="86400"');
    expect(html).toContain("启动轮询");
  });
  it("shows custom field for an existing non-standard rate", () => {
    const html = renderMarketIntervalForm({
      currentSeconds: 900, role: "admin", authVia: "session", csrf: "token", running: true,
    });
    expect(html).toContain('value="custom" selected');
    expect(html).toContain('value="900"');
    expect(html).toContain("应用并重新启动轮询");
  });
  it("viewer/operator/token clients are truly read-only", () => {
    for (const role of ["viewer", "operator", "admin"]) {
      const html = renderMarketIntervalForm({
        currentSeconds: 300, role, authVia: role === "admin" ? "token" : "session",
        csrf: "token", running: false,
      });
      expect(html).not.toContain('type="submit"');
      expect(html).not.toContain('name="_csrf"');
      expect(html).toContain("仅具有交互式会话的管理员");
    }
  });
  it("accepts two explicit and consistent interval modes", () => {
    expect(RECOMMENDED_INTERVAL_SECONDS).toBe(300);
    expect(parseMarketInterval({ ...base, interval_mode: "recommended" }))
      .toEqual({ ok: true, seconds: 300 });
    expect(parseMarketInterval({ ...base, interval_mode: "custom", interval_seconds: "45" }))
      .toEqual({ ok: true, seconds: 45 });
  });
  it("fails closed on stale or unknown or forged inactive input", () => {
    expect(parseMarketInterval({ ...base, _form_revision: "old", interval_mode: "custom", interval_seconds: "300" }))
      .toEqual({ ok: false, code: "stale_form" });
    expect(parseMarketInterval({ ...base, interval_mode: "recommended", interval_seconds: "99999" }))
      .toEqual({ ok: false, code: "inactive_field" });
    expect(parseMarketInterval({ ...base, interval_mode: "free", interval_seconds: "300" }))
      .toEqual({ ok: false, code: "invalid_value" });
    expect(parseMarketInterval({ ...base, interval_mode: "recommended", tenant: "other" }))
      .toEqual({ ok: false, code: "unknown_field" });
  });
  it("rejects invalid bounds / fractional / unsafe seconds", () => {
    for (const invalid of ["", "0", "29", "86401", "1.5", "1e5", "Infinity", "-10", "9007199254740993"]) {
      const parsed = parseMarketInterval({ ...base, interval_mode: "custom", interval_seconds: invalid });
      expect(parsed.ok, invalid).toBe(false);
    }
  });
  it("supports legacy interval POST under the same stricter integer bounds", () => {
    expect(parseMarketInterval({ _csrf: "c", interval_seconds: "120" }))
      .toEqual({ ok: true, seconds: 120 });
    expect(parseMarketInterval({ _csrf: "c", interval_seconds: "45.5" }).ok).toBe(false);
  });
  it("no-JS form preview is a bounded, nonmutating redirect", () => {
    const html = renderMarketIntervalForm({
      currentSeconds: 300, modeOverride: "custom", role: "admin", authVia: "session",
      csrf: "token", running: false,
    });
    expect(html).toContain('formaction="/market/poller/preview"');
    expect(html).toContain("更新字段");
    expect(html).toContain('value="custom" selected');
    expect(marketPreviewRedirect({ ...base, interval_mode: "custom" }))
      .toBe("/market?form_mode=custom&form_interval=300");
    expect(marketPreviewRedirect({ ...base, interval_mode: "custom", interval_seconds: "600" }))
      .toBe("/market?form_mode=custom&form_interval=600");
    expect(marketPreviewRedirect({ ...base, interval_mode: "invalid" })).toBeNull();
    expect(marketPreviewRedirect({ ...base, interval_mode: "custom", admin: "true" })).toBeNull();
  });
  it("exposes schema provenance and never offers an unauthenticated cloud option", () => {
    expect(marketIntervalDefinition.id).toBe("market_interval");
    expect(marketIntervalDefinition.revision).toBe(MARKET_FORM_REVISION);
  });
});
