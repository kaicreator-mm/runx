/** UX03-IAM: creation-form view model, never owns identity or tenant authority. */
import { parseFormSubmission } from "../forms/schema.ts";
import type { FormDefinition } from "../forms/schema.ts";
import { DYNAMIC_FORM_CSS, formEsc, renderDynamicForm } from "../forms/render.ts";

export const NEW_USER_REVISION = "new-user-ui-v2-r1";
const ROLES = ["viewer", "operator", "admin"] as const;

export const newUserDefinition: FormDefinition = {
  id: "new_user",
  revision: NEW_USER_REVISION,
  title: "新建用户",
  fields: [
    { name: "username", label: "用户名", kind: "text", required: true, maxLength: 128 },
    { name: "password", label: "初始密码", kind: "password", required: true, minLength: 8, maxLength: 256,
      help: "密码只用于此次提交，不会回填到页面或浏览器存储。" },
    { name: "role", label: "角色", kind: "select", required: true, options: [
      { value: "viewer", label: "观察者（只读）" },
      { value: "operator", label: "操作员（可管理任务与资源）" },
      { value: "admin", label: "管理员（可管理账户与权限）" },
    ] },
  ],
};

export function renderCreateUserForm(input: {
  role: string;
  authVia: "session" | "token";
  csrf: string;
  tenant: string;
}): string {
  const canSubmit = input.role === "admin" && input.authVia === "session";
  const html = renderDynamicForm(newUserDefinition, {
    action: "/users", csrfToken: canSubmit ? input.csrf : "", canSubmit,
    disabledReason: "仅具有交互式会话的管理员可以创建用户。",
    submitLabel: "创建用户",
    values: { role: "viewer" },
  });
  return `<section class="ux-new-user">
    <p class="muted">新用户只属于当前租户：<strong>${formEsc(input.tenant)}</strong>。不能在此表单选择或扩大租户范围。</p>
    <style>${DYNAMIC_FORM_CSS}</style>
    ${html}
  </section>`;
}

export function parseNewUserForm(body: Record<string, unknown>):
  | { ok: true; value: { username: string; password: string; role: typeof ROLES[number] } }
  | { ok: false; code: string } {
  const parsed = parseFormSubmission(newUserDefinition, body);
  if (!parsed.ok) return { ok: false, code: parsed.errors[0]?.code ?? "invalid_value" };
  const username = parsed.values["username"];
  const password = parsed.values["password"];
  const role = parsed.values["role"];
  if (!username || !password || !ROLES.some((r) => r === role)) {
    return { ok: false, code: "invalid_value" };
  }
  return { ok: true, value: { username, password, role: role as typeof ROLES[number] } };
}
