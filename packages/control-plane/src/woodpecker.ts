/**
 * Woodpecker integration (§14, §21 M7, AC9) — control-plane side of the
 * autoscaler contract.
 *
 * A lease corresponds to a woodpecker AGENT, never to a single workflow:
 * desired agents = N → ECF leases = N → agent pulls matching workflows →
 * idle timeout → release.
 *
 * The wire schemas below LOCALLY MIRROR packages/woodpecker/src/types.ts +
 * bootstrap.ts (CONVENTIONS rule 4: cross-package imports only from
 * @ecf/contracts — the woodpecker package must not be imported). Keep them in
 * sync with the autoscaler's ECF_LEASE_ENDPOINTS contract:
 *   GET  /v1/woodpecker/leases?purpose=woodpecker → AgentLeaseInfo[] (bare array)
 *   POST /v1/woodpecker/leases (AcquireAgentLeaseRequest) → {lease_id}
 *   POST /v1/leases/:lease_id/release {reason} → 2xx (404 counts as success)
 */
import { z } from "zod";
import {
  ComputeRequirementSchema,
  DEFAULT_EGRESS_CLASS,
  EcfError,
  EgressClassSchema,
  IsolationSchema,
  JobSpecSchema,
  OciDigestSchema,
  ResourceClassSchema,
  SYSTEMD_ENV_FILE_PLAIN_VALUE_PATTERN,
  canTransitionJob,
  escapeSystemdEnvFileValue,
  isTerminalJobState,
  isolationSatisfies,
  isReservedWoodpeckerEnvKey,
  isReservedWoodpeckerEnvKeyVariant,
  nodeHasCapacity,
  offerSatisfies,
  rankOffers,
  sshPortFor,
  withoutReservedWoodpeckerEnv,
  woodpeckerEnvKeyProblem,
  woodpeckerEnvValueProblem,
} from "@ecf/contracts";
import type { Billing, ComputeRequirement, EgressClass, Isolation, OfferEngine, Timestamp } from "@ecf/contracts";
import { NodeImageRegistry, addSeconds, defaultClock } from "./config.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import type { JobService } from "./jobs.ts";
import { buildLaunchSpec, launchTtlMinutes } from "./launch.ts";
import { assertNoCallerWorkerReadinessOverride, workerReadinessEnvFromPlan } from "./worker-readiness.ts";
import type { LeaseManager } from "./leases.ts";
import { PoolManager } from "./pool.ts";
import type { Store } from "./store/sqlite.ts";
import type { LeaseHistoryPage } from "./store/store-contract.ts";

// ---------------------------------------------------------------------------
// Wire-shape mirrors (see packages/woodpecker/src/types.ts, bootstrap.ts)
// ---------------------------------------------------------------------------

/**
 * F-E03 scope alignment (6b09a62, Issue #608): the reserved-key policy and
 * portable env grammar are OWNED by @ecf/contracts (woodpecker-bootstrap.ts)
 * and shared verbatim with the @ecf/woodpecker autoscaler package. This
 * mirror no longer duplicates validation or escaping logic locally — the
 * names below are re-exported for compatibility with existing imports.
 *
 * Reserved Woodpecker agent env keys that caller-supplied bootstrap env may
 * NEVER set or override (#80/#86 disposition, Issue #96): the per-lease token
 * and the one-workflow invariant are owned by the launcher. Admission rejects
 * them (and reserved-key variants) fail-closed, and the renderers sanitize
 * defensively on top so even an unvalidated literal input can never override
 * the fixed values.
 */
export {
  RESERVED_WOODPECKER_ENV_KEYS,
  isReservedWoodpeckerEnvKey,
} from "@ecf/contracts";

/** Drop reserved keys (and reserved-key variants) from a caller env record (defense in depth). */
const withoutReservedEnv = withoutReservedWoodpeckerEnv;

