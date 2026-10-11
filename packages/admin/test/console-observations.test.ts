/**
 * U02 — Truthful Resource/Overview/Reuse read projections (v0.5.1 W0, #265).
 *
 * Pure fixture matrix over the leaf read projector
 * `src/ui/console-observations.ts` (UI status vocabulary only — NOT a
 * persistent schema, NOT an API DTO, NOT an alternate Storage/Network/Cache
 * runtime owner; L2 R1 §10 read/owner matrix and §12 #250 advisory
 * disposition, frozen Product Resource-truth sections).
 *
 * Every test names its bound U02 oracle ID. All inputs are deterministic
 * fixtures modeled on existing service response shapes
 * (admin `GET /api/v1/summary` + `cp.listJobs` JobLike, `GET /storage` local
 * FS walk, `GET /network` gost probe, resource-reuse telemetry envelope,
 * LeaseLike offer/cost, provider registry). No HTTP server, no filesystem,
 * no network; the only wall-clock reads are the F289-01 no-window boundary
 * tests, which construct relative stamps around the real `Date.now()` once
 * (fail-first proven: this suite is authored before the projector module
 * exists).
 *
 * Oracles:
 *   U02-K  KNOWN (real owner data, source present)
 *   U02-E  verified EMPTY (successful complete authorized empty response)
 *   U02-U  UNKNOWN (unsupported / no available owner telemetry / missing backend)
 *   U02-UA UNAVAILABLE (failed CP call: transport error / 5xx)
 *   U02-D  DENIED (401/403 auth)
 *   U02-S  STALE (known but older than freshness window)
 *   U02-NEG-FLATTEN    401/503 never flattened to []/0; absence != zero
 *   U02-NEG-LOCAL-ONLY local FS /storage bytes stay local-path scope, never global OSS
 *   U02-NEG-PARTIAL    partial local walk error ⇒ UNKNOWN (no partial totals)
 *   U02-NEG-PROBE      failed proxy/probe can never render healthy
 *   U02-NEG-REUSE      optional reuse without live scoped metrics ⇒ UNKNOWN, no invented hits/GB savings
 *   U02-NEG-COST       offered price != real spent cost
 *   U02-NEG-PROVIDER   configured provider != live
 *   U02-NEG-KINDS      NodeImage != RuntimeRevision
 *   U02-NEG-TENANT     tenant-scope provenance required before any sensitive join
 *   U02-NEG-SECRET     no secret material in projections
 *   F284-01  strict finite diagnostic taxonomy + single-output-boundary
 *            credential scrubbing across ALL serialized fields (unknown
 *            ERR_* names, bare Bearer/token material, value strings,
 *            tenant, object_id)
 *   F284-02  malformed / non-finite / future observation timestamps never
 *            yield KNOWN on any path (probe, provider, generic read);
 *            invalid freshness windows fail closed
 *   F284-04  ownerless telemetry never KNOWN; the leaf tenant/authority
 *            gate is a WEAK caller-asserted criterion with an explicit,
 *            machine-checkable W01 owner-provenance integration gate
 *   F289-01  FUTURE observation timestamps are UNKNOWN even with NO
 *            freshness window (probe, provider and generic read alike);
 *            malformed stamps fail closed window or not; authorized
 *            no-window current observations stay KNOWN
 *   F289-02  projected map KEYS can never echo secret material: job
 *            by_state keys are a bounded frozen-state taxonomy (+ fixed
 *            `other` bucket), and every projected map key is sanitized at
 *            the output boundary
 *   F296-P2-2 a HALF-declared freshness window (maxAgeSeconds without a
 *            trusted now, or vice versa) is INCOMPLETE: it can neither
 *            confirm nor refute currentness, the caller-requested expiry is
 *            never silently discarded, and every success path fails closed
 *            to UNKNOWN instead of a half-judged KNOWN/STALE; legitimate
 *            no-window (both absent) KNOWN positives are preserved
 */
import { describe, expect, it } from "vitest";
import {
  OWNER_DOMAIN_JOB_SUMMARY,
  OWNER_DOMAIN_NODE_IMAGE,
  OWNER_DOMAIN_RUNTIME_REVISION,
  projectComputeCostObservation,
  projectJobSummary,
  projectLocalStorageWalk,
  projectNetworkProbe,
  projectNodeImages,
  projectProviderStatus,
  projectReuseSource,
  projectReadOutcome,
  projectRuntimeRevisionDetail,
  redactSecretMaterial,
  sensitiveJoinByTenant,
  type LocalStorageWalkResult,
  type NetworkProbeResult,
  type ReadOutcome,
  type ReuseTelemetryFixture,
} from "../src/ui/console-observations.ts";

const NOW = new Date("2026-10-10T12:00:00.000Z");
const NOW_MS = NOW.getTime();
const FRESH_WINDOW_SECONDS = 900; // 15 minutes

function iso(offsetMs: number): string {
  return new Date(NOW_MS + offsetMs).toISOString();
}

// ---------------------------------------------------------------------------
// U02-K / U02-E / U02-UA / U02-D / U02-S — the six-state matrix
// ---------------------------------------------------------------------------

