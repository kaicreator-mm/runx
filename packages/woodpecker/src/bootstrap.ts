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
import {
  DEFAULT_EGRESS_CLASS,
  EcfError,
  EgressClassSchema,
  OciDigestSchema,
  SYSTEMD_ENV_FILE_PLAIN_VALUE_PATTERN,
  escapeSystemdEnvFileValue,
  isReservedWoodpeckerEnvKey,
  isReservedWoodpeckerEnvKeyVariant,
  withoutReservedWoodpeckerEnv,
  woodpeckerEnvKeyProblem,
  woodpeckerEnvValueProblem,
} from "@ecf/contracts";
import type { EgressClass } from "@ecf/contracts";
import { errorMessage } from "./http.ts";

/**
 * Reserved Woodpecker agent env keys that caller-supplied env may NEVER set
 * or override (#80/#86 disposition, Issue #96). Admission rejects them
 * fail-closed; both renderers sanitize defensively on top so even an
 * unvalidated literal input cannot override the fixed values.
 *
 * F-E03 scope alignment (6b09a62): the reserved-key policy, portable env
 * grammar and systemd escaping are OWNED by @ecf/contracts
 * (woodpecker-bootstrap.ts) and shared verbatim with the control-plane
 * bootstrap mirror. This package re-exports the policy surface unchanged for
 * compatibility and must not re-implement any grammar/escaping logic locally.
 */
export {
  RESERVED_WOODPECKER_ENV_KEYS,
  isReservedWoodpeckerEnvKey,
  isReservedWoodpeckerEnvKeyVariant,
} from "@ecf/contracts";
export {
  PORTABLE_WOODPECKER_ENV_KEY_PATTERN as PORTABLE_ENV_KEY_PATTERN,
  woodpeckerEnvKeyProblem as envKeyProblem,
  woodpeckerEnvValueProblem as envValueProblem,
} from "@ecf/contracts";

/** Drop reserved keys and reserved-key variants from a caller env record (defense in depth). */
const withoutReservedEnv = withoutReservedWoodpeckerEnv;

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
    if (/^ECF_(?:CELL_|WORKER_READINESS_)/i.test(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["env", key],
        message: `env key ${key} is reserved for the trusted Cell worker-readiness plan and cannot be supplied via bootstrap env`,
      });
      continue;
    }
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
    const keyProblem = woodpeckerEnvKeyProblem(key);
    if (keyProblem != null) {
      ctx.addIssue({ code: "custom", path: ["env", key], message: keyProblem });
      continue;
    }
    const valueProblem = woodpeckerEnvValueProblem(key, value);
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

/** Cell readiness is specifically an HTTPS CONNECT contract; never let an HTTP URL satisfy it. */
function assertHttpsWoodpeckerServerForTrustedReadiness(
  woodpeckerServer: string,
  trustedEnv: Readonly<Record<string, string>>,
): void {
  if (trustedEnv.ECF_WORKER_READINESS_ENABLED !== "1") return;
  let url: URL;
  try {
    url = new URL(woodpeckerServer);
  } catch {
    throw new EcfError("validation", "trusted Cell worker readiness requires a valid HTTPS Woodpecker server URL");
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new EcfError("validation", "trusted Cell worker readiness requires an HTTPS Woodpecker server URL without embedded credentials");
  }
}

