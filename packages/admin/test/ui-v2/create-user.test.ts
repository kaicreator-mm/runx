import { describe, expect, it } from "vitest";
import { NEW_USER_REVISION, parseNewUserForm, renderCreateUserForm } from "../../src/ui-v2/administration/create-user.ts";

const base = {
  _csrf: "csrf", _form_revision: NEW_USER_REVISION,
  username: "new-operator", password: "correct horse staple", role: "operator",
};

describe("UX03 Admin IAM — tenant-pinned new-user form", () => {
  it("renders actual admin route, non-reflecting password and scoped tenant", () => {
    const html = renderCreateUserForm({
      role: "admin", authVia: "session", csrf: "real", tenant: "tenant-one",
    });
    expect(html).toContain('action="/users"');
    expect(html).toContain('name="username"');
    expect(html).toContain('name="password"');
    expect(html).toContain('type="password"');
    expect(html).toContain('autocomplete="new-password"');
    expect(html).toContain('name="_csrf"');
    expect(html).toContain("tenant-one");
    expect(html).not.toContain('name="tenant"');
    expect(html).toContain('value="viewer" selected');
  });
  it("never renders caller supplied password literal", () => {
    const html = renderCreateUserForm({
      role: "admin", authVia: "session", csrf: "token", tenant: '<svg onload="alert(1)">',
    });
    expect(html).not.toContain('<svg onload="alert(1)">');
    expect(html).toContain("&lt;svg");
  });
  it("viewer and admin bearer access provide no HTML mutation affordances", () => {
    for (const input of [
      { role: "viewer", authVia: "session" as const, csrf: "csrf", tenant: "default" },
      { role: "admin", authVia: "token" as const, csrf: "csrf", tenant: "default" },
    ]) {
      const html = renderCreateUserForm(input);
      expect(html).not.toContain('type="submit"');
      expect(html).not.toContain('name="_csrf"');
    }
  });
  it("validates role, password bounds and schema version", () => {
    expect(parseNewUserForm(base)).toEqual({
      ok: true, value: { username: "new-operator", password: "correct horse staple", role: "operator" },
    });
    for (const invalid of [
      { ...base, role: "root" },
      { ...base, password: "short" },
      { ...base, password: "x".repeat(257) },
      { ...base, username: "" },
      { ...base, _form_revision: "old" },
      { ...base, tenant: "foreign" },
      { ...base, password: ["password1", "password2"] },
    ]) {
      expect(parseNewUserForm(invalid).ok, JSON.stringify({ ...invalid, password: "[redacted]" })).toBe(false);
    }
  });
});
