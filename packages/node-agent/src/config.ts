/**
 * Agent configuration (§11 Node Agent).
 *
 * The agent is configured entirely from its environment (plus optional CLI
 * overrides) — no config files on the worker. Identity comes from the signed
 * agent token issued by the control plane (`signAgentToken` format:
 * `${agent_id}:${lease_id}:${epoch}:${mac}`). The agent parses the token
 * WITHOUT verifying the HMAC (it does not hold the secret; the control plane
 * verifies on every request) to derive agent_id / epoch / lease binding.
 * Role is derived from the lease binding: empty lease → "pool" (§8.1),
 * non-empty lease → "elastic" (§8.2).
 */
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AgentRoleSchema, EcfError, type AgentRole } from "@ecf/contracts";

export const RuntimeBackendSchema = z.enum(["process", "docker", "containerd"]);
export type RuntimeBackend = z.infer<typeof RuntimeBackendSchema>;

export const AgentConfigSchema = z.object({
  control_plane_url: z.url(),
  /** Signed agent token from the control plane (contracts `signAgentToken`). */
  agent_token: z.string().min(1),
  agent_id: z.string().min(1).optional(),
  role: AgentRoleSchema.optional(),
  epoch: z.number().int().min(1).optional(),
  lease_id: z.string().optional(),
  heartbeat_interval_seconds: z.number().positive().default(5),
  heartbeat_jitter_seconds: z.number().nonnegative().default(1),
  missed_heartbeat_limit: z.number().int().positive().default(6),
  work_dir: z.string().min(1).default(path.join(os.tmpdir(), "ecf-agent")),
  runtime_backend: RuntimeBackendSchema.default("process"),
  /** CIDRs classified as internal for network accounting (§10.3). */
  internal_cidrs: z.array(z.string()).default([]),
  log_flush_ms: z.number().int().positive().default(250),
  log_chunk_max_bytes: z.number().int().positive().default(4096),
  /** Optional node image revision id reported on heartbeats (§7.5, §12). */
  node_image_revision: z.string().optional(),
  /**
   * INT001 composition: the deployment-configured DNS readiness probe for the
   * per-job gate (N002 "an unproven resolver refuses — fail-closed by
   * direction"). The probe NAME must resolve via every configured resolver
   * from inside the job netns; expect_a pins the answer when given. Absent =
   * no probe: any gate topology with resolvers refuses readiness (the honest
   * fail-closed direction) — there is no bypass.
   */
  gate_dns_probe_name: z.string().min(1).optional(),
  gate_dns_probe_expect_a: z.string().min(1).optional(),
  /** Trusted Cell readiness identity, emitted only from the persisted C02 plan. */
  cell_id: z.string().min(1).optional(),
  cell_config_revision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  cell_proxy_https_url: z.string().url().refine((value) => {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" && url.password === "" && url.pathname === "/" &&
      url.search === "" && url.hash === "";
  }, "must be an unauthenticated HTTP(S) proxy URL without path/query").optional(),
  worker_readiness_enabled: z.boolean().default(false),
  worker_readiness_timeout_ms: z.number().int().min(100).max(30_000).default(5_000),
  worker_readiness_backoff_base_ms: z.number().int().min(100).max(30_000).default(1_000),
  worker_readiness_backoff_max_ms: z.number().int().min(1_000).max(300_000).default(30_000),
}).superRefine((config, ctx) => {
  if ((config.cell_id || config.cell_config_revision || config.cell_proxy_https_url) &&
      !config.worker_readiness_enabled) {
    ctx.addIssue({
      code: "custom",
      path: ["worker_readiness_enabled"],
      message: "trusted Cell identity cannot disable worker readiness",
    });
  }
  if (config.worker_readiness_enabled) {
    if (!config.cell_id) ctx.addIssue({ code: "custom", path: ["cell_id"], message: "Cell id is required when worker readiness is enabled" });
    if (!config.cell_config_revision) ctx.addIssue({ code: "custom", path: ["cell_config_revision"], message: "Cell config revision is required when worker readiness is enabled" });
    if (!config.cell_proxy_https_url) ctx.addIssue({ code: "custom", path: ["cell_proxy_https_url"], message: "trusted HTTPS proxy URL is required when worker readiness is enabled" });
  }
  if (config.worker_readiness_backoff_max_ms < config.worker_readiness_backoff_base_ms) {
    ctx.addIssue({ code: "custom", path: ["worker_readiness_backoff_max_ms"], message: "readiness backoff max must be >= base" });
  }
});
export type AgentConfigInput = z.input<typeof AgentConfigSchema>;
type AgentConfigBase = z.infer<typeof AgentConfigSchema>;

