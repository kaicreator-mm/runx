/**
 * Control-plane configuration (PRD §21 M2), injectable clock and the pinned
 * NodeImageRevision registry (AC5: fixed revision, never "latest" at runtime).
 */
import { z } from "zod";
import {
  CostSettingsSchema,
  EcfError,
  FixedPoolCostPolicySchema,
  NetworkCostModelSchema,
  NodeImageRevisionSchema,
  RuntimeRefSchema,
  nodeImageFor,
  nowIso,
} from "@ecf/contracts";
import type { NodeImageRevision, NodeImageRevisionRef, Timestamp } from "@ecf/contracts";
import { BuildAdapterConfigSchema } from "./build-adapter/config.ts";

// ---------------------------------------------------------------------------
// Clock + time helpers (conventions #11: ISO-8601 UTC strings everywhere)
// ---------------------------------------------------------------------------

export type Clock = () => Timestamp;

export const defaultClock: Clock = () => nowIso();

export function addSeconds(ts: Timestamp, seconds: number): Timestamp {
  return new Date(Date.parse(ts) + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function secondsBetween(from: Timestamp, to: Timestamp): number {
  return (Date.parse(to) - Date.parse(from)) / 1000;
}

// ---------------------------------------------------------------------------
// Config schema
// ---------------------------------------------------------------------------

export const IntervalsSchema = z.object({
  schedulerMs: z.number().int().positive().default(5_000),
  renewMs: z.number().int().positive().default(5_000),
  observeMs: z.number().int().positive().default(10_000),
  sweeperMs: z.number().int().positive().default(30_000),
  poolMs: z.number().int().positive().default(10_000),
  catalogMs: z.number().int().positive().default(300_000),
});
export type Intervals = z.infer<typeof IntervalsSchema>;

/** VPC/subnet/SG wiring for launched workers (§10.1: private workers). */
export const NetworkTopologySchema = z.object({
  vpcId: z.string().nullish(),
  subnetByZone: z.record(z.string(), z.string()).default({}),
  securityGroupByRegion: z.record(z.string(), z.string()).default({}),
  egressGateway: z.string().nullish(),
  /**
   * Outbound-only public IP for elastic workers, for deployments without an
   * egress NAT gateway (§10.1): the worker SG stays zero-inbound, so workers
   * remain unreachable from outside — they only gain egress (docker install,
   * image pulls, woodpecker gRPC) via a pay-by-traffic public IP.
   */
  publicIp: z.boolean().default(false),
});
export type NetworkTopology = z.infer<typeof NetworkTopologySchema>;

/**
 * N002 F1: per-deployment gate intent template delivered with every
 * assignment so the agent's DETERMINISTIC compiler reproduces the exact
 * policy_revision the control plane persists (spec.network comes from the
 * job; topology + enforcer identity from here). Absent = the deployment does
 * not gate (legacy CP); gated agents then refuse assignments fail-closed.
 */
export const GateConfigSchema = z.object({
  /** Approved DNS resolvers (VPC-internal); anything else drops at the gate. */
  resolverIps: z.array(z.string().min(1)).min(1),
  /** Per-job scoped egress proxy endpoints (ip:port) — the only external path. */
  proxyEndpoints: z.array(z.object({ ip: z.string().min(1), port: z.number().int().min(1).max(65535) })).default([]),
  /** VPC/platform internal CIDRs reachable when the class allows internal. */
  internalCidrs: z.array(z.string()).default([]),
  /** Additional provider metadata deny endpoints (never removes the frozen set). */
  metadataEndpoints: z.array(z.string()).default([]),
  enforcerId: z.string().min(1),
  enforcerRevision: z.string().min(1),
  /** Heartbeat staleness budget the watchdog enforces (ms). */
  heartbeatTimeoutMs: z.number().int().min(100).default(3000),
});
export type GateConfig = z.infer<typeof GateConfigSchema>;

/** FNV-1a 32-bit — stable across processes/restarts (no crypto needed). */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic per-worker topology ordinal for a job: identical on both
 * sides of the wire, stable across CP restarts (netns names are per-job so
 * the ordinal never aliases namespaces; the agent enforces single job
 * concurrency, so per-job veth names of the same ordinal cannot collide on
 * one worker — a leaked link from a crashed predecessor fails the install
 * CLOSED instead of silently sharing).
 */
export function gateSeqForJob(jobId: string): number {
  return (fnv1a32(jobId) % 250) + 1;
}

/** Persistent-layer topology (§9); passthrough settings for the storage package. */
export const StorageTopologySchema = z.object({
  scheme: z.enum(["oss", "fs", "mem"]).default("mem"),
  bucket: z.string().nullish(),
  region: z.string().nullish(),
  endpoint: z.string().nullish(),
  /** Task-scoped credential lifetime handed to workers (§16.3). */
  credentialTtlSeconds: z.number().int().positive().default(900),
});
export type StorageTopology = z.infer<typeof StorageTopologySchema>;

// ---------------------------------------------------------------------------
// WIR001 (Q3) additive capability/config groups. Every group is optional at
// the schema level; the COMPOSITION fails each dependent admission closed with
// a stable machine-readable reason when its required input is absent — no
// silent default ever enables a capability (WIR001-K1 / N1 / DC-MN-CFG-1).
// ---------------------------------------------------------------------------

/**
 * Build backend group (RT002 adapter configuration; feeds createBuildAdapter
 * and the RT003 build capability facts). The adapter config is re-validated
// by createBuildAdapter itself; the strict schema here rejects unknown/invalid
 * fields at config parse time.
 */
export const BuildBackendConfigSchema = z
  .object({
    adapter: BuildAdapterConfigSchema,
  })
  .strict();
export type BuildBackendConfig = z.infer<typeof BuildBackendConfigSchema>;

/**
 * API002 admin→CP assertion channel (bound Q1-A: operator-configured shared
 * HMAC secret on both processes). Absent ⇒ the application routes fail closed
 * with the typed unavailable outcome (API002-N6, reason
 * `principal_channel_unconfigured`).
 */
export const PrincipalChannelConfigSchema = z
  .object({
    secret: z.string().min(16),
    keyId: z.string().min(1).nullish(),
  })
  .strict();
export type PrincipalChannelConfig = z.infer<typeof PrincipalChannelConfigSchema>;

/**
 * Environment feature flags (explicit operator opt-OUT only). Absent/null ⇒
 * the environment domain composes with per-capability fail-closed admission;
 * `enabled: false` composes the whole domain disabled (environmentAgents
 * null, no application routes) while every legacy Job loop is unchanged.
 */
export const EnvironmentsCapabilityConfigSchema = z
  .object({
    enabled: z.boolean().nullish(),
  })
  .strict();
export type EnvironmentsCapabilityConfig = z.infer<typeof EnvironmentsCapabilityConfigSchema>;

/**
 * #830 agent-boot producer settings — shared verbatim by the CLI config layer
 * so a config-file `agentBoot` block reaches the serving CP (the CLI schema
 * strips unknown keys; without this shared schema the block would silently
 * disappear before composition).
 */
export const AgentBootConfigSchema = z.object({
  /** Local path of the Cell-owned NFS export root (e.g. /export/cell). */
  root: z.string().min(1).max(4096),
  /** Handler kind assigned to image-pinned non-woodpecker leases. */
  defaultKind: z.enum(["woodpecker-agent", "zcode-llm-agent", "cell-runtime"]).default("cell-runtime"),
  /** Optional Cell HTTPS proxy endpoint ref (host:port) — never credentials. */
  cellProxyEndpoint: z.string().regex(/^[A-Za-z0-9.][A-Za-z0-9._-]*:[0-9]{1,5}$/).nullish(),
  /** Optional Cell SSH endpoint ref (host:port) — never credentials. */
  cellSshEndpoint: z.string().regex(/^[A-Za-z0-9.][A-Za-z0-9._-]*:[0-9]{1,5}$/).nullish(),
  /**
   * #847 P1-B: the CP API endpoint (host:port) published into manifests as
   * the guests' identity/heartbeat rendezvous. Absent = identity bootstrap
   * disabled (legacy ACK-only behavior, no silent default).
   */
  cpEndpoint: z.string().regex(/^[A-Za-z0-9.][A-Za-z0-9._-]*:[0-9]{1,5}$/).nullish(),
});
export type AgentBootConfig = z.infer<typeof AgentBootConfigSchema>;

/**
 * #847 P1-B guest identity trust settings. Absent = the identity routes stay
 * disabled; the pinned official Alibaba certificate is mandatory — a missing
 * or malformed pin fails composition rather than degrading to any leniency.
 */
export const AgentIdentityConfigSchema = z
  .object({
    /** The official Alibaba instance-identity certificate (PEM), pinned verbatim. */
    pinnedCertificatePem: z.string().min(1),
    allowedOwnerAccountIds: z.array(z.string().min(1)).optional(),
    allowedRegions: z.array(z.string().min(1)).optional(),
    allowedZones: z.array(z.string().min(1)).optional(),
    allowedImageIds: z.array(z.string().min(1)).optional(),
    challengeTtlSeconds: z.number().int().min(10).max(600).optional(),
  })
  .strict()
  .refine((v) => /BEGIN CERTIFICATE/.test(v.pinnedCertificatePem), {
    message: "pinnedCertificatePem must be a PEM certificate",
    path: ["pinnedCertificatePem"],
  });
export type AgentIdentityConfigParsed = z.infer<typeof AgentIdentityConfigSchema>;

export const ControlPlaneConfigSchema = z.object({
  deployment: z.string().min(1),
  /** W01 / v0.5.1 security successor: explicit resolved effective tenant;
   * never an implicit deployment-id fallback. */
  effectiveTenant: z.string().min(1).nullish(),
  homeRegion: z.string().min(1),
  /** SQLite path or ":memory:". */
  dbPath: z.string().default(":memory:"),
  /** When set, admin-only endpoints require `Bearer <adminToken>`. */
  adminToken: z.string().nullish(),
  /** HMAC secret for agent tokens (§16, contracts signAgentToken). */
  agentSecret: z.string().min(1),
  /** §8.3 stage 6: on-demand fallback only when policy allows. */
  allowOnDemandFallback: z.boolean().default(false),
  /** §8.4: requeue none/idempotent jobs after interruption. */
  retryOnInterrupt: z.boolean().default(true),
  /** Renew leases this long before expiry (§17.4 deadman). */
  renewLeadSeconds: z.number().int().nonnegative().default(600),
  /** Default provider TTL for write-ahead leases. */
  leaseTtlSeconds: z.number().int().positive().default(3_600),
  /** Launch TTL padding on top of job max_seconds. */
  ttlPadMinutes: z.number().int().nonnegative().default(15),
  /** Grace after expiry before the sweeper releases (§17.5). */
  graceSeconds: z.number().int().nonnegative().default(120),
  /** v0.6 OCI admission: maximum age of an undelivered pending assignment's
   * Job. Bound time also limits paid elastic capacity while an image builds. */
  v06OciPendingMaxSeconds: z.number().int().min(60).default(900),
  /** Pool node heartbeat cadence; 3× missed → offline (§8.1). */
  heartbeatIntervalSeconds: z.number().int().positive().default(30),
  poolStalenessMultiplier: z.number().int().positive().default(3),
  /** Backoff base for requeued jobs (multiplied by attempt). */
  requeueBackoffSeconds: z.number().int().nonnegative().default(15),
  fixedPoolCostPolicy: FixedPoolCostPolicySchema.prefault({}),
  costSettings: CostSettingsSchema.prefault({}),
  networkCostModel: NetworkCostModelSchema.prefault({}),
  network: NetworkTopologySchema.prefault({}),
  storage: StorageTopologySchema.prefault({}),
  /** N002 F1 gate intent delivered with assignments (absent = ungated deployment). */
  gate: GateConfigSchema.nullish(),
  /** WIR001 Q3: build backend group (absent = build admission disabled, reason `build_backend_unconfigured`). */
  build: BuildBackendConfigSchema.nullish(),
  /** WIR001 Q3: API002 admin→CP assertion channel (absent = application routes fail closed). */
  principalChannel: PrincipalChannelConfigSchema.nullish(),
  /** WIR001 Q3: environment feature flags (absent = compose; false = domain disabled). */
  environments: EnvironmentsCapabilityConfigSchema.nullish(),
  /** Published node image revisions (§12.2). */
  nodeImages: z.array(NodeImageRevisionSchema).default([]),
  /** Pin production to one revision (AC5); default: newest with a matching image. */
  activeNodeImageRevision: z.string().nullish(),
  /** §14/AC9: burst woodpecker agent leases to elastic providers when the pool is full. */
  woodpeckerElasticBurst: z.boolean().default(true),
  /** Runtime for internal woodpecker launcher jobs; default: the pinned agent image from the bootstrap. */
  woodpeckerRuntime: RuntimeRefSchema.nullish(),
  /**
   * #830 CP Cell boot-manifest producer. Absent = manifest publishing and
   * handler staging stay disabled (the legacy user-data bootstrap path is
   * untouched and remains the only path — no silent default).
   */
  agentBoot: AgentBootConfigSchema.nullish(),
  /** #847 P1-B: guest identity attestation trust (absent = routes disabled). */
  agentIdentity: AgentIdentityConfigSchema.nullish(),
  intervals: IntervalsSchema.prefault({}),
});
export type ControlPlaneConfig = z.infer<typeof ControlPlaneConfigSchema>;

export function defineConfig(input: unknown): ControlPlaneConfig {
  return ControlPlaneConfigSchema.parse(input);
}

// ---------------------------------------------------------------------------
// Node image registry (AC5, D002 durable authority)
// ---------------------------------------------------------------------------

/**
 * Canonical semantic JSON for a NodeImageRevision (D002 identity comparison):
 * schema-parsed (defaults applied) with recursively sorted object keys, so
 * payload equivalence never depends on caller key insertion order.
 */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(src).sort().map((k) => [k, sortKeysDeep(src[k])]));
  }
  return value;
}

