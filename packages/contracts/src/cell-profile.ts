/**
 * C01 typed Cell effective configuration contracts (v0.6.3, AD-1).
 *
 * One strict effective Cell/Worker/Runtime/Scaling schema shared by the CLI
 * (which parses once and explicitly migrates supported legacy fields) and the
 * control plane. Every schema is `.strict()`: unknown fields are rejected,
 * never silently stripped. Known legacy snake_case keys are mapped by the
 * CLI-side migration only; supplying the snake twin of a camelCase field
 * inside a Cell group is camel/snake drift and fails validation.
 *
 * Cell law carried here (AD-1/AD-2):
 * - Secret material travels ONLY as trusted `SecretRef` names — never inline.
 * - Cloud Cells must pin their subnet (vSwitch) and security group; "fake"
 *   composes no cloud topology at all.
 * - `publicIp` egress cannot widen `none`/`internal` egress classes.
 * - Worker-facing gRPC endpoints are never loopback/unspecified: they must be
 *   dialable from other Cell hosts.
 * - The effective Cell revision (sha256 over the canonical profile) is
 *   immutable per acquire; a `WorkerLaunchPlan` binds that revision together
 *   with topology, image, labels, env, route/SG plans and lease TTL.
 * - Diagnostics derived from Cell configuration are redacted before they
 *   reach evidence or logs.
 */
import { z } from "zod";
import { ArchSchema } from "./compute.ts";
import { EgressClassSchema } from "./network.ts";
import { IdSchema, sanitizeErrorText, specHash } from "./common.ts";
import { parseSshEd25519PublicKey } from "./agent.ts";

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/** Cell backend providers. "fake" is the deterministic dev/in-memory backend. */
export const CellProviderSchema = z.enum(["fake", "aliyun", "tencent"]);
export type CellProvider = z.infer<typeof CellProviderSchema>;

// ---------------------------------------------------------------------------
// SecretRef — names/slots only, never secret material
// ---------------------------------------------------------------------------

/**
 * Trusted reference to secret material held OUTSIDE the configuration: an
 * environment variable name or a control-plane store key. A value that looks
 * like an assignment (`SECRET=…`), contains whitespace/control characters or
 * is otherwise not a bare name is untrusted and rejected fail-closed.
 */
export const SecretRefSchema = z
  .object({
    kind: z.enum(["env", "store"]),
    ref: z.string().min(1).max(256),
  })
  .strict()
  .superRefine((ref, ctx) => {
    if (ref.kind === "env") {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref.ref)) {
        ctx.addIssue({
          code: "custom",
          path: ["ref"],
          message:
            "env SecretRef must be a bare environment variable name; inline secret material or assignments are untrusted and rejected",
        });
      }
    } else if (/[\x00-\x1f\x7f]/.test(ref.ref) || ref.ref.includes("=")) {
      ctx.addIssue({
        code: "custom",
        path: ["ref"],
        message:
          "store SecretRef must be a bare store key reference; inline secret material is untrusted and rejected",
      });
    }
  });
export type SecretRef = z.infer<typeof SecretRefSchema>;

// ---------------------------------------------------------------------------
// Digest-pinned image references
// ---------------------------------------------------------------------------

const DIGEST_PINNED_IMAGE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/:-]*@sha256:[0-9a-f]{64}$/;

/**
 * Digest-pinned image reference `<name>[@tag]@sha256:<64hex>`. Floating tags
 * are not a fixed revision: launched workers must boot exactly the audited
 * artifact (AC5/G3), so anything else is rejected rather than resolved.
 */
export const DigestPinnedImageRefSchema = z
  .string()
  .max(256)
  .regex(DIGEST_PINNED_IMAGE_PATTERN, "image must be digest-pinned as <name>[@tag]@sha256:<64hex>");
export type DigestPinnedImageRef = z.infer<typeof DigestPinnedImageRefSchema>;

// ---------------------------------------------------------------------------
// Cell topology
// ---------------------------------------------------------------------------

