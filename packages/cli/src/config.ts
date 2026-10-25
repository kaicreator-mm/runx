/**
 * CLI configuration (composition root, §21 M6).
 *
 * Precedence: built-in dev defaults < config file < environment overrides <
 * programmatic overrides. File search order: explicit `--config` argument →
 * `./ecf.config.json` → `ECF_CONFIG` env. Pass `file: ""` to skip file
 * loading entirely (used by tests and the embedded e2e run).
 *
 * Dev defaults are chosen so `ecf serve --dev` works with ZERO configuration:
 * deployment "dev", FakeProvider, FsBackend under .ecf/storage, sqlite under
 * .ecf/ecf.sqlite, and an ephemeral generated agent secret (warned about).
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { EcfError, EgressClassSchema, NodeImageRevisionSchema } from "@ecf/contracts";
import { CliV06OperatorConfigSchema } from "./v06-product-config.ts";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const CliAliyunConfigSchema = z.object({
  defaultRegion: z.string().nullish(),
  /** Auto-provision vSwitch/SG in acquire when missing (requires offer zone). */
  provisionNetwork: z.boolean().default(false),
  dryRun: z.boolean().default(true),
  regions: z.array(z.string()).default([]),
  account: z.string().nullish(),
});
export type CliAliyunConfig = z.infer<typeof CliAliyunConfigSchema>;

export const CliTencentConfigSchema = z.object({
  defaultRegion: z.string().nullish(),
  spotDiscountFallback: z.number().positive().nullish(),
  account: z.string().nullish(),
});
export type CliTencentConfig = z.infer<typeof CliTencentConfigSchema>;

export const CliProvidersSchema = z.object({
  /** Absent/null = disabled. Presence enables (credentials are probed from env at compose time). */
  aliyun: CliAliyunConfigSchema.nullish(),
  tencent: CliTencentConfigSchema.nullish(),
  /** Deterministic in-memory provider (dev/e2e). */
  fake: z.boolean().default(false),
});
export type CliProviders = z.infer<typeof CliProvidersSchema>;

export const CliStorageSchema = z.object({
  scheme: z.enum(["fs", "mem", "oss"]).default("fs"),
  /** Root directory for scheme "fs". */
  root: z.string().default(".ecf/storage"),
  bucket: z.string().nullish(),
  region: z.string().nullish(),
  /** §10.3 internal-first: use the OSS internal endpoint inside the VPC. */
  internal: z.boolean().default(true),
  endpoint: z.string().nullish(),
  /** Task-scoped credential lifetime handed to workers (§16.3). */
  credentialTtlSeconds: z.number().int().positive().default(900),
});
export type CliStorage = z.infer<typeof CliStorageSchema>;

export const CliListenSchema = z.object({
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(0).max(65535).default(8787),
});
export type CliListen = z.infer<typeof CliListenSchema>;

/** Woodpecker autoscaler settings; passed through to AutoScalerConfigSchema. */
export const CliWoodpeckerSchema = z.object({
  serverUrl: z.string().nullish(),
  /** WOODPECKER_SERVER handed to agents (container-reachable address). */
  agentServerUrl: z.string().nullish(),
  /** Prefer ECF_WOODPECKER_TOKEN env; config value is a fallback (never logged). */
  token: z.string().nullish(),
  /** Digest-pinned agent image `<image>[@tag]@sha256:<64hex>` (G3). Required for `woodpecker scale`. */
  agentImage: z.string().nullish(),
  /** Network policy for the internal launcher job (default: registries). */
  egressClass: EgressClassSchema.nullish(),
  agentNamePrefix: z.string().nullish(),
  controlPlaneUrl: z.string().nullish(),
  minAgents: z.number().int().min(0).nullish(),
  maxAgents: z.number().int().min(0).nullish(),
  idleTimeoutSeconds: z.number().int().positive().nullish(),
  leaseTtlSeconds: z.number().int().positive().nullish(),
  scaleIntervalMs: z.number().int().positive().nullish(),
  agentResources: z
    .object({
      cpu: z.number().int().min(1).nullish(),
      memory_gib: z.number().positive().nullish(),
    })
    .nullish(),
  /** Extra env for agent containers (e.g. WOODPECKER_LABELS for queue routing). */
  env: z.record(z.string(), z.string()).nullish(),
});
export type CliWoodpecker = z.infer<typeof CliWoodpeckerSchema>;

