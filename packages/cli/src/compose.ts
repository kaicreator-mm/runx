/**
 * System composition (§6/§21: the CLI is the ONLY package allowed to import
 * every workspace package). buildSystem wires: provider registry → spotpick
 * engines → storage backend → control plane, with credential probing so a
 * missing cloud SDK credential degrades to a warning, never a crash.
 *
 * §16.3 note: the MVP storage-credentials factory mints task-scoped prefix
 * credentials WITHOUT a real STS assume-role call (the deployment account has
 * no sts:AssumeRole yet — see docs/VERIFICATION.md). The wire shape is the
 * real one; swapping in `issueTaskCredentials` with a live StsAssumer is a
 * one-line change here once STS permissions exist.
 */
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EcfError } from "@ecf/contracts";
import type { Provider, StorageBackend } from "@ecf/contracts";
import { FakeProvider, InMemoryProviderRegistry, SpotpickLeaseEngine, SpotpickOfferEngine } from "@ecf/spotpick";
import { createAliyunProvider } from "@ecf/provider-aliyun";
import { createTencentProvider } from "@ecf/provider-tencent";
import { FsBackend, MemBackend, OssBackend, buildOssEndpoint, buildStorageCredentials } from "@ecf/storage";
import { createControlPlane } from "@ecf/control-plane";
import type { ControlPlane, ControlPlaneDeps, StorageCredentialsFactory, V06DeploymentDomain, V06TrustedBuildHostBinding, WorkerSshBridgeConfig, WorkerSshStore } from "@ecf/control-plane";
import { disabledCapabilityReasons } from "@ecf/control-plane";
import type { CliConfig } from "./config.ts";
import { resolveEffectiveCell, type EffectiveCellComposition } from "./cell-compose.ts";
import { deepMerge, resolveEffectiveTenant } from "./config.ts";
import type { V06SshSystemdSession } from "./v06-ssh-session-fencing.ts";
import { reconcileV06SshSessionsAfterRestart } from "./v06-ssh-startup-reconcile.ts";
import type { V06SshRestartResult } from "./v06-ssh-startup-reconcile.ts";
import { createV06PeerBoundSshAuthorizedKeys } from "./v06-ssh-bound-authorized-keys.ts";
import { createV06SshGatewayAuthSocket, removeStaleV06GatewayAuthSocket } from "./v06-ssh-gateway-ipc.ts";
import { createV06SshWatchdogSupervisor } from "./v06-ssh-watchdog-supervisor.ts";
import type { V06SshWatchdogSupervisor, V06SshWatchdogStopResult } from "./v06-ssh-watchdog-supervisor.ts";
import {
  WATCHDOG_HEARTBEAT_DEFAULT, WATCHDOG_TIMEOUT_DEFAULT,
  WATCHDOG_SWEEP_DEFAULT, WATCHDOG_BATCH_DEFAULT, validateV06SshWatchdogFileOptions,
} from "./v06-ssh-watchdog-child-protocol.ts";

export type WarnFn = (msg: string) => void;

export function hasAliyunCredentials(env: Record<string, string | undefined>): boolean {
  return Boolean(env.ALIBABA_CLOUD_ACCESS_KEY_ID && env.ALIBABA_CLOUD_ACCESS_KEY_SECRET);
}

export function hasTencentCredentials(env: Record<string, string | undefined>): boolean {
  return Boolean(
    (env.TENCENT_CLOUD_ACCESS_KEY_ID ?? env.TENCENT_CLOUD_SECRET_ID) &&
      (env.TENCENT_CLOUD_ACCESS_KEY_SECRET ?? env.TENCENT_CLOUD_SECRET_KEY),
  );
}

export interface BuildRegistryOptions {
  /** Register the FakeProvider (dev/e2e). */
  dev?: boolean;
  /** Credential source; defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** When set, only these provider names are registered (plus fake if requested). */
  only?: readonly string[];
  warn?: WarnFn;
  /** Lazy break-glass SSH key closures (admin-managed keys). */
  sshKeyState?: SshKeyStateSource;
}

export interface BuiltRegistry {
  registry: InMemoryProviderRegistry;
  providers: Provider[];
  warnings: string[];
}

/**
 * Provider registry per config: fake when dev or providers.fake; aliyun /
 * tencent when enabled AND credentials present in env (skipped with a warning
 * otherwise — P6 degradation, not a startup failure).
 */