/**
 * Cell-scoped network topology consumed by provider network selection (AD-2).
 * camelCase on purpose: this is the effective profile, not the frozen §10
 * job lane. Cloud Cells must carry their vSwitch (subnet) and security group
 * explicitly; enforcement against the provider lives on CellProfileSchema.
 */
export const CellTopologySchema = z
  .object({
    region: z.string().min(1).max(64).default("fake-east"),
    zone: z.string().min(1).max(64).nullish(),
    vpcId: z.string().min(1).max(128).nullish(),
    /** Provider subnet id (Aliyun vSwitch). Required for cloud providers. */
    vSwitchId: z.string().min(1).max(128).nullish(),
    /** Shared Cell security group. Required for cloud providers. */
    securityGroupId: z.string().min(1).max(128).nullish(),
    egressGateway: z.string().min(1).max(256).nullish(),
    egressClass: EgressClassSchema.default("registries"),
    /**
     * Outbound-only public IP for deployments without an egress NAT gateway.
     * Never combined with egress classes "none"/"internal" — a public IP
     * would widen them, which is prohibited (AD-2).
     */
    publicIp: z.boolean().default(false),
  })
  .strict();
export type CellTopology = z.infer<typeof CellTopologySchema>;

// ---------------------------------------------------------------------------
// C01-PROXY: Owner-approved private Cell proxy endpoint contract (#689/#744)
// ---------------------------------------------------------------------------

/**
 * Accept only networks fully contained in RFC1918 private IPv4 space.
 * CIDRs that include even one public address (including 0.0.0.0/0) fail
 * closed. Deliberately exclude CGNAT/link-local for this compatibility lane.
 */
function isPrivateCellIpv4Cidr(value: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value);
  if (!match) return false;
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((x) => x > 255) || prefix > 32) return false;
  const address = ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
  for (const [base, width] of [[0x0a000000, 8], [0xac100000, 12], [0xc0a80000, 16]] as const) {
    if (prefix < width) continue;
    const mask = (0xffffffff << (32 - width)) >>> 0;
    if ((address & mask) >>> 0 === base) return true;
  }
  return false;
}

export const CellProxyEndpointSchema = z.object({
  /** Stable per-Cell endpoint identifier, never a command or raw URL. */
  id: z.string().min(1).max(64).regex(/^[a-z][a-z0-9-]*$/),
  purpose: z.enum(["http", "https", "registry"]),
  /** Listener is bound to a concrete private IPv4 on the Cell, never wildcard. */
  listenHost: z.string().min(7).max(15),
  listenPort: z.number().int().min(1024).max(65535),
  /** HTTP CONNECT/forward proxy URL, with no userinfo or secret material. */
  workerProxyUrl: z.string().max(256).url(),
  allowedCidrs: z.array(z.string().min(9).max(32)).min(1).max(32),
  readiness: z.object({
    path: z.string().min(1).max(128).regex(/^\/[a-zA-Z0-9/_-]*$/),
    intervalSeconds: z.number().int().min(1).max(300),
  }).strict(),
}).strict().superRefine((proxy, ctx) => {
  if (!isPrivateCellIpv4Cidr(proxy.listenHost + "/32")) {
    ctx.addIssue({ code: "custom", path: ["listenHost"], message: "Cell proxy listener must bind a private IPv4 host" });
  }
  const seen = new Set<string>();
  for (const [i, cidr] of proxy.allowedCidrs.entries()) {
    if (!isPrivateCellIpv4Cidr(cidr) || seen.has(cidr)) {
      ctx.addIssue({ code: "custom", path: ["allowedCidrs", i], message: "proxy source must be a unique private IPv4 CIDR" });
    }
    seen.add(cidr);
  }
  let url: URL;
  try {
    url = new URL(proxy.workerProxyUrl);
  } catch {
    ctx.addIssue({ code: "custom", path: ["workerProxyUrl"], message: "proxy must be an absolute HTTP(S) URL" });
    return;
  }
  if (!["http:", "https:"].includes(url.protocol) ||
      url.username !== "" || url.password !== "" ||
      url.hostname !== proxy.listenHost || Number(url.port) !== proxy.listenPort ||
      url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    ctx.addIssue({
      code: "custom",
      path: ["workerProxyUrl"],
      message: "proxy URL must be credential-free HTTP(S) at the exact private listener host and port",
    });
  }
});
export type CellProxyEndpoint = z.infer<typeof CellProxyEndpointSchema>;