describe("U02 six-state read projection matrix", () => {
  it("U02-K: successful authorized read with owner data is KNOWN with provenance", () => {
    const outcome: ReadOutcome<{ jobs: { job_id: string; state: string }[] }> = {
      kind: "ok",
      value: { jobs: [{ job_id: "j1", state: "Succeeded" }] },
      observedAt: iso(-60_000),
    };
    const obs = projectReadOutcome({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome,
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("known");
    expect(obs.value).not.toBeNull();
    expect(obs.provenance).toEqual({
      source: "control-plane:/v1/jobs",
      tenant: "default",
      observed_at: iso(-60_000),
      source_reliability: "owner_api",
    });
  });

  it("U02-E: successful complete authorized empty response is EMPTY, not absence", () => {
    const obs = projectReadOutcome<string[]>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "ok", value: [], observedAt: iso(-5_000) },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("empty");
    expect(obs.value).toEqual([]);
    expect(obs.detail).toBe(null);
  });

  it("U02-UA: transport failure (CP down) is UNAVAILABLE, never zero", () => {
    const obs = projectReadOutcome({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "transport_error", message: "connect ECONNREFUSED 127.0.0.1:9200" },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("unavailable");
    expect(obs.value).toBe(null);
    expect(obs.detail).toContain("ECONNREFUSED");
  });

  it("U02-UA: CP 503 is UNAVAILABLE with the status surfaced in detail", () => {
    const obs = projectReadOutcome<number>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "http_error", status: 503 },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("unavailable");
    expect(obs.value).toBe(null);
    expect(obs.detail).toContain("503");
  });

  it("U02-D: 401 is DENIED and keeps its auth reason", () => {
    const obs = projectReadOutcome<unknown>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "http_error", status: 401 },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("denied");
    expect(obs.value).toBe(null);
    expect(obs.detail).toContain("401");
  });

  it("U02-D: 403 is DENIED", () => {
    const obs = projectReadOutcome<unknown>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "http_error", status: 403 },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("denied");
  });

  it("U02-S: fresh observation is KNOWN, same observation past the freshness window is STALE with value retained", () => {
    const input = {
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    };
    const fresh = projectReadOutcome<{ jobs: unknown[] }>({
      ...input,
      outcome: { kind: "ok", value: { jobs: [{}] }, observedAt: iso(-60_000) },
    });
    const stale = projectReadOutcome<{ jobs: unknown[] }>({
      ...input,
      outcome: { kind: "ok", value: { jobs: [{}] }, observedAt: iso(-3 * 3600_000) },
    });
    expect(fresh.state).toBe("known");
    expect(stale.state).toBe("stale");
    expect(stale.value).toEqual({ jobs: [{}] });
    expect(stale.provenance.observed_at).toBe(iso(-3 * 3600_000));
  });

  it("U02-U: an ok response with no value (absence) is UNKNOWN, never an implicit zero", () => {
    const obs = projectReadOutcome<null>({
      objectId: "overview/reuse",
      ownerDomain: "reuse",
      source: "reuse-telemetry:unscoped",
      tenant: "default",
      outcome: { kind: "ok", value: null, observedAt: iso(-1_000) },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// U02-NEG-FLATTEN — overview summary: absence/never-zero truth
// ---------------------------------------------------------------------------

describe("U02 job summary projection (absence != zero)", () => {
  it("U02-K: real owner data yields exact counts", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: {
        kind: "ok",
        value: [
          { job_id: "j1", state: "Completed" },
          { job_id: "j2", state: "Completed" },
          { job_id: "j3", state: "Queued" },
        ],
        observedAt: iso(-30_000),
      },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("known");
    expect(obs.value).toEqual({ jobs_total: 3, by_state: { Completed: 2, Queued: 1 } });
  });

  it("U02-NEG-FLATTEN: failed CP call (503) never flattens to jobs_total=0", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "http_error", status: 503 },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unavailable");
    expect(obs.value).toBe(null);
    expect(obs.value).not.toEqual({ jobs_total: 0, by_state: {} });
  });

  it("U02-NEG-FLATTEN: denied CP read (401) never renders an empty list", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "http_error", status: 401 },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("denied");
    expect(obs.value).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// U02-NEG-LOCAL-ONLY / U02-NEG-PARTIAL — storage walk truth
// ---------------------------------------------------------------------------

describe("U02 local storage walk projection", () => {
  const COMPLETE_WALK: LocalStorageWalkResult = {
    root: "/var/lib/ecf/storage",
    exists: true,
    walk_completed: true,
    total_bytes: 4096,
    by_kind: { artifacts: { bytes: 2048, files: 2 }, logs: { bytes: 2048, files: 1 } },
    job_dirs: 3,
    observedAt: iso(-120_000),
  };

  it("U02-K: complete local walk is KNOWN and explicitly labeled local-path scope", () => {
    const obs = projectLocalStorageWalk({ outcome: { kind: "ok", value: COMPLETE_WALK } });
    expect(obs.state).toBe("known");
    expect(obs.value).not.toBeNull();
    expect(obs.value?.scope).toBe("local_fs_path");
    expect(obs.provenance.source).toContain("local-fs:/var/lib/ecf/storage");
    expect(obs.provenance.source_reliability).toBe("local_fs_walk");
    // Never claim a global/OSS scope for a single-host directory walk.
    expect(JSON.stringify(obs)).not.toMatch(/global|oss|object[-_ ]?storage total/i);
  });

  it("U02-NEG-LOCAL-ONLY: local bytes are never presented as a global OSS total", () => {
    const obs = projectLocalStorageWalk({ outcome: { kind: "ok", value: COMPLETE_WALK } });
    const value = obs.value;
    expect(value?.scope).toBe("local_fs_path");
    expect(value?.scope).not.toBe("global_oss");
    expect(Object.keys(value ?? {}).some((k) => k.toLowerCase().includes("oss"))).toBe(false);
  });

  it("U02-NEG-PARTIAL: a partial walk error makes the projection UNKNOWN with no partial totals", () => {
    const obs = projectLocalStorageWalk({
      outcome: {
        kind: "ok",
        value: { ...COMPLETE_WALK, walk_completed: false, total_bytes: 512 },
      },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    expect(obs.detail).toMatch(/partial/i);
    // Absence of a complete walk must not equal zero bytes either.
    expect(obs.value).not.toBe(0);
  });

  it("U02-U: missing storage backend (root absent) is UNKNOWN per L2, never 0 bytes", () => {
    const obs = projectLocalStorageWalk({
      outcome: {
        kind: "ok",
        value: { root: "/var/lib/ecf/storage", exists: false, walk_completed: true, total_bytes: 0, by_kind: {}, job_dirs: 0 },
      },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    expect(obs.detail).toMatch(/not present|missing/i);
  });
});

// ---------------------------------------------------------------------------
// U02-NEG-PROBE — network gateway probe can never render healthy on failure
// ---------------------------------------------------------------------------

describe("U02 network gateway probe projection", () => {
  it("U02-K: an actually observed proxy listener is KNOWN and healthy", () => {
    const result: NetworkProbeResult = { listener_observed: true, latency_ms: 12 };
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: result, observedAt: iso(-2_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("known");
    expect(obs.value?.listener_observed).toBe(true);
    expect(obs.detail).toContain("observed");
  });

  it("U02-NEG-PROBE: refused/failed probe is UNREACHABLE (unavailable), never healthy", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "transport_error", message: "fetch failed" },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unavailable");
    expect(obs.detail).toMatch(/unreachable/i);
    expect(obs.value).toBe(null);
    // A failed probe must never be presented as healthy.
    expect(JSON.stringify(obs).toLowerCase()).not.toContain("healthy");
    expect(JSON.stringify(obs)).not.toContain("在线");
  });

  it("U02-NEG-PROBE: elapsed-time-only 'success' (no observed listener) cannot render healthy", () => {
    // Mirrors the server.ts /network hazard: timing passed but no HTTP
    // response was actually observed — the projector must treat a missing
    // listener observation as UNKNOWN, not healthy.
    const obs = projectNetworkProbe({
      outcome: {
        kind: "ok",
        value: { listener_observed: false, latency_ms: 30 },
        observedAt: iso(-1_000),
      },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unknown");
    expect(JSON.stringify(obs).toLowerCase()).not.toContain("healthy");
  });
});

// ---------------------------------------------------------------------------
// U02-NEG-REUSE — optional OCI/npm/PyPI reuse without live scoped metrics
// ---------------------------------------------------------------------------

describe("U02 reuse source projection (never invented hits/GB savings)", () => {
  it("U02-U: unmounted reuse source is NOT_CONFIGURED UNKNOWN, not zero hits", () => {
    const obs = projectReuseSource({
      ecosystem: "oci",
      configured: false,
      supported: true,
      telemetry: null,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.detail).toContain("NOT_CONFIGURED");
    expect(obs.value).toBe(null);
  });

  it("U02-U: unsupported ecosystem (future maven/gradle class) is UNKNOWN, NOT_SUPPORTED", () => {
    const obs = projectReuseSource({
      ecosystem: "npm",
      configured: true,
      supported: false,
      telemetry: null,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.detail).toContain("NOT_SUPPORTED");
    expect(obs.value).toBe(null);
  });

  it("U02-NEG-REUSE: configured reuse without live scoped telemetry is UNKNOWN with null metrics", () => {
    const obs = projectReuseSource({
      ecosystem: "pypi",
      configured: true,
      supported: true,
      tenant: "default",
      telemetry: null,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    const serialized = JSON.stringify(obs);
    // No invented metrics at all: zero is also a fabrication here.
    expect(serialized).not.toMatch(/"(hits|saved_bytes)":\s*0/);
  });

  it("U02-K: live scoped telemetry with observed quality is KNOWN and carries its measurement quality", () => {
    const telemetry: ReuseTelemetryFixture = {
      hits: 7,
      saved_bytes: 1_048_576,
      measurement_quality: "observed",
      observedAt: iso(-60_000),
    };
    const obs = projectReuseSource({
      ecosystem: "oci",
      configured: true,
      supported: true,
      tenant: "default",
      telemetry_tenant: "default",
      telemetry_authority: "owner_api",
      telemetry,
    });
    expect(obs.state).toBe("known");
    expect(obs.value).toEqual({
      hits: 7,
      saved_bytes: 1_048_576,
      measurement_quality: "observed",
    });
    expect(obs.provenance.tenant).toBe("default");
  });

  it("U02-U: telemetry stamped not_measured is UNKNOWN, never coerced to zeros", () => {
    const obs = projectReuseSource({
      ecosystem: "npm",
      configured: true,
      supported: true,
      tenant: "default",
      telemetry: { hits: 0, saved_bytes: 0, measurement_quality: "not_measured", observedAt: iso(-60_000) },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// U02-NEG-COST / U02-NEG-PROVIDER — compute cost and provider truth
// ---------------------------------------------------------------------------

describe("U02 compute cost projection (offered price != real spent cost)", () => {
  it("U02-NEG-COST: offered price alone never fills the spent-cost field", () => {
    const obs = projectComputeCostObservation({
      objectId: "compute/lease/l-1",
      tenant: "default",
      outcome: {
        kind: "ok",
        value: {
          lease_id: "l-1",
          offer: { instance_type: "ecs.c6.large", price_per_hour: 0.17, currency: "CNY" },
          usage: null,
        },
        observedAt: iso(-30_000),
      },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("known");
    expect(obs.value?.offered_price_per_hour).toBe(0.17);
    expect(obs.value?.spent_cost).toBe(null);
    expect(obs.value?.spent_cost_measurement).toBe("not_measured");
  });

  it("U02-K: measured usage is kept strictly separate from the offer snapshot", () => {
    const obs = projectComputeCostObservation({
      objectId: "compute/lease/l-1",
      tenant: "default",
      outcome: {
        kind: "ok",
        value: {
          lease_id: "l-1",
          offer: { instance_type: "ecs.c6.large", price_per_hour: 0.17, currency: "CNY" },
          usage: { measured_hours: 2.5, amount: 0.42, currency: "CNY" },
        },
        observedAt: iso(-30_000),
      },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("known");
    expect(obs.value?.spent_cost).toEqual({ amount: 0.42, currency: "CNY", measured_hours: 2.5 });
    expect(obs.value?.spent_cost_measurement).toBe("measured");
  });

  it("U02-UA: failed cost read never fabricates a zero spent cost", () => {
    const obs = projectComputeCostObservation({
      objectId: "compute/lease/l-1",
      tenant: "default",
      outcome: { kind: "transport_error", message: "socket hang up" },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unavailable");
    expect(obs.value).toBe(null);
  });
});

describe("U02 provider status projection (configured != live)", () => {
  it("U02-NEG-PROVIDER: configured-but-never-verified provider cannot render live/online", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: false,
      verified_at: null,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.detail).toContain("CONFIGURED_NOT_LIVE_VERIFIED");
    expect(obs.value?.live_verified).toBe(false);
    const serialized = JSON.stringify(obs).toLowerCase();
    expect(serialized).not.toContain("online");
    expect(serialized).not.toContain("healthy");
  });

  it("U02-U: code-installed only provider is CODE_ONLY unknown", () => {
    const obs = projectProviderStatus({
      name: "tencent",
      code_installed: true,
      configured: false,
      live_verified: false,
      verified_at: null,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.detail).toContain("CODE_ONLY");
  });

  it("U02-K: live-verified provider is KNOWN with its verification timestamp", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: iso(-120_000),
    });
    expect(obs.state).toBe("known");
    expect(obs.value?.live_verified).toBe(true);
    expect(obs.provenance.observed_at).toBe(iso(-120_000));
  });
});

// ---------------------------------------------------------------------------
// U02-NEG-KINDS — NodeImage != RuntimeRevision
// ---------------------------------------------------------------------------

describe("U02 node image vs runtime revision identity separation", () => {
  it("U02-NEG-KINDS: node image projections always carry the node_image owner domain", () => {
    const obs = projectNodeImages({
      outcome: {
        kind: "ok",
        value: {
          revisions: [{ revision_id: "nir-1", created_at: iso(-86400_000), images: [{ provider: "aliyun", region: "cn-beijing", image_id: "m-1" }] }],
          active_revision_id: "nir-1",
        },
        observedAt: iso(-60_000),
      },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.owner_domain).toBe(OWNER_DOMAIN_NODE_IMAGE);
    expect(obs.owner_domain).not.toBe(OWNER_DOMAIN_RUNTIME_REVISION);
    expect(obs.state).toBe("known");
  });

  it("U02-NEG-KINDS: runtime revision detail is a distinct owner domain and rejects node-image ids", () => {
    const byKnownId = projectRuntimeRevisionDetail({
      revisionId: "rr-9",
      outcome: { kind: "ok", value: { revision_id: "rr-9", repository: "registry/app", digest: "sha256:" + "a".repeat(64) }, observedAt: iso(-60_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(byKnownId.owner_domain).toBe(OWNER_DOMAIN_RUNTIME_REVISION);
    expect(byKnownId.owner_domain).not.toBe(OWNER_DOMAIN_NODE_IMAGE);
    expect(byKnownId.state).toBe("known");

    // A node-image revision id is not an addressable RuntimeRevision.
    const crossKind = projectRuntimeRevisionDetail({
      revisionId: "nir-1",
      outcome: { kind: "http_error", status: 404 },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(crossKind.owner_domain).toBe(OWNER_DOMAIN_RUNTIME_REVISION);
    expect(["unknown", "unavailable"]).toContain(crossKind.state);
  });

  it("U02-U: without a known revision id there is no RuntimeRevision inventory (no public list)", () => {
    const obs = projectRuntimeRevisionDetail({
      revisionId: null,
      outcome: { kind: "ok", value: null },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.detail).toMatch(/known id|list not available/i);
    expect(obs.value).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// U02-NEG-TENANT — tenant-scope provenance required before any sensitive join
// ---------------------------------------------------------------------------

describe("U02 sensitive tenant join", () => {
  const jobObs = () =>
    projectJobSummary({
      tenant: "default",
      outcome: { kind: "ok", value: [{ job_id: "j1", state: "Completed" }], observedAt: iso(-30_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
  const leaseObs = (tenant: string | null) =>
    projectComputeCostObservation({
      objectId: "compute/lease/l-1",
      tenant,
      outcome: { kind: "ok", value: { lease_id: "l-1", offer: { price_per_hour: 0.2, currency: "CNY" }, usage: null }, observedAt: iso(-30_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });

  it("U02-NEG-TENANT: same non-null tenant on both sides may join", () => {
    const joined = sensitiveJoinByTenant(jobObs(), leaseObs("default"));
    expect(joined.state).toBe("known");
    expect(joined.provenance.tenant).toBe("default");
  });

  it("U02-NEG-TENANT: mismatched tenants fail closed as DENIED with zero joined disclosure", () => {
    const joined = sensitiveJoinByTenant(jobObs(), leaseObs("foreign"));
    expect(joined.state).toBe("denied");
    expect(joined.value).toBe(null);
    expect(joined.detail).toMatch(/tenant/i);
  });

  it("U02-NEG-TENANT: missing tenant provenance on either side is DENIED, never silently joined", () => {
    const noTenant = sensitiveJoinByTenant(jobObs(), leaseObs(null));
    expect(noTenant.state).toBe("denied");
    expect(noTenant.value).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// U02-NEG-SECRET — no secret material in projections
// ---------------------------------------------------------------------------

describe("U02 secret-material hygiene", () => {
  it("U02-NEG-SECRET: secret-like fields are redacted from projected values", () => {
    const projected = redactSecretMaterial({
      name: "woodpecker",
      apiToken: "wp_live_secret_value",
      preProvisionedTokens: ["agent_secret_1", "agent_secret_2"],
      ssh_private_key: "-----BEGIN OPENSSH PRIVATE KEY-----",
      nested: { authorization: "Bearer abc", cookie: "sid=xyz", safe_field: "keep me" },
    });
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("wp_live_secret_value");
    expect(serialized).not.toContain("agent_secret_1");
    expect(serialized).not.toContain("BEGIN OPENSSH");
    expect(serialized).not.toContain("Bearer abc");
    expect(serialized).not.toContain("sid=xyz");
    expect((projected as Record<string, unknown>).name).toBe("woodpecker");
    expect(((projected as Record<string, unknown>).nested as Record<string, unknown>).safe_field).toBe("keep me");
  });

  it("U02-NEG-SECRET: projectReadOutcome redacts secret-like material inside ok values", () => {
    const obs = projectReadOutcome<Record<string, unknown>>({
      objectId: "integration/woodpecker",
      ownerDomain: "integration",
      source: "admin:/woodpecker",
      tenant: "default",
      outcome: {
        kind: "ok",
        value: { configured: true, apiToken: "super_secret_token", endpoint: "https://ci.example.test" },
        observedAt: iso(-10_000),
      },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("known");
    const serialized = JSON.stringify(obs);
    expect(serialized).not.toContain("super_secret_token");
    expect(serialized).toContain("https://ci.example.test");
  });
});

// ---------------------------------------------------------------------------
// F273-01 — transport/HTTP failure strings never echo credential material
// (bounded non-sensitive error taxonomy; canaries must not reach ANY
// projection field, including provenance.source)
// ---------------------------------------------------------------------------

describe("F273-01: failure details use a bounded sanitized taxonomy (no credential echo)", () => {
  const CANARIES = [
    "U02_CANARY_BEARER",
    "U02_CANARY_TOK",
    "U02_CANARY_PW",
    "U02_CANARY_S",
    "U02_CANARY_Q",
    "U02_CANARY_X",
  ];

  function assertNoCanary(obs: unknown): void {
    const serialized = JSON.stringify(obs);
    for (const canary of CANARIES) {
      expect(serialized).not.toContain(canary);
    }
    expect(serialized.toLowerCase()).not.toContain("bearer u02_canary");
  }

  it("F273-01 (review oracle): transport error carrying an Authorization Bearer canary never reaches any projection field", () => {
    const obs = projectReadOutcome({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "transport_error", message: "upstream failed; Authorization: Bearer U02_CANARY_BEARER" },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("unavailable");
    expect(obs.value).toBe(null);
    assertNoCanary(obs);
    expect(obs.detail).not.toMatch(/authorization/i);
  });

  it("F273-01: unknown transport text with secret key=value pairs is reduced to a generic code, no echo", () => {
    const obs = projectReadOutcome({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "transport_error", message: "upstream exploded; secret=U02_CANARY_S and token=U02_CANARY_TOK" },
    });
    expect(obs.state).toBe("unavailable");
    assertNoCanary(obs);
  });

  it("F273-01: probe transport error with userinfo + query credentials echoes only the bounded code", () => {
    const obs = projectNetworkProbe({
      outcome: {
        kind: "transport_error",
        message: "connect ETIMEDOUT via https://agent:U02_CANARY_PW@gw.example.test/v1?token=U02_CANARY_TOK",
      },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unavailable");
    expect(obs.detail).toMatch(/unreachable/i);
    // The recognized non-sensitive Node error code may surface; nothing else may.
    expect(obs.detail).toContain("ETIMEDOUT");
    assertNoCanary(obs);
    expect(obs.detail).not.toContain("@gw.example.test");
    expect(JSON.stringify(obs)).not.toContain("gw.example.test");
  });

  it("F273-01: a recognizable Node errno survives while surrounding credential text is dropped", () => {
    const obs = projectReadOutcome({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "transport_error", message: "connect ECONNREFUSED 10.9.8.7:9200; Password: U02_CANARY_X" },
    });
    expect(obs.state).toBe("unavailable");
    expect(obs.detail).toContain("ECONNREFUSED");
    assertNoCanary(obs);
  });

  it("F273-01: credential-bearing query string in `source` never echoes into provenance or detail", () => {
    const obs = projectReadOutcome<number>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs?token=U02_CANARY_Q",
      tenant: "default",
      outcome: { kind: "http_error", status: 503 },
    });
    expect(obs.state).toBe("unavailable");
    assertNoCanary(obs);
  });

  it("F273-01 positive control: clean failures keep their bounded taxonomy and 401/503 vocabulary", () => {
    const denied = projectReadOutcome<unknown>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "http_error", status: 401 },
    });
    expect(denied.state).toBe("denied");
    expect(denied.detail).toContain("401");
    const down = projectReadOutcome<unknown>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "http_error", status: 503 },
    });
    expect(down.state).toBe("unavailable");
    expect(down.detail).toContain("503");
  });
});

// ---------------------------------------------------------------------------
// F273-02 — network probe freshness: an old successful probe is never KNOWN
// ---------------------------------------------------------------------------

describe("F273-02: probe KNOWN requires a current observed timestamp within max-age", () => {
  it("F273-02 (review oracle): successful probe older than maxAgeSeconds is STALE, not KNOWN/healthy", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 12 }, observedAt: "2026-10-09T12:00:00.000Z" },
      now: "2026-10-10T12:00:00.000Z",
      maxAgeSeconds: 60,
    });
    expect(obs.state).toBe("stale");
    expect(obs.state).not.toBe("known");
    const serialized = JSON.stringify(obs).toLowerCase();
    expect(serialized).not.toContain("healthy");
    expect(obs.provenance.observed_at).toBe("2026-10-09T12:00:00.000Z");
  });

  it("F273-02: listener observed but the probe carries no observation timestamp — no freshness evidence, UNKNOWN", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 9 } },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    expect(JSON.stringify(obs).toLowerCase()).not.toContain("healthy");
  });

  it("F273-02: exactly at the max-age boundary is still KNOWN, one millisecond past is STALE", () => {
    const atBoundary = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 5 }, observedAt: iso(-FRESH_WINDOW_SECONDS * 1000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(atBoundary.state).toBe("known");
    const past = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 5 }, observedAt: iso(-FRESH_WINDOW_SECONDS * 1000 - 1) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(past.state).toBe("stale");
  });

  it("F273-02: degraded probe (no listener observed) stays UNKNOWN whether old or missing timestamps", () => {
    const degraded = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: false, latency_ms: 1 }, observedAt: "2026-10-09T12:00:00.000Z" },
      now: "2026-10-10T12:00:00.000Z",
      maxAgeSeconds: 60,
    });
    expect(degraded.state).toBe("unknown");
    const noStamp = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: false, latency_ms: 1 } },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(noStamp.state).toBe("unknown");
  });

  it("F273-02: probe 401 is DENIED (auth vocabulary), not UNAVAILABLE", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "http_error", status: 401 },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("denied");
    expect(obs.detail).toContain("401");
    expect(obs.value).toBe(null);
  });

  it("F273-02: probe 503 is UNAVAILABLE and never healthy", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "http_error", status: 503 },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unavailable");
    expect(JSON.stringify(obs).toLowerCase()).not.toContain("healthy");
  });

  it("F273-02 positive control: fresh successful probe inside the window is KNOWN", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 7 }, observedAt: iso(-1_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("known");
  });
});

// ---------------------------------------------------------------------------
// F273-03 — reuse metrics require proved scoped-owner provenance
// ---------------------------------------------------------------------------

describe("F273-03: reuse KNOWN requires non-null aligned tenant + owner authority proof", () => {
  const LEAKY_TELEMETRY: ReuseTelemetryFixture = {
    hits: 7,
    saved_bytes: 424_242,
    measurement_quality: "observed",
    observedAt: iso(-60_000),
  };

  function assertNoMetricLeak(obs: unknown): void {
    const serialized = JSON.stringify(obs);
    expect(serialized).not.toContain('"hits"');
    expect(serialized).not.toContain('"saved_bytes"');
    expect(serialized).not.toContain("424242");
  }

  it("F273-03 (review oracle): unscoped caller (tenant null) never promotes telemetry to KNOWN", () => {
    const obs = projectReuseSource({
      ecosystem: "oci",
      configured: true,
      supported: true,
      tenant: null,
      telemetry_tenant: "default",
      telemetry_authority: "owner_api",
      telemetry: LEAKY_TELEMETRY,
    });
    expect(obs.state).not.toBe("known");
    expect(obs.value).toBe(null);
    assertNoMetricLeak(obs);
  });

  it("F273-03: telemetry tenant differing from the caller scope fails closed as DENIED with zero disclosure", () => {
    const obs = projectReuseSource({
      ecosystem: "npm",
      configured: true,
      supported: true,
      tenant: "tenant-a",
      telemetry_tenant: "tenant-b",
      telemetry_authority: "owner_api",
      telemetry: LEAKY_TELEMETRY,
    });
    expect(obs.state).toBe("denied");
    expect(obs.value).toBe(null);
    assertNoMetricLeak(obs);
    expect(obs.detail).toMatch(/tenant/i);
  });

  it("F273-03: unproven telemetry authority (not owner_api) cannot back a KNOWN projection", () => {
    const obs = projectReuseSource({
      ecosystem: "pypi",
      configured: true,
      supported: true,
      tenant: "default",
      telemetry_tenant: "default",
      telemetry_authority: "untrusted",
      telemetry: LEAKY_TELEMETRY,
    });
    expect(obs.state).not.toBe("known");
    expect(obs.value).toBe(null);
    assertNoMetricLeak(obs);
  });

  it("F273-03: telemetry envelope without any tenant stamp is unproven provenance — UNKNOWN", () => {
    const obs = projectReuseSource({
      ecosystem: "oci",
      configured: true,
      supported: true,
      tenant: "default",
      telemetry_tenant: null,
      telemetry_authority: "owner_api",
      telemetry: LEAKY_TELEMETRY,
    });
    expect(obs.state).not.toBe("known");
    expect(obs.value).toBe(null);
    assertNoMetricLeak(obs);
  });

  it("F273-03 positive control: matched tenant stamp + owner authority yields KNOWN with exact metrics", () => {
    const obs = projectReuseSource({
      ecosystem: "oci",
      configured: true,
      supported: true,
      tenant: "default",
      telemetry_tenant: "default",
      telemetry_authority: "owner_api",
      telemetry: LEAKY_TELEMETRY,
    });
    expect(obs.state).toBe("known");
    expect(obs.value).toEqual({ hits: 7, saved_bytes: 424_242, measurement_quality: "observed" });
    expect(obs.provenance.tenant).toBe("default");
  });
});

// ---------------------------------------------------------------------------
// F273-04 — verified zero-job list is EMPTY, not KNOWN
// ---------------------------------------------------------------------------

describe("F273-04: verified zero jobs project EMPTY with a legitimate zero count", () => {
  it("F273-04 (review oracle): successful complete authorized [] read is EMPTY, not KNOWN", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "ok", value: [], observedAt: iso(-5_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("empty");
    expect(obs.value).toEqual({ jobs_total: 0, by_state: {} });
    expect(obs.detail).toBe(null);
  });

  it("F273-04: a stale zero-job read is STALE, not EMPTY/KNOWN", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "ok", value: [], observedAt: iso(-3 * 3600_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("stale");
  });
});

// ---------------------------------------------------------------------------
// F273-05 — provider live verification requires a real verification timestamp
// ---------------------------------------------------------------------------

describe("F273-05: provider live_verified without a current non-null timestamp is not KNOWN", () => {
  it("F273-05 (review oracle): live_verified=true with verified_at=null is UNKNOWN, observed_at stays null", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: null,
    });
    expect(obs.state).not.toBe("known");
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    expect(obs.provenance.observed_at).toBe(null);
  });

  it("F273-05: live verification older than the declared freshness window is STALE, not KNOWN", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: iso(-3 * 3600_000),
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("stale");
    expect(obs.provenance.observed_at).toBe(iso(-3 * 3600_000));
  });

  it("F273-05 positive control: live_verified with a fresh timestamp inside the window is KNOWN", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: iso(-120_000),
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("known");
    expect(obs.value?.live_verified).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F284-01 — strictly finite diagnostic taxonomy + single-output-boundary
// credential scrubbing across ALL serialized fields (review #284 P1)
// ---------------------------------------------------------------------------

describe("F284-01: finite taxonomy + single-boundary credential scrubbing (all fields)", () => {
  // Synthetic canaries only (U02_CANARY_*). Red line: no canary may appear
  // in ANY serialized output field of the projection.
  const R3_CANARIES = [
    "U02_CANARY_BEARER_R3",
    "U02_CANARY_TOK_R3",
    "U02_CANARY_APIKEY_R3",
    "U02_CANARY_ERR_R3",
    "U02_CANARY_FREE_R3",
  ];

  function assertNoCanaryInAnyField(obs: unknown): void {
    const serialized = JSON.stringify(obs);
    for (const canary of R3_CANARIES) {
      expect(serialized).not.toContain(canary);
    }
  }

  it("F284-01 (review oracle): an unknown ERR_* error name is not a taxonomy code — it collapses to the generic transport_error and never echoes", () => {
    const obs = projectReadOutcome({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "transport_error", message: "connection failed: ERR_U02_CANARY_ERR_R3 (upstream closed)" },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("unavailable");
    expect(obs.value).toBe(null);
    expect(obs.detail).toContain("transport_error");
    assertNoCanaryInAnyField(obs);
  });

  it("F284-01 (review oracle): a bare Bearer challenge in `source` is scrubbed at the output boundary while non-secret data is kept", () => {
    const obs = projectReadOutcome<{ jobs: { job_id: string; state: string }[] }>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:Bearer U02_CANARY_BEARER_R3",
      tenant: "default",
      outcome: { kind: "ok", value: { jobs: [{ job_id: "j1", state: "Succeeded" }] }, observedAt: iso(-60_000) },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("known");
    expect(obs.provenance.source).toContain("[REDACTED]");
    expect(obs.value).toEqual({ jobs: [{ job_id: "j1", state: "Succeeded" }] });
    assertNoCanaryInAnyField(obs);
  });

  it("F284-01 (review oracle): credential text inside ok payload string VALUES is scrubbed, not only secret-like KEYS", () => {
    const obs = projectReadOutcome<Record<string, string>>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: {
        kind: "ok",
        value: {
          description: "Authorization: Bearer U02_CANARY_BEARER_R3",
          note: "token U02_CANARY_TOK_R3 rejected by upstream",
        },
        observedAt: iso(-60_000),
      },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("known");
    expect(obs.value?.description).toContain("[REDACTED]");
    expect(obs.value?.note).toContain("[REDACTED]");
    assertNoCanaryInAnyField(obs);
  });

  it("F284-01: caller-controlled tenant strings and api-key material never survive in any field", () => {
    const obs = projectReadOutcome<Record<string, string>>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default?api_key=U02_CANARY_APIKEY_R3",
      outcome: {
        kind: "ok",
        value: { endpoint: "https://ci.example.test", hint: "apikey U02_CANARY_APIKEY_R3 quota exceeded" },
        observedAt: iso(-60_000),
      },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("known");
    expect(obs.provenance.tenant).toContain("[REDACTED]");
    // Non-secret information survives the scrubber.
    expect(obs.value?.endpoint).toBe("https://ci.example.test");
    assertNoCanaryInAnyField(obs);
  });

  it("F284-01: credential material in a provider name never reaches object_id, source or detail", () => {
    const obs = projectProviderStatus({
      name: "aliyun?token=U02_CANARY_TOK_R3",
      code_installed: true,
      configured: true,
      live_verified: false,
      verified_at: null,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.object_id).toContain("[REDACTED]");
    assertNoCanaryInAnyField(obs);
  });

  it("F284-01: arbitrary credential-shaped input (URL userinfo, env-style secret) inside payload strings is scrubbed", () => {
    const obs = projectReadOutcome<Record<string, string>>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: {
        kind: "ok",
        value: {
          mirror: "https://agent:U02_CANARY_FREE_R3@gw.example.test/v1",
          env: "DB_PASSWORD=U02_CANARY_FREE_R3",
        },
        observedAt: iso(-60_000),
      },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("known");
    expect(obs.value?.mirror).toContain("[REDACTED]");
    expect(obs.value?.env).toContain("[REDACTED]");
    assertNoCanaryInAnyField(obs);
  });
});

// ---------------------------------------------------------------------------
// F284-02 — malformed / non-finite / future timestamps are never fresh
// evidence on any path (fail closed; review #284 P1)
// ---------------------------------------------------------------------------

describe("F284-02: untrustworthy observation timestamps never yield KNOWN", () => {
  it("F284-02 (review oracle): probe with a malformed observed_at is UNKNOWN, never KNOWN", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 12 }, observedAt: "invalid-at" },
      now: "2026-10-10T12:00:00.000Z",
      maxAgeSeconds: 60,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    expect(JSON.stringify(obs).toLowerCase()).not.toContain("healthy");
  });

  it("F284-02 (review oracle): probe observed one day in the future is UNKNOWN, never KNOWN", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 12 }, observedAt: "2026-10-11T12:00:00.000Z" },
      now: "2026-10-10T12:00:00.000Z",
      maxAgeSeconds: 60,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F284-02 (review oracle): provider verification with a malformed verified_at is UNKNOWN, never KNOWN", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: "invalid-at",
      now: "2026-10-10T12:00:00.000Z",
      maxAgeSeconds: 60,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F284-02: provider verification with a malformed verified_at is UNKNOWN even without a declared freshness window", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: "not-a-timestamp",
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    // The provenance keeps the (scrubbed) raw claim; the STATE fails closed.
    expect(obs.provenance.observed_at).toBe("not-a-timestamp");
  });

  it("F284-02: provider verified in the future is UNKNOWN (the frozen spec allows no clock skew)", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: "2026-10-11T12:00:00.000Z",
      now: "2026-10-10T12:00:00.000Z",
      maxAgeSeconds: 60,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F284-02: a generic ok read with a malformed timestamp under a declared window is UNKNOWN, not KNOWN", () => {
    const obs = projectReadOutcome<{ jobs: unknown[] }>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "ok", value: { jobs: [{}] }, observedAt: "garbage-stamp" },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F284-02: a generic ok read with a future timestamp under a declared window is UNKNOWN, not KNOWN", () => {
    const obs = projectReadOutcome<{ jobs: unknown[] }>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "ok", value: { jobs: [{}] }, observedAt: iso(+86_400_000) },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F284-02: a verified empty read with an untrustworthy timestamp fails closed to UNKNOWN, keeping no zero-count value", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "ok", value: [], observedAt: "invalid-at" },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F284-02: an invalid freshness window (negative maxAgeSeconds) fails closed to UNKNOWN", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 5 }, observedAt: iso(-1_000) },
      now: NOW,
      maxAgeSeconds: -1,
    });
    expect(obs.state).toBe("unknown");
  });

  it("F284-02: a non-finite freshness window (Infinity) fails closed to UNKNOWN", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 5 }, observedAt: iso(-1_000) },
      now: NOW,
      maxAgeSeconds: Number.POSITIVE_INFINITY,
    });
    expect(obs.state).toBe("unknown");
  });

  it("F284-02 positive control: parseable, current timestamps still project KNOWN on all three paths", () => {
    const probe = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 7 }, observedAt: iso(-1_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(probe.state).toBe("known");
    const provider = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: iso(-120_000),
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(provider.state).toBe("known");
    const generic = projectReadOutcome<{ jobs: unknown[] }>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "ok", value: { jobs: [{}] }, observedAt: iso(-60_000) },
      freshness: { now: NOW, maxAgeSeconds: FRESH_WINDOW_SECONDS },
    });
    expect(generic.state).toBe("known");
  });
});

