/** Safe SSR HTML for the UX02 view form contract, no backend authority. */
import { activeFormFields, assertFormDefinition } from "./schema.ts";
import type { FormDefinition, FormField } from "./schema.ts";

export interface RenderFormOptions {
  action: string;
  csrfToken: string;
  /** Caller already verified role/capability. False removes submit UI. */
  canSubmit: boolean;
  submitLabel?: string;
  disabledReason?: string;
  values?: Readonly<Record<string, unknown>>;
  /** Human-readable UI messages; escaped before placement in HTML. */
  errors?: Readonly<Record<string, string>>;
  /** Optional server-side, NON-MUTATING, authenticated POST preview endpoint for no-JS. */
  previewAction?: string;
}

const ACTION = /^\/(?!\/)[a-zA-Z0-9/_-]+$/;

export function formEsc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fieldValue(field: FormField, values: Readonly<Record<string, unknown>>): string {
  // No reflected value in HTML for secret references, even when the caller supplies one.
  if (field.kind === "secret-ref" || field.kind === "password" || field.kind === "secret-textarea") return "";
  const raw = values[field.name];
  return typeof raw === "string" ? raw : "";
}

function fieldControl(field: FormField, values: Readonly<Record<string, unknown>>, disabled: boolean): string {
  const id = `ux-${field.name}`;
  const name = formEsc(field.name);
  const describedBy = `${id}-help`;
  const required = field.required && field.kind !== "checkbox" ? " required" : "";
  const disabledAttr = disabled ? " disabled" : "";
  const aria = ` aria-describedby="${describedBy}\"`;
  const value = fieldValue(field, values);
  if (field.kind === "select") {
    return `<select id="${id}" name="${name}"${aria}${required}${disabledAttr}>
      <option value="">${formEsc(field.emptyLabel ?? "请选择")}</option>${field.options.map((o) =>
        `<option value="${formEsc(o.value)}"${o.value === value ? " selected" : ""}>${formEsc(o.label)}</option>`
      ).join("")}</select>`;
  }
  if (field.kind === "checkbox") {
    const raw = values[field.name];
    const checked = raw === true || raw === "true" || raw === "on";
    return `<input type="checkbox" id="${id}" name="${name}" value="true"${aria}${checked ? " checked" : ""}${disabledAttr}>`;
  }
  if (field.kind === "secret-textarea") {
    return `<textarea id="${id}" name="${name}"${aria}${required}${disabledAttr} autocomplete="off" spellcheck="false" data-secret-textarea${field.maxLength !== undefined ? ` maxlength="${field.maxLength}"` : ""}></textarea>`;
  }
  if (field.kind === "textarea") {
    return `<textarea id="${id}" name="${name}"${aria}${required}${disabledAttr}${field.maxLength !== undefined ? ` maxlength="${field.maxLength}"` : ""}>${formEsc(value)}</textarea>`;
  }
  if (field.kind === "integer" || field.kind === "decimal") {
    const step = field.kind === "integer" ? "1" : field.step === undefined ? "any" : String(field.step);
    return `<input type="number" step="${step}" id="${id}" name="${name}"${aria}${required}${disabledAttr} value="${formEsc(value)}"${field.min !== undefined ? ` min="${field.min}"` : ""}${field.max !== undefined ? ` max="${field.max}"` : ""}>`;
  }
  if (field.kind === "password") {
    return `<input type="password" id="${id}" name="${name}"${aria}${required}${disabledAttr} value="" autocomplete="new-password" minlength="${field.minLength ?? 0}"${field.maxLength !== undefined ? ` maxlength="${field.maxLength}"` : ""}>`;
  }
  if (field.kind === "secret-ref") {
    return `<input type="text" id="${id}" name="${name}"${aria}${required}${disabledAttr} value="" autocomplete="off" spellcheck="false" placeholder="secret:reference" data-secret-ref>`;
  }
  if (field.kind === "text") {
    return `<input type="text" id="${id}" name="${name}"${aria}${required}${disabledAttr} value="${formEsc(value)}"${field.maxLength !== undefined ? ` maxlength="${field.maxLength}"` : ""}>`;
  }
  throw new Error("unsupported form field kind");
}