/** Config with identity fields resolved (from explicit values or the token). */
export type AgentConfig = Omit<AgentConfigBase, "agent_id" | "role" | "epoch" | "lease_id"> & {
  agent_id: string;
  role: AgentRole;
  epoch: number;
  /** null for pool agents not bound to a lease yet. */
  lease_id: string | null;
};

/** Environment variable → config field mapping used by `main.ts`. */
export const AGENT_ENV_MAP: Readonly<Record<string, string>> = {
  ECF_CONTROL_PLANE_URL: "control_plane_url",
  ECF_AGENT_TOKEN: "agent_token",
  ECF_AGENT_ID: "agent_id",
  ECF_ROLE: "role",
  ECF_EPOCH: "epoch",
  ECF_LEASE_ID: "lease_id",
  ECF_HEARTBEAT_INTERVAL_SECONDS: "heartbeat_interval_seconds",
  ECF_HEARTBEAT_JITTER_SECONDS: "heartbeat_jitter_seconds",
  ECF_MISSED_HEARTBEAT_LIMIT: "missed_heartbeat_limit",
  ECF_WORK_DIR: "work_dir",
  ECF_RUNTIME_BACKEND: "runtime_backend",
  ECF_INTERNAL_CIDRS: "internal_cidrs",
  ECF_LOG_FLUSH_MS: "log_flush_ms",
  ECF_LOG_CHUNK_MAX_BYTES: "log_chunk_max_bytes",
  ECF_NODE_IMAGE_REVISION: "node_image_revision",
  ECF_GATE_DNS_PROBE_NAME: "gate_dns_probe_name",
  ECF_GATE_DNS_PROBE_EXPECT_A: "gate_dns_probe_expect_a",
  ECF_CELL_ID: "cell_id",
  ECF_CELL_CONFIG_REVISION: "cell_config_revision",
  ECF_CELL_PROXY_HTTPS_URL: "cell_proxy_https_url",
  ECF_WORKER_READINESS_ENABLED: "worker_readiness_enabled",
  ECF_WORKER_READINESS_TIMEOUT_MS: "worker_readiness_timeout_ms",
  ECF_WORKER_READINESS_BACKOFF_BASE_MS: "worker_readiness_backoff_base_ms",
  ECF_WORKER_READINESS_BACKOFF_MAX_MS: "worker_readiness_backoff_max_ms",
};

const NUMERIC_FIELDS: ReadonlySet<string> = new Set([
  "epoch",
  "heartbeat_interval_seconds",
  "heartbeat_jitter_seconds",
  "missed_heartbeat_limit",
  "log_flush_ms",
  "log_chunk_max_bytes",
  "worker_readiness_timeout_ms",
  "worker_readiness_backoff_base_ms",
  "worker_readiness_backoff_max_ms",
]);

const BOOLEAN_FIELDS: ReadonlySet<string> = new Set(["worker_readiness_enabled"]);
const CONFIG_FIELDS: ReadonlySet<string> = new Set(Object.values(AGENT_ENV_MAP));
// Trusted worker fields are provisioned by the immutable lease bootstrap; flags
// may not turn off readiness or redirect its Cell/proxy identity.
const TRUSTED_WORKER_FIELDS: ReadonlySet<string> = new Set([
  "cell_id", "cell_config_revision", "cell_proxy_https_url",
  "worker_readiness_enabled", "worker_readiness_timeout_ms",
  "worker_readiness_backoff_base_ms", "worker_readiness_backoff_max_ms",
]);

/** Loose token payload without HMAC verification (agent side; see header). */
export interface AgentTokenParts {
  agent_id: string;
  lease_id: string;
  epoch: number;
}