export const CliVerifySchema = z.object({
  reportsDir: z.string().default("verify-reports"),
  instanceType: z.string().nullish(),
  imageId: z.string().nullish(),
  region: z.string().nullish(),
  ttlMinutes: z.number().int().positive().default(35),
});
export type CliVerify = z.infer<typeof CliVerifySchema>;

/** Optional control-plane tuning passthrough (intervals etc.). */
export const CliTuningSchema = z.object({
  intervals: z
    .object({
      schedulerMs: z.number().int().positive().optional(),
      renewMs: z.number().int().positive().optional(),
      observeMs: z.number().int().positive().optional(),
      sweeperMs: z.number().int().positive().optional(),
      poolMs: z.number().int().positive().optional(),
      catalogMs: z.number().int().positive().optional(),
    })
    .nullish(),
  heartbeatIntervalSeconds: z.number().int().positive().nullish(),
  leaseTtlSeconds: z.number().int().positive().nullish(),
  graceSeconds: z.number().int().nonnegative().nullish(),
});
export type CliTuning = z.infer<typeof CliTuningSchema>;

export const CliSshSchema = z.object({
  /** OpenSSH public key ("ssh-ed25519 AAAA… comment"); empty = no keypair. */
  publicKey: z.string().default(""),
});
export type CliSsh = z.infer<typeof CliSshSchema>;

/** Worker network topology passthrough (§10.1); see control-plane NetworkTopologySchema. */
export const CliNetworkSchema = z.object({
  /** Outbound-only public IPs on elastic workers (no egress NAT deployment). */
  publicIp: z.boolean().default(false),
});
export type CliNetwork = z.infer<typeof CliNetworkSchema>;

// ---------------------------------------------------------------------------
// WIR001 (Q3 Option A) additive capability/config groups. Mirror keys only —
// the control-plane schema validates the groups strictly at
// createControlPlane; a missing group composes the dependent capability
// DISABLED with an explicit reason (never a silent default enabling it).
// ---------------------------------------------------------------------------

/** API002 admin→CP assertion channel (shared secret on both processes). */
export const CliPrincipalChannelSchema = z
  .object({
    secret: z.string().min(16),
    keyId: z.string().min(1).nullish(),
  })
  .strict();
export type CliPrincipalChannel = z.infer<typeof CliPrincipalChannelSchema>;

/** Environment feature flags (explicit operator opt-OUT only). */
export const CliEnvironmentsSchema = z
  .object({
    enabled: z.boolean().nullish(),
  })
  .strict();
export type CliEnvironments = z.infer<typeof CliEnvironmentsSchema>;

/**
 * Build backend group passthrough (RT002 adapter operator config, verbatim).
 * The strict validation lives in the control-plane BuildBackendConfigSchema.
 */
export const CliBuildSchema = z
  .object({
    adapter: z.record(z.string(), z.unknown()),
  })
  .strict();
export type CliBuild = z.infer<typeof CliBuildSchema>;

// ---------------------------------------------------------------------------
// T01 (#263): deployment-effective tenant (single-tenant Product amendment;
// L2 §4 deployment boundary). Exactly one effective tenant per deployment,
// owner-specified via trusted configuration ONLY. See resolveEffectiveTenant.
// ---------------------------------------------------------------------------

/**
 * Owner-specified deployment-effective tenant value. Explicit config file /
 * programmatic value only: no environment-variable override exists (an
 * attempted ECF_TENANT env switch is rejected in envOverrides), and the
 * configured `deployment` ID is never derived into a tenant.
 */
export const DeploymentTenantSchema = z
  .string()
  .trim()
  .min(1, "tenant must be a non-empty string")
  .max(128, "tenant must be at most 128 characters")
  .refine((t) => !/[\x00-\x1f\x7f]/.test(t), "tenant must not contain control characters")
  .refine((t) => !t.includes("/") && t !== "." && t !== "..", 'tenant must not contain "/" or be "." / ".."');