// ---------------------------------------------------------------------------
// F284-04 — leaf reuse provenance is a WEAK, caller-asserted criterion;
// owner authenticity is an explicit W01 integration gate (Controller-approved
// bounded transfer; review #284 P2)
// ---------------------------------------------------------------------------

describe("F284-04: ownerless telemetry cannot back KNOWN; the W01 gate is contract-documented", () => {
  const LEAKY_TELEMETRY: ReuseTelemetryFixture = {
    hits: 7,
    saved_bytes: 999_999,
    measurement_quality: "observed",
    observedAt: iso(-60_000),
  };

  function assertNoMetricLeak(obs: unknown): void {
    const serialized = JSON.stringify(obs);
    expect(serialized).not.toContain('"hits"');
    expect(serialized).not.toContain('"saved_bytes"');
    expect(serialized).not.toContain("999999");
  }

  it("F284-04 (contract oracle): the leaf weak-criterion boundary is exported as a machine-checkable W01 integration gate contract", async () => {
    // Dynamic import: the contract export must exist on the module itself.
    const mod = (await import("../src/ui/console-observations.ts")) as Record<string, unknown>;
    const gate: unknown = mod.REUSE_OWNER_PROVENANCE_W01_GATE;
    expect(typeof gate).toBe("string");
    expect(String(gate)).toMatch(/W01_INTEGRATION_GATE/);
    expect(String(gate)).toMatch(/caller-asserted/i);
    expect(String(gate)).toMatch(/not owner-authenticity proof/i);
    expect(String(gate)).toMatch(/W01/);
  });

  it("F284-04: telemetry with NO owner authority at all (ownerless probe) is UNKNOWN with zero metric disclosure", () => {
    const obs = projectReuseSource({
      ecosystem: "oci",
      configured: true,
      supported: true,
      tenant: "default",
      telemetry: LEAKY_TELEMETRY,
    });
    expect(obs.state).not.toBe("known");
    expect(obs.value).toBe(null);
    assertNoMetricLeak(obs);
  });

  it("F284-04: an explicitly null telemetry_authority is ownerless — UNKNOWN, never KNOWN", () => {
    const obs = projectReuseSource({
      ecosystem: "npm",
      configured: true,
      supported: true,
      tenant: "default",
      telemetry_tenant: "default",
      telemetry_authority: null,
      telemetry: LEAKY_TELEMETRY,
    });
    expect(obs.state).not.toBe("known");
    expect(obs.value).toBe(null);
    assertNoMetricLeak(obs);
  });

  it("F284-04: the retained leaf KNOWN criterion stays exactly tenant-match + owner_api (weak, not owner proof)", () => {
    const obs = projectReuseSource({
      ecosystem: "pypi",
      configured: true,
      supported: true,
      tenant: "default",
      telemetry_tenant: "default",
      telemetry_authority: "owner_api",
      telemetry: LEAKY_TELEMETRY,
    });
    // r2 behavior intentionally retained as the leaf-level weak criterion.
    expect(obs.state).toBe("known");
    expect(obs.provenance.tenant).toBe("default");
    expect(obs.provenance.source_reliability).toBe("owner_api");
  });
});