export function canonicalNodeImageJson(revision: NodeImageRevision): string {
  return JSON.stringify(sortKeysDeep(NodeImageRevisionSchema.parse(revision)));
}

/**
 * M03 (#657): canonical key-sorted JSON for resource-operation journal
 * inputs. The canonical input fingerprint is sha256 over this string, so
 * payload identity never depends on caller key insertion order and replays
 * across process restarts compare identical inputs identically.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

// ---------------------------------------------------------------------------
// M03 (#657): NodeImage Agent capability launch gate
// ---------------------------------------------------------------------------

/**
 * v0.6.3 launch-supported NodeImage Agent capabilities — intentionally EMPTY:
 * the journal-driven agent-task consumer arrives in a later bounded task,
 * which is also the only moment this set may grow. Launch resolution fails
 * closed on any declared-but-unsupported capability (never a silent fallback
 * to another image), and a serialized revision carrying a capability string
 * outside the closed contract vocabulary is already rejected at decode.
 */
export const LAUNCH_SUPPORTED_NODE_IMAGE_AGENT_CAPABILITIES: readonly string[] = [];

/** Typed fail-closed launch admission for one revision's declared capabilities. */
export function assertNodeImageLaunchSupported(revision: NodeImageRevision): void {
  const declared = revision.agent_capabilities?.features ?? [];
  const unsupported = declared.filter(
    (feature) => !LAUNCH_SUPPORTED_NODE_IMAGE_AGENT_CAPABILITIES.includes(feature),
  );
  if (unsupported.length > 0) {
    throw new EcfError(
      "validation",
      `node image revision ${revision.revision_id} declares unsupported agent capabilities: ${unsupported.join(", ")}`,
    );
  }
}