export function buildRegistry(config: CliConfig, opts: BuildRegistryOptions = {}): BuiltRegistry {
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? (() => undefined);
  const warnings: string[] = [];
  const note = (msg: string): void => {
    warnings.push(msg);
    warn(msg);
  };
  const registry = new InMemoryProviderRegistry();
  const only = opts.only ? new Set(opts.only) : null;
  const wanted = (name: string): boolean => only === null || only.has(name);

  if ((opts.dev || config.providers.fake) && wanted("fake")) {
    registry.register(new FakeProvider());
  }

  if (config.providers.aliyun && wanted("aliyun")) {
    if (!hasAliyunCredentials(env)) {
      note("provider aliyun enabled but ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET missing in env — skipped");
    } else {
      const a = config.providers.aliyun;
      registry.register(
        createAliyunProvider({
          deployment: config.deployment,
          account: a.account ?? undefined,
          defaultRegion: a.defaultRegion ?? undefined,
          regions: a.regions.length > 0 ? a.regions : undefined,
          dryRun: a.dryRun,
          provisionNetwork: a.provisionNetwork,
          sshPublicKey: config.ssh.publicKey || undefined,
          sshKeyState: opts.sshKeyState,
        }),
      );
    }
  }

  if (config.providers.tencent && wanted("tencent")) {
    if (!hasTencentCredentials(env)) {
      note("provider tencent enabled but TENCENT_CLOUD_ACCESS_KEY_ID/SECRET missing in env — skipped");
    } else {
      const t = config.providers.tencent;
      registry.register(
        createTencentProvider({
          deployment: config.deployment,
          account: t.account ?? undefined,
          defaultRegion: t.defaultRegion ?? undefined,
          spotDiscountFallback: t.spotDiscountFallback ?? undefined,
          sshPublicKey: config.ssh.publicKey || undefined,
          sshKeyState: opts.sshKeyState,
        }),
      );
    }
  }

  return { registry, providers: registry.list(), warnings };
}

/** Storage backend per config (fs root / mem / oss with env credentials). */
export function buildStorage(
  config: CliConfig,
  opts: { env?: Record<string, string | undefined>; warn?: WarnFn } = {},
): StorageBackend {
  const env = opts.env ?? process.env;
  const s = config.storage;
  switch (s.scheme) {
    case "fs": {
      const root = path.resolve(s.root);
      mkdirSync(root, { recursive: true });
      return new FsBackend(root);
    }
    case "mem":
      return new MemBackend();
    case "oss": {
      if (!s.bucket) throw new EcfError("validation", "storage.bucket is required for scheme 'oss'");
      if (!hasAliyunCredentials(env)) {
        throw new EcfError(
          "validation",
          "storage scheme 'oss' requires ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET in the environment",
        );
      }
      return new OssBackend({
        bucket: s.bucket,
        region: s.region ?? undefined,
        endpoint: s.endpoint ?? undefined,
        internal: s.internal,
        credentials: {
          accessKeyId: env.ALIBABA_CLOUD_ACCESS_KEY_ID as string,
          accessKeySecret: env.ALIBABA_CLOUD_ACCESS_KEY_SECRET as string,
        },
      });
    }
    default:
      throw new EcfError("validation", `unknown storage scheme: ${String(s.scheme)}`);
  }
}

/** OSS endpoint handed to workers: internal-first (§10.3) unless overridden. */
export function resolveStorageEndpoint(config: CliConfig): string | undefined {
  const s = config.storage;
  if (s.scheme !== "oss") return undefined;
  if (s.endpoint) return s.endpoint;
  if (s.region) return buildOssEndpoint(s.region, { internal: s.internal });
  return undefined;
}