/** Fail-closed fixed-pool gate for the actual Woodpecker controller and Docker runtime. */
function renderPoolReadinessGate(controllerUrl: string): string {
  return [
    "set -eu",
    'if [ "${ECF_WORKER_READINESS_ENABLED:-0}" = "1" ]; then',
    '  timeout_ms="${ECF_WORKER_READINESS_TIMEOUT_MS:-5000}"',
    '  timeout_s="$(printf \'%d.%03d\' "$(( timeout_ms / 1000 ))" "$(( timeout_ms % 1000 ))")"',
    '  runtime_timeout_s=$(( (timeout_ms + 999) / 1000 ))',
    '  base_ms="${ECF_WORKER_READINESS_BACKOFF_BASE_MS:-1000}"',
    '  max_ms="${ECF_WORKER_READINESS_BACKOFF_MAX_MS:-30000}"',
    `  controller_url=${shQuote(controllerUrl)}`,
    '  if [ -z "${HTTPS_PROXY:-}" ] || ! command -v curl >/dev/null 2>&1; then',
    '    echo "ecf-bootstrap: worker_readiness_failed stage=proxy_https_connect reason=gate_unavailable" >&2',
    '    exit 1',
    '  fi',
    '  attempt=1',
    '  ready=0',
    '  stage=proxy_https_connect',
    '  while [ "$attempt" -le 3 ]; do',
    '    stage=proxy_https_connect',
    '    if code="$(curl --proxy "$HTTPS_PROXY" --proxytunnel -sS -o /dev/null --connect-timeout "$timeout_s" --max-time "$timeout_s" -w \'%{http_connect}\' "$controller_url" 2>/dev/null)"; then',
    '      case "$code" in 2??) proxy_ok=1;; *) proxy_ok=0;; esac',
    '    else',
    '      proxy_ok=0',
    '    fi',
    '    if [ "$proxy_ok" = 1 ]; then',
    '      stage=controller_tcp',
    '      t="$(curl -x "" -sS -o /dev/null --connect-timeout "$timeout_s" --max-time "$timeout_s" -w \'%{time_connect}\' "$controller_url" 2>/dev/null)" || true',
    '      case "$t" in ""|0|0.000000) controller_ok=0;; *) controller_ok=1;; esac',
    '      if [ "$controller_ok" = 1 ]; then',
    '        stage=runtime_capability',
    '        runtime_version="$(timeout "$runtime_timeout_s" docker version --format "{{.Server.Version}}" 2>/dev/null)" || runtime_version=""',
    '        if [ -n "$runtime_version" ]; then ready=1; echo "ecf-bootstrap: worker_readiness_ok attempts=$attempt" >&2; break; fi',
    '      fi',
    '    fi',
    '    wait_ms=$(( base_ms * (1 << (attempt - 1)) ))',
    '    [ "$wait_ms" -gt "$max_ms" ] && wait_ms="$max_ms"',
    '    echo "ecf-bootstrap: worker_readiness_failed stage=$stage attempt=$attempt retry_after_ms=$wait_ms" >&2',
    '    if [ "$attempt" -lt 3 ]; then sleep "$(( wait_ms / 1000 )).$(printf "%03d" "$(( wait_ms % 1000 ))")" 2>/dev/null || sleep 1; fi',
    '    attempt=$(( attempt + 1 ))',
    '  done',
    '  if [ "$ready" -ne 1 ]; then echo "ecf-bootstrap: worker_readiness_exhausted stage=$stage attempts=3" >&2; exit 1; fi',
    'fi',
  ].join("\n");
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
function assertNoTrustedEnvOverride(
  spec: BootstrapSpec,
  trustedEnv: Readonly<Record<string, string>>,
): void {
  if (trustedEnv.ECF_WORKER_READINESS_ENABLED !== "1") return;
  const reserved = new Set([
    "ECF_CELL_ID", "ECF_CELL_CONFIG_REVISION", "ECF_CELL_PROXY_HTTPS_URL",
    "ECF_WORKER_READINESS_ENABLED", "ECF_WORKER_READINESS_TIMEOUT_MS",
    "ECF_WORKER_READINESS_BACKOFF_BASE_MS", "ECF_WORKER_READINESS_BACKOFF_MAX_MS",
    // Do not let caller env redirect the Docker backend away from the Engine
    // whose readiness was checked by the bootstrap script.
    "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH",
  ]);
  const attempted = Object.keys(spec.env).find((key) => reserved.has(key.toUpperCase()));
  if (attempted) {
    throw new EcfError("validation", "bootstrap env key " + attempted + " is reserved by the trusted Cell worker-readiness plan");
  }
}

function envAssignments(
  spec: BootstrapSpec,
  trustedEnv: Readonly<Record<string, string>> = {},
): string[] {
  assertNoTrustedEnvOverride(spec, trustedEnv);
  const env: Record<string, string> = {
    WOODPECKER_SERVER: spec.woodpecker_server,
    WOODPECKER_AGENT_SECRET: spec.agent_token,
    WOODPECKER_HOSTNAME: spec.agent_name,
    WOODPECKER_MAX_WORKFLOWS: "1",
    ECF_EGRESS_CLASS: spec.egress_class,
    // The standalone container renderer has no Docker socket by default;
    // explicitly select local so the readiness gate and agent use the same backend.
    WOODPECKER_BACKEND: "local",
    // reserved keys are dropped before the spread: the fixed token and
    // one-workflow invariants win structurally even for unvalidated input
    ...withoutReservedEnv(spec.env),
    ...trustedEnv,
  };
  return Object.entries(env).map(([key, value]) => `-e ${key}=${shQuote(value)}`);
}

/**
 * cloud-init user-data shell script for ELASTIC VMs (§8.2 burst): works on ANY
 * public base image (Ubuntu/Debian) — installs docker when absent, applies the
 * break-glass SSH port, then runs the digest-pinned agent image with
 * restart=on-failure. No custom node image required.
 */
export function renderUserData(
  spec: BootstrapSpec,
  trustedEnv: Readonly<Record<string, string>> = {},
): string {
  assertHttpsWoodpeckerServerForTrustedReadiness(spec.woodpecker_server, trustedEnv);
  const envFlags = envAssignments(spec, trustedEnv)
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
    ...trustedEnv,
  })
    .map(([k, v]) =>
      SYSTEMD_ENV_FILE_PLAIN_VALUE_PATTERN.test(v) ? `${k}=${v}` : `${k}="${escapeSystemdEnvFileValue(v)}"`,
    )
    .join("\n");
  const proxyDaemonEnv = Object.entries(trustedEnv).filter(([key]) =>
    key === "HTTP_PROXY" || key === "HTTPS_PROXY" || key === "NO_PROXY",
  );
  const proxyDaemonDropIn = proxyDaemonEnv.length === 0
    ? ""
    : ["[Service]", ...proxyDaemonEnv.map(([key, value]) => `Environment="${key}=${escapeSystemdEnvFileValue(value)}"`)].join("\n");
  const proxyOpenRcEnv = proxyDaemonEnv.map(([key, value]) => "export " + key + "=" + shQuote(value)).join("\n");
  const proxyRuntimeSetup = [
    "configure_ecf_runtime_proxy() {",
    "  local runtime=\"$1\"",
    "  if [ -z \"${HTTPS_PROXY:-}\" ] && [ -z \"${HTTP_PROXY:-}\" ]; then return 0; fi",
    "  if [ \"$runtime\" = docker ]; then unit=docker.service; openrc_service=docker; openrc_conf=/etc/conf.d/docker; dropin=/etc/systemd/system/docker.service.d/99-ecf-cell-proxy.conf",
    "  elif [ \"$runtime\" = nerdctl ]; then unit=containerd.service; openrc_service=containerd; openrc_conf=/etc/conf.d/containerd; dropin=/etc/systemd/system/containerd.service.d/99-ecf-cell-proxy.conf",
    "  else echo 'ecf-bootstrap: proxy_runtime_unknown' >&2; return 1; fi",
    "  if command -v systemctl >/dev/null 2>&1; then",
    "    install -d -m 755 \"$(dirname \"$dropin\")\"",
    "    cat > \"$dropin\" <<'ECF_PROXY_SYSTEMD_EOF'",
    proxyDaemonDropIn,
    "ECF_PROXY_SYSTEMD_EOF",
    "    systemctl daemon-reload",
    "    systemctl restart \"$unit\"",
    "  elif command -v rc-service >/dev/null 2>&1; then",
    "    install -d -m 755 /etc/conf.d",
    "    tmp=$(mktemp)",
    "    if [ -f \"$openrc_conf\" ]; then sed '/# BEGIN ECF CELL PROXY/,/# END ECF CELL PROXY/d' \"$openrc_conf\" > \"$tmp\"; else : > \"$tmp\"; fi",
    "    cat >> \"$tmp\" <<'ECF_PROXY_OPENRC_EOF'",
    "# BEGIN ECF CELL PROXY",
    proxyOpenRcEnv,
    "# END ECF CELL PROXY",
    "ECF_PROXY_OPENRC_EOF",
    "    install -m 0644 \"$tmp\" \"$openrc_conf\"",
    "    rm -f \"$tmp\"",
    "    rc-service \"$openrc_service\" restart",
    "  else echo 'ecf-bootstrap: proxy_runtime_config_unavailable' >&2; return 1; fi",
    "}",
  ];
  // C03 worker admission gate: exported ECF_WORKER_READINESS_* alone cannot
  // stop the woodpecker-agent binary from registering, so the bootstrap script
  // itself must prove the trusted proxy HTTPS CONNECT, the direct controller
  // TCP path and runtime capability BEFORE starting the agent (host service or
  // container). Mirrors @ecf/node-agent runWorkerReadiness: 3 bounded attempts,
  // exponential circuit backoff, typed stage diagnostics only (P9/§16.2).
  const readinessGate = [
    "ecf_readiness_proxy_connect() {",
    "  local code",
    "  if code=\"$(curl --proxy \"${HTTPS_PROXY:-}\" --proxytunnel -sS -o /dev/null --connect-timeout \"$2\" --max-time \"$2\" -w '%{http_connect}' \"$1\" 2>/dev/null)\"; then",
    "    case \"$code\" in 2??) return 0;; esac",
    "  fi",
    "  return 1",
    "}",
    "ecf_readiness_controller_tcp() {",
    "  local t",
    "  t=\"$(curl -x \"\" -sS -o /dev/null --connect-timeout \"$2\" --max-time \"$2\" -w '%{time_connect}' \"$1\" 2>/dev/null)\" || true",
    "  case \"$t\" in \"\"|0|0.000000) return 1;; *) return 0;; esac",
    "}",
    "ecf_readiness_runtime_capability() {",
    "  local v backend=\"${WOODPECKER_BACKEND:-docker}\"",
    "  case \"$backend\" in",
    "    docker|auto-detect)",
    "      # Docker backend requires the Docker Engine API; nerdctl info is not equivalent.",
    "      [ \"$RUNTIME\" = docker ] || return 1",
    "      v=\"$(timeout \"$1\" docker version --format \"{{.Server.Version}}\" 2>/dev/null)\" || true",
    "      [ -n \"$v\" ]",
    "      ;;",
    "    local)",
    "      # A baked host agent's local backend needs no daemon; a containerized local agent",
    "      # still needs its selected runtime to start the agent container.",
    "      if [ \"${HOST_AGENT:-0}\" = \"1\" ]; then return 0; fi",
    "      case \"$RUNTIME\" in",
    "        docker) v=\"$(timeout \"$1\" docker version --format \"{{.Server.Version}}\" 2>/dev/null)\" || true ;;",
    "        nerdctl) v=\"$(timeout \"$1\" nerdctl info 2>/dev/null)\" || true ;;",
    "        *) return 1 ;;",
    "      esac",
    "      [ -n \"$v\" ]",
    "      ;;",
    "    *) return 1 ;;",
    "  esac",
    "}",
    "ecf_worker_readiness_gate() {",
    "  local controller_url=\"$1\"",
    "  local timeout_ms=\"${ECF_WORKER_READINESS_TIMEOUT_MS:-5000}\"",
    "  local timeout_s runtime_timeout_s",
    "  timeout_s=\"$(printf '%d.%03d' \"$(( timeout_ms / 1000 ))\" \"$(( timeout_ms % 1000 ))\")\"",
    "  runtime_timeout_s=$(( (timeout_ms + 999) / 1000 ))",
    "  local base_ms=\"${ECF_WORKER_READINESS_BACKOFF_BASE_MS:-1000}\" max_ms=\"${ECF_WORKER_READINESS_BACKOFF_MAX_MS:-30000}\"",
    "  local attempt=1 stage=proxy_https_connect wait_ms=0",
    "  if [ \"${ECF_WORKER_READINESS_ENABLED:-0}\" != \"1\" ]; then return 0; fi",
    "  if [ -z \"${HTTPS_PROXY:-}\" ]; then",
    "    echo \"ecf-bootstrap: worker_readiness_failed stage=proxy_https_connect reason=gate_unavailable\" >&2",
    "    return 1",
    "  fi",
    "  if [ -z \"$controller_url\" ] || ! command -v curl >/dev/null 2>&1; then",
    "    echo \"ecf-bootstrap: worker_readiness_failed stage=proxy_https_connect reason=gate_unavailable\" >&2",
    "    return 1",
    "  fi",
    "  while [ \"$attempt\" -le 3 ]; do",
    "    stage=proxy_https_connect",
    "    if ecf_readiness_proxy_connect \"$controller_url\" \"$timeout_s\"; then",
    "      stage=controller_tcp",
    "      if ecf_readiness_controller_tcp \"$controller_url\" \"$timeout_s\"; then",
    "        stage=runtime_capability",
    "        if ecf_readiness_runtime_capability \"$runtime_timeout_s\"; then",
    "          echo \"ecf-bootstrap: worker_readiness_ok attempts=$attempt\" >&2",
    "          return 0",
    "        fi",
    "      fi",
    "    fi",
    "    wait_ms=$(( base_ms * (1 << (attempt - 1)) ))",
    "    [ \"$wait_ms\" -gt \"$max_ms\" ] && wait_ms=\"$max_ms\"",
    "    echo \"ecf-bootstrap: worker_readiness_failed stage=$stage attempt=$attempt retry_after_ms=$wait_ms\" >&2",
    "    if [ \"$attempt\" -lt 3 ]; then sleep \"$(( wait_ms / 1000 )).$(printf \"%03d\" $(( wait_ms % 1000 )))\" 2>/dev/null || sleep 1; fi",
    "    attempt=$(( attempt + 1 ))",
    "  done",
    "  echo \"ecf-bootstrap: worker_readiness_exhausted stage=$stage attempts=3\" >&2",
    "  return 1",
    "}",
  ];
  const lines: string[] = [
    "#!/bin/bash",
    "# ECF woodpecker-agent bootstrap — cloud-init user-data for elastic VMs (§14, §21 M7).",
    "# Self-contained: public base image + this script = a working agent node.",
    "# Image pinned by OCI digest (G3). P9/§16.2: never contains long-lived cloud",
    "# credentials — only the per-lease Woodpecker agent token below.",
    "set -euo pipefail",
    "",
    ...Object.entries(trustedEnv)
      .filter(([key]) =>
        key === "HTTP_PROXY" || key === "HTTPS_PROXY" ||
        key === "http_proxy" || key === "https_proxy" ||
        key === "ALL_PROXY" || key === "all_proxy" ||
        key === "NO_PROXY" || key === "no_proxy" ||
        key.startsWith("ECF_WORKER_READINESS_"))
      .map(([key, value]) => `export ${key}=${shQuote(value)}`),
    "export DEBIAN_FRONTEND=noninteractive",
    "if [ -x /usr/local/bin/woodpecker-agent ] && (systemctl cat ecf-woodpecker-agent >/dev/null 2>&1 || [ -f /etc/init.d/ecf-woodpecker-agent ]); then HOST_AGENT=1; else HOST_AGENT=0; fi",
    "if [ \"$HOST_AGENT\" = 1 ]; then WOODPECKER_BACKEND=" + shQuote(spec.env.WOODPECKER_BACKEND ?? "docker") + "; else WOODPECKER_BACKEND=" + shQuote(spec.env.WOODPECKER_BACKEND ?? "local") + "; fi",
    "if [ \"$HOST_AGENT\" = 0 ] && ! command -v docker >/dev/null 2>&1 && { [ \"$WOODPECKER_BACKEND\" != local ] || ! command -v nerdctl >/dev/null 2>&1; }; then",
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
    "else RUNTIME=''",
    "fi",
    ...proxyRuntimeSetup,
    ...readinessGate,
    // C03: hard admission gate BEFORE runtime proxy mutation and agent start.
    `ecf_worker_readiness_gate ${shQuote(spec.woodpecker_server)} || exit 1`,
    "if [ \"$HOST_AGENT\" = 1 ] && [ \"$WOODPECKER_BACKEND\" = local ]; then :; elif [ -n \"$RUNTIME\" ]; then configure_ecf_runtime_proxy \"$RUNTIME\"; elif [ \"$HOST_AGENT\" = 0 ]; then echo 'ecf-bootstrap: no container runtime available after install' >&2; exit 1; fi",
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
    "if [ \"$HOST_AGENT\" = 1 ]; then",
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
    ...(spec.env.WOODPECKER_BACKEND === "docker" || spec.env.WOODPECKER_BACKEND === "auto-detect"
      ? ["    -v /var/run/docker.sock:/var/run/docker.sock \\"]
      : []),
    `${envFlags} \\`,
    '    "$IMAGE"',
    "fi",
    "",
  );
  return lines.join("\n");
}

/**
 * Legacy requests remain a one-line command; trusted Cell plans prepend a
 * fail-closed readiness gate before the FIXED-POOL container command (§8.1).
 * job through the normal job pipeline (foreground; the pipeline owns retries
 * and cleanup, hence --rm and no --restart).
 */
export function renderPoolCommand(
  spec: BootstrapSpec,
  trustedEnv: Readonly<Record<string, string>> = {},
): string {
  assertHttpsWoodpeckerServerForTrustedReadiness(spec.woodpecker_server, trustedEnv);
  const command = [
    "docker run --pull=never --rm",
    ...(spec.env.WOODPECKER_BACKEND === "docker" || spec.env.WOODPECKER_BACKEND === "auto-detect"
      ? ["-v /var/run/docker.sock:/var/run/docker.sock"]
      : []),
    `--name ${shQuote(spec.agent_name)}`,
    ...envAssignments(spec, trustedEnv),
    shQuote(pinnedAgentImage(spec)),
  ].join(" ");
  return trustedEnv.ECF_WORKER_READINESS_ENABLED === "1"
    ? `${renderPoolReadinessGate(spec.woodpecker_server)}\n${command}`
    : command;
}
