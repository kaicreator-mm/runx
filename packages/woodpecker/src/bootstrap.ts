/**
 * BootstrapSpec (§14, §21 M7): everything a leased worker needs to start
 * woodpecker-agent, consumed by the control plane / node image.
 *
 * - G3 (repeatable runtime): the agent image is pinned BY DIGEST; an unpinned
 *   reference is refused with EcfError("validation").
 * - P9 / §16.2 (credentials): the spec carries ONLY the per-lease Woodpecker
 *   agent token — never long-lived cloud credentials (no OSS AK, no provider
 *   keys, no platform control credentials).
 */
import { z } from "zod";
import { DEFAULT_EGRESS_CLASS, EcfError, EgressClassSchema, OciDigestSchema } from "@ecf/contracts";
import type { EgressClass } from "@ecf/contracts";
import { errorMessage } from "./http.ts";

/**
 * Reserved Woodpecker agent env keys that caller-supplied env may NEVER set
 * or override (#80/#86 disposition, Issue #96). Admission rejects them
 * fail-closed; both renderers sanitize defensively on top so even an
 * unvalidated literal input cannot override the fixed values.
 */
export const RESERVED_WOODPECKER_ENV_KEYS = [
  "WOODPECKER_AGENT_SECRET",
  "WOODPECKER_AGENT_TOKEN",
  "WOODPECKER_MAX_WORKFLOWS",
] as const;

export function isReservedWoodpeckerEnvKey(key: string): boolean {
  return (RESERVED_WOODPECKER_ENV_KEYS as readonly string[]).includes(key);
}

/**
 * F-E03: strict portable env-key grammar, enforced at admission BEFORE both
 * renderers. Keys outside `^[A-Za-z_][A-Za-z0-9_]*$` can smuggle newlines,
 * `KEY=VALUE` assignments, shell metacharacters, whitespace or quotes through
 * the docker `-e` argv path and the systemd EnvironmentFile path alike.
 */
export const PORTABLE_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Typed problem for a caller-supplied env key, or null when portable. */
export function envKeyProblem(key: string): string | null {
  if (!PORTABLE_ENV_KEY_PATTERN.test(key)) {
    return (
      `env key ${JSON.stringify(key)} violates the portable env-key grammar ^[A-Za-z_][A-Za-z0-9_]*$ ` +
      "(rejects newline, KEY=... smuggling, shell metacharacters, whitespace and quotes)"
    );
  }
  return null;
}

/** Reserved-key variants: case-insensitive collisions with a reserved name. */
export function isReservedWoodpeckerEnvKeyVariant(key: string): boolean {
  const upper = key.toUpperCase();
  return (RESERVED_WOODPECKER_ENV_KEYS as readonly string[]).some((reserved) => reserved.toUpperCase() === upper);
}

/**
 * Value grammar: only control characters that can INJECT lines/headers are
 * refused (CR/LF, NUL and the rest of C0 except the horizontal tab, plus
 * DEL). Double quotes and backslashes are LEGAL values: the renderers escape
 * them correctly (systemd double-quoted `\\`/`\"`, POSIX single quoting), so
 * newline/KEY=... injection stays impossible without banning legitimate
 * configuration.
 */
const ENV_VALUE_FORBIDDEN = /[\u0000-\u0008\u000A-\u001F\u007F]/;

/** Typed problem for a caller-supplied env value, or null when safe. */
export function envValueProblem(key: string, value: string): string | null {
  if (ENV_VALUE_FORBIDDEN.test(value)) {
    return (
      `env value for ${JSON.stringify(key)} must not contain line-injecting control characters ` +
      "(CR/LF/NUL/... — newline and KEY=VALUE smuggling); quotes and backslashes are accepted and escaped by the renderers"
    );
  }
  return null;
}