/** Pure source of proxy env; C02 must use this and not synthesize new trust. */
export function cellProxyWorkerEnv(profile: Pick<CellProfile, "proxies">): Readonly<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const endpoint of profile.proxies ?? []) {
    if (endpoint.purpose === "http") env.HTTP_PROXY = endpoint.workerProxyUrl;
    if (endpoint.purpose === "https") env.HTTPS_PROXY = endpoint.workerProxyUrl;
  }
  return Object.freeze(env);
}

// ---------------------------------------------------------------------------
// Worker profile
// ---------------------------------------------------------------------------

export const WorkerResourcesSchema = z
  .object({
    cpuCount: z.number().int().min(1).max(128).default(2),
    memoryGib: z.number().positive().max(4096).default(4),
  })
  .strict();
export type WorkerResources = z.infer<typeof WorkerResourcesSchema>;

export const WorkerProfileSchema = z
  .object({
    /** Digest-pinned worker image; floating tags never resolve at run time. */
    imageRef: DigestPinnedImageRefSchema,
    resources: WorkerResourcesSchema.prefault({}),
    /** Guest OS family expected by this Cell; persisted into each new launch plan. */
    platform: z.enum(["linux", "windows"]).default("linux"),
    /** Guest CPU architecture expected by this Cell. */
    arch: ArchSchema.default("x86_64"),
    /** Requested system disk size in GiB; provider minimums may be higher. */
    systemDiskGib: z.number().int().min(1).max(1024).default(5),
    labels: z.record(z.string(), z.string()).default({}),
    requiredCapabilities: z.array(z.string().min(1).max(128)).max(64).default([]),
  })
  .strict();
export type WorkerProfile = z.infer<typeof WorkerProfileSchema>;

// ---------------------------------------------------------------------------
// Runtime profile
// ---------------------------------------------------------------------------

/**
 * Parse a worker-facing gRPC endpoint into its host and port. Accepts an
 * optional http(s) scheme and IPv6 literals in brackets; an explicit port is
 * mandatory so the dial target is never ambiguous.
 */
export function parseGrpcEndpoint(endpoint: string): { host: string; port: number } | null {
  let rest = endpoint;
  const scheme = /^https?:\/\//i.exec(rest);
  if (scheme) rest = rest.slice(scheme[0].length);
  let host: string;
  let portPart: string;
  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    if (close === -1 || !rest.startsWith(":", close + 1)) return null;
    host = rest.slice(1, close);
    portPart = rest.slice(close + 2);
  } else {
    const colon = rest.lastIndexOf(":");
    if (colon === -1) return null;
    host = rest.slice(0, colon);
    portPart = rest.slice(colon + 1);
  }
  if (!/^\d{1,5}$/.test(portPart)) return null;
  const port = Number(portPart);
  if (port < 1 || port > 65535) return null;
  if (host.length === 0) return null;
  return { host: host.toLowerCase(), port };
}

function grpcEndpointDialIssue(endpoint: string): string | null {
  const parsed = parseGrpcEndpoint(endpoint);
  if (!parsed) {
    return "gRPC endpoint must be an explicit host:port (IPv6 in brackets, optional http(s) scheme); workers must dial a concrete address";
  }
  const { host } = parsed;
  if (host === "localhost" || host === "127.0.0.1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === "::1") {
    return "loopback gRPC endpoint can never be reached by other Cell hosts; publish a Cell-dialable address";
  }
  if (host === "0.0.0.0" || host === "::" || host === "[::]") {
    return "unspecified gRPC endpoint is a listen wildcard, not a dialable address; publish the concrete Cell address";
  }
  return null;
}