export type DeploymentTenant = z.infer<typeof DeploymentTenantSchema>;

export const CliConfigSchema = z.object({
  deployment: z.string().min(1).default("dev"),
  /**
   * T01 / v0.5.1 security successor: explicit deployment-effective tenant.
   * Absent (key omitted / undefined) = see resolveEffectiveTenant; never
   * silently derived from `deployment`. An EXPLICIT null is rejected at parse
   * time (typed rejection): null is an erasing override on the owner identity
   * property, not absence, and must not clear a configured tenant
   * (#263 P2-271-03).
   */
  tenant: DeploymentTenantSchema.optional(),
  homeRegion: z.string().min(1).default("fake-east"),
  /** HMAC secret for agent tokens; generated (with a warning) when empty. */
  agentSecret: z.string().default(""),
  dbPath: z.string().default(".ecf/ecf.sqlite"),
  adminToken: z.string().nullish(),
  listen: CliListenSchema.prefault({}),
  providers: CliProvidersSchema.prefault({}),
  storage: CliStorageSchema.prefault({}),
  allowOnDemandFallback: z.boolean().default(false),
  nodeImages: z.array(NodeImageRevisionSchema).default([]),
  activeNodeImageRevision: z.string().nullish(),
  woodpecker: CliWoodpeckerSchema.nullish(),
  network: CliNetworkSchema.prefault({}),
  verify: CliVerifySchema.prefault({}),
  tuning: CliTuningSchema.prefault({}),
  /** Break-glass SSH: instances bind this keypair at creation (§10.1). */
  ssh: CliSshSchema.prefault({}),
  /** WIR001 Q3: N002 gate intent (absent = ungated deployment; the group is validated by the control plane). */
  gate: z.record(z.string(), z.unknown()).nullish(),
  /** WIR001 Q3: build backend group passthrough (absent = build admission disabled with reason). */
  build: CliBuildSchema.nullish(),
  /** WIR001 Q3: API002 assertion channel (absent = application routes fail closed). */
  principalChannel: CliPrincipalChannelSchema.nullish(),
  /** WIR001 Q3: environment feature flags (absent = compose with fail-closed admission). */
  environments: CliEnvironmentsSchema.nullish(),
  /**
   * v0.6 U01 operator-facing safe references only. No tenant selector,
   * filesystem path, provider secret, raw proxy command or Worker endpoint.
   */
  v06: CliV06OperatorConfigSchema.prefault({}),
});
export type CliConfig = z.infer<typeof CliConfigSchema>;

export interface LoadedConfig {
  config: CliConfig;
  /** Non-fatal notices (e.g. generated ephemeral agent secret). */
  warnings: string[];
  /** Config file actually loaded, or null. */
  source: string | null;
}

export interface LoadConfigOptions {
  /** Base directory for the `./ecf.config.json` search. Default process.cwd(). */
  cwd?: string;
}

// ---------------------------------------------------------------------------
// Env overrides
// ---------------------------------------------------------------------------

function envBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  const s = v.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off", ""].includes(s)) return false;
  return undefined;
}

/** Provider enable flags: truthy → {} (enabled), falsy → null (disabled). */
function envProviderFlag(v: string | undefined): Record<string, never> | null | undefined {
  const b = envBool(v);
  if (b === undefined) return undefined;
  return b ? {} : null;
}