/**
 * Reusable input controls for a legacy SSR route that must retain its exact
 * POST/CSRF/idempotency wire protocol. Does not insert nested forms or metadata.
 */
export function renderDynamicFields(
  form: FormDefinition,
  options: Pick<RenderFormOptions, "values" | "canSubmit" | "errors">,
): string {
  assertFormDefinition(form);
  const values = options.values ?? {};
  const active = new Set(activeFormFields(form, values).map((f) => f.name));
  const controls = form.fields.map((field) => {
    const enabled = options.canSubmit && active.has(field.name);
    const condition = field.showWhen;
    const conditionAttr = condition
      ? ` data-when-field="${formEsc(condition.field)}" data-when-equals="${formEsc(condition.equals)}"`
      : "";
    const hidden = condition && !active.has(field.name) ? " hidden" : "";
    const error = options.errors?.[field.name];
    const help = field.help ? formEsc(field.help) : "";
    // Caller-supplied text is never interpreted as HTML.
    return `<div class="ux-form-field"${conditionAttr}${hidden}>
      <label class="ux-form-label" for="ux-${field.name}">${formEsc(field.label)}${field.required ? ' <span aria-hidden="true">*</span>' : ""}</label>
      ${fieldControl(field, values, !enabled)}
      <p class="ux-form-help" id="ux-${field.name}-help">${help}</p>
      ${error ? `<p class="ux-form-error" role="alert">${formEsc(error)}</p>` : ""}
    </div>`;
  }).join("");
  return controls;
}

export function renderDynamicForm(form: FormDefinition, options: RenderFormOptions): string {
  assertFormDefinition(form);
  if (!ACTION.test(options.action) || (options.previewAction !== undefined && !ACTION.test(options.previewAction))) {
    throw new Error("invalid internal form action");
  }
  if (options.canSubmit && !options.csrfToken) throw new Error("CSRF token is required for a mutable form");
  const controls = renderDynamicFields(form, options);
  const hasConditions = form.fields.some((field) => field.showWhen);
  const disabledNotice = !options.canSubmit
    ? `<p class="ux-form-disabled" role="status">${formEsc(options.disabledReason ?? "当前身份或资源状态不允许提交")}</p>`
    : "";
  const submit = options.canSubmit ? `<button class="ux-button ux-button-primary" type="submit">${formEsc(options.submitLabel ?? "提交")}</button>` : "";
  const noJs = options.canSubmit && hasConditions
    ? options.previewAction
      ? `<noscript><p class="ux-form-help">修改选项后点击“更新字段”，再提交最终请求。</p></noscript><button class="ux-button ux-button-secondary" type="submit" formaction="${formEsc(options.previewAction)}" formmethod="post">更新字段</button>`
      : `<noscript><p class="ux-form-error">当前表单含条件字段；不启用 JavaScript 时请使用支持服务端字段更新的入口。</p></noscript>`
    : "";
  const revision = options.canSubmit ? `<input type="hidden" name="_form_revision" value="${formEsc(form.revision)}">` : "";
  const csrf = options.canSubmit ? `<input type="hidden" name="_csrf" value="${formEsc(options.csrfToken)}">` : "";
  return `<form class="ux-form" method="post" action="${formEsc(options.action)}" data-ux-form="${formEsc(form.id)}" data-ux-can-submit="${options.canSubmit ? "true" : "false"}" novalidate>
    <h2 class="ux-form-title">${formEsc(form.title)}</h2>
    ${csrf}${revision}
    ${controls}
    <p class="ux-form-help" role="status" aria-live="polite" data-ux-warning></p>
    ${disabledNotice}
    <div class="ux-form-actions">${noJs}${submit}</div>
  </form>`;
}

