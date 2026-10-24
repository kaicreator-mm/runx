/**
 * Shared Woodpecker agent bootstrap env policy (§14, §21 M7; F-E03 scope
 * alignment durable at 6b09a62, Issue #608): ONE reserved-key policy and env
 * grammar for BOTH the autoscaler package (@ecf/woodpecker) and the
 * control-plane bootstrap mirror, so neither side can drift back into the
 * newline/shell/EnvironmentFile injection defects.
 *
 * Policy (F-E03):
 * - KEYS are strict-portable `^[A-Za-z_][A-Za-z0-9_]*$` — anything else can
 *   smuggle newlines, `KEY=VALUE` assignments, shell metacharacters,
 *   whitespace or quotes through the docker `-e` argv path and the systemd
 *   EnvironmentFile path alike. Case-insensitive collisions with a reserved
 *   key are refused as reserved-key variants.
 * - VALUES refuse only control characters that can INJECT lines/headers
 *   (CR/LF, NUL, VT, FF, ESC, DEL — the rest of C0). The horizontal tab
 *   cannot start a line or header and stays legal. Double quotes and
 *   backslashes are LEGAL values: callers must escape them for the target
 *   renderer (escapeSystemdEnvFileValue for systemd EnvironmentFile double
 *   quotes; POSIX single quoting needs no extra escaping for the shell).
 *
 * Dependency direction (CONVENTIONS rule 4): this module must never import
 * from @ecf/woodpecker or the control plane — contracts is the bottom of the
 * package graph.
 */

/** Reserved Woodpecker agent env keys that caller-supplied env may NEVER set
 * or override (#80/#86 disposition, Issue #96): the per-lease token and the
 * one-workflow invariant are owned by the launcher. */
export const RESERVED_WOODPECKER_ENV_KEYS = [
  "WOODPECKER_AGENT_SECRET",
  "WOODPECKER_AGENT_TOKEN",
  "WOODPECKER_MAX_WORKFLOWS",
] as const;

/** Exact reserved-key match (admission policy, #96). */
export function isReservedWoodpeckerEnvKey(key: string): boolean {
  return (RESERVED_WOODPECKER_ENV_KEYS as readonly string[]).includes(key);
}

/** Reserved-key variants: case-insensitive collisions with a reserved name. */
export function isReservedWoodpeckerEnvKeyVariant(key: string): boolean {
  const upper = key.toUpperCase();
  return (RESERVED_WOODPECKER_ENV_KEYS as readonly string[]).some((reserved) => reserved.toUpperCase() === upper);
}

/** Strict portable env-key grammar, enforced at admission BEFORE any renderer. */
export const PORTABLE_WOODPECKER_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Typed problem for a caller-supplied env key, or null when portable. */
export function woodpeckerEnvKeyProblem(key: string): string | null {
  if (!PORTABLE_WOODPECKER_ENV_KEY_PATTERN.test(key)) {
    return (
      `env key ${JSON.stringify(key)} violates the portable env-key grammar ^[A-Za-z_][A-Za-z0-9_]*$ ` +
      "(rejects newline, KEY=... smuggling, shell metacharacters, whitespace and quotes)"
    );
  }
  return null;
}

/**
 * Value grammar: only control characters that can inject lines/headers are
 * refused. The horizontal tab (0x09) is deliberately exempt — it cannot start
 * a line or header. Double quotes and backslashes are not control characters
 * and are handled by renderer escaping, not by refusal.
 */
const WOODPECKER_ENV_VALUE_FORBIDDEN = /[\u0000-\u0008\u000A-\u001F\u007F]/;

/** Typed problem for a caller-supplied env value, or null when safe. */
export function woodpeckerEnvValueProblem(key: string, value: string): string | null {
  if (WOODPECKER_ENV_VALUE_FORBIDDEN.test(value)) {
    return (
      `env value for ${JSON.stringify(key)} must not contain line-injecting control characters ` +
      "(CR/LF/NUL/... — newline and KEY=VALUE smuggling); quotes and backslashes are accepted and escaped by the renderers"
    );
  }
  return null;
}

/** Values matching this may appear UNQUOTED in a systemd EnvironmentFile line. */
export const SYSTEMD_ENV_FILE_PLAIN_VALUE_PATTERN = /^[A-Za-z0-9_.:@\/-]*$/;

/**
 * Escape a value for a systemd EnvironmentFile DOUBLE-QUOTED string: systemd
 * processes backslash escapes inside double quotes, so a literal `\` must be
 * written `\\` and a literal `"` must be written `\"`. CR/LF never reach this
 * function when callers validate with woodpeckerEnvValueProblem first.
 */
export function escapeSystemdEnvFileValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Drop reserved keys and reserved-key variants from a caller env record. */
export function withoutReservedWoodpeckerEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!isReservedWoodpeckerEnvKey(k) && !isReservedWoodpeckerEnvKeyVariant(k)) out[k] = v;
  }
  return out;
}
