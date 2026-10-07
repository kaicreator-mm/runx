/**
 * T-010 (#178) composition convergence oracle tests — control-plane + node-agent
 * multi-protocol reuse stack composition (Frozen L2 §§3.1/3.2, §13, §14, §22.2
 * convergence point 4; Execution Pack #178-comment-5983737286).
 *
 * Oracle ids carried in the test names:
 *   T010-COMP-01..03, T010-SCHEMA-01, T010-WIRE-01..04 (incl. the T-005
 *   prior_events carry requirement and the T-011/#179 Class B §9.6 evict /
 *   refetch_after_eviction ledger->envelope bridge), T010-SMOKE-01..02,
 *   T010-REGRESS-01.
 * The seven deferred T-003 findings (T010-DEFER-01..07) land in
 * packages/storage/test/reuse-store-t010-deferred.test.ts.
 *
 * Everything here runs on the in-memory storage backend, an isolated SQLite
 * catalog store and injected origin fakes — no real network of any kind.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  RESOURCE_REUSE_CONTRACT_VERSION,
  reusableArtifactIdentityFingerprint,
  validateReusableArtifactIdentity,
  validateReuseTelemetryEventEnvelope,
  type ReusableArtifactIdentity,
  type ReuseTelemetryEventEnvelope,
  type StorageBackend,
  type Timestamp,
  type ValidatedReusableArtifactIdentity,
} from "@ecf/contracts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { Store } from "../src/store/sqlite.ts";
import { ReuseCatalogService } from "../src/reuse-catalog.ts";
import { aggregateReuseEvents, assertAggregateRedactionSafety } from "../src/reuse-telemetry.ts";
import {
  composeReuseStack,
  REUSE_COMPOSITION_CONFIG_VERSION,
  type ReuseCompositionDeps,
  type ReuseCompositionStack,
} from "../src/reuse-composition.ts";
import { MemBackend } from "../../storage/src/mem.ts";
import { ReuseObjectStore } from "../../storage/src/reuse-store.ts";
import { reuseKeyForIdentity } from "../../storage/src/reuse-keys.ts";
import { evaluateReusePolicy } from "../../network/src/reuse-policy.ts";
import type { ReuseNetworkContextInput } from "../../network/src/reuse-policy.ts";
import { resolveOciReuse } from "../../node-agent/src/reuse-oci-seam.ts";
import {
  buildReuseOciSeamDeps,
  recordOciResolutionEvents,
} from "../../node-agent/src/reuse-composition-hooks.ts";

const CONTRACT_VERSION = RESOURCE_REUSE_CONTRACT_VERSION;

function sha256HexOf(body: Uint8Array | string): string {
  return createHash("sha256").update(body).digest("hex");
}

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Validate a fixture identity; a broken fixture is a test bug. */
function validateIdentity(input: unknown): ValidatedReusableArtifactIdentity {
  const validated = validateReusableArtifactIdentity(input);
  if (!validated.ok) throw new Error(`fixture rejected: ${validated.code}: ${validated.reason}`);
  return validated.identity;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NPM_TARBALL_BODY = bytesOf("npm-tarball-body-left-pad-1.3.0");
const PYPI_WHEEL_BODY = bytesOf("pypi-wheel-body-leftpad-1.0.0");
const OCI_MANIFEST_BODY = bytesOf("oci-manifest-body-example");

const npmTarballEvidence = {
  package_name: "left-pad",
  package_version: "1.3.0",
  resolved_tarball_url: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
  integrity: { algorithm: "sha256" as const, value: sha256HexOf(NPM_TARBALL_BODY), evidence_kind: "digest" as const },
};

const pypiWheelEvidence = {
  algorithm: "sha256" as const,
  value: sha256HexOf(PYPI_WHEEL_BODY),
  evidence_kind: "index_hash" as const,
  project: "leftpad",
};

const OCI_IMAGE = "registry.example.com/team/app";
const OCI_DIGEST = `sha256:${sha256HexOf(OCI_MANIFEST_BODY)}`;

/** T-001 valid public npm-tarball identity matching the relay's own construction. */
function publicNpmIdentity(): ReusableArtifactIdentity {
  return {
    contract_version: CONTRACT_VERSION,
    ecosystem: "npm",
    object_kind: "npm_tarball",
    source_authority: {
      authority_id: "npmjs",
      canonical_origin: "https://registry.npmjs.org",
      authorization_class: "public",
    },
    protocol_identity: {
      object_kind: "npm_tarball",
      package_name: "left-pad",
      package_version: "1.3.0",
      resolved_tarball_url: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
    },
    integrity: { algorithm: "sha256", value: sha256HexOf(NPM_TARBALL_BODY), evidence_kind: "digest" },
    sharing_scope: "shared_public",
    media_type: "application/gzip",
    size_bytes: null,
  };
}

/** T-001 valid public pypi-wheel identity matching the relay's own construction. */
function publicPypiIdentity(): ReusableArtifactIdentity {
  return {
    contract_version: CONTRACT_VERSION,
    ecosystem: "pypi",
    object_kind: "pypi_wheel",
    source_authority: {
      authority_id: "pypi",
      canonical_origin: "https://pypi.example.com",
      authorization_class: "public",
    },
    protocol_identity: {
      object_kind: "pypi_wheel",
      project: "leftpad",
      package_version: "1.0.0",
      distribution_filename: "leftpad-1.0.0-py3-none-any.whl",
      resolved_file_url: "https://pypi.example.com/packages/leftpad-1.0.0-py3-none-any.whl",
    },
    integrity: { algorithm: "sha256", value: sha256HexOf(PYPI_WHEEL_BODY), evidence_kind: "verified_body_hash" },
    sharing_scope: "shared_public",
    tenant_id: null,
    media_type: null,
    size_bytes: null,
  };
}

/** T-001 valid public oci-manifest identity matching the T-005 seam construction. */
function publicOciIdentity(): ReusableArtifactIdentity {
  return {
    contract_version: CONTRACT_VERSION,
    ecosystem: "oci",
    object_kind: "oci_manifest",
    source_authority: {
      authority_id: "registry-example",
      canonical_origin: "https://registry.example.com",
      authorization_class: "public",
    },
    protocol_identity: { object_kind: "oci_manifest", digest: OCI_DIGEST },
    integrity: { algorithm: "sha256", value: OCI_DIGEST.slice("sha256:".length), evidence_kind: "digest" },
    sharing_scope: "shared_public",
    tenant_id: null,
    size_bytes: null,
  };
}

/** Full operation-scoped composition config (all subsystems enabled). */
function fullConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: REUSE_COMPOSITION_CONFIG_VERSION,
    enabled: true,
    storage: {
      backend: "mem",
      budgets: { globalMaxBytes: 1_000_000 },
      staging: { maxConcurrentSessions: 8, gcMaxAgeSeconds: 3600 },
    },
    endpoints: { sharedStoreEndpointId: "shared-1" },
    policy: { enabled: true, admission: { enabled: true } },
    ociSeam: {
      enabled: true,
      sharedEndpointId: "shared-1",
      originAuthority: {
        authority_id: "registry-example",
        canonical_origin: "https://registry.example.com",
        authorization_class: "public",
      },
      tenantId: null,
      buildkitPublicCacheAllowed: false,
      originFallbackAuthorized: true,
    },
    npm: {
      contract_version: "0.5.0-npm-relay-r1",
      enabled: true,
      default_authority_id: "npmjs",
      authorities: {
        npmjs: {
          authority_id: "npmjs",
          canonical_origin: "https://registry.npmjs.org",
          authorization_class: "public",
        },
      },
      scope_policy: { admit_shared_public: true, admit_tenant_private: false },
      shared_store_endpoint_id: "shared-1",
      equivalence_set_ref: null,
    },
    pypi: {
      enabled: true,
      index_authorities: [
        {
          authority_id: "pypi",
          canonical_origin: "https://pypi.example.com",
          authorization_class: "public",
          admission_scope: "shared_public",
        },
      ],
    },
    telemetry: { maxEvents: 5000 },
    ...overrides,
  };
}

