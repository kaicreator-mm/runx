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
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { EcfError, NodeImageRevisionSchema } from "@ecf/contracts";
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

export const CliConfigSchema = z.object({
  deployment: z.string().min(1).default("dev"),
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