/** Drop reserved keys and reserved-key variants from a caller env record (defense in depth). */
function withoutReservedEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!isReservedWoodpeckerEnvKey(k) && !isReservedWoodpeckerEnvKeyVariant(k)) out[k] = v;
  }
  return out;
}

export const BootstrapSpecSchema = z.object({
  /** Woodpecker server URL the agent connects to (WOODPECKER_SERVER). */
  woodpecker_server: z.string().min(1),
  /** Per-lease agent token from POST /api/agents or the pre-provisioned pool. */
  agent_token: z.string().min(1),
  /** Agent hostname as registered in Woodpecker (WOODPECKER_HOSTNAME). */
  agent_name: z.string().min(1),
  /** Image reference WITHOUT the digest, e.g. woodpeckerci/woodpecker-agent:v3.18.1 */
  agent_image: z.string().min(1),
  /** OCI sha256 digest pinning agent_image (G3). */
  agent_image_digest: OciDigestSchema,
  /** Worker egress class (§10.4); default "registries". */
  egress_class: EgressClassSchema.default(DEFAULT_EGRESS_CLASS),
  /** Break-glass SSH port (§10.1): sshd is pointed here by the bootstrap itself. */
  ssh_port: z.number().int().min(1).max(65535).nullish(),
  /** Extra env for the agent container (egress allowlist, proxies, backend...). */
  env: z.record(z.string(), z.string()).default({}),
}).superRefine((spec, ctx) => {
  // RESERVED_ENV_POLICY (decided, #96): no undocumented operator override —
  // a reserved key in caller env is a contract violation, refused at
  // admission BEFORE any renderer runs.
  // F-E03: the strict portable env-key/value grammar is enforced here too, so
  // neither renderer can be reached by newline/shell/EnvironmentFile injection
  // shapes or reserved-key variants.
  for (const [key, value] of Object.entries(spec.env)) {
    if (isReservedWoodpeckerEnvKey(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["env", key],
        message: `env key ${key} is reserved by the agent launcher (token/one-workflow invariants) and cannot be set or overridden via bootstrap env`,
      });
      continue;
    }
    if (isReservedWoodpeckerEnvKeyVariant(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["env", key],
        message: `env key ${key} is a reserved-key variant (case-insensitive match of a key reserved by the agent launcher) and cannot be set via bootstrap env`,
      });
      continue;
    }
    const keyProblem = envKeyProblem(key);
    if (keyProblem != null) {
      ctx.addIssue({ code: "custom", path: ["env", key], message: keyProblem });
      continue;
    }
    const valueProblem = envValueProblem(key, value);
    if (valueProblem != null) {
      ctx.addIssue({ code: "custom", path: ["env", key], message: valueProblem });
    }
  }
});
export type BootstrapSpec = z.infer<typeof BootstrapSpecSchema>;

/** Full pinned reference `<image>@<digest>` — the only form ever executed. */
export function pinnedAgentImage(spec: BootstrapSpec): string {
  return `${spec.agent_image}@${spec.agent_image_digest}`;
}

const PINNED_REF_RE = /^(.+)@(sha256:[0-9a-f]{64})$/;

export interface BuildBootstrapInput {
  woodpeckerServer: string;
  /** Config-provided reference; MUST be digest-pinned: `<image>[@tag]@sha256:<64 hex>` (G3). */
  agentImage: string;
  agentName: string;
  token: string;
  egressClass?: EgressClass;
  /** Break-glass SSH port (§10.1), derived from the lease id. */
  sshPort?: number;
  env?: Record<string, string>;
}