export const RuntimeProfileSchema = z
  .object({
    /** Worker-facing CP/runtime gRPC endpoint; never loopback or unspecified. */
    grpcEndpoint: z.string().max(256),
    /** Digest-pinned agent image handed to launched workers. */
    agentImageRef: DigestPinnedImageRefSchema,
    /** Agent signing material as a trusted reference — never an inline secret. */
    agentSecretRef: SecretRefSchema,
  })
  .strict()
  .superRefine((runtime, ctx) => {
    const issue = grpcEndpointDialIssue(runtime.grpcEndpoint);
    if (issue) {
      ctx.addIssue({ code: "custom", path: ["grpcEndpoint"], message: issue });
    }
  });
export type RuntimeProfile = z.infer<typeof RuntimeProfileSchema>;

// ---------------------------------------------------------------------------
// Scaling policy
// ---------------------------------------------------------------------------

export const ScalingPolicySchema = z
  .object({
    minAgents: z.number().int().min(0).default(0),
    maxAgents: z.number().int().min(1).default(1),
    idleTimeoutSeconds: z.number().int().min(1).default(300),
    scaleIntervalMs: z.number().int().min(100).default(10_000),
    leaseTtlSeconds: z.number().int().min(30).default(900),
  })
  .strict()
  .superRefine((policy, ctx) => {
    if (policy.minAgents > policy.maxAgents) {
      ctx.addIssue({
        code: "custom",
        path: ["minAgents"],
        message: "incompatible scaling policy: minAgents must not exceed maxAgents",
      });
    }
  });
export type ScalingPolicy = z.infer<typeof ScalingPolicySchema>;

// ---------------------------------------------------------------------------
// Cell profile (the one strict effective schema)
// ---------------------------------------------------------------------------

/** Keys that look like secret material are never accepted as inline env. */
const SECRETISH_ENV_KEY_PATTERN = /secret|token|password|passwd|credential|apikey|api_key|private_key/i;