/**
 * Stable D002 ordering used both during construction and runtime registration.
 * SQLite reconstruction orders the same way (`created_at DESC, revision_id ASC`),
 * so a null-active registry cannot select a different provider image after
 * restart merely because equal-created_at revisions were inserted differently.
 */
function compareNodeImageRevisions(a: NodeImageRevision, b: NodeImageRevision): number {
  const byCreatedAt = b.created_at.localeCompare(a.created_at);
  if (byCreatedAt !== 0) return byCreatedAt;
  return a.revision_id.localeCompare(b.revision_id);
}

/**
 * Durable register hook (D002): commits the revision/activation to SQLite
 * BEFORE the shared in-memory registry mutates. A throw means the durable
 * write failed and the in-memory registry must stay unchanged.
 */
export interface NodeImagePersistence {
  register(revision: NodeImageRevision, activate: boolean): void;
}

export class NodeImageRegistry {
  private readonly revisions: NodeImageRevision[];
  private activeId: string | null;
  private readonly persistence?: NodeImagePersistence;

  constructor(revisions: NodeImageRevision[], activeId?: string | null, persistence?: NodeImagePersistence) {
    // Newest first with a stable revision-id tie-break matching SQLite reopen.
    this.revisions = [...revisions].sort(compareNodeImageRevisions);
    // D002 fail-closed: an explicit active id must reference a known revision;
    // silently ignoring it would fall back to "newest matching", which D002
    // forbids for corrupt/unknown explicit activation.
    if (activeId != null && !this.revisions.some((r) => r.revision_id === activeId)) {
      throw new EcfError("internal", `active node image revision ${activeId} is not a registered revision`);
    }
    this.activeId = activeId ?? null;
    this.persistence = persistence;
  }

