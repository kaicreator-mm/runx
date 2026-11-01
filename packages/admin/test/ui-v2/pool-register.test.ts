import { describe, expect, it } from "vitest";
import {
  POOL_REGISTRATION_REVISION, parsePoolRegistration,
  renderPoolRegistrationForm,
} from "../../src/ui-v2/resources/pool-register.ts";

const fields = {
  _csrf: "real-csrf", _form_revision: POOL_REGISTRATION_REVISION,
  node_id: "pool-a", cpu: "4", memory_gib: "8.5",
  arch: "x86_64", region: "",
};

describe("UX03 fixed-pool registration and decimal engine", () => {
  it("renders actual POST with safe labels, fractional memory and CP readiness warning", () => {
    const html = renderPoolRegistrationForm({ role: "operator", authVia: "session", csrf: "token" });
    expect(html).toContain('action="/pool/register"');
    expect(html).toContain('name="_csrf"');
    expect(html).toContain('name="memory_gib"');
    expect(html).toContain('step="0.5"');
    expect(html).toContain('min="1"');
    expect(html).toContain("注册不等于 Agent 已在线");
    expect(html).toContain("注册节点");
  });
  it("viewer and bearer-only operator have no write controls or CSRF reflection", () => {
    for (const input of [
      { role: "viewer", authVia: "session" as const, csrf: "secret" },
      { role: "operator", authVia: "token" as const, csrf: "secret" },
    ]) {
      const html = renderPoolRegistrationForm(input);
      expect(html).not.toContain('type="submit"');
      expect(html).not.toContain('name="_csrf"');
      expect(html).toContain("仅具有交互式会话");
    }
  });
  it("normalizes capacity and preserves existing CP registration shape", () => {
    expect(parsePoolRegistration(fields)).toEqual({
      ok: true, value: {
        node_id: "pool-a", name: "pool-a", arch: "x86_64",
        cpu_total: 4, memory_gib_total: 8.5, region: null,
      },
    });
  });
  it("accepts a legacy versionless POST through the same strict validation", () => {
    const { _form_revision: _rev, ...legacy } = fields;
    expect(parsePoolRegistration(legacy)).toMatchObject({
      ok: true, value: { node_id: "pool-a", memory_gib_total: 8.5 },
    });
  });
  it("rejects unknown/duplicate or invalid fields before CP calls", () => {
    for (const body of [
      { ...fields, tenant: "foreign" },
      { ...fields, cpu: ["4", "5"] },
      { ...fields, cpu: "1.5" },
      { ...fields, memory_gib: "0.2" },
      { ...fields, memory_gib: "8.25" },
      { ...fields, memory_gib: "Infinity" },
      { ...fields, node_id: "" },
      { ...fields, _form_revision: "old" },
    ]) {
      expect(parsePoolRegistration(body).ok, JSON.stringify(body)).toBe(false);
    }
  });
  it("supports valid half-GiB increments and refuses negative or unsafe values", () => {
    for (const mem of ["1", "1.5", "4.5", "12"]) {
      expect(parsePoolRegistration({ ...fields, memory_gib: mem }).ok).toBe(true);
    }
    for (const mem of ["-1", "1e3", "NaN", "0", "1.25"]) {
      expect(parsePoolRegistration({ ...fields, memory_gib: mem }).ok).toBe(false);
    }
  });
});
