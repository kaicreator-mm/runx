/**
 * SEP04-C user-create follow-up (#784).
 * The form schema is served by the identity authority; this module only
 * renders it and submits through the same-origin JSON boundary.
 */
import { ApiFailure, requestJson } from "../../api.js";
import { renderUiForm } from "../../form.js";
import type { UiField, UiFormSchema } from "../../form.js";

export interface UserCreateFormWire {
  revision: string;
  fields: readonly UiField[];
}

export interface CreatedIdentityUser {
  username: string;
  role: "viewer" | "operator" | "admin";
  tenant: string;
  disabled: boolean;
  createdAt: string;
}

export function renderCreateUserForm(
  container: HTMLElement,
  csrfToken: string,
  form: UserCreateFormWire,
  onCreated: (user: CreatedIdentityUser) => void,
): void {
  const feedback = document.createElement("p");
  feedback.setAttribute("role", "status");
  const schema: UiFormSchema = {
    id: "identity_create_user",
    title: "创建用户",
    fields: form.fields,
  };
  const rendered = renderUiForm(schema, "创建用户", async (values) => {
    feedback.className = "";
    feedback.textContent = "";
    try {
      const result = await requestJson<{ ok: true; user: CreatedIdentityUser }>("/api/v2/admin/users", {
        method: "POST",
        body: {
          _csrf: csrfToken,
          revision: form.revision,
          username: values.username ?? "",
          password: values.password ?? "",
          role: values.role ?? "",
        },
      });
      feedback.className = "status-good";
      feedback.textContent = "用户 " + result.user.username + " 已创建。";
      rendered.reset();
      onCreated(result.user);
    } catch (error) {
      feedback.className = "error";
      feedback.textContent = error instanceof ApiFailure
        ? "创建失败（" + error.code + "）；请检查输入或刷新用户列表。"
        : "创建结果未知；请重新读取用户列表，不要重复提交。";
    }
  });
  container.append(rendered, feedback);
}