/** Counting wrapper around a Store — proves the disabled composition touches nothing. */
function spyStore(store: Store): { store: Store; calls: () => number } {
  let calls = 0;
  const proxy = new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === "function") {
        calls += 1;
        return (value as (...args: unknown[]) => unknown).bind(target);
      }
      return value;
    },
  });
  return { store: proxy as Store, calls: () => calls };
}

interface Harness {
  backend: MemBackend;
  deps: ReuseCompositionDeps;
  storeCalls: () => number;
  compose(config?: Record<string, unknown>): ReuseCompositionStack;
}

function makeHarness(opts: { provideBackend?: boolean } = {}): Harness {
  const backend = new MemBackend();
  const spied = spyStore(new SqliteStore(":memory:"));
  const backends =
    opts.provideBackend === false
      ? {}
      : {
          mem: (): StorageBackend => backend,
        };
  const deps: ReuseCompositionDeps = { catalogStore: spied.store, backends };
  return {
    backend,
    deps,
    storeCalls: spied.calls,
    compose(config?: Record<string, unknown>): ReuseCompositionStack {
      return composeReuseStack(config ?? fullConfig(), deps);
    },
  };
}

const originFakes = {
  npm: {
    fetch: async (request: { url: string }) => ({
      status: 200,
      headers: { "content-type": "application/octet-stream" },
      body: request.url.includes("left-pad-1.3.0.tgz") ? NPM_TARBALL_BODY : bytesOf("npm-metadata-passthrough"),
    }),
  },
  pypi: {
    fetch: async (request: { url: string }) => ({
      kind: "response" as const,
      status: 200,
      content_type: "application/octet-stream",
      body: request.url.endsWith(".whl") ? PYPI_WHEEL_BODY : bytesOf("pypi-control-passthrough"),
    }),
  },
  oci: {
    fetch: async () => ({ status: "fetched" as const, bytes: OCI_MANIFEST_BODY }),
  },
};

function npmTarballCtx(operationId: string) {
  return {
    operation_id: operationId,
    workload_id: null,
    tenant_id: null,
    method: "GET" as const,
    request: {
      kind: "tarball" as const,
      url_path: "/left-pad/-/left-pad-1.3.0.tgz",
      evidence: npmTarballEvidence,
    },
    headers: {},
  };
}

function pypiFileCtx(operationId: string) {
  return {
    operation_id: operationId,
    workload_id: null,
    tenant_id: null,
    locality: null,
    method: "GET",
    url: "/packages/leftpad-1.0.0-py3-none-any.whl",
    authority_id: "pypi",
    headers: {},
    integrity_evidence: pypiWheelEvidence,
  };
}

function ociRequest(operationId: string) {
  return {
    image: OCI_IMAGE,
    digest: OCI_DIGEST,
    object_kind: "oci_manifest" as const,
    attribution: { operation_id: operationId, workload_id: null, tenant_id: null },
  };
}

const nativeMissProbe = { probe: async () => ({ hit: false, size_bytes: null }) };

// ---------------------------------------------------------------------------
// T010-COMP-01 — one config composes every reuse subsystem
// ---------------------------------------------------------------------------