export const CellProfileSchema = z
  .object({
    cellId: IdSchema,
    provider: CellProviderSchema,
    topology: CellTopologySchema.prefault({}),
    workers: WorkerProfileSchema,
    runtime: RuntimeProfileSchema,
    scaling: ScalingPolicySchema.prefault({}),
    /** Optional for backward compatible old profile snapshots; [] is the explicit no-proxy form. */
    proxies: z.array(CellProxyEndpointSchema).max(32).optional(),
    /** Non-secret worker env. Secret-looking keys are rejected, not stripped. */
    env: z.record(z.string(), z.string()).default({}),
  })
  .strict()
  .superRefine((cell, ctx) => {
    const cloud = cell.provider !== "fake";
    if (cloud) {
      if (!cell.topology.vSwitchId) {
        ctx.addIssue({
          code: "custom",
          path: ["topology", "vSwitchId"],
          message: `cloud Cell (${cell.provider}) requires an explicit subnet (vSwitch); missing subnet cannot default silently`,
        });
      }
      if (!cell.topology.securityGroupId) {
        ctx.addIssue({
          code: "custom",
          path: ["topology", "securityGroupId"],
          message: `cloud Cell (${cell.provider}) requires an explicit security group; missing SG cannot default silently`,
        });
      }
    } else {
      const cloudOnly = ["vpcId", "vSwitchId", "securityGroupId"] as const;
      for (const key of cloudOnly) {
        if (cell.topology[key] != null) {
          ctx.addIssue({
            code: "custom",
            path: ["topology", key],
            message:
              "incompatible topology: the fake provider composes no cloud network; set a cloud provider or remove the field (misaligned fields are rejected, never stripped)",
          });
        }
      }
    }
    if (cell.topology.publicIp && (cell.topology.egressClass === "none" || cell.topology.egressClass === "internal")) {
      ctx.addIssue({
        code: "custom",
        path: ["topology", "publicIp"],
        message: `incompatible topology: publicIp egress cannot widen egress class "${cell.topology.egressClass}" (AD-2: none/internal cannot be widened)`,
      });
    }
    const proxyIds = new Set<string>();
    const proxyPorts = new Set<number>();
    const proxyPurposes = new Set<string>();
    for (const [i, proxy] of (cell.proxies ?? []).entries()) {
      if (proxyIds.has(proxy.id) || proxyPorts.has(proxy.listenPort) || proxyPurposes.has(proxy.purpose)) {
        ctx.addIssue({ code: "custom", path: ["proxies", i], message: "duplicate Cell proxy id, purpose or listener port" });
      }
      proxyIds.add(proxy.id);
      proxyPorts.add(proxy.listenPort);
      proxyPurposes.add(proxy.purpose);
    }
    if ((cell.proxies?.length ?? 0) > 0 &&
        (cell.topology.egressClass === "none" || cell.topology.egressClass === "internal")) {
      ctx.addIssue({
        code: "custom", path: ["proxies"],
        message: "proxy listeners cannot widen none/internal egress; explicit registries or internet policy required",
      });
    }
    if ((cell.proxies?.length ?? 0) > 0) {
      for (const key of Object.keys(cell.env)) {
        if (/^(HTTP|HTTPS|ALL|NO)_PROXY$/i.test(key)) {
          ctx.addIssue({
            code: "custom", path: ["env", key],
            message: "inline worker proxy env conflicts with the canonical typed Cell proxy list",
          });
        }
      }
    }
    for (const key of Object.keys(cell.env)) {
      if (SECRETISH_ENV_KEY_PATTERN.test(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["env", key],
          message:
            "env key looks like secret material; deliver secrets only through a trusted SecretRef, never as inline configuration",
        });
      }
    }
  });
export type CellProfile = z.infer<typeof CellProfileSchema>;

// ---------------------------------------------------------------------------
// Effective Cell revision (immutable per acquire)
// ---------------------------------------------------------------------------

/**
 * Canonical revision of one effective Cell configuration: sha256 over the
 * stable JSON of the parsed profile. Equal profiles across parses and
 * processes share one revision; any config change yields a new one. The
 * revision is content-derived and immutable — callers must not patch it.
 */
export function effectiveCellRevision(profile: CellProfile): string {
  return specHash(profile);
}

// ---------------------------------------------------------------------------
// WorkerLaunchPlan (AD-1: binds revision, topology, image, env, SG/lease)
// ---------------------------------------------------------------------------

export const RoutePlanEntrySchema = z
  .object({
    destination: z.string().min(1).max(128),
    target: z.string().min(1).max(128),
  })
  .strict();
export type RoutePlanEntry = z.infer<typeof RoutePlanEntrySchema>;

export const CellRoutePlanSchema = z
  .object({
    routeTableId: z.string().min(1).max(128).nullish(),
    entries: z.array(RoutePlanEntrySchema).default([]),
  })
  .strict();
export type CellRoutePlan = z.infer<typeof CellRoutePlanSchema>;

export const SecurityRulePlanSchema = z
  .object({
    protocol: z.enum(["tcp", "udp", "icmp"]),
    /** Port or port range like "8787" / "32000-32767"; absent for icmp. */
    portRange: z.string().max(32).nullish(),
    source: z.string().min(1).max(128),
    description: z.string().max(256).default(""),
  })
  .strict();
export type SecurityRulePlan = z.infer<typeof SecurityRulePlanSchema>;

export const CellSecurityGroupPlanSchema = z
  .object({
    securityGroupId: z.string().min(1).max(128).nullish(),
    ingressRules: z.array(SecurityRulePlanSchema).default([]),
    egressRules: z.array(SecurityRulePlanSchema).default([]),
  })
  .strict();