  /**
   * Runtime registration for admin-initiated image builds. The registry
   * instance is shared by the scheduler, so a registered+activated revision
   * takes effect on the next placement without a restart (D002: with a
   * persistence hook wired, the durable commit happens first and survives
   * restart; same id + same payload is idempotent, same id + different
   * payload is a conflict).
   */
  register(revision: NodeImageRevision, activate = false): void {
    const existing = this.revisions.find((r) => r.revision_id === revision.revision_id);
    if (existing && canonicalNodeImageJson(existing) !== canonicalNodeImageJson(revision)) {
      throw new EcfError("conflict", `node image revision ${revision.revision_id} is already registered with different content`);
    }
    this.persistence?.register(revision, activate);
    this.adoptPublished(revision, activate);
  }

  /**
   * Update this process-local projection after NodeImageOperations has already
   * committed the revision and journal SUCCEEDED in one Store transaction.
   * Deliberately skips persistence: the durable write has already happened.
   */
  adoptPublished(revision: NodeImageRevision, activate = false): void {
    const existing = this.revisions.find((r) => r.revision_id === revision.revision_id);
    if (existing && canonicalNodeImageJson(existing) !== canonicalNodeImageJson(revision)) {
      throw new EcfError("conflict", `node image revision ${revision.revision_id} is already registered with different content`);
    }
    if (!existing) {
      this.revisions.push(revision);
      this.revisions.sort(compareNodeImageRevisions);
    }
    if (activate) this.activeId = revision.revision_id;
  }