describe("T010-COMP-01: central composition registers ALL reuse subsystems from ONE operation-scoped config", () => {
  it("composes catalog store, object store, policy, npm relay, pypi relay, OCI seam config and telemetry from one config", () => {
    const h = makeHarness();
    const stack = h.compose();

    expect(stack.startup.kind).toBe("composed");
    expect(stack.catalog).toBeInstanceOf(ReuseCatalogService);
    expect(stack.objectStore).toBeInstanceOf(ReuseObjectStore);
    expect(stack.policy.config.enabled).toBe(true);
    expect(stack.adapters.npm.config?.enabled).toBe(true);
    expect(stack.adapters.npm.config?.shared_store_endpoint_id).toBe("shared-1");
    expect(stack.adapters.pypi.config?.enabled).toBe(true);
    expect(stack.adapters.ociSeam.config.enabled).toBe(true);
    expect(stack.adapters.ociSeam.config.sharedEndpointId).toBe("shared-1");
    expect(stack.adapters.ociSeam.config.originAuthority?.authority_id).toBe("registry-example");
    expect(stack.telemetry.maxEvents).toBe(5000);
    for (const report of stack.startup.reports) {
      expect(report.status).toBe("ok");
    }
  });

  it("adapters share the ONE composed policy (no adapter re-defines policy)", () => {
    const h = makeHarness();
    const stack = h.compose();
    expect(stack.adapters.npm.policy).toBe(stack.policy);
    expect(stack.adapters.pypi.policy).toBe(stack.policy);
    expect(stack.adapters.ociSeam.policy).toBe(stack.policy);
  });

  it("no subsystem self-registers globally: two compositions stay isolated and dispose is bounded", async () => {
    const h1 = makeHarness();
    const h2 = makeHarness();
    const a = h1.compose();
    const b = h2.compose();
    const aAdmission = a.adapters.npm.sharedAdmission;
    const bLookup = b.adapters.npm.sharedLookup;
    if (aAdmission == null || bLookup == null) throw new Error("adapters not composed");

    // Admit through stack A only.
    const validated = validateReusableArtifactIdentity(publicNpmIdentity());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const admitted = await aAdmission.admit(validated.identity, NPM_TARBALL_BODY);
    expect(admitted.ok).toBe(true);

    // Stack B (separate backend + store) sees none of it.
    const fingerprint = reusableArtifactIdentityFingerprint(validated.identity);
    const missInB = await bLookup.lookup({
      identity_fingerprint: fingerprint,
      sharing_scope: "shared_public",
      tenant_id: null,
    });
    expect(missInB.ok).toBe(false);

    // Disposing A leaves B fully functional (no shared/global registration).
    a.dispose();
    a.dispose(); // idempotent
    const stillMissInB = await bLookup.lookup({
      identity_fingerprint: fingerprint,
      sharing_scope: "shared_public",
      tenant_id: null,
    });
    expect(stillMissInB.ok).toBe(false);
    expect(b.telemetry.events().length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T010-COMP-02 — disabled / no-config is a no-op (exactly v0.4 behavior)
// ---------------------------------------------------------------------------

describe("T010-COMP-02: disabled/no-config composition is a no-op with ZERO reuse calls", () => {
  it("enabled=false composes nothing and never touches the catalog store or backend capability", async () => {
    const h = makeHarness();
    const stack = h.compose(fullConfig({ enabled: false }));
    expect(stack.startup.kind).toBe("composed");
    expect(stack.startup.enabled).toBe(false);
    expect(stack.catalog).toBeNull();
    expect(stack.objectStore).toBeNull();
    expect(h.storeCalls()).toBe(0);
    expect(await h.backend.list("reuse/")).toEqual([]);
    stack.dispose();
  });

  it("absent config (undefined/null) is treated as disabled, fail-safe", () => {
    const h = makeHarness();
    const stack = composeReuseStack(undefined, h.deps);
    expect(stack.startup.enabled).toBe(false);
    expect(stack.startup.kind).toBe("composed");
    expect(stack.catalog).toBeNull();
    expect(h.storeCalls()).toBe(0);
    const nullStack = composeReuseStack(null, h.deps);
    expect(nullStack.startup.enabled).toBe(false);
    expect(h.storeCalls()).toBe(0);
  });

  it("a disabled composition exposes no bound reuse ports (the v0.4 path is not mounting it)", () => {
    const h = makeHarness();
    const stack = h.compose(fullConfig({ enabled: false }));
    expect(stack.adapters.npm.config).toBeNull();
    expect(stack.adapters.pypi.config).toBeNull();
    expect(stack.adapters.npm.sharedLookup).toBeNull();
    expect(stack.adapters.npm.sharedAdmission).toBeNull();
    expect(h.storeCalls()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T010-COMP-03 — missing subsystem degrades; unknown capability rejects
// ---------------------------------------------------------------------------

describe("T010-COMP-03: missing shared subsystem degrades to the v0.4 origin path; config fails closed", () => {
  it("object store backend unavailable => bounded degraded startup (never a crash) and origin-path serving", async () => {
    const h = makeHarness({ provideBackend: false });
    const stack = h.compose();
    expect(stack.startup.kind).toBe("degraded");
    expect(stack.objectStore).toBeNull();
    const objectStoreReport = stack.startup.reports.find((r) => r.subsystem === "object-store");
    expect(objectStoreReport?.status).toBe("degraded");
    expect(typeof objectStoreReport?.reason).toBe("string");

    // Degrade-or-truthful-fail (§14.2): the npm adapter still serves from the
    // authorized origin (the valid v0.4 path), no shared machinery required.
    const result = await stack.adapters.npm.handle(npmTarballCtx("op-degraded-1"), {
      originFetch: originFakes.npm,
    });
    expect(result.outcome).toBe("served");
    if (result.outcome === "served") {
      expect(result.served_from).toBe("origin");
      expect(result.decision.verdict).not.toBe("reject");
    }
  });

  it("unknown backend capability key rejects the composition fail-closed (bounded, not thrown)", () => {
    const h = makeHarness();
    const stack = h.compose(fullConfig({ storage: { backend: "quantum", budgets: {}, staging: {} } }));
    expect(stack.startup.kind).toBe("rejected");
    expect(stack.startup.reports[0]?.subsystem).toBe("config");
    expect(stack.startup.reports[0]?.status).toBe("failed");
    expect(stack.catalog).toBeNull();
    expect(stack.objectStore).toBeNull();
    expect(h.storeCalls()).toBe(0);
  });

  it("unknown top-level config key rejects fail-closed", () => {
    const h = makeHarness();
    const stack = h.compose(fullConfig({ surprise: true }));
    expect(stack.startup.kind).toBe("rejected");
    expect(h.storeCalls()).toBe(0);
  });

  it("malformed adapter config (unknown npm relay key) rejects fail-closed", () => {
    const h = makeHarness();
    const npm = fullConfig().npm as Record<string, unknown>;
    const stack = h.compose(fullConfig({ npm: { ...npm, nope: 1 } }));
    expect(stack.startup.kind).toBe("rejected");
    const report = stack.startup.reports.find((r) => r.subsystem === "adapter-npm");
    expect(report?.status).toBe("failed");
  });

  it("absent adapter config degrades that adapter to the v0.4-equivalent unmounted state", () => {
    const h = makeHarness();
    const stack = h.compose(fullConfig({ npm: undefined }));
    expect(stack.startup.kind).toBe("degraded");
    const report = stack.startup.reports.find((r) => r.subsystem === "adapter-npm");
    expect(report?.status).toBe("degraded");
    expect(stack.adapters.npm.config).toBeNull();
    // Everything else still composed.
    expect(stack.catalog).toBeInstanceOf(ReuseCatalogService);
    expect(stack.objectStore).toBeInstanceOf(ReuseObjectStore);
  });
});

// ---------------------------------------------------------------------------
// T010-SCHEMA-01 — catalog schema applies exactly once
// ---------------------------------------------------------------------------

describe("T010-SCHEMA-01: reuse catalog schema applies exactly once at composition init", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t010-schema-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("composition init sees the T-002 DDL applied exactly once (single migration owner), across repeated composition", () => {
    const dbPath = join(dir, "catalog.sqlite");
    const backend = new MemBackend();
    const store1 = new SqliteStore(dbPath);
    const first = composeReuseStack(fullConfig(), { catalogStore: store1, backends: { mem: () => backend } });
    expect(first.startup.reports.find((r) => r.subsystem === "catalog-schema")?.status).toBe("ok");
    first.dispose();
    store1.close(); // releases the single-active exclusive lock

    // Exactly the two T-002 tables exist after the first composition (the DDL
    // is applied idempotently by the store constructor — one migration owner).
    // The raw reader may only touch the file while no SqliteStore owns it.
    const readTables = (): string[] => {
      const db = new DatabaseSync(dbPath);
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'reuse_catalog%'")
        .all() as { name: string }[];
      db.close();
      return tables.map((t) => t.name).sort();
    };
    expect(readTables()).toEqual(["reuse_catalog", "reuse_catalog_publications"]);

    // A second composition over the same database does not duplicate-apply.
    const store2 = new SqliteStore(dbPath);
    const second = composeReuseStack(fullConfig(), {
      catalogStore: store2,
      backends: { mem: () => new MemBackend() },
    });
    expect(second.startup.reports.find((r) => r.subsystem === "catalog-schema")?.status).toBe("ok");
    // The composed catalog still functions (publication fence intact).
    const begin = second.catalog?.beginPublication({ identity: publicNpmIdentity(), stagingToken: "schema-once-1" });
    expect(begin?.kind).toBe("started");
    second.dispose();
    store2.close();
    expect(readTables()).toEqual(["reuse_catalog", "reuse_catalog_publications"]);
  });

  it("the composition owns no DDL of its own (no second migration owner)", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/reuse-composition.ts", import.meta.url)), "utf8");
    expect(src).not.toContain("CREATE TABLE");
    expect(src).not.toContain("SCHEMA_SQL");
  });
});

// ---------------------------------------------------------------------------
// T010-WIRE-01 — storage publication sink bound to the catalog publication port
// ---------------------------------------------------------------------------

describe("T010-WIRE-01: storage ReusePublicationSink is bound to the catalog ReusePublicationPort", () => {
  it("an admission flows recordVerification+confirmPublication through BOTH storage and catalog", async () => {
    const h = makeHarness();
    const stack = h.compose();
    const admission = stack.adapters.npm.sharedAdmission;
    if (admission == null) throw new Error("npm adapter not composed");
    const identity = publicNpmIdentity();
    const result = await admission.admit(validateIdentity(identity), NPM_TARBALL_BODY);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Catalog side: AVAILABLE with the physical body ref.
    const catalogHit = stack.catalog?.lookup({ identity, requesterTenant: null });
    expect(catalogHit?.kind).toBe("hit");
    // Storage side: the physical object exists at the content-addressed key.
    const key = reuseKeyForIdentity(validateIdentity(identity));
    expect(await h.backend.head(key)).toBeDefined();
    expect(await h.backend.list("reuse/v1/staging/")).toEqual([]);
  });

  it("a repeated admission deduplicates and surfaces the bounded sink result (T-003 F5)", async () => {
    const h = makeHarness();
    const stack = h.compose();
    const operation = { operation_id: "op-wire1-dedup", workload_id: null, tenant_id: null };
    const first = await stack.adapters.ociSeam.admitOriginArtifact({
      identity: publicOciIdentity(),
      body: OCI_MANIFEST_BODY,
      operation,
    });
    const second = await stack.adapters.ociSeam.admitOriginArtifact({
      identity: publicOciIdentity(),
      body: OCI_MANIFEST_BODY,
      operation,
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.deduplicated).toBe(true);
    expect(second.publicationSync).toMatchObject({ ok: true, dedup: true });
    if (first.ok) {
      expect(first.deduplicated).toBe(false);
      expect(first.publicationSync).toMatchObject({ ok: true });
    }
  });

  it("a crashed earlier publication fences a new one with a bounded result (never a throw)", async () => {
    const h = makeHarness();
    const stack = h.compose();
    const admission = stack.adapters.npm.sharedAdmission;
    if (admission == null) throw new Error("npm adapter not composed");
    const identity = publicNpmIdentity();
    // Simulate a crashed publication that left the catalog row live in STAGING
    // under another staging token.
    const crashed = stack.catalog?.beginPublication({ identity, stagingToken: "crashed-token-1" });
    expect(crashed?.kind).toBe("started");
    if (crashed?.kind !== "started") return;
    const staged = stack.catalog?.recordStaging({
      fingerprint: crashed.fingerprint,
      stagingToken: "crashed-token-1",
    });
    expect(staged?.kind).toBe("advanced");

    const result = await admission.admit(validateIdentity(identity), NPM_TARBALL_BODY);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason.length).toBeGreaterThan(0);
    expect(result.reason.length).toBeLessThanOrEqual(1024);
    // The physical store was never touched by the fenced attempt.
    expect(await h.backend.list("reuse/v1/public/")).toEqual([]);
    expect(await h.backend.list("reuse/v1/staging/")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T010-WIRE-02 — policy consumes Network verdicts; adapters receive it
// ---------------------------------------------------------------------------

describe("T010-WIRE-02: the composed policy consumes Network verdicts and is shared by every adapter", () => {
  const networkContext: ReuseNetworkContextInput = {
    egress_class: "registries",
    shared_endpoint: { category: "npm_proxy", allowed: true },
    origin_endpoint: { category: "npm_proxy", allowed: true },
    budget_verdict: { allowed: true },
    equivalence_member_endpoints: {},
  };

  it("stack.policy.evaluate is evaluateReusePolicy bound to the composed config", () => {
    const h = makeHarness();
    const stack = h.compose();
    const input = {
      operation_id: "op-policy-1",
      identity: publicNpmIdentity(),
      shared_object_state: "missing" as const,
    };
    const viaStack = stack.policy.evaluate(input, networkContext);
    const direct = evaluateReusePolicy(input, stack.policy.config, networkContext);
    expect(viaStack).toEqual(direct);
    expect(viaStack.decision.verdict).toBe("shared_lookup_miss");
    expect(viaStack.shared_lookup_attempted).toBe(true);
    expect(viaStack.admission?.action).toBe("admit");
  });

  it("a blocked budget verdict reconciles to the bounded §8.2 terminal (Network authority consumed)", () => {
    const h = makeHarness();
    const stack = h.compose();
    const outcome = stack.policy.evaluate(
      { operation_id: "op-policy-2", identity: publicNpmIdentity(), shared_object_state: "missing" },
      { ...networkContext, budget_verdict: { allowed: false } },
    );
    expect(outcome.decision.verdict).toBe("origin_only");
    expect(outcome.decision.reason_code).toBe("budget_not_permitted");
    expect(outcome.origin?.action).toBe("fail");
  });
});

// ---------------------------------------------------------------------------
// T010-WIRE-03 — telemetry sink + aggregation (+ T-005 prior_events carry)
// ---------------------------------------------------------------------------

describe("T010-WIRE-03: telemetry aggregator is wired to the bounded event sink (T-001 envelopes only)", () => {
  it("collects only T-001 envelope-shaped events; malformed entries are bounded-rejected, never thrown", () => {
    const h = makeHarness();
    const stack = h.compose();
    const envelope: ReuseTelemetryEventEnvelope = {
      contract_version: CONTRACT_VERSION,
      event: "reuse.bypass",
      timestamp: new Date().toISOString() as Timestamp,
      operation_id: "op-tel-1",
      workload_id: null,
      tenant_id: null,
      ecosystem: null,
      object_kind: null,
      identity_fingerprint: null,
      source_authority_id: null,
      sharing_scope: null,
      locality: null,
      path: "bypass",
      verdict: "bypass",
      reason_code: "reuse_disabled",
      eviction_reason: null,
      metadata_control_bytes: 0,
      artifact_body_bytes: null,
      shared_bytes_served: 0,
      native_local_bytes_observed: null,
      physical_retained_delta_bytes: null,
      current_measured_physical_bytes: null,
      network_destination_category: null,
      budget_verdict: "not_evaluated",
      measurement_quality: "exact",
    };
    stack.telemetry.collect(envelope);
    stack.telemetry.collect({ garbage: true });
    expect(stack.telemetry.events().length).toBe(1);
    expect(stack.telemetry.rejectedCount).toBe(1);
    for (const event of stack.telemetry.events()) {
      expect(validateReuseTelemetryEventEnvelope(event).ok).toBe(true);
    }
    const aggregate = stack.telemetry.aggregate();
    expect(aggregate.accepted_event_count).toBe(1);
    expect(aggregate.reason_tallies.reason_code.reuse_disabled).toBe(1);
    // No credential leakage: the aggregate survives the redaction-safety scan.
    expect(() => assertAggregateRedactionSafety(aggregate)).not.toThrow();
  });

  it("npm and pypi adapter decisions feed the same sink through one collection port", async () => {
    const h = makeHarness();
    const stack = h.compose();
    await stack.adapters.npm.handle(npmTarballCtx("op-tel-npm-1"), { originFetch: originFakes.npm });
    await stack.adapters.pypi.handle(pypiFileCtx("op-tel-pypi-1"), { origin: originFakes.pypi });
    const events = stack.telemetry.events();
    expect(events.length).toBeGreaterThan(2);
    expect(events.some((e) => e.ecosystem === "npm")).toBe(true);
    expect(events.some((e) => e.ecosystem === "pypi")).toBe(true);
    const aggregate = stack.telemetry.aggregate();
    expect(aggregate.accepted_event_count).toBe(events.length);
    expect(aggregate.provenance.operation_count).toBe(2);
    // Equals the pure aggregator over the same stream (single aggregation authority).
    expect(aggregate).toEqual(aggregateReuseEvents(stack.telemetry.events()));
  });

  it("CARRY (T-005 review): a rescued-origin resolution's integrity_reject prior event reaches the aggregate tallies", async () => {
    const h = makeHarness();
    const stack = h.compose();
    // 1. Admit the OCI manifest so a shared object exists.
    const first = await resolveOciReuse(
      ociRequest("op-carry-1"),
      stack.adapters.ociSeam.config,
      stack.adapters.ociSeam.buildPorts({ native: nativeMissProbe, origin: originFakes.oci }),
      { origin_fetch_permitted: true },
    );
    expect(first.serve?.via).toBe("native_materialization");
    expect(first.serve && first.serve.via === "native_materialization" ? first.serve.source : null).toBe("origin");
    const identity = first.identity;
    expect(identity).not.toBeNull();
    if (!identity) return;
    const admitted = await stack.adapters.ociSeam.admitOriginArtifact({
      identity,
      body: OCI_MANIFEST_BODY,
      operation: { operation_id: "op-carry-1", workload_id: null, tenant_id: null },
    });
    expect(admitted.ok).toBe(true);
    recordOciResolutionEvents(stack, first);

    // 2. Corrupt the shared body out-of-band (same length, different bytes).
    const key = reuseKeyForIdentity(identity);
    const tampered = new Uint8Array(OCI_MANIFEST_BODY.length).fill(0x7a);
    await h.backend.put(key, tampered);

    // 3. Rescued-origin resolution: shared hit fails integrity, authorized
    //    origin fallback succeeds; the integrity_reject is a PRIOR event.
    const rescued = await resolveOciReuse(
      ociRequest("op-carry-2"),
      stack.adapters.ociSeam.config,
      stack.adapters.ociSeam.buildPorts({ native: nativeMissProbe, origin: originFakes.oci }),
      { origin_fetch_permitted: true },
    );
    expect(rescued.serve?.via).toBe("native_materialization");
    expect(rescued.prior_events?.some((e) => e.event === "reuse.integrity_reject")).toBe(true);

    // 4. The node-side consumer reads prior_events FIRST, then attribution.
    recordOciResolutionEvents(stack, rescued);
    const stream = stack.telemetry.events();
    const integrityRejects = stream.filter((e) => e.event === "reuse.integrity_reject");
    expect(integrityRejects.length).toBe(1);
    expect(integrityRejects[0]?.reason_code).toBe("integrity_mismatch");
    const aggregate = stack.telemetry.aggregate();
    expect(aggregate.reason_tallies.verdict.reject).toBe(1);
    expect(aggregate.reason_tallies.reason_code.integrity_mismatch).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// T010-WIRE-04 — storage §9.6 evict/refetch ledger events bridged into the
// telemetry sink as T-001 envelopes (T-011/#179 Class B adjudication repair)
// ---------------------------------------------------------------------------

describe("T010-WIRE-04: storage §9.6 evict/refetch ledger events reach the telemetry sink as T-001 envelopes", () => {
  it("pressure admission + eviction => the aggregator sees reuse.evict with the evicted bytes (scope-level attribution)", async () => {
    const h = makeHarness();
    const stack = h.compose();
    // Fill: one admitted object under an attributed operation.
    const fill = await stack.adapters.ociSeam.admitOriginArtifact({
      identity: publicOciIdentity(),
      body: OCI_MANIFEST_BODY,
      operation: { operation_id: "op-wire4-fill-1", workload_id: null, tenant_id: null },
    });
    expect(fill.ok).toBe(true);
    // Host-driven pressure eviction carries no composition call context: the
    // bridged envelope must use the documented scope-level marker.
    const eviction = await stack.objectStore?.evict({ reason: "storage_pressure" });
    expect(eviction?.deleted).toBe(1);
    expect(eviction?.freedBytes).toBe(OCI_MANIFEST_BODY.length);

    const evictEnvelopes = stack.telemetry.events().filter((e) => e.event === "reuse.evict");
    expect(evictEnvelopes.length).toBe(1);
    const envelope = evictEnvelopes[0];
    if (envelope == null) return;
    expect(validateReuseTelemetryEventEnvelope(envelope).ok).toBe(true);
    expect(envelope.operation_id).toBe("reuse-scope");
    expect(envelope.eviction_reason).toBe("storage_pressure");
    expect(envelope.physical_retained_delta_bytes).toBe(-OCI_MANIFEST_BODY.length);
    expect(envelope.measurement_quality).toBe("exact");
    expect(envelope.identity_fingerprint).toBe(
      reusableArtifactIdentityFingerprint(validateIdentity(publicOciIdentity())),
    );
    expect(envelope.sharing_scope).toBe("shared_public");

    // The aggregator (§12.3) now sees the eviction bytes on the envelope stream.
    const aggregate = stack.telemetry.aggregate();
    expect(aggregate.eviction_accounting.evicted_bytes_total).toBe(OCI_MANIFEST_BODY.length);
    expect(aggregate.eviction_accounting.evicted_measurement_quality).toBe("exact");
    expect(aggregate.eviction_accounting.evicted_contributing_event_count).toBe(1);
    stack.dispose();
  });

  it("post-eviction origin request => a paired reuse.refetch_after_eviction envelope attributed to the triggering operation", async () => {
    const h = makeHarness();
    const stack = h.compose();
    const admission = stack.adapters.npm.sharedAdmission;
    if (admission == null) throw new Error("npm adapter not composed");
    const identity = publicNpmIdentity();
    const admitted = await admission.admit(validateIdentity(identity), NPM_TARBALL_BODY);
    expect(admitted.ok).toBe(true);
    const eviction = await stack.objectStore?.evict({ reason: "storage_pressure" });
    expect(eviction?.deleted).toBe(1);

    // Post-eviction request through the relay: the shared lookup misses on the
    // evicted key (§9.6 refetch signal) and the origin refetch serves the body.
    const result = await stack.adapters.npm.handle(npmTarballCtx("op-wire4-refetch-1"), {
      originFetch: originFakes.npm,
    });
    expect(result.outcome).toBe("served");

    const stream = stack.telemetry.events();
    const refetchEnvelopes = stream.filter((e) => e.event === "reuse.refetch_after_eviction");
    expect(refetchEnvelopes.length).toBe(1);
    const refetchEnvelope = refetchEnvelopes[0];
    if (refetchEnvelope == null) return;
    expect(validateReuseTelemetryEventEnvelope(refetchEnvelope).ok).toBe(true);
    expect(refetchEnvelope.operation_id).toBe("op-wire4-refetch-1");
    expect(refetchEnvelope.identity_fingerprint).toBe(
      reusableArtifactIdentityFingerprint(validateIdentity(identity)),
    );
    // Signal bytes stay null (truthful): the paired origin_fetch owns the bytes.
    expect(refetchEnvelope.artifact_body_bytes).toBeNull();
    expect(refetchEnvelope.measurement_quality).toBe("exact");

    // Paired origin fetch: same operation, carrying the refetched body bytes,
    // emitted AFTER the refetch signal in the ordered stream.
    const originFetch = stream.find(
      (e) => e.event === "reuse.origin_fetch" && e.operation_id === "op-wire4-refetch-1",
    );
    expect(originFetch).toBeDefined();
    expect(originFetch?.artifact_body_bytes).toBe(NPM_TARBALL_BODY.length);
    expect(stream.indexOf(refetchEnvelope)).toBeLessThan(stream.indexOf(originFetch ?? refetchEnvelope));
    stack.dispose();
  });

  it("a disabled/unmounted composition bridges nothing (no store, zero envelopes)", () => {
    const h = makeHarness();
    const stack = h.compose(fullConfig({ enabled: false }));
    expect(stack.objectStore).toBeNull();
    expect(stack.telemetry.events().length).toBe(0);
    stack.dispose();
  });
});

// ---------------------------------------------------------------------------
// T010-SMOKE-01 — multi-protocol composition smoke
// ---------------------------------------------------------------------------

describe("T010-SMOKE-01: npm + pypi + OCI identities flow through the composed stack (in-memory, origin fakes)", () => {
  it("shared miss -> origin -> verify -> admit -> catalog AVAILABLE -> second request shared hit -> serve, for all three protocols", async () => {
    const h = makeHarness();
    const stack = h.compose();
    expect(stack.startup.kind).toBe("composed");

    // --- npm: metadata passthrough first (never promoted to shared authority) ---
    const meta = await stack.adapters.npm.handle(
      {
        operation_id: "op-smoke-npm-meta",
        workload_id: null,
        tenant_id: null,
        method: "GET",
        request: { kind: "registry_metadata", url_path: "/left-pad" },
        headers: {},
      },
      { originFetch: originFakes.npm },
    );
    expect(meta.outcome).toBe("served");
    if (meta.outcome === "served") {
      expect(meta.served_from).toBe("origin");
      expect(meta.events.some((e) => e.event === "reuse.admission")).toBe(false);
    }

    // --- npm: tarball cold (miss -> origin -> verify -> admit) ---
    const npmCold = await stack.adapters.npm.handle(npmTarballCtx("op-smoke-npm-1"), {
      originFetch: originFakes.npm,
    });
    expect(npmCold.outcome).toBe("served");
    if (npmCold.outcome !== "served") return;
    expect(npmCold.served_from).toBe("origin");
    expect(npmCold.events.some((e) => e.event === "reuse.shared_lookup")).toBe(true);
    expect(npmCold.events.some((e) => e.event === "reuse.origin_fetch")).toBe(true);
    expect(npmCold.events.some((e) => e.event === "reuse.admission")).toBe(true);

    // --- pypi: file cold ---
    const pypiCold = await stack.adapters.pypi.handle(pypiFileCtx("op-smoke-pypi-1"), {
      origin: originFakes.pypi,
    });
    expect(pypiCold.verdict).toBe("origin_only");
    expect(pypiCold.events.some((e) => e.event === "reuse.admission")).toBe(true);

    // --- oci: manifest cold (shared miss -> authorized origin -> verified) ---
    const ociPorts = stack.adapters.ociSeam.buildPorts({ native: nativeMissProbe, origin: originFakes.oci });
    const ociCold = await resolveOciReuse(ociRequest("op-smoke-oci-1"), stack.adapters.ociSeam.config, ociPorts, {
      origin_fetch_permitted: true,
    });
    expect(ociCold.decision.verdict).toBe("shared_lookup_miss");
    expect(ociCold.serve?.via).toBe("native_materialization");
    expect(ociCold.identity).not.toBeNull();
    if (!ociCold.identity) return;
    recordOciResolutionEvents(stack, ociCold);
    const ociAdmit = await stack.adapters.ociSeam.admitOriginArtifact({
      identity: ociCold.identity,
      body: OCI_MANIFEST_BODY,
      operation: { operation_id: "op-smoke-oci-1", workload_id: null, tenant_id: null },
    });
    expect(ociAdmit.ok).toBe(true);

    // --- catalog: all three identities AVAILABLE ---
    for (const identity of [publicNpmIdentity(), publicPypiIdentity(), publicOciIdentity()]) {
      const hit = stack.catalog?.lookup({ identity, requesterTenant: null });
      expect(hit?.kind).toBe("hit");
    }

    // --- second requests: shared hits ---
    const npmWarm = await stack.adapters.npm.handle(npmTarballCtx("op-smoke-npm-2"), {
      originFetch: originFakes.npm,
    });
    expect(npmWarm.outcome).toBe("served");
    if (npmWarm.outcome === "served") {
      expect(npmWarm.served_from).toBe("shared");
      expect(Buffer.compare(Buffer.from(npmWarm.body), Buffer.from(NPM_TARBALL_BODY))).toBe(0);
    }

    const pypiWarm = await stack.adapters.pypi.handle(pypiFileCtx("op-smoke-pypi-2"), {
      origin: originFakes.pypi,
    });
    expect(pypiWarm.verdict).toBe("shared_lookup_hit");
    expect(pypiWarm.action.kind).toBe("serve_body");
    if (pypiWarm.action.kind === "serve_body") {
      expect(Buffer.compare(Buffer.from(pypiWarm.action.body), Buffer.from(PYPI_WHEEL_BODY))).toBe(0);
    }

    const ociWarm = await resolveOciReuse(ociRequest("op-smoke-oci-2"), stack.adapters.ociSeam.config, ociPorts, {
      origin_fetch_permitted: true,
    });
    expect(ociWarm.decision.verdict).toBe("shared_lookup_hit");
    expect(ociWarm.serve && ociWarm.serve.via === "native_materialization" ? ociWarm.serve.source : null).toBe("shared");
    recordOciResolutionEvents(stack, ociWarm);

    // --- telemetry saw the whole journey, envelope-shaped only ---
    const aggregate = stack.telemetry.aggregate();
    expect(aggregate.accepted_event_count).toBe(stack.telemetry.events().length);
    expect(aggregate.reason_tallies.verdict.shared_lookup_hit).toBeGreaterThanOrEqual(2);
    expect(aggregate.reason_tallies.verdict.shared_lookup_miss).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// T010-SMOKE-02 — negative smoke
// ---------------------------------------------------------------------------

describe("T010-SMOKE-02: tampered origin body rejected; catalog quarantine; truthful failure without substitution", () => {
  it("npm: tampered ORIGIN body never serves and never admits (integrity fail-closed)", async () => {
    const h = makeHarness();
    const stack = h.compose();
    const tamperingOrigin = {
      fetch: async () => ({
        status: 200,
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(NPM_TARBALL_BODY.length).fill(0x65),
      }),
    };
    const result = await stack.adapters.npm.handle(npmTarballCtx("op-neg-npm-1"), { originFetch: tamperingOrigin });
    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.status).toBe(409);
    expect(result.decision).toMatchObject({ verdict: "reject", reason_code: "integrity_mismatch" });
    expect(result.events.some((e) => e.event === "reuse.integrity_reject")).toBe(true);
    // No admission, no catalog row, no physical object.
    const hit = stack.catalog?.lookup({ identity: publicNpmIdentity(), requesterTenant: null });
    expect(hit?.kind).toBe("miss");
    expect(await h.backend.list("reuse/v1/public/")).toEqual([]);
  });

  it("OCI: tampered body handed to admission lands the catalog QUARANTINED path with staging cleaned", async () => {
    const h = makeHarness();
    const stack = h.compose();
    const identityInput = publicOciIdentity();
    const tampered = new Uint8Array(OCI_MANIFEST_BODY.length).fill(0x66);
    const result = await stack.adapters.ociSeam.admitOriginArtifact({
      identity: identityInput,
      body: tampered,
      operation: { operation_id: "op-neg-oci-q", workload_id: null, tenant_id: null },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/integrity/);

    const validated = validateReusableArtifactIdentity(identityInput);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const row = h.deps.catalogStore.getReuseCatalogRecord(validated.fingerprint);
    expect(row?.state).toBe("QUARANTINED");
    expect(await h.backend.list("reuse/v1/staging/")).toEqual([]);
    expect(await h.backend.list("reuse/v1/public/")).toEqual([]);
  });

  it("OCI: shared hit with tampered body is never served; authorized origin rescues with verified bytes only", async () => {
    const h = makeHarness();
    const stack = h.compose();
    const ports = stack.adapters.ociSeam.buildPorts({ native: nativeMissProbe, origin: originFakes.oci });
    const cold = await resolveOciReuse(ociRequest("op-neg-oci-shared-1"), stack.adapters.ociSeam.config, ports, {
      origin_fetch_permitted: true,
    });
    expect(cold.identity).not.toBeNull();
    if (!cold.identity) return;
    await stack.adapters.ociSeam.admitOriginArtifact({
      identity: cold.identity,
      body: OCI_MANIFEST_BODY,
      operation: { operation_id: "op-neg-oci-shared-1", workload_id: null, tenant_id: null },
    });
    const key = reuseKeyForIdentity(cold.identity);
    await h.backend.put(key, new Uint8Array(OCI_MANIFEST_BODY.length).fill(0x71));

    const after = await resolveOciReuse(ociRequest("op-neg-oci-shared-2"), stack.adapters.ociSeam.config, ports, {
      origin_fetch_permitted: true,
    });
    // The corrupt shared bytes are never served: the serve is origin-verified.
    expect(after.serve?.via).toBe("native_materialization");
    if (after.serve?.via === "native_materialization") {
      expect(after.serve.source).toBe("origin");
      expect(after.serve.verified_body_digest).toBe(OCI_DIGEST);
      expect(after.serve.verified_body_bytes).toBe(OCI_MANIFEST_BODY.length);
    }
    expect(after.prior_events?.some((e) => e.event === "reuse.integrity_reject")).toBe(true);
  });

  it("pypi: origin denial is a truthful failure — no substitution, no admission", async () => {
    const h = makeHarness();
    const stack = h.compose();
    const denyingOrigin = { fetch: async () => ({ kind: "denied" as const }) };
    const decision = await stack.adapters.pypi.handle(pypiFileCtx("op-neg-pypi-1"), { origin: denyingOrigin });
    expect(decision.verdict).toBe("failure");
    expect(decision.reason_code).toBe("origin_denied");
    expect(decision.action.kind).toBe("fail");
    const hit = stack.catalog?.lookup({ identity: publicPypiIdentity(), requesterTenant: null });
    expect(hit?.kind).toBe("miss");
  });

  it("OCI: unauthorized fallback after a shared miss is a truthful bounded failure (never a guess)", async () => {
    const h = makeHarness();
    const disabledFallbackSeam = { ...(fullConfig().ociSeam as Record<string, unknown>), originFallbackAuthorized: false };
    const stack = h.compose(fullConfig({ ociSeam: disabledFallbackSeam }));
    const ports = stack.adapters.ociSeam.buildPorts({ native: nativeMissProbe, origin: originFakes.oci });
    const resolution = await resolveOciReuse(ociRequest("op-neg-oci-nofb"), stack.adapters.ociSeam.config, ports, {
      origin_fetch_permitted: true,
    });
    expect(resolution.decision).toMatchObject({ verdict: "failure", reason_code: "origin_denied" });
    expect(resolution.serve).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T010-REGRESS-01 — v0.4 paths stay untouched
// ---------------------------------------------------------------------------

describe("T010-REGRESS-01: disabled composition leaves the v0.4 origin path exactly as-is", () => {
  it("an enabled=false composition performs zero reuse work and mounts nothing", async () => {
    const h = makeHarness();
    const stack = h.compose(fullConfig({ enabled: false }));
    // Disabled composition exposes no relay configs: the host does not mount
    // reuse at all (v0.4 behavior). Composition performed zero store/backend
    // work and holds no subsystem instances.
    expect(stack.adapters.npm.config).toBeNull();
    expect(stack.adapters.pypi.config).toBeNull();
    expect(stack.objectStore).toBeNull();
    expect(stack.catalog).toBeNull();
    expect(h.storeCalls()).toBe(0);
    expect(await h.backend.list("reuse/")).toEqual([]);
    stack.dispose();
  });
});

// ---------------------------------------------------------------------------
// Node-agent hook adapter (buildReuseOciSeamDeps)
// ---------------------------------------------------------------------------

describe("buildReuseOciSeamDeps (node-agent hook): adapts the composition to the T-005 seam ports", () => {
  it("returns the seam port set bound to the composed store+catalog (shared) and the injected transports", async () => {
    const h = makeHarness();
    const stack = h.compose();
    const ports = buildReuseOciSeamDeps(stack, { native: nativeMissProbe, origin: originFakes.oci });
    expect(typeof ports.shared.lookup).toBe("function");
    expect(typeof ports.origin.fetch).toBe("function");
    expect(typeof ports.native.probe).toBe("function");

    // Cold flow through the hook-bound ports.
    const cold = await resolveOciReuse(ociRequest("op-hook-1"), stack.adapters.ociSeam.config, ports, {
      origin_fetch_permitted: true,
    });
    expect(cold.serve?.via).toBe("native_materialization");
    expect(cold.identity).not.toBeNull();
    if (!cold.identity) return;
    await stack.adapters.ociSeam.admitOriginArtifact({
      identity: cold.identity,
      body: OCI_MANIFEST_BODY,
      operation: { operation_id: "op-hook-1", workload_id: null, tenant_id: null },
    });
    const warm = await resolveOciReuse(ociRequest("op-hook-2"), stack.adapters.ociSeam.config, ports, {
      origin_fetch_permitted: true,
    });
    expect(warm.decision.verdict).toBe("shared_lookup_hit");
  });
});
