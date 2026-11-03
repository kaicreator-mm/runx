/**
 * SEP04-C (#730) — canonical username contract for the Admin-Web identity API.
 *
 * The single authority for username validity is `AdminStore.createUser` in
 * ../../users.ts (`/^[a-zA-Z0-9_.-]{2,48}$/`). This module re-exports the
 * SAME canonical contract for route-parameter validation so a path name that
 * can never denote a stored user is rejected with one shared deny — 404,
 * zero Store/audit side effect — instead of drifting into a second vocabulary
 * (the staged PR #757 candidate used a divergent `{3,64}` bound; that P2
 * defect is fixed here by aligning to the canonical `{2,48}` contract).
 */
export const CANONICAL_USERNAME_PATTERN = /^[A-Za-z0-9_.-]{2,48}$/;

/** Canonical runtime check, identical semantics to users.ts createUser. */
export function isCanonicalUsername(name: string): boolean {
  return CANONICAL_USERNAME_PATTERN.test(name);
}
