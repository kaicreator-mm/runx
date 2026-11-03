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
 *
 * Wire shape (P2 repair, #730 comment 6610492683 / SEP04-C-P2-USERNAME-DOT-SEGMENT):
 * identity routes carry the name as `~:name`, not `:name`. The canonical set
 * admits "..", and a path segment that IS a dot segment is removed by WHATWG
 * URL normalization before the browser ever sends the request (percent-encoding
 * the dots fails the same way — "%2e" runs are parsed as dot segments). The
 * "~" sentinel keeps the segment opaque to that removal so the exact
 * canonical name reaches the handler; the Store contract is NOT narrowed.
 */
export const CANONICAL_USERNAME_PATTERN = /^[A-Za-z0-9_.-]{2,48}$/;

/** Canonical runtime check, identical semantics to users.ts createUser. */
export function isCanonicalUsername(name: string): boolean {
  return CANONICAL_USERNAME_PATTERN.test(name);
}

/**
 * Decode an identity route param (`~:name`) back to the exact canonical
 * username. The registrar only routes the `~`-prefixed shape, so a param
 * without the sentinel can never arrive here; any residual non-canonical
 * value is still refused by isCanonicalUsername with one shared 404 deny.
 */
export function usernameFromRouteParam(param: string): string {
  return param.startsWith("~") ? param.slice(1) : param;
}
