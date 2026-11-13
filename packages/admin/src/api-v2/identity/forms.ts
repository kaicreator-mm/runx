/**
 * SEP04-C (#730) — identity form schemas served to the single Admin-Web UI.
 *
 * The schema is presentation metadata only: the server owns every validation,
 * revision and side effect. Password fields are write-only — a submitted
 * password is verified/hashed and never echoed back in any response.
 */

export const ACCOUNT_PASSWORD_REVISION = "account-password-json-v1" as const;
export const USER_PASSWORD_REVISION = "user-password-json-v1" as const;
export const USER_STATUS_REVISION = "user-status-json-v1" as const;
export const USER_CREATE_REVISION = "user-create-json-v1" as const;

export interface IdentityField {
  name: string;
  kind: "text" | "password" | "select";
  label: string;
  required: boolean;
  options?: readonly { value: string; label: string }[];
}

export interface IdentityForm {
  revision: string;
  fields: readonly IdentityField[];
}

export interface IdentityForms {
  ok: true;
  account: IdentityForm;
  /** Admin-only: reset form for OTHER users; absent for viewer/operator. */
  reset?: IdentityForm;
  /** Admin-only: create-user form; tenant is intentionally not a field. */
  create?: IdentityForm;
}

/** Self-service password change (any role, session only). */
export function accountPasswordForm(): IdentityForm {
  return {
    revision: ACCOUNT_PASSWORD_REVISION,
    fields: [
      { name: "oldPassword", kind: "password", label: "当前密码", required: true },
      { name: "newPassword", kind: "password", label: "新密码（至少 8 位）", required: true },
    ],
  };
}

/** Admin reset of another user's password (session only). */
export function userPasswordResetForm(): IdentityForm {
  return {
    revision: USER_PASSWORD_REVISION,
    fields: [
      { name: "password", kind: "password", label: "新密码（至少 8 位）", required: true },
    ],
  };
}

/** Admin-only create form. The tenant is derived from the authenticated principal. */
export function userCreateForm(): IdentityForm {
  return {
    revision: USER_CREATE_REVISION,
    fields: [
      { name: "username", kind: "text", label: "用户名（2-48 位）", required: true },
      { name: "password", kind: "password", label: "初始密码（至少 8 位）", required: true },
      {
        name: "role",
        kind: "select",
        label: "角色",
        required: true,
        options: [
          { value: "viewer", label: "只读" },
          { value: "operator", label: "操作员" },
          { value: "admin", label: "管理员" },
        ],
      },
    ],
  };
}

/** Forms visible to a principal: reset/create only for admins. */
export function identityFormsFor(isAdmin: boolean): IdentityForms {
  return {
    ok: true,
    account: accountPasswordForm(),
    ...(isAdmin ? { reset: userPasswordResetForm(), create: userCreateForm() } : {}),
  };
}