  /** All revisions, newest first (admin UI). */
  list(): readonly NodeImageRevision[] {
    return this.revisions;
  }

  activeRevisionId(): string | null {
    return this.activeId;
  }

  /** Resolve the pinned node image for a provider/region, if published. */
  refFor(provider: string, region: string): NodeImageRevisionRef | undefined {
    for (const rev of this.revisions) {
      if (this.activeId !== null && rev.revision_id !== this.activeId) continue;
      const imageId = nodeImageFor(rev, provider, region);
      if (imageId !== undefined) {
        // M03 (#657): a revision that WOULD be selected must be launchable —
        // declared-but-unsupported Agent capabilities fail closed here instead
        // of silently falling through to another revision.
        assertNodeImageLaunchSupported(rev);
        return { revision_id: rev.revision_id, provider_image_id: imageId };
      }
    }
    return undefined;
  }

  revision(revisionId: string | null | undefined): NodeImageRevision | undefined {
    if (!revisionId) return undefined;
    return this.revisions.find((r) => r.revision_id === revisionId);
  }

  /** §19 evidence: is the runtime digest expected to be cache-hot? (§12.3) */
  expectsCacheHit(revisionId: string | null | undefined, digest: string): boolean | null {
    const rev = this.revision(revisionId);
    if (!rev) return null;
    return rev.hot_layers.includes(digest);
  }

  systemDiskGib(revisionId: string | null | undefined): number | undefined {
    return this.revision(revisionId)?.system_disk_gib;
  }
}