/** Deliberately scoped and plain CSS: inherits site tokens, works without JS. */
export const DYNAMIC_FORM_CSS = `
.ux-form { width:100%; max-width:760px; display:grid; gap:16px; }
.ux-form-title { margin:0; font-size:1.125rem; line-height:1.4; }
.ux-form-field { min-width:0; display:grid; gap:6px; }
.ux-form-field[hidden] { display:none !important; }
.ux-form-label { font-weight:600; }
.ux-form-field input:not([type=checkbox]), .ux-form-field textarea, .ux-form-field select {
  width:100%; min-width:0; min-height:40px; font:inherit; padding:8px 10px;
  border:1px solid var(--border,#64748b); border-radius:8px;
  background:var(--panel,#fff); color:var(--text,#111827);
}
.ux-form-field textarea { min-height:96px; resize:vertical; }
.ux-form-field :focus-visible, .ux-button:focus-visible { outline:3px solid var(--accent,#2563eb); outline-offset:2px; }
.ux-form-help { margin:0; font-size:.875rem; color:var(--muted,#64748b); overflow-wrap:anywhere; }
.ux-form-error { margin:0; color:var(--bad,#b91c1c); font-weight:600; overflow-wrap:anywhere; }
.ux-form-actions { display:flex; gap:8px; flex-wrap:wrap; }
.ux-button { min-height:40px; font:inherit; padding:8px 16px; border-radius:8px; cursor:pointer; }
.ux-button-primary { border:1px solid var(--accent,#2563eb); background:var(--accent,#2563eb); color:#fff; }
.ux-button-secondary { border:1px solid var(--border,#64748b); background:transparent; color:var(--text,#111827); }
.ux-form-disabled { margin:0; color:var(--muted,#64748b); }
@media (max-width:390px) { .ux-form-actions > .ux-button { width:100%; } }
`;

/**
 * Optional progressive enhancement: follow descriptor condition attributes.
 * Hidden conditional values are retained in memory, but not submitted while
 * disabled; the aria-live message explains this instead of silently dropping.
 * An actual server validator MUST independently reject forged/stale values.
 */
export const DYNAMIC_FORM_CLIENT_JS = `<script>
(function () {
  "use strict";
  function update(form) {
    var fields = Array.from(form.querySelectorAll(".ux-form-field[data-when-field]"));
    var canSubmit = form.getAttribute("data-ux-can-submit") === "true";
    // Parent conditions may nest; resolve in descriptor order to a fixed point.
    for (var pass = 0; pass < fields.length + 1; pass++) {
      var changed = false;
      fields.forEach(function (area) {
        var name = area.getAttribute("data-when-field");
        var expected = area.getAttribute("data-when-equals");
        var parent = Array.from(form.elements).find(function (input) { return input.name === name; });
        var parentArea = parent && parent.closest(".ux-form-field");
        var parentEnabled = parent && !parent.disabled && !(parentArea && parentArea.hidden);
        var actual = parent && parent.type === "checkbox" ? (parent.checked ? "true" : "false") : (parent ? parent.value : "");
        var show = !!parentEnabled && actual === expected;
        if (area.hidden === show) { area.hidden = !show; changed = true; }
        area.querySelectorAll("input,select,textarea").forEach(function (input) {
          var allow = show && canSubmit;
          if (input.disabled === allow) { input.disabled = !allow; changed = true; }
        });
      });
      if (!changed) break;
    }
    var retained = fields.some(function (area) {
      return area.hidden && Array.from(area.querySelectorAll("input,select,textarea")).some(function (input) {
        return input.type === "checkbox" ? input.checked : !!input.value;
      });
    });
    var notice = form.querySelector("[data-ux-warning]");
    if (notice) notice.textContent = retained ? "部分条件字段暂不可用，其原有输入不会提交；重新选择条件可恢复。" : "";
  }
  document.addEventListener("change", function (event) {
    var node = event.target;
    var form = node && node.closest && node.closest("form[data-ux-form]");
    if (form) update(form);
  });
  document.querySelectorAll("form[data-ux-form]").forEach(update);
})();
</script>`;