export interface BuildSystemOptions {
  dev?: boolean;
  env?: Record<string, string | undefined>;
  warn?: WarnFn;
  /** loadConfig() source path; null means genuinely source-less/programmatic. */
  configSource?: string | null;
  /** Base directory paired with loadConfig() for freshness proof. */
  configCwd?: string;
  /** Operator Build Host only; NOT accepted from ecf.config.json or client input. */
  v06QualifiedBuildHost?: V06TrustedBuildHostBinding;
  /** Operator-only in-memory ingress secret/private ref; NEVER config/HTTP. */
  v06OperatorLoopback?: NonNullable<ControlPlaneDeps["v06OperatorLoopback"]>;
  /** Trusted in-process provider callback + immutable route approval. NOT a
   * JSON/env command or proof that any external tunnel was installed. */
  v06OperatorExposure?: NonNullable<ControlPlaneDeps["v06OperatorExposure"]>;
  /** Trust-pinned CP SSH Gateway grant capability, NOT arbitrary JSON/env config. */
  v06SshGateway?: NonNullable<ControlPlaneDeps["v06SshGateway"]>;
  /** Heartbeat-CP-owned Worker SSH authority + private MCP bridge. Requires
   * the complete trusted Gateway/session composition; never client input. */
  workerSshGateway?: WorkerSshBridgeConfig;
  /** T07 trusted in-process SSH Gateway session composition (S3): an
   * INDEPENDENT OS watchdog child process owns the session fencer bindings
   * and the bounded sweep loop (survives parent SIGKILL with a verified,
   * receipted cleanup), plus the startup reconcile barrier and the
   * peer-bound authorization UDS intake. Privileged operator ports only —
   * NEVER ecf.config.json, env JSON or client input. Requires v06SshGateway.
   * Absent => SSH session admission stays disabled with no public endpoint. */
  v06SshSessions?: {
    /** Dedicated local login account admitted by the Gateway sshd. */
    gatewayAccount: string;
    /** Absolute protected-directory path of the authorization UDS intake. */
    socketPath: string;
    /** Absolute run directory for the watchdog child's single-instance
     * lock, options file and parent-loss kill receipt. One watchdog per
     * run dir — a second start for the same dir is refused. */
    runDir: string;
    /** Privileged Linux systemd session control ports (parent-side
     * reconciliation; the watchdog child drives its own OS driver). */
    control: {
      attestUnit(session: V06SshSystemdSession): Promise<boolean>;
      unitAlive(unit: string): Promise<boolean>;
      terminateUnit(unit: string): Promise<"TERMINATED" | "ALREADY_GONE" | "UNKNOWN">;
      listLiveDedicatedUnits(): Promise<readonly V06SshSystemdSession[]>;
      pauseAndVerifySshIntake(): Promise<boolean>;
      resumeSshIntake(): Promise<boolean>;
      /** Kernel-attested UNIX peer → sshd session identity (SO_PEERCRED). */
      verifyUnixPeer(peer: Socket): Promise<V06SshSystemdSession | null>;
    };
    /** Clamped by the watchdog into [200ms, 1h] / [1, 256]. */
    sweepIntervalMs?: number;
    sweepBatchLimit?: number;
    /** Independent watchdog process tuning (all values clamped). */
    watchdog?: {
      heartbeatMs?: number;
      requestTimeoutMs?: number;
      /** Absolute OS-driver module override; default is the production
       * Linux systemd driver executed inside the watchdog child. */
      driverModulePath?: string;
    };
  };
  /** Extra control-plane config, deep-merged last (tests: short intervals). */
  controlPlane?: Record<string, unknown>;
  /** Lazy break-glass SSH key state (admin-managed; see ssh-keys.ts). */
  sshKeyState?: SshKeyStateSource;
  /** #635 standalone admin: compose the full System shape for provider-backed
   * capabilities while the REAL control plane runs in another process. The
   * composed CP is inert — never started or listened here — and its store is
   * pinned to an explicit `:memory:` DB, so the live file-backed single-active
   * lock is never acquired and same-config CP + Admin cannot contend. The
   * inert CP must never receive durable/break-glass authority: that lives in
   * the real CP's store only. Incompatible with the trusted live-CP options;
   * combining them fails closed. */
  inertCpMemoryStore?: boolean;
}

/** Lazy closures the providers call at acquire time (keys may change in the UI). */
export interface SshKeyStateSource {
  source(): { name: string; publicKey: string } | undefined;
  resolve(name: string): string | undefined;
}

export interface System {
  config: CliConfig;
  /** Shared immutable Cell authority for CLI/Admin; lease snapshots never re-read mutable config. */
  effectiveCell: EffectiveCellComposition | null;
  registry: InMemoryProviderRegistry;
  providers: Provider[];
  offerEngine: SpotpickOfferEngine;
  leaseEngine: SpotpickLeaseEngine;
  storage: StorageBackend;
  cp: ControlPlane;
  /** Effective agent secret (config value, or generated) for token signing. */
  agentSecret: string;
  warnings: string[];
  /** Explicit trusted operator action only. Requires an already-bound
   * loopback; never triggered by serve/start, HTTP, MCP or tenant input. */
  publishApprovedV06Exposure(): ReturnType<NonNullable<ControlPlane["v06OperatorExposure"]>["publish"]>;
  /** T07 SSH Gateway session access surface. Present only under the trusted
   * operator composition (opts.v06SshSessions + v06SshGateway); start() is
   * the fail-closed startup barrier (reconcile orphans, prove zero, then
   * open the authorization intake behind the running independent watchdog
   * child process). Unexpected watchdog death closes the intake and fences
   * tracked bindings from the parent's own OS ports. */
  v06SshSessions?: {
    start(): Promise<V06SshRestartResult>;
    /** Stops the intake and the watchdog child; the supervisor result
     * carries shutdown truth (INCOMPLETE = do not claim success). */
    stop(): Promise<V06SshWatchdogStopResult>;
    /** Watchdog child health: alive, handshaken, heartbeat-fresh. */
    watchdog: { running(): boolean; ticks(): number; pid(): number | null };
    knownUnitCount(): number;
  };
  dispose(): Promise<void>;
}