// ---------------------------------------------------------------------------
// F289-01 — FUTURE observation timestamps are never fresh evidence, even
// with NO declared freshness window (review #289 P1). The r1–r3
// `timestampTrust` short-circuit (`freshness == null → fresh`) let a future
// stamp back a KNOWN probe/provider/generic-read projection whenever the
// caller declared no max-age window. Independent reviewer oracle: at real
// now 2026-10-11, observed 2026-10-12, no window, produced KNOWN.
// Fail-closed rule: a PRESENT stamp that parses into the future of the
// available reference (declared `freshness.now`, else the real wall clock)
// is untrusted — window or not. Missing stamps keep their call-site
// semantics; malformed stamps are untrusted on every path.
// ---------------------------------------------------------------------------

describe("F289-01: future observation timestamps fail closed even without a freshness window", () => {
  it("F289-01 (review oracle): probe with a future observed_at and NO window is UNKNOWN, never KNOWN/healthy", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 12 }, observedAt: "9999-01-01T00:00:00.000Z" },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    expect(JSON.stringify(obs).toLowerCase()).not.toContain("healthy");
  });

  it("F289-01 (review oracle): provider live KNOWN promotion with a future verified_at and NO window is UNKNOWN", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: "9999-01-01T00:00:00.000Z",
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    // The raw claim stays visible in provenance; only the STATE fails closed.
    expect(obs.provenance.observed_at).toBe("9999-01-01T00:00:00.000Z");
  });

  it("F289-01 (review oracle): generic ok read with a future observed_at and NO window is UNKNOWN, not KNOWN", () => {
    const obs = projectReadOutcome<{ jobs: unknown[] }>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "ok", value: { jobs: [{}] }, observedAt: "9999-01-01T00:00:00.000Z" },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F289-01: job summary ok read with a future observed_at and NO window is UNKNOWN, not KNOWN", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "ok", value: [{ job_id: "j1", state: "Completed" }], observedAt: "9999-01-01T00:00:00.000Z" },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F289-01 no-window boundary (relative to the real clock): observedAt = now+60s is UNKNOWN, now-60s stays KNOWN", () => {
    const future = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 5 }, observedAt: new Date(Date.now() + 60_000).toISOString() },
    });
    expect(future.state).toBe("unknown");
    expect(future.value).toBe(null);
    const current = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 5 }, observedAt: new Date(Date.now() - 60_000).toISOString() },
    });
    // Authorized no-window CURRENT observation keeps the fresh/KNOWN semantics.
    expect(current.state).toBe("known");
  });

  it("F289-01 no-window boundary (fixed stamps): a far-past observed_at without a window keeps KNOWN", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 5 }, observedAt: "2020-01-01T00:00:00.000Z" },
    });
    expect(obs.state).toBe("known");
  });

  it("F289-01: a malformed observed_at with NO window is UNKNOWN on the generic read path too (malformed stays fail-closed)", () => {
    const obs = projectReadOutcome<{ jobs: unknown[] }>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "ok", value: { jobs: [{}] }, observedAt: "not-a-timestamp" },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F289-01: a malformed observed_at with NO window fails the job summary empty path closed as well", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "ok", value: [], observedAt: "not-a-timestamp" },
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F289-01 positive control: parseable current stamps with NO window still project KNOWN on all three paths", () => {
    const probe = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 7 }, observedAt: "2020-01-01T00:00:00.000Z" },
    });
    expect(probe.state).toBe("known");
    const provider = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: "2020-01-01T00:00:00.000Z",
    });
    expect(provider.state).toBe("known");
    const generic = projectReadOutcome<{ jobs: unknown[] }>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source: "control-plane:/v1/jobs",
      tenant: "default",
      outcome: { kind: "ok", value: { jobs: [{}] }, observedAt: "2020-01-01T00:00:00.000Z" },
    });
    expect(generic.state).toBe("known");
  });
});