export function buildBootstrap(input: BuildBootstrapInput): BootstrapSpec {
  const match = PINNED_REF_RE.exec(input.agentImage);
  if (!match) {
    throw new EcfError(
      "validation",
      `agentImage must be pinned by digest (G3), got: ${JSON.stringify(input.agentImage)} — ` +
        "expected e.g. woodpeckerci/woodpecker-agent:v3.18.1@sha256:<64 hex>",
    );
  }
  try {
    return BootstrapSpecSchema.parse({
      woodpecker_server: input.woodpeckerServer,
      agent_token: input.token,
      agent_name: input.agentName,
      agent_image: match[1],
      agent_image_digest: match[2],
      egress_class: input.egressClass ?? DEFAULT_EGRESS_CLASS,
      ssh_port: input.sshPort ?? null,
      env: input.env ?? {},
    });
  } catch (err) {
    throw new EcfError("validation", `invalid bootstrap spec: ${errorMessage(err)}`, err);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** POSIX single-quote escaping for shell -e values. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Env var names for the agent container.
 *
 * Egress conventions are INLINED from @ecf/network (cross-package imports are
 * forbidden outside @ecf/contracts — CONVENTIONS rule 4):
 * - `ECF_EGRESS_CLASS`: worker egress class (§10.4), default "registries";
 * - `ECF_ALLOWLIST` (via spec.env): comma-separated domains when class=allowlist.
 *
 * Woodpecker v3.18.1 agent vars (pinned upstream authority):
 * - WOODPECKER_SERVER, WOODPECKER_AGENT_SECRET, WOODPECKER_HOSTNAME;
 * - WOODPECKER_MAX_WORKFLOWS=1 encodes single-workflow concurrency per agent
 *   (§21 M7): one lease = one agent = one workflow at a time.
 *
 * `WOODPECKER_AGENT_TOKEN` is intentionally NOT emitted: v3.18.1 authenticates
 * the agent through WOODPECKER_AGENT_SECRET (or its *_FILE variant).
 */
function envAssignments(spec: BootstrapSpec): string[] {
  const env: Record<string, string> = {
    WOODPECKER_SERVER: spec.woodpecker_server,
    WOODPECKER_AGENT_SECRET: spec.agent_token,
    WOODPECKER_HOSTNAME: spec.agent_name,
    WOODPECKER_MAX_WORKFLOWS: "1",
    ECF_EGRESS_CLASS: spec.egress_class,
    // reserved keys are dropped before the spread: the fixed token and
    // one-workflow invariants win structurally even for unvalidated input
    ...withoutReservedEnv(spec.env),
  };
  return Object.entries(env).map(([key, value]) => `-e ${key}=${shQuote(value)}`);
}

/**
 * cloud-init user-data shell script for ELASTIC VMs (§8.2 burst): works on ANY
 * public base image (Ubuntu/Debian) — installs docker when absent, applies the
 * break-glass SSH port, then runs the digest-pinned agent image with
 * restart=on-failure. No custom node image required.
 */
export function renderUserData(spec: BootstrapSpec): string {
  const envFlags = envAssignments(spec)
    .map((flag) => `  ${flag}`)
    .join(" \\\n");
  // systemd EnvironmentFile form (host-agent path on baked images). Values
  // outside the plain-token set are DOUBLE-QUOTED, and because systemd
  // processes backslash escapes inside double quotes, `\` and `"` are escaped
  // (`\\`, `\"`) — a caller value can never terminate the quoting or inject a
  // new `KEY=VALUE` line (line-injecting control characters are refused at
  // admission; F-E03).
  const envFile = Object.entries({
    WOODPECKER_SERVER: spec.woodpecker_server,
    WOODPECKER_AGENT_SECRET: spec.agent_token,
    WOODPECKER_HOSTNAME: spec.agent_name,
    WOODPECKER_MAX_WORKFLOWS: "1",
    WOODPECKER_BACKEND: "docker",
    ECF_EGRESS_CLASS: spec.egress_class,
    // reserved keys are dropped before the spread: the fixed token and
    // one-workflow invariants win structurally even for unvalidated input
    ...withoutReservedEnv(spec.env),
  })
    .map(([k, v]) =>
      /^[A-Za-z0-9_.:@\/-]*$/.test(v)
        ? `${k}=${v}`
        : `${k}="${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
    )
    .join("\n");
  const lines: string[] = [
    "#!/bin/bash",
    "# ECF woodpecker-agent bootstrap — cloud-init user-data for elastic VMs (§14, §21 M7).",
    "# Self-contained: public base image + this script = a working agent node.",
    "# Image pinned by OCI digest (G3). P9/§16.2: never contains long-lived cloud",
    "# credentials — only the per-lease Woodpecker agent token below.",
    "set -euo pipefail",
    "",
    "export DEBIAN_FRONTEND=noninteractive",
    "if ! command -v docker >/dev/null 2>&1 && ! command -v nerdctl >/dev/null 2>&1; then",
    "  echo 'ecf-bootstrap: installing docker (public base image)' >&2",
    "  apt-get update -qq",
    "  apt-get install -y -qq ca-certificates curl gnupg >/dev/null",
    "  install -m 0755 -d /etc/apt/keyrings",
    "  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc",
    "  chmod a+r /etc/apt/keyrings/docker.asc",
    '  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list',
    "  apt-get update -qq && apt-get install -y -qq docker-ce docker-ce-cli containerd.io >/dev/null",
    "fi",
    "if command -v docker >/dev/null 2>&1; then RUNTIME=docker",
    "elif command -v nerdctl >/dev/null 2>&1; then RUNTIME=nerdctl",
    'else echo "ecf-bootstrap: no container runtime available after install" >&2; exit 1',
    "fi",
    "",
    `IMAGE=${shQuote(pinnedAgentImage(spec))}`,
  ];
  if (spec.ssh_port != null) {
    lines.push(
      "",
      "# Break-glass SSH (§10.1): deterministic per-lease high port (sshPortFor).",
      `SSH_PORT=${spec.ssh_port}`,
      "install -d /etc/ssh/sshd_config.d",
      'printf "Port %s\\n" "$SSH_PORT" > /etc/ssh/sshd_config.d/99-ecf-ssh.conf',
      // Ubuntu 24.04 ssh.socket activation: restart the socket too, or sshd
      // keeps listening on 22 despite the Port override (live-observed).
      "systemctl restart ssh.socket 2>/dev/null || true",
      "systemctl restart ssh 2>/dev/null || systemctl restart sshd 2>/dev/null || service ssh restart || rc-service sshd restart 2>/dev/null || true",
    );
  }
  lines.push(
    "",
    "if [ -x /usr/local/bin/woodpecker-agent ] && (systemctl cat ecf-woodpecker-agent >/dev/null 2>&1 || [ -f /etc/init.d/ecf-woodpecker-agent ]); then",
    "  # Baked image: agent as a HOST service (systemd or OpenRC/Alpine);",
    "  # docker only runs steps.",
    "  install -d -m 700 /etc/ecf-agent",
    "  cat > /etc/ecf-agent/env <<'ECF_ENV_EOF'",
    envFile,
    "ECF_ENV_EOF",
    "  systemctl restart ecf-woodpecker-agent 2>/dev/null || rc-service ecf-woodpecker-agent restart",
    "else",
    "  # Public base image: agent in a container (logs to console).",
    `  "$RUNTIME" run -d --name ${shQuote(spec.agent_name)} \\`,
    "    --restart on-failure \\",
    `${envFlags} \\`,
    '    "$IMAGE"',
    "fi",
    "",
  );
  return lines.join("\n");
}

/**
 * Equivalent ONE-LINE command for FIXED-POOL nodes (§8.1): submitted as an ECF
 * job through the normal job pipeline (foreground; the pipeline owns retries
 * and cleanup, hence --rm and no --restart).
 */
export function renderPoolCommand(spec: BootstrapSpec): string {
  return [
    "docker run --rm",
    `--name ${shQuote(spec.agent_name)}`,
    ...envAssignments(spec),
    shQuote(pinnedAgentImage(spec)),
  ].join(" ");
}
