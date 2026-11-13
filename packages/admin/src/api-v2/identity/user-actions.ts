/**
 * SEP04-C (#730) — identity write decisions for the Admin-Web JSON boundary.
 *
 * Pure decision+mutation layer over the injected AdminStore/AuthCtx. All
 * authorization inputs (role, CSRF, session-vs-Bearer, tenant pin) come from
 * the auth-policy closures in the registrar — nothing is re-implemented here.
 * Every denial happens BEFORE any Store write, and audit entries are written
 * by the registrar on success paths only.
 *
 * Session invalidation safety: `AdminStore.setPassword` /
 * `AdminStore.setUserDisabled` already delete the affected user's sessions;
 * disabling a user also kills their live sessions (single owner: users.ts).
 */
import type { AdminRole, AdminStore, AdminUser } from "../../users.ts";
import type { AuthCtx } from "../../server-context.ts";
import { isCanonicalUsername } from "./usernames.ts";

export type IdentityDenyCode =
  | "not_found"
  | "self_status_forbidden"
  | "use_account_password"
  | "stale_user_state"
  | "unchanged_user_state"
  | "invalid_current_password";

export type IdentityDecision =
  | { ok: true }
  | { ok: false; code: IdentityDenyCode };

/** Fail-closed tenant resolution: the target must exist in the caller's tenant. */
function findVisibleUser(store: AdminStore, auth: AuthCtx, name: string): AdminUser | undefined {
  const target = store.findUser(name);
  if (!target || target.tenant !== auth.user.tenant) return undefined;
  return target;
}

/**
 * Admin enable/disable of another user. Self-operation and stale-state
 * (expectedDisabled mismatch) are refused before any write; a no-op change
 * is a 409-class conflict so the UI re-reads authoritative state.
 */
export function changeUserStatus(
  store: AdminStore,
  auth: AuthCtx,
  name: string,
  disabled: boolean,
  expectedDisabled: boolean,
): IdentityDecision {
  if (!isCanonicalUsername(name)) return { ok: false, code: "not_found" };
  const target = findVisibleUser(store, auth, name);
  if (!target) return { ok: false, code: "not_found" };
  if (name === auth.user.username) return { ok: false, code: "self_status_forbidden" };
  if (Boolean(target.disabled) !== expectedDisabled) return { ok: false, code: "stale_user_state" };
  if (Boolean(target.disabled) === disabled) return { ok: false, code: "unchanged_user_state" };
  store.setUserDisabled(name, disabled);
  return { ok: true };
}

/**
 * Admin password reset for another user. Refuses self-service through this
 * route (self goes through /api/v2/admin/account/password so the current
 * password is verified). The reset revokes the target's sessions (users.ts).
 */
export function resetUserPassword(
  store: AdminStore,
  auth: AuthCtx,
  name: string,
  password: string,
): IdentityDecision {
  if (!isCanonicalUsername(name)) return { ok: false, code: "not_found" };
  const target = findVisibleUser(store, auth, name);
  if (!target) return { ok: false, code: "not_found" };
  if (name === auth.user.username) return { ok: false, code: "use_account_password" };
  store.setPassword(name, password);
  return { ok: true };
}

/**
 * Self-service password change: the CURRENT password must verify. The write
 * revokes the caller's own sessions (users.ts) — the caller must re-auth.
 */
export function changeOwnPassword(
  store: AdminStore,
  auth: AuthCtx,
  oldPassword: string,
  newPassword: string,
): IdentityDecision {
  if (!store.authenticate(auth.user.username, oldPassword)) {
    return { ok: false, code: "invalid_current_password" };
  }
  store.setPassword(auth.user.username, newPassword);
  return { ok: true };
}

/** Tenant-pinned user listing: password hashes never leave the Store. */
export function listTenantUsers(store: AdminStore, auth: AuthCtx): AdminUser[] {
  return store.listUsers().filter((u) => u.tenant === auth.user.tenant);
}


export type IdentityCreateUserDenyCode =
  | "invalid_username"
  | "invalid_password"
  | "invalid_role"
  | "tenant_unavailable"
  | "user_exists";

export type IdentityCreateUserDecision =
  | { ok: true; user: AdminUser }
  | { ok: false; code: IdentityCreateUserDenyCode };

/**
 * Create a user inside the authenticated principal's tenant. The caller
 * cannot supply or widen the tenant; duplicate usernames are normalized to a
 * typed conflict even when two requests race at the UNIQUE constraint.
 */
export function createTenantUser(
  store: AdminStore,
  auth: AuthCtx,
  username: string,
  password: string,
  role: AdminRole,
): IdentityCreateUserDecision {
  if (!isCanonicalUsername(username)) return { ok: false, code: "invalid_username" };
  if (password.length < 8 || password.length > 1024) return { ok: false, code: "invalid_password" };
  if (role !== "viewer" && role !== "operator" && role !== "admin") return { ok: false, code: "invalid_role" };
  const tenant = auth.user.tenant;
  if (typeof tenant !== "string" || tenant.length === 0) return { ok: false, code: "tenant_unavailable" };
  if (store.findUser(username)) return { ok: false, code: "user_exists" };
  try {
    return { ok: true, user: store.createUser(username, password, role, tenant) };
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed: users\.username/.test(error.message)) {
      return { ok: false, code: "user_exists" };
    }
    throw error;
  }
}