export function parseAgentTokenLoose(token: string): AgentTokenParts | undefined {
  const parts = token.split(":");
  if (parts.length !== 4) return undefined;
  const [agentId, leaseId, epochStr] = parts as [string, string, string];
  const epoch = Number(epochStr);
  if (!Number.isInteger(epoch) || epoch < 1) return undefined;
  if (agentId === "") return undefined;
  return { agent_id: agentId, lease_id: leaseId, epoch };
}

/**
 * Load the agent config from `env` (see AGENT_ENV_MAP) with optional argv
 * overrides (`--field-name=value` or `--field-name value`; dashes map to
 * underscores). Throws EcfError("validation") on bad/missing values.
 */
export function loadAgentConfig(
  env: Record<string, string | undefined>,
  argv: readonly string[] = [],
): AgentConfig {
  const raw: Record<string, unknown> = {};
  for (const [envKey, field] of Object.entries(AGENT_ENV_MAP)) {
    const v = env[envKey];
    if (v !== undefined && v !== "") raw[field] = v;
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined || !arg.startsWith("--")) continue;
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    let key: string;
    let value: string;
    if (eq >= 0) {
      key = body.slice(0, eq);
      value = body.slice(eq + 1);
    } else {
      key = body;
      const nxt = argv[i + 1];
      if (nxt !== undefined && !nxt.startsWith("--")) {
        value = nxt;
        i++;
      } else {
        value = "true";
      }
    }
    const field = key.replace(/-/g, "_");
    if (!CONFIG_FIELDS.has(field)) {
      throw new EcfError("validation", `unknown agent flag: --${key}`);
    }
    if (TRUSTED_WORKER_FIELDS.has(field)) {
      throw new EcfError("validation", "trusted Cell worker readiness cannot be overridden via CLI flags");
    }
    raw[field] = value;
  }
  // Coerce string-typed numerics and comma lists (env/argv are always strings).
  for (const field of Object.keys(raw)) {
    const v = raw[field];
    if (typeof v !== "string") continue;
    if (NUMERIC_FIELDS.has(field)) {
      const n = Number(v);
      if (!Number.isFinite(n)) {
        throw new EcfError("validation", `${field} must be a number, got: ${v}`);
      }
      raw[field] = n;
    } else if (BOOLEAN_FIELDS.has(field)) {
      if (v === "1" || v.toLowerCase() === "true") raw[field] = true;
      else if (v === "0" || v.toLowerCase() === "false") raw[field] = false;
      else throw new EcfError("validation", `${field} must be true/false or 1/0`);
    } else if (field === "internal_cidrs") {
      raw[field] = v.split(",").map((s) => s.trim()).filter((s) => s !== "");
    }
  }

  const parsed = AgentConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EcfError("validation", `invalid agent config: ${parsed.error.message}`, parsed.error.issues);
  }
  const base = parsed.data;

  const tok = parseAgentTokenLoose(base.agent_token);
  const agentId = base.agent_id ?? tok?.agent_id;
  if (agentId === undefined || agentId === "") {
    throw new EcfError(
      "validation",
      "agent_id missing: set ECF_AGENT_ID or supply a signed ECF_AGENT_TOKEN",
    );
  }
  const leaseId = base.lease_id ?? (tok ? tok.lease_id : null);
  const resolvedLease: string | null = leaseId === "" || leaseId === undefined ? null : leaseId;
  const epoch = base.epoch ?? tok?.epoch ?? 1;
  // Role derives from the lease binding: empty lease → pool worker (§8.1).
  const role: AgentRole = base.role ?? (resolvedLease !== null ? "elastic" : "pool");

  return { ...base, agent_id: agentId, role, epoch, lease_id: resolvedLease };
}

/**
 * INT001 composition helper: the deployment DNS readiness probe passed to the
 * GateRuntime (main.ts). One authoritative source — the agent env (the agent's
 * only config path, see header). null = no probe configured; the gate then
 * refuses resolver-dependent readiness fail-closed (N002 direction), it never
 * guesses a probe target.
 */
export function dnsProbeFromConfig(config: AgentConfig): { name: string; expectA?: string } | null {
  if (!config.gate_dns_probe_name) return null;
  return {
    name: config.gate_dns_probe_name,
    ...(config.gate_dns_probe_expect_a ? { expectA: config.gate_dns_probe_expect_a } : {}),
  };
}