export type CellSecurityGroupPlan = z.infer<typeof CellSecurityGroupPlanSchema>;

/**
 * M05 per-worker SSH admission payload: one strictly validated OpenSSH
 * ssh-ed25519 public key line (no options, no comment, never private key
 * material). Public keys are not secret material, but they are admission
 * authority — a malformed or non-Ed25519 value fails closed instead of being
 * stripped or guessed.
 */
export const WorkerSshAuthorizedKeySchema = z
  .object({
    /** Exact "ssh-ed25519 <base64>" line installed into authorized_keys. */
    authorized_key: z.string().max(512),
    /** SHA256 fingerprint of the key (derived, never caller-supplied). */
    fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/=]{32,88}$/),
  })
  .strict()
  .superRefine((value, ctx) => {
    const parsed = parseSshEd25519PublicKey(value.authorized_key);
    if (parsed === null) {
      ctx.addIssue({
        code: "custom",
        path: ["authorized_key"],
        message:
          "worker SSH key must be a single-line OpenSSH ssh-ed25519 public key; " +
          "options, comments, other key types and private-key material fail closed",
      });
    } else if (parsed.fingerprint !== value.fingerprint) {
      ctx.addIssue({
        code: "custom",
        path: ["fingerprint"],
        message: "worker SSH key fingerprint does not match the authorized key",
      });
    }
  });
export type WorkerSshAuthorizedKey = z.infer<typeof WorkerSshAuthorizedKeySchema>;

/**
 * Validate a caller-supplied worker SSH public key (MCP/WorkerOperations
 * boundary) into the immutable plan payload. Returns null for a
 * structurally invalid key — including every private-key form — and the
 * caller must fail closed on null, never strip or repair.
 */
export function validateWorkerSshPublicKey(raw: string): WorkerSshAuthorizedKey | null {
  const parsed = parseSshEd25519PublicKey(raw);
  if (parsed === null) return null;
  const candidate = WorkerSshAuthorizedKeySchema.safeParse({
    authorized_key: `${parsed.type} ${parsed.base64}`,
    fingerprint: parsed.fingerprint,
  });
  return candidate.success ? candidate.data : null;
}

export const WorkerLaunchPlanSchema = z
  .object({
    /** sha256 of the plan content itself (everything but this field). */
    planRevision: z.string().regex(/^[0-9a-f]{64}$/),
    /** Effective Cell configuration revision this plan binds (AD-1). */
    configRevision: z.string().regex(/^[0-9a-f]{64}$/),
    backend: CellProviderSchema,
    cellId: IdSchema,
    topology: CellTopologySchema,
    imageRef: DigestPinnedImageRefSchema,
    resources: WorkerResourcesSchema,
    /** Explicit source-image compatibility facts captured by new plans. */
    platform: z.enum(["linux", "windows"]).default("linux"),
    arch: ArchSchema.default("x86_64"),
    systemDiskGib: z.number().int().min(1).max(1024).default(5),
    labels: z.record(z.string(), z.string()),
    env: z.record(z.string(), z.string()),
    /** Immutable endpoint snapshot, absent in legacy plans. */
    proxies: z.array(CellProxyEndpointSchema).max(32).optional(),
    routePlan: CellRoutePlanSchema,
    sgPlan: CellSecurityGroupPlanSchema,
    requiredCapabilities: z.array(z.string().min(1).max(128)),
    leaseTtlSeconds: z.number().int().min(30),
    /** Acquire binding; null for pre-acquire planning. */
    leaseId: z.string().min(1).nullish(),
    /**
     * M05 per-worker SSH admission (optional). The exact OpenSSH ssh-ed25519
     * PUBLIC key the bootstrap installs for the single worker management
     * account. Structurally validated (WorkerSshAuthorizedKeySchema), never
     * private key material, and bound into the immutable persisted snapshot so
     * idempotent retries replay the same key and a changed key conflicts.
     */
    ssh: WorkerSshAuthorizedKeySchema.optional(),
  })
  .strict();