// ---------------------------------------------------------------------------
// F289-02 — projected map KEYS can never echo secret material (review #289
// P2). The r1–r3 scrubbers sanitized values under secret-like keys but
// copied arbitrary keys verbatim, so a source-controlled map key such as
// `by_state["token=U02_CANARY_key"]` echoed credential material even with a
// redacted value. Fix: job `by_state` keys are a bounded frozen CP state
// taxonomy (non-enum states fold into a fixed `other` bucket, counts
// preserved) and every projected map key is sanitized at the single output
// boundary. Red line: the U02_CANARY string may appear in NO output key or
// value.
// ---------------------------------------------------------------------------

describe("F289-02: projected map keys can never echo secret material", () => {
  it("F289-02 (review oracle): a non-enum by_state key 'token=U02_CANARY_key' folds away — canary appears nowhere", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: {
        kind: "ok",
        value: [
          { job_id: "j1", state: "token=U02_CANARY_key" },
          { job_id: "j2", state: "Completed" },
        ],
        observedAt: iso(-30_000),
      },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("known");
    // The row count stays truthful; only the attacker-shaped key is gone.
    expect(obs.value?.jobs_total).toBe(2);
    expect(Object.keys(obs.value?.by_state ?? {}).sort()).toEqual(["Completed", "other"].sort());
    expect(obs.value?.by_state).toMatchObject({ Completed: 1, other: 1 });
    const serialized = JSON.stringify(obs);
    expect(serialized).not.toContain("U02_CANARY");
  });

  it("F289-02: a missing job state folds into the same bounded bucket instead of a raw '?' key", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: {
        kind: "ok",
        value: [{ job_id: "j1" }, { job_id: "j2", state: "Failed" }],
        observedAt: iso(-30_000),
      },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("known");
    expect(obs.value?.jobs_total).toBe(2);
    expect(Object.keys(obs.value?.by_state ?? {}).sort()).toEqual(["Failed", "other"].sort());
  });

  it("F289-02: by_kind map keys carrying credential-pair material are redacted at the output boundary", () => {
    const obs = projectLocalStorageWalk({
      outcome: {
        kind: "ok",
        value: {
          root: "/var/lib/ecf/storage",
          exists: true,
          walk_completed: true,
          total_bytes: 100,
          by_kind: { artifacts: { bytes: 50, files: 1 }, "token=U02_CANARY_key": { bytes: 50, files: 1 } },
        },
      },
    });
    expect(obs.state).toBe("known");
    const serialized = JSON.stringify(obs);
    expect(serialized).not.toContain("U02_CANARY");
    // Non-secret kind keys survive untouched.
    expect(Object.keys(obs.value?.by_kind ?? {})).toContain("artifacts");
  });

  it("F289-02: redactSecretMaterial never echoes a secret-bearing KEY (values alone were scrubbed before)", () => {
    const projected = redactSecretMaterial({ "token=U02_CANARY_key": "v", api_key: "v2", clean: "keep me" });
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("U02_CANARY");
    // Bare standard field names survive as keys with redacted values.
    expect((projected as Record<string, unknown>).api_key).toBe("[REDACTED]");
    expect((projected as Record<string, unknown>).clean).toBe("keep me");
  });

  it("F289-02 positive control: every frozen job state still produces its exact by_state key", () => {
    const states = ["Queued", "Placing", "Acquiring", "Preparing", "Running", "Collecting", "Completed", "Failed", "Interrupted", "Cancelled"];
    const obs = projectJobSummary({
      tenant: "default",
      outcome: {
        kind: "ok",
        value: states.map((state, i) => ({ job_id: `j${i}`, state })),
        observedAt: iso(-30_000),
      },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("known");
    expect(obs.value?.jobs_total).toBe(states.length);
    expect(obs.value?.by_state).toEqual(Object.fromEntries(states.map((s) => [s, 1])));
    expect(JSON.stringify(obs.value?.by_state ?? {})).not.toContain("other");
  });
});