/** Map recognized ECF_* environment variables onto a partial config. */
export function envOverrides(env: Record<string, string | undefined>): Record<string, unknown> {
  // T01: no admin-supplied tenant switch via env. The deployment-effective
  // tenant is owner-specified trusted configuration (file/programmatic); any
  // ECF_TENANT presence — even empty — is a denied foreign override.
  if (env.ECF_TENANT !== undefined) {
    throw new EcfError(
      "validation",
      "ECF_TENANT is not supported: the deployment-effective tenant must be set in the config file " +
        "or programmatically; environment-supplied tenant switching is denied for a single-tenant deployment.",
    );
  }
  const out: Record<string, unknown> = {};
  if (env.ECF_DEPLOYMENT) out.deployment = env.ECF_DEPLOYMENT;
  if (env.ECF_HOME_REGION) out.homeRegion = env.ECF_HOME_REGION;
  if (env.ECF_AGENT_SECRET) out.agentSecret = env.ECF_AGENT_SECRET;
  if (env.ECF_SSH_PUBLIC_KEY) out.ssh = { publicKey: env.ECF_SSH_PUBLIC_KEY };
  if (env.ECF_ADMIN_TOKEN) out.adminToken = env.ECF_ADMIN_TOKEN;
  if (env.ECF_DB_PATH) out.dbPath = env.ECF_DB_PATH;
  if (env.ECF_ALLOW_ON_DEMAND !== undefined) {
    const b = envBool(env.ECF_ALLOW_ON_DEMAND);
    if (b !== undefined) out.allowOnDemandFallback = b;
  }

  const storage: Record<string, unknown> = {};
  if (env.ECF_STORAGE_ROOT) storage.root = env.ECF_STORAGE_ROOT;
  if (env.ECF_STORAGE_SCHEME) storage.scheme = env.ECF_STORAGE_SCHEME;
  if (env.ECF_STORAGE_BUCKET) storage.bucket = env.ECF_STORAGE_BUCKET;
  if (env.ECF_STORAGE_REGION) storage.region = env.ECF_STORAGE_REGION;
  if (Object.keys(storage).length > 0) out.storage = storage;

  const listen: Record<string, unknown> = {};
  if (env.ECF_LISTEN_HOST) listen.host = env.ECF_LISTEN_HOST;
  if (env.ECF_LISTEN_PORT) {
    const port = Number(env.ECF_LISTEN_PORT);
    if (!Number.isInteger(port)) {
      throw new EcfError("validation", `ECF_LISTEN_PORT must be an integer, got: ${env.ECF_LISTEN_PORT}`);
    }
    listen.port = port;
  }
  if (Object.keys(listen).length > 0) out.listen = listen;

  const providers: Record<string, unknown> = {};
  const aliyun = envProviderFlag(env.ECF_PROVIDER_ALIYUN);
  if (aliyun !== undefined) providers.aliyun = aliyun;
  const tencent = envProviderFlag(env.ECF_PROVIDER_TENCENT);
  if (tencent !== undefined) providers.tencent = tencent;
  const fake = envBool(env.ECF_PROVIDER_FAKE);
  if (fake !== undefined) providers.fake = fake;
  if (Object.keys(providers).length > 0) out.providers = providers;

  const woodpecker: Record<string, unknown> = {};
  if (env.ECF_WOODPECKER_URL) woodpecker.serverUrl = env.ECF_WOODPECKER_URL;
  if (env.ECF_WOODPECKER_TOKEN) woodpecker.token = env.ECF_WOODPECKER_TOKEN;
  if (env.ECF_WOODPECKER_AGENT_IMAGE) woodpecker.agentImage = env.ECF_WOODPECKER_AGENT_IMAGE;
  if (Object.keys(woodpecker).length > 0) out.woodpecker = woodpecker;

  if (env.ECF_PUBLIC_WORKERS !== undefined) {
    const b = envBool(env.ECF_PUBLIC_WORKERS);
    if (b !== undefined) out.network = { publicIp: b };
  }

  // WIR001 Q3: API002 assertion-channel env (shared secret on both processes).
  const principalChannel: Record<string, unknown> = {};
  if (env.ECF_APPLICATION_ASSERTION_SECRET) principalChannel.secret = env.ECF_APPLICATION_ASSERTION_SECRET;
  if (env.ECF_APPLICATION_ASSERTION_KEY_ID) principalChannel.keyId = env.ECF_APPLICATION_ASSERTION_KEY_ID;
  if (Object.keys(principalChannel).length > 0) out.principalChannel = principalChannel;

  return out;
}