/** Map the CLI config (+ tuning) onto the control-plane config object. */
export function v06DeploymentDomain(
  config: CliConfig,
  effectiveTenant: string | null,
): V06DeploymentDomain | undefined {
  const enabled = config.v06.workspace.enabled ||
    config.v06.network.enabled ||
    config.v06.nativeRuntime.enabled ||
    config.v06.ingress.enabled;
  if (!enabled) return undefined;
  if (effectiveTenant == null) {
    throw new EcfError(
      "validation",
      "v0.6 requires a proven deployment-effective tenant; deployment id is never a tenant fallback",
    );
  }
  return { tenant: effectiveTenant, deployment_id: config.deployment };
}

export function controlPlaneConfig(
  config: CliConfig,
  configSource: string | null = null,
  configCwd?: string,
): Record<string, unknown> {
  // T01/W01: source provenance is part of the freshness proof. A config-file
  // deployment without an explicit tenant is never reclassified as source-less
  // merely because its dbPath does not exist yet.
  const tenantResolution = resolveEffectiveTenant(
    config,
    configSource,
    configCwd === undefined ? {} : { cwd: configCwd },
  );
  const effectiveTenant = tenantResolution.kind === "unresolved" ? null : tenantResolution.tenant;
  const raw: Record<string, unknown> = {
    deployment: config.deployment,
    effectiveTenant,
    homeRegion: config.homeRegion,
    agentSecret: config.agentSecret,
    dbPath: config.dbPath,
    adminToken: config.adminToken ?? null,
    allowOnDemandFallback: config.allowOnDemandFallback,
    storage: {
      scheme: config.storage.scheme,
      bucket: config.storage.bucket ?? null,
      region: config.storage.region ?? null,
      endpoint: resolveStorageEndpoint(config) ?? null,
      credentialTtlSeconds: config.storage.credentialTtlSeconds,
    },
    nodeImages: config.nodeImages,
    activeNodeImageRevision: config.activeNodeImageRevision ?? null,
    network: { publicIp: config.network.publicIp },
  };
  if (config.gate != null) raw.gate = config.gate;
  if (config.build != null) raw.build = config.build;
  if (config.principalChannel != null) raw.principalChannel = config.principalChannel;
  if (config.environments != null) raw.environments = config.environments;
  // #830: the agent-boot producer block must survive the CLI whitelist —
  // without it the serving CP silently composes without the publisher.
  if (config.agentBoot != null) raw.agentBoot = config.agentBoot;
  // #847 P1-B: the guest identity trust block survives the whitelist too.
  if (config.agentIdentity != null) raw.agentIdentity = config.agentIdentity;
  const t = config.tuning;
  if (t.intervals) raw.intervals = t.intervals;
  if (t.heartbeatIntervalSeconds != null) raw.heartbeatIntervalSeconds = t.heartbeatIntervalSeconds;
  if (t.leaseTtlSeconds != null) raw.leaseTtlSeconds = t.leaseTtlSeconds;
  if (t.graceSeconds != null) raw.graceSeconds = t.graceSeconds;
  return raw;
}

/**
 * Full system: registry + engines + storage + control plane (not started,
 * not listening — the serve command owns the lifecycle).
 */