export const BootstrapSpecSchema = z.object({
  /** Woodpecker server URL the agent connects to (WOODPECKER_SERVER). */
  woodpecker_server: z.string().min(1),
  /** Per-lease agent token (P9/§16.2: never long-lived cloud credentials). */
  agent_token: z.string().min(1),
  agent_name: z.string().min(1),
  /** Image reference WITHOUT digest. */
  agent_image: z.string().min(1),
  /** OCI sha256 digest pinning agent_image (G3 — unpinned refs are refused). */
  agent_image_digest: OciDigestSchema,
  egress_class: EgressClassSchema.default(DEFAULT_EGRESS_CLASS),
  env: z.record(z.string(), z.string()).default({}),
}).superRefine((spec, ctx) => {
  // RESERVED_ENV_POLICY (decided, #96) + F-E03 portable grammar, enforced at
  // admission BEFORE any renderer runs — identical message shapes to the
  // @ecf/woodpecker package's BootstrapSpecSchema (one shared policy,
  // contracts/woodpecker-bootstrap.ts).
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

export const LeasePurposeSchema = z.literal("woodpecker");
export type LeasePurpose = z.infer<typeof LeasePurposeSchema>;

/**
 * B02 (#647): the lease states the autoscaler counts as LIVE for its tick
 * math — everything except the scaler-terminal trio (Released/Failed/Lost,
 * exactly the states packages/woodpecker scaler.ts excludes in its live-lease
 * guards) and the control-plane-internal pre-walk "Requested" state. The hot
 * path filters on this set SERVER-SIDE so a 100k-row terminal backlog (#636)
 * can never re-enter the scaler tick, while `Releasing`/`Interrupted` stay
 * visible (the scaler treats them as live for its never-delete-a-possibly-
 * live-agent guards).
 */
export const LIVE_AGENT_LEASE_STATES = ["Acquiring", "Bound", "Active", "Releasing", "Interrupted"] as const;

/**
 * B02 (#647): retention GC defaults for the opportunistic hot-table cleanup
 * that runs (throttled) on the autoscaler listing path. Only contracts-terminal
 * rows (Released) older than the retention window are archived+deleted, at
 * most maxRowsPerRun rows per run.
 */
export interface WoodpeckerTerminalGcConfig {
  /** Archive+delete Released rows with updated_at older than this many seconds. */
  retentionSeconds: number;
  /** Minimum interval between GC runs (wall clock of the injected Clock). */
  intervalSeconds: number;
  /** Hard cap on rows archived+deleted in ONE GC run (bounded tick latency). */
  maxRowsPerRun: number;
}

export const DEFAULT_TERMINAL_GC: WoodpeckerTerminalGcConfig = {
  retentionSeconds: 30 * 24 * 3600,
  intervalSeconds: 3600,
  maxRowsPerRun: 5000,
};

export const AcquireAgentLeaseRequestSchema = z.object({
  idempotency_key: z.string().min(1),
  agent_name: z.string().min(1),
  cpu: z.number().int().min(1),
  memory_gib: z.number().positive(),
  /** Lease TTL in seconds (§17 deadman). */
  max_seconds: z.number().int().positive(),
  interruptible: z.boolean().default(true),
  isolation: IsolationSchema.nullish(),
  purpose: LeasePurposeSchema,
  bootstrap: BootstrapSpecSchema,
});
export type AcquireAgentLeaseRequest = z.infer<typeof AcquireAgentLeaseRequestSchema>;

/** Lease states visible to the autoscaler (contracts LeaseState minus internal "Requested"). */
export const AgentLeaseStateSchema = z.enum([
  "Acquiring",
  "Bound",
  "Active",
  "Releasing",
  "Released",
  "Failed",
  "Lost",
  "Interrupted",
]);
export type AgentLeaseState = z.infer<typeof AgentLeaseStateSchema>;

export const AgentLeaseInfoSchema = z.object({
  lease_id: z.string().min(1),
  state: AgentLeaseStateSchema,
  idle_since: z.iso.datetime().nullish(),
  created_at: z.iso.datetime(),
  agent_name: z.string().nullish(),
  resource_class: ResourceClassSchema,
});
export type AgentLeaseInfo = z.infer<typeof AgentLeaseInfoSchema>;

export const ReleaseLeaseBodySchema = z.object({
  reason: z.string().max(512).optional(),
}).prefault({});
export type ReleaseLeaseBody = z.infer<typeof ReleaseLeaseBodySchema>;

// ---------------------------------------------------------------------------
// Pool launcher command (fixed-pool path, §8.1)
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
 * The container-run command for the internal launcher job: starts the
 * digest-pinned woodpecker-agent detached on the pool node. G3: refuses
 * unpinned images (the schema already requires a digest — belt and braces).
 *
 * The agent gets the docker socket mounted: woodpecker-agent runs pipeline
 * steps as sibling containers and cannot function without it. §16.4 note —
 * the socket ban applies to USER job containers; this launcher job is
 * platform infrastructure running in the pool's single trust domain (§16.5).
 */
export function renderWoodpeckerPoolCommand(
  bp: BootstrapSpec,
  trustedEnv: Readonly<Record<string, string>> = {},
): string {
  assertHttpsWoodpeckerServerForTrustedReadiness(bp.woodpecker_server, trustedEnv);
  assertNoCallerWorkerReadinessOverride(bp.env, trustedEnv);
  if (!bp.agent_image_digest) {
    throw new EcfError("validation", "woodpecker bootstrap image must be pinned by digest (G3)");
  }
  const parts = [
    "docker run --pull=never -d --rm",
    `--name ${shQuote(bp.agent_name)}`,
    "-v /var/run/docker.sock:/var/run/docker.sock",
    `-e WOODPECKER_SERVER=${shQuote(bp.woodpecker_server)}`,
    // Woodpecker 3.x agents authenticate via WOODPECKER_AGENT_SECRET (gRPC
    // token flag) — the only token env in 3.18.1.
    `-e WOODPECKER_AGENT_SECRET=${shQuote(bp.agent_token)}`,
    `-e WOODPECKER_HOSTNAME=${shQuote(bp.agent_name)}`,
    // one lease = one agent = one workflow at a time (§21 M7) — the POOL
    // path pins it explicitly, exactly like the elastic path and the
    // woodpecker package's own renderer (#96).
    "-e WOODPECKER_MAX_WORKFLOWS=1",
  ];
  for (const [key, value] of Object.entries({ ...withoutReservedEnv(bp.env), ...trustedEnv })) {
    parts.push(`-e ${key}=${shQuote(value)}`);
  }
  parts.push(shQuote(`${bp.agent_image}@${bp.agent_image_digest}`));
  parts.push("agent");
  const command = parts.join(" ");
  return trustedEnv.ECF_WORKER_READINESS_ENABLED === "1"
    ? `${renderPoolReadinessGate(bp.woodpecker_server)}\n${command}`
    : command;
}

/**
 * cloud-init user-data for ELASTIC agent VMs (§8.2/§14): a self-contained bash
 * script that works on ANY Ubuntu/Debian base — on a baked node image (docker
 * pre-installed) it starts in seconds; on a public base image it installs
 * docker first. Applies the lease's break-glass SSH port (§10.1), then runs
 * the digest-pinned agent image (G3) with the per-lease token (P9).
 * Mirrors packages/woodpecker/src/bootstrap.ts renderUserData (rule 4: no
 * cross-package imports) + mounts the host docker socket (sibling containers).
 */
export function renderElasticAgentUserData(
  bp: BootstrapSpec,
  leaseId: string,
  trustedEnv: Readonly<Record<string, string>> = {},
): string {
  assertHttpsWoodpeckerServerForTrustedReadiness(bp.woodpecker_server, trustedEnv);
  assertNoCallerWorkerReadinessOverride(bp.env, trustedEnv);
  const pinned = `${bp.agent_image}@${bp.agent_image_digest}`;
  const port = sshPortFor(leaseId);
  const env: Record<string, string> = {
    WOODPECKER_SERVER: bp.woodpecker_server,
    // Woodpecker 3.x agents auth via WOODPECKER_AGENT_SECRET (gRPC token) —
    // the only token env in 3.18.1.
    WOODPECKER_AGENT_SECRET: bp.agent_token,
    WOODPECKER_HOSTNAME: bp.agent_name,
    WOODPECKER_MAX_WORKFLOWS: "1",
    // Steps run as containers through the HOST docker daemon — the agent
    // itself is a host systemd service on baked images (no agent container,
    // no socket mount).
    WOODPECKER_BACKEND: "docker",
    ECF_EGRESS_CLASS: bp.egress_class,
    // reserved keys are dropped before the spread, so the fixed token and
    // one-workflow invariants win structurally even for unvalidated input
    ...withoutReservedEnv(bp.env),
    // Trusted Cell/readiness values are applied last; request env cannot
    // select or override the persisted proxy endpoint or Cell identity.
    ...trustedEnv,
  };
  const envFlags = Object.entries(env).map(([k, v]) => `  -e ${k}=${shQuote(v)}`).join(" \\\n");
  // systemd EnvironmentFile: KEY=value per line; values outside the plain-token
  // set are DOUBLE-QUOTED with the SHARED contracts escaping (F-E03 scope
  // alignment, 6b09a62): `\` → `\\`, `"` → `\"` — a caller value can never
  // terminate the quoting or inject a new `KEY=VALUE` line (line-injecting
  // control characters are refused at admission; quotes/backslashes are legal
  // values). Identical behavior to the @ecf/woodpecker renderUserData.
  const envFile = Object.entries(env)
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
    "      # This renderer wires the Woodpecker Docker backend to the host Docker socket.",
    "      # nerdctl/containerd health is not proof that the Docker Engine API is available.",
    "      [ \"$RUNTIME\" = docker ] || return 1",
    "      v=\"$(timeout \"$1\" docker version --format \"{{.Server.Version}}\" 2>/dev/null)\" || true",
    "      [ -n \"$v\" ]",
    "      ;;",
    "    local)",
    "      # A baked host agent executes locally and needs no container daemon.",
    "      # A containerized local agent still needs the selected runtime to start its container.",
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
  return [
    "#!/bin/bash",
    "# ECF woodpecker-agent bootstrap — cloud-init user-data for elastic VMs (§14, §21 M7).",
    "# Baked image: agent as a HOST service (systemd or OpenRC) — NO docker needed",
    "# for local-backend workers; docker-backend workers have the engine baked in.",
    "# Public base image fallback: install docker, run the agent in a container.",
    "# G3 digest-pinned image; P9/§16.2: only the per-lease agent token, never cloud credentials.",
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
    ...proxyRuntimeSetup,
    ...readinessGate,
    "",
    "# Break-glass SSH (§10.1): deterministic per-lease high port.",
    `SSH_PORT=${port}`,
    "install -d /etc/ssh/sshd_config.d",
    'printf "Port %s\\n" "$SSH_PORT" > /etc/ssh/sshd_config.d/99-ecf-ssh.conf',
    // Ubuntu 24.04 uses ssh.socket activation — restarting the service alone
    // leaves the socket listening on 22 (live-observed: Port file present,
    // sshd still on 22). Restart the socket first, then the service.
    "systemctl restart ssh.socket 2>/dev/null || true",
    "systemctl restart ssh 2>/dev/null || systemctl restart sshd 2>/dev/null || service ssh restart || rc-service sshd restart 2>/dev/null || true",
    "",
    "WOODPECKER_BACKEND=" + shQuote(env.WOODPECKER_BACKEND ?? "docker"),
    "if [ -x /usr/local/bin/woodpecker-agent ] && (systemctl cat ecf-woodpecker-agent >/dev/null 2>&1 || [ -f /etc/init.d/ecf-woodpecker-agent ]); then HOST_AGENT=1; else HOST_AGENT=0; fi",
    "if [ \"$HOST_AGENT\" = 1 ]; then",
    // The baked branch must select RUNTIME before the gate probes it: the
    // runtime_capability stage dispatches on the selected backend (c681e0a1)
    // and `set -u` aborts the whole script on an unbound RUNTIME — without
    // this selection a baked image with a fully healthy engine would abort
    // admission with an unbound-variable error instead of a typed stage, so
    // no baked host-agent image could ever pass the gate.
    "  if command -v docker >/dev/null 2>&1; then RUNTIME=docker",
    "  elif command -v nerdctl >/dev/null 2>&1; then RUNTIME=nerdctl",
    "  else RUNTIME=''",
    "  fi",
    // C03: hard admission gate BEFORE any agent start or runtime mutation.
    `  ecf_worker_readiness_gate ${shQuote(bp.woodpecker_server)} || exit 1`,
    "  if [ \"$WOODPECKER_BACKEND\" != local ] && [ -n \"$RUNTIME\" ]; then configure_ecf_runtime_proxy \"$RUNTIME\"; fi",
    "  # Baked image (systemd or Alpine/OpenRC): agent as a HOST service; the",
    "  # per-lease token/config lands in the service's env file. Docker is NOT",
    "  # required here — checked BEFORE the docker install so no-docker images",
    "  # (local backend) never hit the apt/Ubuntu path (live-observed exit 1).",
    "  install -d -m 700 /etc/ecf-agent",
    // Web SSH (①): ensure the admin host's relay key is always accepted,
    // regardless of image lineage (the key lives on the egress host only).
    "  mkdir -p /root/.ssh && echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIO84jbiTfa6FNyYZoJVmYrhYpDcr79WqgWfxHx/54bfC ecf-web-ssh' >> /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys || true",
    // Alpine images ship root LOCKED in /etc/shadow ("root:!:"); OpenSSH
    // refuses pubkey auth for locked accounts as "invalid user" (the
    // live-observed root cause of every SSH failure). "*" = no password but
    // NOT locked — pubkey auth works, console login stays impossible.
    "  sed -i \"s/^root:!/root:*/\" /etc/shadow || true",
    "  cat > /etc/ecf-agent/env <<'ECF_ENV_EOF'",
    envFile,
    "ECF_ENV_EOF",
    "  systemctl restart ecf-woodpecker-agent 2>/dev/null || rc-service ecf-woodpecker-agent restart",
    "else",
    "  # Public base image path: agent in a container, steps as sibling",
    "  # containers through the host socket (§16.4/§16.5).",
    "  export DEBIAN_FRONTEND=noninteractive",
    "  if ! command -v docker >/dev/null 2>&1 && { [ \"$WOODPECKER_BACKEND\" != local ] || ! command -v nerdctl >/dev/null 2>&1; }; then",
    "    echo 'ecf-bootstrap: installing docker (public base image)' >&2",
    "    apt-get update -qq",
    "    apt-get install -y -qq ca-certificates curl gnupg >/dev/null",
    "    install -m 0755 -d /etc/apt/keyrings",
    "    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc",
    "    chmod a+r /etc/apt/keyrings/docker.asc",
    '    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list',
    "    apt-get update -qq && apt-get install -y -qq docker-ce docker-ce-cli containerd.io >/dev/null",
    "  fi",
    "  if command -v docker >/dev/null 2>&1; then RUNTIME=docker",
    "  elif command -v nerdctl >/dev/null 2>&1; then RUNTIME=nerdctl",
    '  else echo "ecf-bootstrap: no container runtime available after install" >&2; exit 1',
    "  fi",
    // C03: hard admission gate BEFORE runtime proxy mutation and agent start.
    `  ecf_worker_readiness_gate ${shQuote(bp.woodpecker_server)} || exit 1`,
    "  configure_ecf_runtime_proxy \"$RUNTIME\"",
    `  "$RUNTIME" run -d --name ${shQuote(bp.agent_name)} \\`,
    "    --restart on-failure \\",
    ...(env.WOODPECKER_BACKEND === "docker" || env.WOODPECKER_BACKEND === "auto-detect"
      ? ["    -v /var/run/docker.sock:/var/run/docker.sock \\"]
      : []),
    `${envFlags} \\`,
    `    ${shQuote(pinned)}`,
    "fi",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface WoodpeckerServiceDeps {
  store: Store;
  jobs: JobService;
  leases: LeaseManager;
  pool: PoolManager;
  offerEngine: OfferEngine;
  config: ControlPlaneConfig;
  nodeImages?: NodeImageRegistry;
  clock?: Clock;
  /** Signs the bootstrap agent token in elastic user_data (§16). */
  agentTokenSigner?: (leaseId: string, epoch: number) => string;
  /**
   * B02 (#647): opportunistic terminal-lease retention GC (defaults active).
   * Pass null to disable (tests that want a fixed hot table).
   */
  terminalGc?: WoodpeckerTerminalGcConfig | null;
  /**
   * B02 (#647): fail-closed ceiling for the live-lease listing. Beyond it the
   * service REFUSES to answer instead of silently truncating (an incomplete
   * listing must never drive acquire/release decisions).
   */
  maxLiveListLeases?: number;
}

/** B02 (#647): hard ceiling for one scaler listing (fail-closed above it). */
export const WOODPECKER_LIST_MAX_LIVE_LEASES = 10_000;

export interface AcquireAgentLeaseResult {
  lease_id: string;
  /** True when an existing live lease was replayed for the idempotency_key (AC8). */
  deduped: boolean;
  via: "fixed_pool" | "elastic";
}

export interface ReleaseLeaseResult {
  released: boolean;
  already_released: boolean;
}

export const WOODPECKER_TENANT = "woodpecker";

export class WoodpeckerService {
  private readonly store: Store;
  private readonly jobs: JobService;
  private readonly leases: LeaseManager;
  private readonly pool: PoolManager;
  private readonly offerEngine: OfferEngine;
  private readonly config: ControlPlaneConfig;
  private readonly nodeImages: NodeImageRegistry;
  private readonly clock: Clock;
  private readonly agentTokenSigner: ((leaseId: string, epoch: number) => string) | undefined;
  /** B02 (#647): terminal-lease GC config (null = disabled). */
  private readonly terminalGc: WoodpeckerTerminalGcConfig | null;
  /** B02 (#647): fail-closed live-listing ceiling. */
  private readonly maxLiveListLeases: number;
  /** B02 (#647): wall clock (ms) of the last opportunistic GC run. */
  private lastTerminalGcAtMs = Number.NEGATIVE_INFINITY;

  constructor(deps: WoodpeckerServiceDeps) {
    this.store = deps.store;
    this.jobs = deps.jobs;
    this.leases = deps.leases;
    this.pool = deps.pool;
    this.offerEngine = deps.offerEngine;
    this.config = deps.config;
    this.nodeImages = deps.nodeImages ?? new NodeImageRegistry(deps.config.nodeImages, deps.config.activeNodeImageRevision);
    this.clock = deps.clock ?? defaultClock;
    this.agentTokenSigner = deps.agentTokenSigner;
    this.terminalGc = deps.terminalGc === undefined ? DEFAULT_TERMINAL_GC : deps.terminalGc;
    this.maxLiveListLeases = deps.maxLiveListLeases ?? WOODPECKER_LIST_MAX_LIVE_LEASES;
  }

  /**
   * Acquire an AGENT lease (§14). Idempotent by idempotency_key (§17.1/AC8):
   * the scaler retries with identical keys across restarts and must never get
   * a second resource. Pool-first (P4); elastic burst when the pool is full.
   * Placement failure throws EcfError("no_capacity") — no dangling lease is
   * left behind (failed candidates are released before the error surfaces).
   */
  async acquire(req: AcquireAgentLeaseRequest): Promise<AcquireAgentLeaseResult> {
    const existing = this.store.findLiveLeaseByIdempotencyKey(req.idempotency_key, "woodpecker");
    if (existing) {
      return {
        lease_id: existing.lease_id,
        deduped: true,
        via: existing.resource_class === "fixed_pool" ? "fixed_pool" : "elastic",
      };
    }

    const isolation: Isolation = req.isolation ?? "vm_or_trusted_pool";
    const pooled = await this.acquireFromPool(req, isolation);
    if (pooled) return { lease_id: pooled, deduped: false, via: "fixed_pool" };

    if (!this.config.woodpeckerElasticBurst) {
      throw new EcfError("no_capacity", "no fixed pool capacity for woodpecker agent and elastic burst disabled");
    }
    const leaseId = await this.acquireElastic(req, isolation);
    return { lease_id: leaseId, deduped: false, via: "elastic" };
  }

  /**
   * Release any lease idempotently (§17.6): cancels the linked internal job,
   * gives pool capacity back, and finalizes the lease (elastic leases go
   * through LeaseManager.release → provider). Unknown leases throw
   * not_found → 404, which the scaler client treats as success.
   */
  async release(leaseId: string, reason: string): Promise<ReleaseLeaseResult> {
    const lease = this.store.getLease(leaseId);
    if (!lease) throw new EcfError("not_found", `lease not found: ${leaseId}`);
    if (lease.state === "Released") return { released: true, already_released: true };

    // Linked jobs: woodpecker launcher job (side table) + any job bound to the lease.
    const wp = this.store.getWoodpeckerLease(leaseId);
    const linked = new Set<string>();
    if (wp?.job_id) linked.add(wp.job_id);
    for (const job of this.store.listJobsByLease(leaseId)) linked.add(job.job_id);
    for (const jobId of linked) this.cancelLinkedJob(jobId, reason);

    // Pool capacity: the side table carries the allocation ledger amounts.
    if (wp?.node_id && lease.resource_class === "fixed_pool") {
      this.pool.release(wp.node_id, wp.cpu, wp.memory_gib);
    }

    await this.leases.release(leaseId); // idempotent; fixed_pool finalizes locally
    return { released: true, already_released: false };
  }

  /**
   * Lease list for the autoscaler — bare AgentLeaseInfo[] (§14 desired-count
   * math). B02 (#647): reads are bounded end-to-end — the store pages via a
   * stable keyset cursor with SERVER-SIDE purpose+live-state filtering (a
   * terminal-row backlog never leaves the store), woodpecker side rows are
   * fetched per-lease-id instead of as a full-table map, and the whole live
   * set is reassembled before answering: an overflow above
   * maxLiveListLeases is a typed fail-closed error, never a silent truncation
   * (an incomplete listing must not drive acquire/release decisions).
   */
  list(purpose: LeasePurpose = "woodpecker"): AgentLeaseInfo[] {
    this.maybeGcTerminalLeases(purpose);
    const cap = this.maxLiveListLeases;
    const out: AgentLeaseInfo[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = this.store.listLeasesPage({ filter: { purpose, states: [...LIVE_AGENT_LEASE_STATES] }, cursor });
      if (out.length + page.items.length > cap) {
        throw new EcfError(
          "internal",
          `woodpecker live lease listing exceeded ${String(cap)} rows; refusing silent truncation of the autoscaler hot path`,
        );
      }
      const agentNames = this.store.getAgentNamesByLease(page.items.map((lease) => lease.lease_id));
      for (const lease of page.items) {
        // Live-state filtering already excludes "Requested" (control-plane-
        // internal, pre write-ahead walk) and every scaler-terminal state.
        const agent = this.store.findAgentByLease(lease.lease_id);
        out.push(
          AgentLeaseInfoSchema.parse({
            lease_id: lease.lease_id,
            state: lease.state as AgentLeaseState,
            // Projected from heartbeats of a DEDICATED agent bound to this lease
            // (elastic VMs); pool nodes share their agent → null, and the
            // scaler falls back to Woodpecker last_contact.
            idle_since: agent?.idle_since ?? null,
            created_at: lease.created_at,
            agent_name: agentNames.get(lease.lease_id) ?? null,
            resource_class: lease.resource_class,
          }),
        );
      }
      if (!page.has_more || page.next_cursor == null) break;
      cursor = page.next_cursor;
    }
    return out;
  }

  /**
   * B02 (#647): paged audit cursor over TERMINAL woodpecker leases (hot rows
   * pending GC ∪ archive). Independent of the autoscaler hot path — history
   * reads never inflate scaler ticks and terminal retention never affects
   * live leases.
   */
  history(
    purpose: LeasePurpose,
    query: { cursor?: string | null; limit?: number } = {},
  ): LeaseHistoryPage {
    return this.store.listLeaseHistoryPage({ purpose, cursor: query.cursor, limit: query.limit });
  }

  /**
   * B02 (#647): explicit retention GC entry point (admin endpoint). Runs the
   * same bounded transactional archive+delete as the opportunistic path.
   */
  gcTerminal(
    purpose: LeasePurpose,
    opts: { retentionSeconds?: number; maxRows?: number } = {},
  ): { archived: number } {
    const retentionSeconds = opts.retentionSeconds ?? (this.terminalGc?.retentionSeconds ?? DEFAULT_TERMINAL_GC.retentionSeconds);
    const maxRows = opts.maxRows ?? (this.terminalGc?.maxRowsPerRun ?? DEFAULT_TERMINAL_GC.maxRowsPerRun);
    if (!Number.isFinite(retentionSeconds) || retentionSeconds < 0) {
      throw new EcfError("validation", `gcTerminal: retentionSeconds must be a non-negative number`);
    }
    const cutoff = addSeconds(this.clock(), -retentionSeconds);
    return this.store.archiveTerminalLeases({
      purpose,
      olderThanUpdatedAt: cutoff,
      maxRows,
      archivedAt: this.clock(),
    });
  }

  /**
   * B02 (#647): throttled best-effort GC on the listing path — keeps the hot
   * table bounded without extra infrastructure. Never throws into the tick:
   * a GC hiccup must not fail the autoscaler listing (fail-closed there is
   * reserved for the bounded-read overflow above).
   */
  private maybeGcTerminalLeases(purpose: LeasePurpose): void {
    if (this.terminalGc == null) return;
    const nowMs = Date.parse(this.clock());
    if (!Number.isFinite(nowMs)) return;
    if (nowMs - this.lastTerminalGcAtMs < this.terminalGc.intervalSeconds * 1000) return;
    this.lastTerminalGcAtMs = nowMs;
    try {
      this.gcTerminal(purpose);
    } catch {
      // best-effort: the explicit admin endpoint surfaces GC errors properly
    }
  }

  // ---------------------------------------------------------------------------
  // Pool path (§8.1, P4 fixed-first)
  // ---------------------------------------------------------------------------

  private async acquireFromPool(req: AcquireAgentLeaseRequest, isolation: Isolation): Promise<string | null> {
    const candidates = this.pool
      .list()
      .filter((n) => n.status === "online")
      .filter((n) => nodeHasCapacity(n, req.cpu, req.memory_gib, "x86_64"))
      .filter((n) => isolationSatisfies(isolation, n.isolation))
      .filter((n) => n.region == null || n.region === this.config.homeRegion)
      .sort(PoolManager.byLeastUtilized);

    for (const node of candidates) {
      if (!this.pool.allocate(node.node_id, req.cpu, req.memory_gib)) continue; // lost the race
      const region = node.region ?? this.config.homeRegion;
      let leaseId: string | undefined;
      let jobId: string | undefined;
      // Once assignment insertion is attempted, a thrown write can still mean
      // the row committed. Keep the lease and pool reservation until the
      // gateway has reconciled the cancellation; never free capacity on an
      // ambiguous assignment outcome.
      let assignmentMayExist = false;
      try {
        // §14 agent lease on pool capacity: no provider API is involved, so
        // enforcement is local_reaper and TTL comes from max_seconds.
        const lease = this.leases.createWriteAhead({
          provider: "fixed_pool",
          resource_class: "fixed_pool",
          enforcement: "local_reaper",
          billing: "fixed",
          isolation: "trusted_pool",
          interruptible: req.interruptible,
          ttl_seconds: req.max_seconds,
          tenant: WOODPECKER_TENANT,
          idempotency_key: req.idempotency_key,
          purpose: "woodpecker",
          region,
          zone: node.zone ?? null,
          resource_id: node.node_id,
        });
        leaseId = lease.lease_id;
        const bound = this.leases.bindFixedPool(lease.lease_id, { resource_id: node.node_id, region, zone: node.zone ?? null });
        leaseId = bound.lease_id;
        const trustedEnv = lease.worker_launch_plan == null
          ? {}
          : workerReadinessEnvFromPlan({ plan: lease.worker_launch_plan, leaseId: lease.lease_id });
        assertNoCallerWorkerReadinessOverride(req.bootstrap.env, trustedEnv);

        // Internal launcher job: flows through the normal assignment path so
        // the pool node's agent starts the woodpecker container (§14).
        const { job } = this.jobs.submit(this.buildLauncherJobSpec(req, leaseId, trustedEnv));
        jobId = job.job_id;
        // Persist the lease↔job/node/capacity link BEFORE publishing an
        // assignment that a pool heartbeat can consume concurrently.
        this.store.insertWoodpeckerLease({
          lease_id: leaseId,
          agent_name: req.agent_name,
          job_id: job.job_id,
          node_id: node.node_id,
          cpu: req.cpu,
          memory_gib: req.memory_gib,
          bootstrap: req.bootstrap,
          created_at: this.clock(),
        });
        this.jobs.transition(job.job_id, "Placing");
        this.jobs.transition(job.job_id, "Acquiring");
        // Treat the assignment write as potentially committed even when the
        // store throws (e.g. a lost acknowledgement after a successful commit).
        assignmentMayExist = true;
        this.store.insertAssignment({ lease_id: node.node_id, job_id: job.job_id, issued_at: this.clock(), delivered: false });
        return leaseId;
      } catch (err) {
        // Preserve the reservation if any cleanup step fails: releasing pool
        // capacity while a linked job or lease may still be live is unsafe.
        const cleanupErrors: unknown[] = [];
        if (jobId) {
          try {
            if (assignmentMayExist) {
              // JobService.cancel is intentionally asynchronous for worker-side
              // states. Its cancel flag is not proof that the launcher has
              // drained, so retain both lease and capacity for reconciliation.
              const cancelled = this.jobs.cancel(jobId);
              cleanupErrors.push(new Error(
                `fixed-pool assignment may have committed; cancellation requested for ${jobId} (state=${cancelled.state}); lease and pool reservation retained`,
              ));
            } else {
              // No assignment write was attempted, so the job cannot have
              // reached a pool worker and normal local cleanup is safe.
              this.cancelLinkedJob(jobId, "fixed-pool bootstrap admission failed");
            }
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        if (cleanupErrors.length === 0 && leaseId) {
          try {
            const result = await this.leases.release(leaseId);
            if (result.status !== "released" && result.status !== "not_found") {
              cleanupErrors.push(new Error(result.message ?? "fixed-pool lease release was not confirmed"));
            }
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        if (cleanupErrors.length === 0) {
          try {
            this.pool.release(node.node_id, req.cpu, req.memory_gib);
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        if (cleanupErrors.length > 0) {
          throw new AggregateError([err, ...cleanupErrors], "fixed-pool bootstrap admission failed and cleanup was incomplete; reservation retained where safe");
        }
        throw err;
      }
    }
    return null;
  }

  private buildLauncherJobSpec(
    req: AcquireAgentLeaseRequest,
    leaseId: string,
    trustedEnv: Readonly<Record<string, string>> = {},
  ) {
    // G3: refuse unpinned bootstrap images even if a caller bypassed the schema.
    if (!req.bootstrap.agent_image_digest) {
      throw new EcfError("validation", "woodpecker bootstrap image must be pinned by digest (G3)");
    }
    return JobSpecSchema.parse({
      job: {
        // Keyed per lease so a re-acquire after lease death creates a fresh job.
        idempotency_key: `wp:${req.idempotency_key}:${leaseId}`,
        tenant: WOODPECKER_TENANT,
        source: "woodpecker",
      },
      compute: {
        cpu: req.cpu,
        memory_gib: req.memory_gib,
        max_seconds: req.max_seconds,
        interruptible: req.interruptible,
        isolation: "trusted_pool",
        arch: "x86_64",
        regions: [this.config.homeRegion],
        billing: ["fixed"],
      },
      // Runtime = the pinned agent image unless config provides a dedicated
      // woodpecker runtime revision.
      runtime: this.config.woodpeckerRuntime ?? {
        image: req.bootstrap.agent_image,
        digest: req.bootstrap.agent_image_digest,
      },
      storage: {},
      network: { egress_class: req.bootstrap.egress_class },
      execution: {
        command: ["/bin/sh", "-c", renderWoodpeckerPoolCommand(req.bootstrap, trustedEnv)],
        timeout_seconds: req.max_seconds,
        side_effects: "none", // launcher is idempotent: docker run -d --rm
        env: { ...trustedEnv },
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Elastic burst path (§14 "Fixed Pool -> Aliyun Burst", AC9)
  // ---------------------------------------------------------------------------

  private async acquireElastic(req: AcquireAgentLeaseRequest, isolation: Isolation): Promise<string> {
    const stages: Billing[][] = [];
    if (req.interruptible) stages.push(["spot"]);
    if (this.config.allowOnDemandFallback) stages.push(["on_demand"]);
    if (stages.length === 0) {
      throw new EcfError(
        "no_capacity",
        `no fixed pool capacity and no elastic stage available (interruptible=${String(req.interruptible)}, allowOnDemandFallback=${String(this.config.allowOnDemandFallback)})`,
      );
    }

    const baseReq: ComputeRequirement = ComputeRequirementSchema.parse({
      cpu: req.cpu,
      memory_gib: req.memory_gib,
      max_seconds: req.max_seconds,
      interruptible: req.interruptible,
      isolation,
      arch: "x86_64",
      regions: [this.config.homeRegion],
      capabilities: [],
    });

    const failures: string[] = [];
    for (const billing of stages) {
      const stageReq: ComputeRequirement = { ...baseReq, billing };
      let offers;
      try {
        offers = await this.offerEngine.collectOffers(stageReq);
      } catch (err) {
        failures.push(`collectOffers: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      for (const est of rankOffers(offers, stageReq, this.config.costSettings, offerSatisfies)) {
        const offer = est.offer;
        try {
          if (!(await this.offerEngine.checkStock(offer))) {
            failures.push(`${offer.offer_id}: out of stock`);
            continue;
          }
        } catch (err) {
          failures.push(`${offer.offer_id}: stock check failed: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }

        const ttlMinutes = launchTtlMinutes(baseReq, this.config);
        const lease = this.leases.createWriteAhead({
          provider: offer.provider,
          account: offer.account,
          resource_class: "elastic",
          isolation: "vm",
          enforcement: "both",
          billing: offer.billing,
          interruptible: req.interruptible,
          ttl_seconds: ttlMinutes * 60,
          tenant: WOODPECKER_TENANT,
          offer,
          node_image: this.nodeImages.refFor(offer.provider, offer.region) ?? null,
          idempotency_key: req.idempotency_key,
          purpose: "woodpecker",
          region: offer.region,
          zone: offer.zone === "" ? null : offer.zone,
        });
        // All local launch-material and trusted-plan checks happen before provider
        // acquire. If any fail, close the write-ahead Requested row locally so a
        // rejected bootstrap request cannot leave an orphan lease behind.
        let spec: ReturnType<typeof buildLaunchSpec>;
        try {
          // Elastic woodpecker requires a node image whose cloud-init handles the
          // "woodpecker" user_data section below (documented integration note).
          spec = buildLaunchSpec(
            { config: this.config, nodeImages: this.nodeImages, clock: this.clock, agentTokenSigner: this.agentTokenSigner },
            {
              leaseId: lease.lease_id,
              epoch: lease.epoch,
              offer,
              req: baseReq,
              egressClass: req.bootstrap.egress_class as EgressClass,
              tenant: WOODPECKER_TENANT,
              purpose: "woodpecker",
              ...(lease.worker_launch_plan != null ? { workerLaunchPlan: lease.worker_launch_plan } : {}),
              userDataExtra: { woodpecker: { ...req.bootstrap } },
            },
          );
          const trustedEnv = lease.worker_launch_plan == null
            ? {}
            : workerReadinessEnvFromPlan({ plan: lease.worker_launch_plan, leaseId: lease.lease_id });
          assertNoCallerWorkerReadinessOverride(req.bootstrap.env, trustedEnv);
          // The VM boots straight into the agent bootstrap script. The trusted
          // plan is retained in the durable lease and projected into the script;
          // it is never reconstructed from caller bootstrap env.
          spec.user_data = renderElasticAgentUserData(req.bootstrap, lease.lease_id, trustedEnv);
        } catch (err) {
          try {
            const cleanup = await this.leases.release(lease.lease_id);
            if (cleanup.status !== "released" && cleanup.status !== "not_found") {
              throw new Error(cleanup.message ?? "write-ahead lease release was not confirmed");
            }
          } catch (cleanupError) {
            throw new AggregateError([err, cleanupError], "elastic bootstrap admission failed and its write-ahead lease could not be closed");
          }
          throw err;
        }
        const result = await this.leases.acquire(lease.lease_id, spec);
        // F-C08: "retry_later" is an INDETERMINATE outcome — the first effect
        // may still materialize. The durable Acquiring lease stays for the
        // resume/sweeper path (never released here, never re-minted under a
        // new lease id), candidate expansion stops entirely, and the same key
        // is reused: a retry dedupes onto this exact lease (§17.1/AC8).
        // Only a DEFINITIVE failure falls through to the next candidate.
        if (result.status === "acquired" || result.status === "already_exists" || result.status === "retry_later") {
          this.store.insertWoodpeckerLease({
            lease_id: lease.lease_id,
            agent_name: req.agent_name,
            job_id: null,
            node_id: null,
            cpu: req.cpu,
            memory_gib: req.memory_gib,
            bootstrap: req.bootstrap,
            created_at: this.clock(),
          });
          return lease.lease_id;
        }
        failures.push(`${offer.offer_id}: acquire ${result.status}${result.message ? `: ${result.message}` : ""}`);
        // No dangling half-created lease: failed candidates are released (§17.6).
        await this.leases.release(lease.lease_id).catch(() => undefined);
      }
    }
    throw new EcfError("no_capacity", `no elastic capacity for woodpecker agent lease (${failures.join("; ") || "no offers"})`, {
      failures,
    });
  }

  private cancelLinkedJob(jobId: string, reason: string): void {
    const job = this.jobs.maybeGet(jobId);
    if (!job || isTerminalJobState(job.state)) return;
    const now: Timestamp = this.clock();
    if (canTransitionJob(job.state, "Cancelled")) {
      this.store.deleteAssignmentsForJob(jobId);
      this.jobs.transition(jobId, "Cancelled", {
        result: {
          state: "Cancelled",
          exit_code: null,
          message: `lease released: ${reason}`.trim(),
          artifacts: [],
          attempts: job.attempt,
          started_at: job.started_at,
          finished_at: now,
        },
      });
    } else {
      this.jobs.cancel(jobId); // e.g. Collecting: flag; the gateway path drains it
    }
  }
}