// ---------------------------------------------------------------------------
// Merge + load
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Recursive merge for plain objects; arrays/scalars replace wholesale. `null` deletes. */
export function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) {
      out[k] = null;
    } else if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function resolveConfigFile(file: string | undefined, env: Record<string, string | undefined>, cwd: string): string | null {
  if (file === "") return null; // explicit "no file"
  if (file) {
    const p = path.resolve(cwd, file);
    if (!existsSync(p)) throw new EcfError("not_found", `config file not found: ${p}`);
    return p;
  }
  const local = path.resolve(cwd, "ecf.config.json");
  if (existsSync(local)) return local;
  if (env.ECF_CONFIG) {
    const p = path.resolve(cwd, env.ECF_CONFIG);
    if (!existsSync(p)) throw new EcfError("not_found", `ECF_CONFIG file not found: ${p}`);
    return p;
  }
  return null;
}

/**
 * Load the CLI config: file (search chain above) merged with ECF_* env
 * overrides merged with programmatic `overrides`. Zod-validated.
 */
export function loadConfig(
  file?: string,
  env: Record<string, string | undefined> = process.env,
  overrides?: Record<string, unknown>,
  opts: LoadConfigOptions = {},
): LoadedConfig {
  const cwd = opts.cwd ?? process.cwd();
  const warnings: string[] = [];
  const source = resolveConfigFile(file, env, cwd);

  let fromFile: unknown = {};
  if (source) {
    let raw: string;
    try {
      raw = readFileSync(source, "utf8");
    } catch (err) {
      throw new EcfError("internal", `cannot read config file ${source}: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      fromFile = JSON.parse(raw);
    } catch (err) {
      throw new EcfError("validation", `config file is not valid JSON (${source}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const merged = deepMerge(deepMerge(fromFile, envOverrides(env)), overrides ?? {});
  const parsed = CliConfigSchema.safeParse(merged);
  if (!parsed.success) {
    throw new EcfError("validation", `invalid ecf config: ${parsed.error.message}`, parsed.error.issues);
  }
  const config = parsed.data;

  if (config.agentSecret === "") {
    // Dev convenience with a loud warning: tokens will not survive restarts.
    config.agentSecret = randomBytes(32).toString("hex");
    warnings.push(
      "ECF_AGENT_SECRET not set — generated an EPHEMERAL dev agent secret. " +
        "Agent tokens will NOT survive a control-plane restart; set ECF_AGENT_SECRET for any real deployment.",
    );
  }

  return { config, warnings, source };
}

/** Default control-plane base URL derived from the listen config. */
export function defaultControlPlaneUrl(config: CliConfig): string {
  const host = config.listen.host === "0.0.0.0" ? "127.0.0.1" : config.listen.host;
  return `http://${host}:${config.listen.port}`;
}

// ---------------------------------------------------------------------------
// T01 (#263): effective tenant resolution (W01 binding contract)
// ---------------------------------------------------------------------------

/**
 * Built-in tenant for a fresh, known zero-config (dev) deployment. Matches
 * the historical single-tenant default used by @ecf/contracts persistence
 * schemas. Applied ONLY by resolveEffectiveTenant's fresh-default arm.
 */
export const FRESH_DEPLOYMENT_TENANT = "default";

/**
 * Result of resolving the one deployment-effective tenant from CLI config.
 * W01 binds this contract when composing the control plane / Admin:
 * - "configured": owner-specified explicit tenant; adopt verbatim.
 * - "fresh-default": no config file, built-in dev deployment, no tenant, and
 *   the configured persistence file is PROVABLY absent (see the freshness
 *   discipline on resolveEffectiveTenant); a fresh install with provably
 *   empty persisted state, so the built-in default is safe.
 * - "unresolved": a deployment identity exists but no explicit tenant, or the
 *   persistence path is present-or-uninspectable, so already-populated tenant
 *   identities cannot be classified from CLI-only config. FAIL CLOSED: the
 *   CP/Admin authoritative source must quarantine or deny mismatched legacy
 *   rows (or migrate them through an explicit authenticated path), pending
 *   the W01 persisted Store verification. Never silently retag, coalesce, or
 *   resolve to a first/arbitrary historical tenant; never derive a tenant
 *   from the deployment ID.
 */
export type EffectiveTenantResolution =
  | { kind: "configured"; tenant: string }
  | { kind: "fresh-default"; tenant: string }
  | { kind: "unresolved"; reason: string };

/**
 * Options for resolveEffectiveTenant / requireEffectiveTenant (#263
 * P1-286-01). Additive and optional: two-argument calls keep their exact
 * prior meaning.
 */
export interface EffectiveTenantResolutionOptions {
  /**
   * Base directory against which a RELATIVE dbPath is resolved for the
   * freshness check (path-safe absolute normalization via path.resolve).
   * Defaults to process.cwd(), matching the ambient binding of the built-in
   * default dbPath. Callers that load config with a non-default cwd (see
   * LoadConfigOptions.cwd) should pass the same directory here so the
   * existence check cannot be misbound to ambient process state.
   */
  cwd?: string;
}

/**
 * Shared tail of every unresolved diagnostic: the explicit authority handoff
 * to the CP/Admin persisted Store (W01). Diagnostics name only non-secret
 * config keys — never paths beyond the configured key name, never credentials.
 */
const W01_STORE_HANDOFF =
  "Resolve via the CP/Admin authoritative source: quarantine or deny mismatched legacy rows, " +
  "or migrate them through an explicit authenticated path, pending the W01 persisted Store " +
  "verification; never silently retag, coalesce, or pick an arbitrary historical tenant.";

/**
 * Freshness inspection of the configured persistence path (#263 P1-286-01).
 * - "absent": the dbPath is PROVABLY empty — a real ENOENT whose every
 *   traversed ancestor is verifiably absent or a real, accessible directory.
 *   Only this proves a fresh install.
 * - "present": the dbPath exists in some form (regular file, directory, or a
 *   symbolic link — dangling links included, which plain existence checks
 *   misreport as absent), OR it could not be inspected at all (permission
 *   denial, malformed path such as a regular file where a directory is
 *   required, symlink loop, or another I/O error). Both are freshness-UNPROVEN
 *   — an inspection failure is NOT proof of absence — and carry the fail-closed
 *   diagnostic gap; fail closed either way.
 */
type DbPathInspection = { verdict: "absent" } | { verdict: "present"; gap: string };

function inspectDbPath(dbPath: string, cwd: string): DbPathInspection {
  // Path-safe absolute normalization: a relative dbPath (including the
  // built-in default) is bound to an explicit cwd, never to ambient state;
  // "." / ".." and traversal components are normalized before any fs check.
  const absolute = path.resolve(cwd, dbPath);
  let stats: Stats;
  try {
    // lstat does NOT follow a final symlink: a link placed at dbPath is
    // itself the artifact under inspection (dangling links included).
    stats = lstatSync(absolute);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      return {
        verdict: "present",
        gap:
          `the configured dbPath could not be inspected (${code ?? "unknown I/O error"}): an inspection ` +
          `failure such as a permission denial, a malformed path, or another I/O error is not proof of ` +
          `absence, so persistence freshness is UNPROVEN. No fresh default tenant is issued.`,
      };
    }
    // The final component is absent. ENOENT is only a trustworthy absence
    // when every traversed ancestor is verifiably absent or a real, accessible
    // directory: some platforms report a masked traversal failure (e.g. a
    // regular file where a directory is required) as ENOENT too.
    let ancestor = path.dirname(absolute);
    for (;;) {
      let ancestorStats: Stats;
      try {
        ancestorStats = statSync(ancestor);
      } catch (ancestorErr) {
        const ancestorCode = (ancestorErr as NodeJS.ErrnoException | undefined)?.code;
        if (ancestorCode === "ENOENT") {
          const up = path.dirname(ancestor);
          if (up === ancestor) {
            // Reached the root with the whole chain verifiably absent.
            return { verdict: "absent" };
          }
          ancestor = up;
          continue;
        }
        return {
          verdict: "present",
          gap:
            `an ancestor of the configured dbPath could not be inspected (${ancestorCode ?? "unknown I/O error"}), ` +
            `so freshness cannot be proven through an uninspectable path and persistence freshness is UNPROVEN. ` +
            `No fresh default tenant is issued.`,
        };
      }
      if (!ancestorStats.isDirectory()) {
        return {
          verdict: "present",
          gap:
            `a parent component of the configured dbPath is not a directory, so the persistence path is ` +
            `malformed and the dbPath lookup cannot be trusted: persistence freshness is UNPROVEN. ` +
            `No fresh default tenant is issued.`,
        };
      }
      // Real ENOENT: the parent directory exists and is accessible.
      return { verdict: "absent" };
    }
  }
  if (stats.isSymbolicLink()) {
    return {
      verdict: "present",
      gap:
        `the configured dbPath exists as a symbolic link (dangling links included), so the persistence ` +
        `target cannot be classified from CLI-only config and the location is not an untouched fresh ` +
        `install: persistence freshness is UNPROVEN. No fresh default tenant is issued.`,
    };
  }
  return {
    verdict: "present",
    gap:
      `persistence file already exists at the configured dbPath, so this deployment's persisted tenant ` +
      `identity is UNPROVEN (existing state may be foreign, mixed, or legacy) and cannot be classified from ` +
      `CLI-only config. No fresh default tenant is issued.`,
  };
}

/**
 * Resolve the deployment-effective tenant. `source` is the LoadedConfig.source
 * of the config actually loaded (null = no config file). Never logs or embeds
 * secrets; diagnostics name only non-secret config keys.
 *
 * Freshness discipline (#263 P1-271-01, P1-286-01): "fresh-KNOWN" requires
 * more than an absent config file — the configured persistence file (dbPath)
 * must be PROVABLY absent, under path-safe absolute normalization
 * (path.resolve against `opts.cwd`, default process.cwd()) and lstat-based
 * inspection:
 * - an existing dbPath — explicit or built-in default, including a directory
 *   or a symbolic link (dangling links included) — may hold prior
 *   foreign/mixed/legacy tenant rows that CLI-only config cannot classify;
 * - an UNINSPECTABLE dbPath (permission denial, malformed path such as a
 *   regular file where a directory is required, symlink loop, other I/O
 *   error) is likewise not proof of absence — existsSync-style checks
 *   misreport both as absent;
 * - only a real ENOENT whose every traversed ancestor is verifiably absent
 *   or a real, accessible directory proves an empty persistence path.
 * Anything else is freshness-UNPROVEN and yields "unresolved" (fail closed)
 * with a W01 Store evidence handoff, until the W01 persisted Store
 * verification — never a fresh default tenant.
 */
export function resolveEffectiveTenant(
  config: CliConfig,
  source: string | null,
  opts: EffectiveTenantResolutionOptions = {},
): EffectiveTenantResolution {
  const tenant = config.tenant;
  if (tenant) return { kind: "configured", tenant };
  if (source === null && config.deployment === "dev") {
    const inspection = inspectDbPath(config.dbPath, opts.cwd ?? process.cwd());
    if (inspection.verdict === "absent") {
      return { kind: "fresh-default", tenant: FRESH_DEPLOYMENT_TENANT };
    }
    return { kind: "unresolved", reason: `${inspection.gap} ${W01_STORE_HANDOFF}` };
  }
  return {
    kind: "unresolved",
    reason:
      `deployment is configured (deployment identity present) but no explicit tenant is set, and already-populated ` +
      `tenant identities cannot be classified from CLI-only config. Resolve via the CP/Admin authoritative source: ` +
      `quarantine or deny mismatched legacy rows, or migrate them through an explicit authenticated path; never ` +
      `silently retag, coalesce, or pick an arbitrary historical tenant.`,
  };
}

/**
 * Fail-closed variant for callers that must have a tenant string (W01
 * composition admission). Throws EcfError("validation") on "unresolved";
 * the message is a diagnostic only — it contains no secret material.
 */
export function requireEffectiveTenant(
  config: CliConfig,
  source: string | null,
  opts: EffectiveTenantResolutionOptions = {},
): string {
  const resolution = resolveEffectiveTenant(config, source, opts);
  if (resolution.kind === "unresolved") throw new EcfError("validation", resolution.reason);
  return resolution.tenant;
}