// ---------------------------------------------------------------------------
// F296-P2-2 — a HALF-declared freshness window is INCOMPLETE and fails
// closed (review #296 P2-2). The r1–r4 freshness construction only declared
// a window when BOTH `now` and `maxAgeSeconds` were present, so a caller
// supplying `maxAgeSeconds: 60` WITHOUT `now` silently degraded to
// no-window semantics and a far-past observation still rendered KNOWN —
// the caller's requested expiry was silently discarded. Fix: exactly one
// present is an INCOMPLETE window — it can neither confirm nor refute
// currentness, so every success path that could claim KNOWN/STALE fails
// closed to UNKNOWN with an explicit detail; the window is never silently
// dropped. Both-absent keeps the authorized F289-01 no-window semantics,
// and both-present keeps the exact F273-02/F284-02 window semantics.
// ---------------------------------------------------------------------------

describe("F296-P2-2: a half-declared freshness window (maxAgeSeconds without now) fails closed", () => {
  it("F296-P2-2 (review oracle): probe with a far-past observed_at and maxAgeSeconds but NO now is UNKNOWN, never KNOWN", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 12 }, observedAt: "2020-01-01T00:00:00.000Z" },
      maxAgeSeconds: 60,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.state).not.toBe("known");
    expect(obs.value).toBe(null);
    expect(JSON.stringify(obs).toLowerCase()).not.toContain("healthy");
  });

  it("F296-P2-2: probe relative to the real clock — maxAgeSeconds=60 without now renders an old probe UNKNOWN, not KNOWN and not STALE (no trusted reference to judge staleness)", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 5 }, observedAt: new Date(Date.now() - 3 * 3600_000).toISOString() },
      maxAgeSeconds: 60,
    });
    expect(obs.state).toBe("unknown");
    expect(["known", "stale"]).not.toContain(obs.state);
  });

  it("F296-P2-2: job summary with maxAgeSeconds but NO now is UNKNOWN and discloses no counts", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: {
        kind: "ok",
        value: [
          { job_id: "j1", state: "Completed" },
          { job_id: "j2", state: "Failed" },
        ],
        observedAt: iso(-3 * 3600_000),
      },
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    const serialized = JSON.stringify(obs);
    expect(serialized).not.toContain('"jobs_total"');
  });

  it("F296-P2-2: a verified empty job read with maxAgeSeconds but NO now is UNKNOWN, not EMPTY (currentness of the empty read is unverifiable)", () => {
    const obs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "ok", value: [], observedAt: iso(-5_000) },
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.state).not.toBe("empty");
    expect(obs.value).toBe(null);
  });

  it("F296-P2-2: provider live verification with maxAgeSeconds but NO now is UNKNOWN, never KNOWN", () => {
    const obs = projectProviderStatus({
      name: "aliyun",
      code_installed: true,
      configured: true,
      live_verified: true,
      verified_at: iso(-3 * 3600_000),
      maxAgeSeconds: 60,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
  });

  it("F296-P2-2: compute cost with maxAgeSeconds but NO now is UNKNOWN and discloses no price", () => {
    const obs = projectComputeCostObservation({
      objectId: "compute/lease/l-1",
      tenant: "default",
      outcome: {
        kind: "ok",
        value: { lease_id: "l-1", offer: { price_per_hour: 0.17, currency: "CNY" }, usage: null },
        observedAt: iso(-30_000),
      },
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    expect(JSON.stringify(obs)).not.toContain("0.17");
  });

  it("F296-P2-2: node images with maxAgeSeconds but NO now are UNKNOWN, never KNOWN", () => {
    const obs = projectNodeImages({
      outcome: {
        kind: "ok",
        value: { revisions: [{ revision_id: "nir-1" }], active_revision_id: "nir-1" },
        observedAt: iso(-60_000),
      },
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    expect(obs.owner_domain).toBe(OWNER_DOMAIN_NODE_IMAGE);
  });

  it("F296-P2-2: runtime revision detail with maxAgeSeconds but NO now is UNKNOWN, never KNOWN", () => {
    const obs = projectRuntimeRevisionDetail({
      revisionId: "rr-9",
      outcome: { kind: "ok", value: { revision_id: "rr-9", repository: "registry/app", digest: "sha256:" + "a".repeat(64) }, observedAt: iso(-60_000) },
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.value).toBe(null);
    expect(obs.owner_domain).toBe(OWNER_DOMAIN_RUNTIME_REVISION);
  });

  it("F296-P2-2: symmetric — `now` without maxAgeSeconds is equally an incomplete window (both-or-neither)", () => {
    const probe = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 5 }, observedAt: "2020-01-01T00:00:00.000Z" },
      now: NOW,
    });
    expect(probe.state).toBe("unknown");
    const jobs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "ok", value: [{ job_id: "j1", state: "Completed" }], observedAt: iso(-30_000) },
      now: NOW,
    });
    expect(jobs.state).toBe("unknown");
  });

  it("F296-P2-2: the caller-requested expiry is never silently discarded — the verdict names the incomplete window and the observation stays in provenance", () => {
    const obs = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 12 }, observedAt: "2020-01-01T00:00:00.000Z" },
      maxAgeSeconds: 60,
    });
    expect(obs.state).toBe("unknown");
    expect(obs.detail).toMatch(/FRESHNESS_WINDOW_INCOMPLETE|incomplete/i);
    expect(obs.detail).toMatch(/not silently discarded/i);
    expect(obs.provenance.observed_at).toBe("2020-01-01T00:00:00.000Z");
  });

  it("F296-P2-2 positive control: NO window at all (both absent) keeps the authorized no-window KNOWN semantics", () => {
    const probe = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 7 }, observedAt: iso(-1_000) },
    });
    expect(probe.state).toBe("known");
    const jobs = projectJobSummary({
      tenant: "default",
      outcome: { kind: "ok", value: [{ job_id: "j1", state: "Completed" }], observedAt: iso(-1_000) },
    });
    expect(jobs.state).toBe("known");
  });

  it("F296-P2-2 positive control: both inputs present keeps the exact window semantics (fresh inside, STALE past the window)", () => {
    const fresh = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 7 }, observedAt: iso(-1_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(fresh.state).toBe("known");
    const stale = projectNetworkProbe({
      outcome: { kind: "ok", value: { listener_observed: true, latency_ms: 7 }, observedAt: iso(-3 * 3600_000) },
      now: NOW,
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(stale.state).toBe("stale");
  });

  it("F296-P2-2: failed reads keep their preserved negatives under an incomplete window (UNAVAILABLE/DENIED are not upgraded or downgraded)", () => {
    const down = projectJobSummary({
      tenant: "default",
      outcome: { kind: "http_error", status: 503 },
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(down.state).toBe("unavailable");
    const denied = projectNetworkProbe({
      outcome: { kind: "http_error", status: 401 },
      maxAgeSeconds: FRESH_WINDOW_SECONDS,
    });
    expect(denied.state).toBe("denied");
  });
});