export type WorkerLaunchPlan = z.infer<typeof WorkerLaunchPlanSchema>;

/**
 * Bind one validated per-worker SSH public key into an existing immutable
 * WorkerLaunchPlan. The plan revision is RECOMPUTED over the new content so
 * the persisted snapshot digest always covers the admission key; the input
 * plan object is never mutated. The key must already be validated.
 */
export function bindWorkerSshToLaunchPlan(
  plan: WorkerLaunchPlan,
  ssh: WorkerSshAuthorizedKey,
): WorkerLaunchPlan {
  const { planRevision: _omitted, ...content } = plan;
  const rebound = { ...content, ssh };
  const parsed = WorkerLaunchPlanSchema.safeParse({ ...rebound, planRevision: specHash(rebound) });
  if (!parsed.success) {
    throw new Error(`internal: worker launch plan violated its own schema: ${parsed.error.message}`);
  }
  return deepFreeze(parsed.data);
}

export interface WorkerLaunchPlanInput {
  profile: CellProfile;
  /** Acquire identity the plan is built for; omitted = pre-acquire plan. */
  leaseId?: string;
  routePlan?: CellRoutePlan;
  sgPlan?: CellSecurityGroupPlan;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Build one immutable WorkerLaunchPlan from an effective Cell profile
 * (AD-1). Pure and deterministic: the same profile and acquire input always
 * produce the same plan and revisions — no timestamps, no ambient state. The
 * result (and every nested object) is frozen so a plan can never be mutated
 * after an acquire binds it; running leases keep this release-required
 * snapshot even after the configuration changes.
 */
export function buildWorkerLaunchPlan(input: WorkerLaunchPlanInput): WorkerLaunchPlan {
  const { profile } = input;
  const content = {
    backend: profile.provider,
    cellId: profile.cellId,
    topology: profile.topology,
    imageRef: profile.workers.imageRef,
    resources: profile.workers.resources,
    platform: profile.workers.platform,
    arch: profile.workers.arch,
    systemDiskGib: profile.workers.systemDiskGib,
    labels: profile.workers.labels,
    env: { ...profile.env, ...cellProxyWorkerEnv(profile) },
    ...(profile.proxies == null ? {} : { proxies: profile.proxies }),
    routePlan: input.routePlan ?? { routeTableId: null, entries: [] },
    sgPlan: input.sgPlan ?? {
      securityGroupId: profile.topology.securityGroupId ?? null,
      ingressRules: [],
      egressRules: [],
    },
    requiredCapabilities: profile.workers.requiredCapabilities,
    leaseTtlSeconds: profile.scaling.leaseTtlSeconds,
    leaseId: input.leaseId ?? null,
    configRevision: effectiveCellRevision(profile),
  };
  const parsed = WorkerLaunchPlanSchema.safeParse({ ...content, planRevision: specHash(content) });
  if (!parsed.success) {
    // Programmer error: the profile was already schema-valid, so a plan that
    // fails to parse is an internal invariant break, not operator input.
    throw new Error(`internal: worker launch plan violated its own schema: ${parsed.error.message}`);
  }
  return deepFreeze(parsed.data);
}

// ---------------------------------------------------------------------------
// Redacted diagnostics
// ---------------------------------------------------------------------------

/**
 * Evidence-safe view of a Cell profile: env values are replaced wholesale
 * (defense in depth — secret-looking env keys are already rejected at parse
 * time) while names and ids, which are not secret material, are preserved.
 */
export function redactCellProfileForEvidence(profile: CellProfile): Record<string, unknown> {
  const env: Record<string, string> = {};
  for (const key of Object.keys(profile.env)) {
    env[key] = "[redacted]";
  }
  return { ...profile, env };
}

/** Redact free-form Cell diagnostics before they reach evidence or logs. */
export function redactCellDiagnostics(text: string): string {
  return sanitizeErrorText(text);
}
