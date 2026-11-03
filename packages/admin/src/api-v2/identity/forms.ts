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

export interface IdentityField {
  name: string;
  kind: "password";
  label: string;
  required: boolean;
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

/** Forms visible to a principal: reset only for admins. */
export function identityFormsFor(isAdmin: boolean): IdentityForms {
  return {
    ok: true,
    account: accountPasswordForm(),
    ...(isAdmin ? { reset: userPasswordResetForm() } : {}),
  };
}
