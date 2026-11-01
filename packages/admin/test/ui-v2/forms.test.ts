import { describe, expect, it } from "vitest";
import { activeFormFields, assertFormDefinition, parseFormSubmission } from "../../src/ui-v2/forms/schema.ts";
import type { FormDefinition } from "../../src/ui-v2/forms/schema.ts";
import {
  DYNAMIC_FORM_CLIENT_JS, DYNAMIC_FORM_CSS, formEsc, renderDynamicForm,
} from "../../src/ui-v2/forms/render.ts";

const definition: FormDefinition = {
  id: "worker_profile",
  revision: "ui-v2-r1",
  title: "配置 Worker",
  fields: [
    {
      name: "backend", label: "执行后端", kind: "select", required: true,
      options: [{ value: "local", label: "本地" }, { value: "cloud", label: "云资源" }],
    },
    { name: "name", label: "名称", kind: "text", required: true, maxLength: 40 },
    { name: "cpu", label: "vCPU", kind: "integer", required: true, min: 1, max: 32, showWhen: { field: "backend", equals: "cloud" } },
    { name: "enable_proxy", label: "使用代理", kind: "checkbox" },
    {
      name: "proxy", label: "代理凭据引用", kind: "secret-ref",
      showWhen: { field: "enable_proxy", equals: "true" },
    },
  ],
};

const base = { _csrf: "csrf", _form_revision: "ui-v2-r1", backend: "local", name: "runner" };
const render = (canSubmit = true, values: Readonly<Record<string, unknown>> = base) =>
  renderDynamicForm(definition, {
    action: "/workers/configure", csrfToken: "s<&'\"", canSubmit, values,
    submitLabel: "检查并提交",
    disabledReason: "权限不足",
  });

describe("UX02 descriptor admission", () => {
  it("accepts a bounded trusted schema and computes conditional visibility", () => {
    expect(() => assertFormDefinition(definition)).not.toThrow();
    expect(activeFormFields(definition, base).map((f) => f.name)).toEqual(["backend", "name", "enable_proxy"]);
    expect(activeFormFields(definition, { ...base, backend: "cloud", enable_proxy: "true" }).map((f) => f.name))
      .toEqual(["backend", "name", "cpu", "enable_proxy", "proxy"]);
  });
  it("rejects duplicate field names and unknown condition parents", () => {
    expect(() => assertFormDefinition({ ...definition, fields: [...definition.fields, definition.fields[0]!] }))
      .toThrow(/field name/);
    expect(() => assertFormDefinition({ ...definition, fields: [
      { name: "child", label: "child", kind: "text", showWhen: { field: "unknown", equals: "yes" } },
    ] })).toThrow(/condition parent/);
  });
  it("rejects cyclic conditions, wrong option and malformed bounds", () => {
    expect(() => assertFormDefinition({ ...definition, fields: [
      { name: "a", label: "a", kind: "checkbox", showWhen: { field: "b", equals: "true" } },
      { name: "b", label: "b", kind: "checkbox", showWhen: { field: "a", equals: "true" } },
    ] })).toThrow(/condition cycle/);
    expect(() => assertFormDefinition({ ...definition, fields: [
      { name: "child", label: "child", kind: "text", showWhen: { field: "backend", equals: "missing" } },
      definition.fields[0]!,
    ] })).toThrow(/condition option/);
    expect(() => assertFormDefinition({ ...definition, fields: [
      { name: "bad", label: "bad", kind: "integer", min: 9, max: 1 },
    ] })).toThrow(/integer bounds/);
    expect(() => assertFormDefinition({ ...definition, fields: [
      { name: "bad", label: "bad", kind: "select", options: [{ value: "x", label: "x" }, { value: "x", label: "y" }] },
    ] })).toThrow(/option/);
  });
  it("accepts existing camelCase protocol fields without allowing unsafe names", () => {
    expect(() => assertFormDefinition({
      id: "woodpecker_connection", revision: "r1", title: "CI",
      fields: [{ name: "serverUrl", kind: "text", label: "Server URL" },
        { name: "preProvisionedTokens", kind: "secret-textarea", label: "Agent secrets" }],
    })).not.toThrow();
    expect(() => assertFormDefinition({
      id: "bad", revision: "r1", title: "Bad",
      fields: [{ name: "server-url", kind: "text", label: "Bad" }],
    })).toThrow(/field name/);
  });
  it("rejects reserved name and invalid descriptor ids", () => {
    expect(() => assertFormDefinition({ ...definition, id: "X <img>" })).toThrow();
    expect(() => assertFormDefinition({ ...definition, fields: [{ name: "csrf", label: "x", kind: "text" }] })).toThrow();
  });
});