export function buildSystem(config: CliConfig, opts: BuildSystemOptions = {}): System {
  // C05: the same strict frozen Cell authority is resolved before either the
  // real CP or standalone Admin composes providers, storage or a second store.
  // Legacy contradictory topology/TTL is refused rather than silently applied.
  const effectiveCell = resolveEffectiveCell(config);
  // Resolve the v0.5.1 security successor BEFORE provider/storage composition.
  const trustedCpConfig = controlPlaneConfig(config, opts.configSource ?? null, opts.configCwd);
  const trustedEffectiveTenant =
    typeof trustedCpConfig["effectiveTenant"] === "string"
      ? trustedCpConfig["effectiveTenant"] as string
      : null;
  const domain = v06DeploymentDomain(config, trustedEffectiveTenant);
  if (opts.v06OperatorLoopback != null && (
      domain == null || !config.v06.ingress.enabled ||
      config.v06.ingress.provider !== "operator_proxy" ||
      config.v06.ingress.approvedCellIngressIdentityRef == null)) {
    throw new EcfError("validation", "unqualified operator loopback bootstrap");
  }
  if (opts.v06SshGateway != null && domain == null) {
    throw new EcfError("validation", "SSH Gateway requires proven deployment tenant and v0.6 capability");
  }
  if (opts.v06SshSessions != null && (domain == null || opts.v06SshGateway == null)) {
    throw new EcfError("validation",
      "SSH session fencing requires the trusted CP SSH Gateway composition");
  }
  if (opts.workerSshGateway != null && (
      domain == null || opts.v06SshGateway == null || opts.v06SshSessions == null)) {
    throw new EcfError("validation",
      "Worker SSH bridge requires the complete trusted Gateway and session composition");
  }
  if (opts.workerSshGateway != null && opts.v06SshGateway != null && (
      opts.workerSshGateway.gateway.id !== opts.v06SshGateway.gateway.id ||
      opts.workerSshGateway.gateway.host_key_fingerprint !== opts.v06SshGateway.gateway.host_key_fingerprint)) {
    throw new EcfError("validation",
      "Worker and Environment SSH lanes must pin the same Gateway identity at the shared UDS");
  }
  // #635: the inert memory-store CP is a capability scaffold for a separate
  // admin process, never the single-active authority — trusted live-CP
  // composition options would silently relocate that authority.
  if (opts.inertCpMemoryStore && (
      opts.v06QualifiedBuildHost != null || opts.v06OperatorLoopback != null ||
      opts.v06OperatorExposure != null || opts.v06SshGateway != null ||
      opts.v06SshSessions != null || opts.workerSshGateway != null)) {
    throw new EcfError("validation",
      "inert memory-store CP composition rejects trusted live-CP options");
  }
  if (opts.v06OperatorExposure != null && (
      opts.v06OperatorLoopback == null || domain == null ||
      !config.v06.ingress.enabled ||
      config.v06.ingress.provider !== "operator_proxy" ||
      config.v06.ingress.approvedCellIngressIdentityRef == null ||
      (opts.v06OperatorExposure.approval.visibility === "public" &&
       !config.v06.ingress.publicExposureEnabled))) {
    throw new EcfError("validation", "operator Exposure requires an approved live-loopback deployment");
  }

  const warnings: string[] = [];
  const warn = opts.warn ?? (() => undefined);
  const note = (msg: string): void => {
    warnings.push(msg);
    warn(msg);
  };

  const { registry, providers, warnings: regWarnings } = buildRegistry(config, {
    dev: opts.dev,
    env: opts.env,
    warn: opts.warn,
    sshKeyState: opts.sshKeyState,
  });
  warnings.push(...regWarnings);

  const offerEngine = new SpotpickOfferEngine(registry);
  const leaseEngine = new SpotpickLeaseEngine(registry);
  const storage = buildStorage(config, { env: opts.env, warn: opts.warn });

  // Ensure the sqlite directory exists (node:sqlite creates the file only).
  if (config.dbPath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(config.dbPath)), { recursive: true });
  }

  // §16.3 task-scoped credentials: prefix jobs/{job_id}/, short TTL, no STS
  // in the MVP (documented above) — workers never hold long-lived keys (P9).
  const storageCredentialsFactory: StorageCredentialsFactory = (_job, artifactPrefix) =>
    buildStorageCredentials({
      backend: config.storage.scheme,
      bucket: config.storage.scheme === "oss" ? (config.storage.bucket ?? undefined) : undefined,
      region: config.storage.region ?? (config.storage.scheme === "oss" ? config.homeRegion : undefined),
      endpoint: resolveStorageEndpoint(config),
      keyPrefix: artifactPrefix,
      ttlSeconds: config.storage.credentialTtlSeconds,
    });

  const cpRaw = deepMerge(trustedCpConfig, opts.controlPlane ?? {}) as Record<string, unknown>;
  // Tenant authority cannot be changed by generic CP tuning overrides.
  cpRaw["effectiveTenant"] = trustedEffectiveTenant;
  // #635 standalone admin: the inert CP never owns the live store. `:memory:`
  // is the store layer's own explicit non-single-active shape (the D003 file
  // admission is skipped there), so provider-backed admin capabilities cannot
  // contend the real CP's exclusive file lock.
  if (opts.inertCpMemoryStore) cpRaw["dbPath"] = ":memory:";
  // T07: the independent OS watchdog supervisor is composed here but only
  // ASSIGNED after the CP exists (it routes CP authority reads). A revoke
  // racing that window reports the truthful UNKNOWN fence verdict.
  let watchdogSupervisor: V06SshWatchdogSupervisor | null = null;
  const cp = createControlPlane(cpRaw, {
    offerEngine,
    leaseEngine,
    providers,
    storage,
    storageCredentialsFactory,
    ...(effectiveCell != null
      ? { workerLaunchPlanFactory: (leaseId: string) => effectiveCell.forNewLease(leaseId) }
      : {}),
    ...(domain != null ? { v06DeploymentDomain: domain } : {}),
    ...(domain != null && opts.v06QualifiedBuildHost != null ? { v06QualifiedBuildHost: opts.v06QualifiedBuildHost } : {}),
    ...(config.v06.ingress.enabled && config.v06.ingress.approvedCellIngressIdentityRef != null
      ? { v06CellIngressIdentity: config.v06.ingress.approvedCellIngressIdentityRef }
      : {}),
    ...(domain != null && opts.v06OperatorLoopback != null
      ? { v06OperatorLoopback: opts.v06OperatorLoopback } : {}),
    ...(domain != null && opts.v06OperatorExposure != null
      ? { v06OperatorExposure: opts.v06OperatorExposure } : {}),
    ...(domain != null && opts.v06SshGateway != null
      ? { v06SshGateway: opts.v06SshGateway } : {}),
    ...(domain != null && opts.workerSshGateway != null
      ? { workerSshGateway: opts.workerSshGateway } : {}),
    ...(domain != null && opts.v06SshSessions != null
      ? {
          v06SshGrantFence: async (grant: {
            grant_id: string;
          }) => {
            if (watchdogSupervisor == null) return "UNKNOWN" as const;
            const outcomes = await watchdogSupervisor.fenceGrant(grant.grant_id);
            // Truthful aggregate: an unavailable watchdog or any unconfirmed
            // OS kill is UNKNOWN; no bound session means ALREADY_GONE.
            if (outcomes == null) return "UNKNOWN" as const;
            if (outcomes.some((o) => o.state === "UNKNOWN")) return "UNKNOWN" as const;
            if (outcomes.some((o) => o.state === "FENCED")) return "FENCED" as const;
            return "ALREADY_GONE" as const;
          },
        }
      : {}),
  });

  // WIR001: surface the capability fail-closed matrix as composition warnings
  // (a disabled capability never blocks startup; the legacy Job path is
  // unaffected — the CP exposes the typed matrix on
  // cp.environmentDomain.capabilityStatus).
  if (cp.environmentDomain != null) {
    for (const disabled of disabledCapabilityReasons(cp.environmentDomain.capabilityStatus)) {
      note(`environment capability disabled: ${disabled.capability} (${disabled.reason})`);
    }
  }

  if (domain != null && config.principalChannel == null) {
    note("v0.6 enabled but principalChannel is unconfigured — v0.6 authenticated command ingress remains fail-closed");
  }

  // T07 S3 trusted session composition: an INDEPENDENT OS watchdog child
  // process owns the fencer bindings and the bounded sweep loop (it survives
  // parent SIGKILL, fences its known sessions with verified kills and writes
  // a receipt), plus the startup reconcile barrier and the peer-bound
  // authorization intake. Intake is CLOSED until the operator-facing
  // start() proves zero surviving orphan sessions behind a healthy watchdog.
  let v06SshSessions: System["v06SshSessions"] | undefined;
  if (opts.v06SshSessions != null && domain != null &&
      cp.v06SshGrantService != null && opts.v06SshGateway != null) {
    const sessions = opts.v06SshSessions;
    // Production default: the real Linux systemd driver executed inside the
    // watchdog child process. An explicit driverModulePath is a trusted
    // composition override (evidence hosts only), never client input.
    const driverModulePath = sessions.watchdog?.driverModulePath ??
      fileURLToPath(new URL("./v06-ssh-watchdog-os-linux.ts", import.meta.url));
    const runId = "v06-ssh-watchdog-" + randomUUID();
    if (validateV06SshWatchdogFileOptions({
      run_id: runId,
      run_dir: sessions.runDir,
      driver_module_path: driverModulePath,
      heartbeat_ms: sessions.watchdog?.heartbeatMs ?? WATCHDOG_HEARTBEAT_DEFAULT,
      request_timeout_ms: sessions.watchdog?.requestTimeoutMs ?? WATCHDOG_TIMEOUT_DEFAULT,
      sweep_interval_ms: sessions.sweepIntervalMs ?? WATCHDOG_SWEEP_DEFAULT,
      sweep_batch_limit: sessions.sweepBatchLimit ?? WATCHDOG_BATCH_DEFAULT,
    }) == null) {
      throw new EcfError("validation", "unsafe ssh watchdog run dir or driver path");
    }
    const admitGatewayKey = async (fingerprint: string) => {
      const worker = cp.workerSsh;
      if (worker != null) {
        try {
          const grant = (cp.store as unknown as WorkerSshStore)
            .getActiveV06SshAccessGrantByGatewayKey({
              gateway_id: worker.identity().gateway_id,
              client_gateway_key_fingerprint: fingerprint,
            });
          if (grant != null && grant.principal_ref === "worker-ssh-local-operator") {
            const lease = cp.store.getLease(grant.lease_id);
            if (grant.instance_id !== grant.lease_id || lease?.purpose !== "worker") {
              return { state: "DENIED" as const, reason: "Worker grant identity mismatch" };
            }
            return await worker.grants.admitGatewayKey(fingerprint);
          }
        } catch {
          return { state: "UNAVAILABLE" as const, reason: "Worker grant routing unavailable" };
        }
      }
      return await cp.v06SshGrantService!.admitGatewayKey(fingerprint);
    };
    const trackedBindings = new Map<string, {
      grant_id: string; session: V06SshSystemdSession;
    }>();
    const watchdogSupervisorLocal = createV06SshWatchdogSupervisor({
      run_id: runId,
      run_dir: sessions.runDir,
      ...(sessions.watchdog?.heartbeatMs == null ? {} : { heartbeat_ms: sessions.watchdog.heartbeatMs }),
      ...(sessions.watchdog?.requestTimeoutMs == null
        ? {} : { request_timeout_ms: sessions.watchdog.requestTimeoutMs }),
      sweep_interval_ms: sessions.sweepIntervalMs ?? WATCHDOG_SWEEP_DEFAULT,
      sweep_batch_limit: sessions.sweepBatchLimit ?? WATCHDOG_BATCH_DEFAULT,
      driver_module_path: driverModulePath,
    }, {
      readGrant: (id) => cp.v06SshGrantService!.readGrant(id),
      admitGatewayKey: async (fingerprint) =>
        (await admitGatewayKey(fingerprint)).state === "ADMITTED",
    }, (event) => {
      if (event.t !== "child-exit" || event.expected) return;
      // The independent guardian DIED while the parent lives: fail closed —
      // close the authorization intake and fence every session it owned,
      // from the parent's own trusted OS ports, verifying each kill.
      note("ssh watchdog child died unexpectedly (" + (event.reason ?? "no reason") +
        "); closing intake and fencing dedicated sessions");
      void (async () => {
        await closeIntake();
        // Candidate set: tracked bindings UNION the OS enumeration of live
        // dedicated units. The enumeration is the backstop for the lost-ack
        // hole: the child may have BOUND a unit whose reply the parent saw
        // time out (unmapped from trackedBindings) — the child can no
        // longer self-clean, so only the kernel's dedicated-unit view can
        // supply it. Grant ids are never invented for enumerated units.
        const candidates = new Map<string, {
          session: V06SshSystemdSession; tracked: boolean;
        }>();
        for (const [unit, binding] of trackedBindings) {
          candidates.set(unit, { session: binding.session, tracked: true });
        }
        try {
          for (const session of await sessions.control.listLiveDedicatedUnits()) {
            if (!candidates.has(session.unit)) {
              candidates.set(session.unit, { session, tracked: false });
            }
          }
        } catch (error) {
          note("watchdog-loss enumeration unavailable: " +
            (error instanceof Error ? error.message : String(error)));
        }
        // Bounded retry for transient attest/terminate/observe errors; a
        // unit is only unmapped when it is PROVABLY gone. Unconfirmed
        // outcomes stay tracked for the next start() reconcile.
        const MAX_ATTEMPTS = 3;
        for (const [unit, candidate] of candidates) {
          let verdict: "VERIFIED" | "ALREADY_GONE" | null = null;
          for (let attempt = 1; attempt <= MAX_ATTEMPTS && verdict == null; attempt++) {
            try {
              if (await sessions.control.attestUnit(candidate.session)) {
                await sessions.control.terminateUnit(unit);
                if (!(await sessions.control.unitAlive(unit))) {
                  verdict = "VERIFIED";
                } // still alive: degraded stop, retry bounded
              } else if (!(await sessions.control.unitAlive(unit))) {
                verdict = "ALREADY_GONE"; // invocation replaced, unit gone
              }
              // attest false + unit alive: transient probe OR a replaced
              // invocation still running — inconclusive, retry bounded.
            } catch {
              // transient OS error — retry bounded
            }
            if (verdict == null && attempt < MAX_ATTEMPTS) {
              await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
            }
          }
          if (verdict != null) {
            trackedBindings.delete(unit);
            note(`watchdog-loss fencing of ${unit}: ` +
              (verdict === "VERIFIED" ? "verified kill" : "already gone"));
          } else {
            // Truthful UNCONFIRMED accounting: the binding stays tracked so
            // the next start() reconcile re-attests and retries the kill.
            note(`watchdog-loss fencing of ${unit}: UNCONFIRMED after ` +
              MAX_ATTEMPTS + " attempts — retained for next reconcile");
          }
        }
      })();
    });
    watchdogSupervisor = watchdogSupervisorLocal;

    const peerBoundKeys = createV06PeerBoundSshAuthorizedKeys({
      gatewayAccount: sessions.gatewayAccount,
      verifyUnixPeer: sessions.control.verifyUnixPeer,
      admitGatewayKey,
      bindSession: async (grant, session) => {
        // The watchdog child OWNS the binding; the handoff must be
        // acknowledged or admission fails closed (no keyline).
        const reply = await watchdogSupervisorLocal.bindSession(grant, session);
        if (reply.state === "BOUND") {
          trackedBindings.set(session.unit, { grant_id: reply.grant_id, session });
        } else {
          trackedBindings.delete(session.unit);
        }
        return reply;
      },
      now: () => new Date().toISOString(),
    });
    let authSocket: ReturnType<typeof createV06SshGatewayAuthSocket> | null = null;
    async function openIntake(): Promise<boolean> {
      if (authSocket != null) return true;
      try {
        const socket = createV06SshGatewayAuthSocket({
          socketPath: sessions.socketPath,
          authorizedKeysForPeer: peerBoundKeys.authorizedKeysForPeer,
        });
        await socket.listen();
        authSocket = socket;
        return true;
      } catch {
        authSocket = null;
        return false;
      }
    }
    async function closeIntake(): Promise<void> {
      const socket = authSocket;
      authSocket = null;
      if (socket != null) await socket.close();
    }
    v06SshSessions = {
      async start(): Promise<V06SshRestartResult> {
        try {
          // 0. The independent OS watchdog must own the run dir before any
          //    barrier step (single instance; never two for one run dir).
          const guardian = await watchdogSupervisorLocal.start();
          if (guardian.state === "BLOCKED") {
            return { state: "BLOCKED", terminated_units: [], reason: guardian.reason };
          }
          // 1. Exact stale-socket cleanup: a dead predecessor's socket file
          //    must not wedge restart; a live one is never touched.
          if (!(await removeStaleV06GatewayAuthSocket({ socketPath: sessions.socketPath }))) {
            return {
              state: "BLOCKED", terminated_units: [],
              reason: "previous gateway authorization socket not proven dead",
            };
          }
          // 2+3. OS orphan reconciliation; intake reopens only inside the
          // resume step, after the watchdog proved itself healthy.
          return await reconcileV06SshSessionsAfterRestart({
            pauseAndVerifySshIntake: sessions.control.pauseAndVerifySshIntake,
            listLiveDedicatedUnits: sessions.control.listLiveDedicatedUnits,
            attestUnit: sessions.control.attestUnit,
            terminateExactInvocation: async (session) =>
              // Re-attest the exact invocation immediately before the
              // destructive stop, narrowing the unit-reuse race.
              !(await sessions.control.attestUnit(session))
                ? "UNKNOWN"
                : sessions.control.terminateUnit(session.unit),
            resumeSshIntakeAfterWatchdogReady: async () => {
              if (!watchdogSupervisorLocal.running()) return false;
              if (!(await openIntake())) return false;
              if (!(await sessions.control.resumeSshIntake())) {
                await closeIntake();
                return false;
              }
              return true;
            },
          });
        } catch (error) {
          await closeIntake();
          return {
            state: "BLOCKED", terminated_units: [],
            reason: "session reconciliation unavailable: " +
              (error instanceof Error ? error.message : String(error)),
          };
        }
      },
      async stop(): Promise<V06SshWatchdogStopResult> {
        await closeIntake();
        trackedBindings.clear();
        return await watchdogSupervisorLocal.stop();
      },
      watchdog: {
        running: () => watchdogSupervisorLocal.running(),
        ticks: () => watchdogSupervisorLocal.ticks(),
        pid: () => watchdogSupervisorLocal.pid(),
      },
      knownUnitCount: () => watchdogSupervisorLocal.knownUnitCount(),
    };
  }

  if (providers.length === 0) {
    note("no providers registered — elastic placement will requeue jobs (fixed pool only)");
  }

  return {
    config,
    effectiveCell,
    registry,
    providers,
    offerEngine,
    leaseEngine,
    storage,
    cp,
    agentSecret: cp.config.agentSecret,
    warnings,
    ...(v06SshSessions == null ? {} : { v06SshSessions }),
    publishApprovedV06Exposure() {
      const ingress = cp.v06OperatorIngress;
      const exposure = cp.v06OperatorExposure;
      const listening = ingress?.address();
      if (exposure == null || listening == null || typeof listening === "string" ||
          listening.address !== "127.0.0.1" || listening.port <= 0) {
        throw new EcfError("validation", "operator Exposure publication requires a live approved loopback");
      }
      // The publisher independently checks exact READY Service, current live
      // owner/Lease/Agent, physical operator receipt and post-install fencing.
      return exposure.publish();
    },
    async dispose(): Promise<void> {
      // The CP always closes, even when the session/watchdog stop throws:
      // dispose must never leak a listening CP behind a failed SSH stop.
      try {
        await v06SshSessions?.stop();
      } finally {
        await cp.close();
      }
    },
  };
}