describe("UX02 form projection boundary", () => {
  it("accepts only visible values and normalizes safe booleans", () => {
    const parsed = parseFormSubmission(definition, { ...base, enable_proxy: "on" });
    expect(parsed).toEqual({ ok: true, values: { backend: "local", name: "runner", enable_proxy: "true" } });
    expect(parseFormSubmission(definition, { ...base, backend: "cloud", cpu: "4", enable_proxy: "false" }))
      .toEqual({ ok: true, values: { backend: "cloud", name: "runner", cpu: "4", enable_proxy: "false" } });
  });
  it("rejects old form revision before any value admission", () => {
    expect(parseFormSubmission(definition, { ...base, _form_revision: "old" })).toEqual({
      ok: false, errors: [{ field: "_form_revision", code: "stale_form" }],
    });
  });
  it("rejects unknown fields and inactive forged fields (no silent drop)", () => {
    const result = parseFormSubmission(definition, { ...base, tenant: "foreign", cpu: "32" });
    expect(result.ok).toBe(false);
    if (result.ok) throw Error("expected invalid");
    expect(result.errors).toContainEqual({ field: "tenant", code: "unknown_field" });
    expect(result.errors).toContainEqual({ field: "cpu", code: "inactive_field" });
  });
  it("rejects stale enum options and unsafe numeric values", () => {
    expect(parseFormSubmission(definition, { ...base, backend: "old-cloud" }))
      .toMatchObject({ ok: false, errors: [{ field: "backend", code: "invalid_value" }] });
    for (const cpu of ["0", "33", "1.5", "1e9", "9007199254740993", "Infinity"]) {
      const result = parseFormSubmission(definition, { ...base, backend: "cloud", cpu });
      expect(result.ok, cpu).toBe(false);
    }
  });
  it("rejects type confusion (duplicate URL form key arrays and nested objects)", () => {
    expect(parseFormSubmission(definition, { ...base, backend: ["local", "cloud"] }))
      .toMatchObject({ ok: false, errors: [{ field: "backend", code: "invalid_type" }] });
    expect(parseFormSubmission(definition, { ...base, name: { toString: "inject" } }))
      .toMatchObject({ ok: false, errors: [{ field: "name", code: "invalid_type" }] });
  });
  it("rejects missing required values and excessive text", () => {
    expect(parseFormSubmission(definition, { ...base, name: "" }))
      .toMatchObject({ ok: false, errors: [{ field: "name", code: "required" }] });
    expect(parseFormSubmission(definition, { ...base, name: "x".repeat(41) }))
      .toMatchObject({ ok: false, errors: [{ field: "name", code: "out_of_range" }] });
  });
  it("accepts only secret references, not literal credential bytes", () => {
    const enabled = { ...base, enable_proxy: "true", proxy: "secret:ecf/proxy-key" };
    expect(parseFormSubmission(definition, enabled)).toMatchObject({
      ok: true, values: { proxy: "secret:ecf/proxy-key" },
    });
    expect(parseFormSubmission(definition, { ...enabled, proxy: "AKIA-not-a-reference" }))
      .toMatchObject({ ok: false, errors: [{ field: "proxy", code: "invalid_value" }] });
  });
});

describe("UX02 SSR security and interaction", () => {
  it("escapes all text and prevents sensitive refs from HTML reflection", () => {
    const html = renderDynamicForm({
      ...definition, title: "Hello <script>alert(1)</script>",
      fields: definition.fields.map((f) => f.name === "name" ? { ...f, label: "<img onerror=x>", help: "<svg>" } : f),
    }, {
      action: "/workers/configure", csrfToken: "<csrf&>", canSubmit: true,
      values: { ...base, name: "\" onfocus=\"alert(1)", enable_proxy: "true", proxy: "secret:private/really-secret" },
      errors: { name: "<script>bad</script>" },
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img onerror=x>");
    expect(html).not.toContain("secret:private/really-secret");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&quot; onfocus=&quot;");
    expect(html).toContain('name="_csrf"');
    expect(html).toContain('name="_form_revision"');
    expect(html).toContain('role="alert"');
  });
  it("omits all mutation affordances when no permission; client cannot grant access", () => {
    const html = render(false);
    expect(html).not.toContain('type="submit"');
    expect(html).not.toContain('name="_csrf"');
    expect(html).toContain("权限不足");
    expect(html).toContain('disabled');
  });
  it("rejects external or scheme-relative form actions and missing CSRF", () => {
    for (const action of ["https://evil.test/post", "//evil.test/post", "/foo?next=x", "javascript:alert(1)"]) {
      expect(() => renderDynamicForm(definition, { action, csrfToken: "test", canSubmit: true }))
        .toThrow(/invalid internal form action/);
    }
    expect(() => renderDynamicForm(definition, { action: "/safe", csrfToken: "", canSubmit: true }))
      .toThrow(/CSRF/);
  });
  it("keeps a native POST path, field labels, scriptless warning and responsive CSS", () => {
    const html = render();
    expect(html).toContain('method="post"');
    expect(html).toContain('aria-describedby="ux-name-help"');
    expect(html).toContain('for="ux-name"');
    expect(html).toContain("noscript");
    expect(html).toContain('data-when-field="backend"');
    expect(DYNAMIC_FORM_CSS).toContain("max-width:390px");
    expect(html).toContain('aria-live="polite"');
    expect(DYNAMIC_FORM_CLIENT_JS).toContain("data-ux-warning");
    expect(formEsc("&<>'\"")).toBe("&amp;&lt;&gt;&#39;&quot;");
  });
});
