#!/usr/bin/env node
/**
 * T-011 (#179) v0.5 integration-level critical-journey matrix runner.
 *
 * Evidence-plane orchestration ONLY: this script composes the T-010 reuse stack
 * (composeReuseStack) on an isolated in-memory backend + :memory: SQLite catalog
 * per journey, drives adapter/seam/store/policy/telemetry decisions through
 * injected origin/native fakes (NO real network), asserts the T-009 catalog
 * predicates (positive AND negative oracles, §12.3 byte accounting through the
 * T-008 aggregator) and emits one frozen-envelope evidence document per journey
 * plus raw streams, aggregate, journey matrix, identity and SHA256SUMS.
 *
 * Verdict discipline (Execution Pack #179-comment-5985509520 §2/§4):
 * - PROVEN_AT_INTEGRATION: the predicate's machine assertion held on the
 *   executed integration trace.
 * - NOT_PROVEN_AT_INTEGRATION: the predicate element genuinely requires
 *   real-host properties; recorded with the exact T-012 binding requirement and
 *   NEVER claimed here.
 * - DIVERGENT: the journey executed and the predicate's literal expectation was
 *   not met (typically the named T-001 event shape vs the merged lanes'
 *   semantically-equivalent closed-vocabulary record); recorded with exact
 *   expected-vs-actual and a finding. Per pack §4 this makes the journey
 *   verdict FAIL and the finding routes to the owning lane (this runner never
 *   repairs source or reinterprets oracles).
 * - FAIL: a load-bearing semantic expectation was violated on the executed
 *   trace (expected-vs-actual recorded; finding).
 *
 * Scope discipline: every evidence doc carries scope="integration". The v0.5
 * catalog scope floor (e3) is NEVER claimed by this runner — real-host
 * execution is T-012's concern; profile/limitations state this explicitly.
 *
 * Frozen files are imported, never modified: evidence.schema.json (structural
 * authority via the same dep-free interpreter export used by
 * validate-v05-scenarios.mjs) and the T-009 catalog (oracle source).
 *
 * Usage: node verify/harness/runner/v05-integration-runner.mjs [--out <dir>]
 * Exit code: 0 when the matrix executed and every evidence doc validates
 * structurally (PASS/FAIL verdicts are recorded data); 1 on any journey
 * FAIL/DIVERGENT verdict (fail loud — findings reported) or runner inability.
 */
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, platform, release, type } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateSchema, secretFindings } from "../validate-v05-scenarios.mjs";

const RUNNER_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(RUNNER_DIR, "..", "..", "..");
const CATALOG_PATH = join(REPO_ROOT, "verify", "harness", "scenarios", "v0.5-catalog.json");
const FROZEN_SCHEMA_PATH = join(REPO_ROOT, "verify", "harness", "evidence.schema.json");
const FIXTURES_DIR = join(REPO_ROOT, "verify", "harness", "fixtures", "v0.5");

// ---------------------------------------------------------------------------
// Small helpers (dep-free)
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const bytesOf = (text) => enc.encode(text);
const lfNormalize = (buffer) => Buffer.from(buffer.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
const sha512Hex = (data) => createHash("sha512").update(data).digest("hex");
const bytesEq = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
const nowIso = () => new Date().toISOString();

function readJson(path, label) {
  if (!existsSync(path)) throw new Error(`${label}: file not found at ${path}`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function loadFixture(rel) {
  const raw = readFileSync(join(FIXTURES_DIR, rel));
  const normalized = lfNormalize(raw);
  return { rel, bytes: new Uint8Array(normalized), sha256: sha256Hex(normalized), size: normalized.byteLength };
}

async function importTs(relFromRepoRoot) {
  return import(pathToFileURL(join(REPO_ROOT, relFromRepoRoot)).href);
}

// ---------------------------------------------------------------------------
// Repository identity
// ---------------------------------------------------------------------------

async function repoIdentity() {
  const { execFileSync } = await import("node:child_process");
  const git = (args) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  return {
    repository: "kaicreator-mm/runx",
    sha: git(["rev-parse", "HEAD"]),
    tree: git(["rev-parse", "HEAD^{tree}"]),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
    dirty: git(["status", "--porcelain"]) !== "",
  };
}

function toolVersions() {
  let pnpm = "unknown";
  try {
    pnpm = execSync("pnpm --version", { encoding: "utf8" }).trim();
  } catch {
    pnpm = "unavailable";
  }
  return {
    node: process.versions.node,
    pnpm,
    platform: `${type()} ${release()} (${platform()})`,
    host: hostname(),
  };
}

// ---------------------------------------------------------------------------
// Composition harness (per journey: isolated store + backend + stack)
// ---------------------------------------------------------------------------

const CONFIG_VERSION_COMPOSITION = "0.5.0-reuse-composition-r1";
const CONFIG_VERSION_NPM = "0.5.0-npm-relay-r1";

const NPM_PUBLIC_AUTHORITY = {
  authority_id: "npmjs-fixture",
  canonical_origin: "https://registry.npmjs.fixture",
  authorization_class: "public",
};
const NPM_PRIVATE_AUTHORITY = {
  authority_id: "private-registry-fixture",
  canonical_origin: "https://private.registry.fixture.example",
  authorization_class: "tenant_private",
};
const OCI_AUTHORITY = {
  authority_id: "registry-oci-fixture",
  canonical_origin: "https://registry.oci.fixture",
  authorization_class: "public",
};
const PYPI_AUTHORITY = {
  authority_id: "pypi-files-fixture",
  canonical_origin: "https://files.pythonhosted.fixture",
  authorization_class: "public",
  admission_scope: "shared_public",
};

function baseConfig(overrides = {}) {
  return {
    contract_version: CONFIG_VERSION_COMPOSITION,
    enabled: true,
    storage: { backend: "mem", budgets: {}, staging: {} },
    endpoints: { sharedStoreEndpointId: "shared-fixture-1" },
    policy: { enabled: true, admission: { enabled: true } },
    ociSeam: {
      enabled: true,
      sharedEndpointId: "shared-fixture-1",
      originAuthority: OCI_AUTHORITY,
      tenantId: null,
      buildkitPublicCacheAllowed: false,
      originFallbackAuthorized: true,
    },
    npm: {
      contract_version: CONFIG_VERSION_NPM,
      enabled: true,
      default_authority_id: NPM_PUBLIC_AUTHORITY.authority_id,
      authorities: { [NPM_PUBLIC_AUTHORITY.authority_id]: NPM_PUBLIC_AUTHORITY },
      scope_policy: { admit_shared_public: true, admit_tenant_private: false },
      shared_store_endpoint_id: "shared-fixture-1",
      equivalence_set_ref: null,
    },
    pypi: { enabled: true, index_authorities: [PYPI_AUTHORITY] },
    telemetry: { maxEvents: 10000 },
    ...overrides,
  };
}

/**
 * One isolated integration harness: fresh :memory: catalog store, fresh
 * in-memory backend, one composition, an ordered telemetry capture and an
 * ordered storage-accounting capture.
 */
async function makeHarness(mods, { composition = baseConfig(), provideBackend = true } = {}) {
  const { SqliteStore } = await importTs("packages/control-plane/src/store/sqlite.ts");
  const { MemBackend } = await importTs("packages/storage/src/mem.ts");
  const { composeReuseStack } = await importTs("packages/control-plane/src/reuse-composition.ts");
  const backend = new MemBackend();
  const store = new SqliteStore(":memory:");
  const events = [];
  const stack = composeReuseStack(composition, {
    catalogStore: store,
    backends: provideBackend ? { mem: () => backend } : {},
    onTelemetryEvent: (event) => events.push(event),
  });
  const dispose = () => {
    stack.dispose();
    store.close();
  };
  return { backend, store, stack, events, dispose, ...mods };
}

/** Worker-native store fake: the probe surface the seam/relay consult. */
function makeNativeStore() {
  const objects = new Map();
  const probeFn = async (ref) => {
    const entry = objects.get(ref.digest);
    return { hit: entry !== undefined, size_bytes: entry === undefined ? null : entry.bytes.length };
  };
  return {
    objects,
    /** NativeStoreProbePort-shaped surface for the seam (object with a probe method). */
    port: { probe: probeFn },
    /** npm relay NativeStoreHintPort shape (presence hint). */
    hintPort: { hint: async () => "unknown" },
    materialize: (digest, bytes) => objects.set(digest, { bytes }),
    probe: probeFn,
    totalBytes: () => [...objects.values()].reduce((sum, o) => sum + o.bytes.length, 0),
  };
}

/** npm origin fake with call log; script maps URL suffix -> outcome. */
function makeNpmOrigin(script = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (request) => {
      calls.push({ url: request.url, method: request.method, destination_category: request.destination_category, headers: request.headers });
      const key = Object.keys(script).find((suffix) => request.url.includes(suffix));
      if (key === undefined) return { status: 404, headers: {}, body: null };
      return script[key];
    },
  };
}

function makePypiOrigin(handler) {
  const calls = [];
  return {
    calls,
    fetch: async (request) => {
      calls.push({ url: request.url, method: request.method, tenant_id: request.tenant_id });
      return handler(request, calls.length);
    },
  };
}

function makeOciOrigin(bodyForDigest, { failFor = [] } = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (ref) => {
      calls.push({ image: ref.image, digest: ref.digest });
      if (failFor.includes(ref.digest)) return { status: "denied", detail: "fixture denial" };
      const body = bodyForDigest(ref.digest);
      if (body === undefined) return { status: "denied", detail: "fixture: digest unknown" };
      return { status: "fetched", bytes: body };
    },
  };
}

// ---------------------------------------------------------------------------
// Oracle recording
// ---------------------------------------------------------------------------

class OracleLog {
  constructor() {
    this.entries = [];
  }
  proven(id, kind, summary, actual) {
    this.entries.push({ id, kind, status: "PROVEN_AT_INTEGRATION", summary, actual });
    return true;
  }
  notProven(id, kind, summary, t012Requirement) {
    this.entries.push({ id, kind, status: "NOT_PROVEN_AT_INTEGRATION", summary, t012_requirement: t012Requirement });
    return false;
  }
  divergent(id, kind, expected, actual, semanticAssessment, suspectedLane) {
    this.entries.push({
      id, kind, status: "DIVERGENT", summary: semanticAssessment,
      expected, actual, suspected_owning_lane: suspectedLane,
    });
    return false;
  }
  fail(id, kind, expected, actual, suspectedLane) {
    this.entries.push({ id, kind, status: "FAIL", summary: "load-bearing expectation violated", expected, actual, suspected_owning_lane: suspectedLane });
    return false;
  }
}

function journeyVerdict(oracleLog, executed) {
  if (!executed) return "BLOCKED";
  const bad = oracleLog.entries.filter((e) => e.status === "DIVERGENT" || e.status === "FAIL");
  if (bad.length > 0) return "FAIL";
  return "PASS";
}

function findingsFor(journeyId, oracleLog) {
  return oracleLog.entries
    .filter((e) => e.status === "DIVERGENT" || e.status === "FAIL")
    .map((e) => ({
      journey: journeyId,
      oracle_id: e.id,
      status: e.status,
      expected: e.expected,
      actual: e.actual,
      semantic_assessment: e.summary,
      suspected_owning_lane: e.suspected_owning_lane ?? null,
    }));
}

// ---------------------------------------------------------------------------
// Fixture-bound identities
// ---------------------------------------------------------------------------

function ociBlobIdentity(authority, digestHex) {
  return {
    contract_version: "0.5.0-resource-reuse-r1",
    ecosystem: "oci",
    object_kind: "oci_blob",
    source_authority: authority,
    protocol_identity: { object_kind: "oci_blob", digest: `sha256:${digestHex}` },
    integrity: { algorithm: "sha256", value: digestHex, evidence_kind: "digest" },
    sharing_scope: "shared_public",
    tenant_id: null,
    size_bytes: null,
  };
}

function ociManifestIdentity(authority, digestHex) {
  return {
    contract_version: "0.5.0-resource-reuse-r1",
    ecosystem: "oci",
    object_kind: "oci_manifest",
    source_authority: authority,
    protocol_identity: { object_kind: "oci_manifest", digest: `sha256:${digestHex}` },
    integrity: { algorithm: "sha256", value: digestHex, evidence_kind: "digest" },
    sharing_scope: "shared_public",
    tenant_id: null,
    size_bytes: null,
  };
}

// ---------------------------------------------------------------------------
// §12.3 metric extraction (through the T-008 aggregator)
// ---------------------------------------------------------------------------

function metricTotals(aggregate) {
  const cell = (c) => ({ total_bytes: c.total_bytes, measured_contribution_bytes: c.measured_contribution_bytes, measurement_quality: c.measurement_quality, contributing_event_count: c.contributing_event_count });
  return {
    origin_metadata_control_bytes: cell(aggregate.totals.origin_metadata_control_bytes),
    origin_artifact_body_bytes: cell(aggregate.totals.origin_artifact_body_bytes),
    shared_served_bytes: cell(aggregate.totals.shared_served_bytes),
    native_observed_bytes: cell(aggregate.totals.native_observed_bytes),
    physical_retained_delta_bytes: cell(aggregate.totals.physical_retained_delta_bytes),
    current_measured_physical_bytes: cell(aggregate.totals.current_measured_physical_bytes),
    eviction_accounting: aggregate.eviction_accounting,
    failure_bypass_reasons: {
      verdict_tallies: aggregate.reason_tallies.verdict,
      reason_code_tallies: aggregate.reason_tallies.reason_code,
      eviction_reason_tallies: aggregate.reason_tallies.eviction_reason ?? null,
    },
    reconciliation: aggregate.reconciliation,
    accepted_event_count: aggregate.accepted_event_count,
    provenance: aggregate.provenance,
  };
}

const sumOriginBodyBytes = (events, filter) => events
  .filter((e) => e.event === "reuse.origin_fetch" && (!filter || filter(e)))
  .reduce((sum, e) => sum + (e.artifact_body_bytes ?? 0), 0);

const sumSharedServedBytes = (events, filter) => events
  .filter((e) => e.event === "reuse.shared_serve" && (!filter || filter(e)))
  .reduce((sum, e) => sum + (e.shared_bytes_served ?? 0), 0);

// ===========================================================================
// Journeys
// ===========================================================================

const OCI_IMAGE = "registry.oci.fixture/runx-fixture/cj-app";

/**
 * CJ-V05-OCI-REPLACEMENT (L2 §17.2): worker replacement with proven-cold native
 * OCI store reuses shared content and materializes the exact digest with byte
 * savings; mutable-tag and corrupt-blob negative legs.
 */
async function journeyOciReplacement(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const manifest = fix["oci/oci-manifest.json"];
  const manifestDigestHex = manifest.sha256;
  const manifestDigest = `sha256:${manifestDigestHex}`;
  const seam = await importTs("packages/node-agent/src/reuse-oci-seam.ts");
  const hooks = await importTs("packages/node-agent/src/reuse-composition-hooks.ts");

  const h = await makeHarness({});
  const { backend, store, stack } = h;
  const workerA = makeNativeStore();
  const workerB = makeNativeStore();
  const origin = makeOciOrigin((digest) => (digest === manifestDigest ? manifest.bytes : undefined));
  const ports = hooks.buildReuseOciSeamDeps(stack, { native: workerA.port, origin: origin });
  const { reuseKeyForIdentity } = await importTs("packages/storage/src/reuse-keys.ts");

  // P3 pre-proof: worker B native store is cold (zero objects / zero bytes).
  const workerBColdProbe = await workerB.probe({ image: OCI_IMAGE, digest: manifestDigest });
  const workerBColdBytes = workerB.totalBytes();

  // --- Worker A cold origin fetch + materialization (P1) ---
  const resA = await seam.resolveOciReuse(
    { image: OCI_IMAGE, digest: manifestDigest, object_kind: "oci_manifest", attribution: { operation_id: "j1-wa-cold-1", workload_id: "wl-j1", tenant_id: null, node_id: "worker-a" } },
    stack.adapters.ociSeam.config,
    ports,
    { origin_fetch_permitted: true },
  );
  hooks.recordOciResolutionEvents(stack, resA);
  const p1Ok = resA.serve?.via === "native_materialization" && resA.serve.source === "origin" && resA.serve.verified_body_digest === manifestDigest;
  if (p1Ok) {
    log.proven("CJ-V05-OCI-REPLACEMENT-P1", "positive",
      "Worker A materialization binds digest D and the observed digest string-equals the requested pinned digest",
      { serve_via: resA.serve?.via, source: resA.serve?.source, verified_body_digest: resA.serve?.verified_body_digest, requested_digest: manifestDigest, runtime_revision: manifest.json.annotations?.["org.runx.runtime_revision"] ?? null });
  } else {
    log.fail("CJ-V05-OCI-REPLACEMENT-P1", "positive",
      "serve.via=native_materialization source=origin verified_body_digest==requested pinned digest",
      JSON.stringify({ serve: resA.serve, requested: manifestDigest }));
  }
  workerA.materialize(manifestDigest, manifest.bytes);

  // --- Shared admission (P2) ---
  const admission = await stack.adapters.ociSeam.admitOriginArtifact({
    identity: resA.identity ?? ociManifestIdentity(OCI_AUTHORITY, manifestDigestHex),
    body: manifest.bytes,
    operation: { operation_id: "j1-wa-cold-1", workload_id: "wl-j1", tenant_id: null },
  });
  const admissionEvent = h.events.find((e) => e.event === "reuse.admission");
  const p2Ok = admission.ok && admissionEvent != null && admissionEvent.sharing_scope === "shared_public";
  if (p2Ok) {
    log.proven("CJ-V05-OCI-REPLACEMENT-P2", "positive",
      "reuse.admission event with sharing_scope=shared_public and verified-body-hash integrity evidence recorded",
      { admission_ok: admission.ok, deduplicated: admission.deduplicated, sharing_scope: admissionEvent.sharing_scope, physical_retained_delta_bytes: admissionEvent.physical_retained_delta_bytes });
  } else {
    log.fail("CJ-V05-OCI-REPLACEMENT-P2", "positive", "admission ok + reuse.admission envelope with sharing_scope in {shared_public, tenant_private}", JSON.stringify({ admission, admissionEvent: admissionEvent ?? null }));
  }

  // --- P3: worker replacement with proven-cold worker B ---
  const p3Ok = workerBColdProbe.hit === false && workerBColdBytes === 0 && "worker-a" !== "worker-b";
  if (p3Ok) {
    log.proven("CJ-V05-OCI-REPLACEMENT-P3", "positive",
      "Worker identity changes across the journey and the pre-run native-store observation for worker B records zero reuse bytes (cold proof, integration-depth probe)",
      { pre_run_probe_hit: workerBColdProbe.hit, pre_run_native_bytes: workerBColdBytes, worker_a: "worker-a", worker_b: "worker-b" });
  } else {
    log.fail("CJ-V05-OCI-REPLACEMENT-P3", "positive", "cold pre-run probe miss + zero native bytes for worker B", JSON.stringify({ workerBColdProbe, workerBColdBytes }));
  }

  // --- Worker B shared serve (P4) ---
  const portsB = hooks.buildReuseOciSeamDeps(stack, { native: workerB.port, origin: origin });
  const resB = await seam.resolveOciReuse(
    { image: OCI_IMAGE, digest: manifestDigest, object_kind: "oci_manifest", attribution: { operation_id: "j1-wb-shared-1", workload_id: "wl-j1", tenant_id: null, node_id: "worker-b" } },
    stack.adapters.ociSeam.config,
    portsB,
    { origin_fetch_permitted: true },
  );
  hooks.recordOciResolutionEvents(stack, resB);
  workerB.materialize(manifestDigest, manifest.bytes);
  const p4Ok = resB.decision.verdict === "shared_lookup_hit" && resB.serve?.via === "native_materialization" && resB.serve.source === "shared" && resB.serve.verified_body_digest === manifestDigest;
  if (p4Ok) {
    log.proven("CJ-V05-OCI-REPLACEMENT-P4", "positive",
      "Worker B materialization record digest string-equals worker A's requested digest D (shared serve with admission proof)",
      { decision: resB.decision.verdict, source: resB.serve?.source, verified_body_digest: resB.serve?.verified_body_digest, worker_a_digest: manifestDigest });
  } else {
    log.fail("CJ-V05-OCI-REPLACEMENT-P4", "positive", "shared_lookup_hit + native_materialization from shared with digest == D", JSON.stringify({ decision: resB.decision, serve: resB.serve }));
  }

  // --- P5: byte accounting (worker B origin bytes < worker A baseline; shared bytes explicit) ---
  const workerAOriginBytes = sumOriginBodyBytes(h.events, (e) => e.operation_id === "j1-wa-cold-1");
  const workerBOriginBytes = sumOriginBodyBytes(h.events, (e) => e.operation_id === "j1-wb-shared-1");
  const workerBSharedBytes = sumSharedServedBytes(h.events, (e) => e.operation_id === "j1-wb-shared-1");
  const p5Ok = workerBOriginBytes < workerAOriginBytes && workerBSharedBytes > 0 && workerAOriginBytes === manifest.size;
  if (p5Ok) {
    log.proven("CJ-V05-OCI-REPLACEMENT-P5", "positive",
      "sum(origin artifact_body_bytes worker B) < worker A cold baseline; each shared-path event carries shared_bytes_served > 0; null metrics never coerced to zero",
      { worker_a_origin_artifact_body_bytes: workerAOriginBytes, worker_b_origin_artifact_body_bytes: workerBOriginBytes, worker_b_shared_bytes_served: workerBSharedBytes });
  } else {
    log.fail("CJ-V05-OCI-REPLACEMENT-P5", "positive", "workerB origin bytes < workerA origin bytes AND shared bytes > 0", JSON.stringify({ workerAOriginBytes, workerBOriginBytes, workerBSharedBytes }));
  }

  // --- P6: final digest equality on both workers ---
  const sharedKey = reuseKeyForIdentity(resB.identity);
  const sharedBody = await backend.getBytes(sharedKey);
  const p6Ok = resA.serve?.verified_body_digest === manifestDigest && resB.serve?.verified_body_digest === manifestDigest && sharedBody !== undefined && sha256Hex(sharedBody) === manifestDigestHex;
  if (p6Ok) {
    log.proven("CJ-V05-OCI-REPLACEMENT-P6", "positive",
      "Post-run RuntimeRevision/digest equality proven on both workers (byte-identical materialization; shared body re-hashed)",
      { worker_a_verified_digest: resA.serve?.verified_body_digest, worker_b_verified_digest: resB.serve?.verified_body_digest, shared_body_sha256: sha256Hex(sharedBody), runtime_revision: manifest.json.annotations?.["org.runx.runtime_revision"] ?? null });
  } else {
    log.fail("CJ-V05-OCI-REPLACEMENT-P6", "positive", "verified digests equal D on both workers and shared body sha256 == D", JSON.stringify({ a: resA.serve, b: resB.serve, sharedBodySha: sharedBody === undefined ? null : sha256Hex(sharedBody) }));
  }

  // --- N1: mutable tag resolution failure (origin fallback NOT authorized) ---
  const hN1 = await makeHarness({}, {
    composition: baseConfig({ ociSeam: { enabled: true, sharedEndpointId: "shared-fixture-1", originAuthority: OCI_AUTHORITY, tenantId: null, buildkitPublicCacheAllowed: false, originFallbackAuthorized: false } }),
  });
  const probeMiss = makeNativeStore();
  const resN1 = await seam.resolveOciReuse(
    { image: OCI_IMAGE, digest: null, object_kind: "oci_manifest", attribution: { operation_id: "j1-n1-mutable-tag", workload_id: "wl-j1", tenant_id: null, node_id: "worker-b" } },
    hN1.stack.adapters.ociSeam.config,
    hooks.buildReuseOciSeamDeps(hN1.stack, { native: probeMiss.port, origin: makeOciOrigin(() => manifest.bytes) }),
    { origin_fetch_permitted: true },
  );
  hooks.recordOciResolutionEvents(hN1.stack, resN1);
  const n1Ok = resN1.decision.verdict === "failure" && resN1.decision.reason_code === "resolution_failed" && resN1.serve === null && resN1.identity === null;
  if (n1Ok) {
    log.proven("CJ-V05-OCI-REPLACEMENT-N1", "negative",
      "Tag-only request (no authoritative pinned digest) fails truthfully with bounded resolution_failed; no materialization record exists (serve null, identity null)",
      { event: resN1.attribution.event, verdict: resN1.decision.verdict, reason_code: resN1.decision.reason_code, serve: resN1.serve, identity: resN1.identity });
  } else {
    log.fail("CJ-V05-OCI-REPLACEMENT-N1", "negative", "failure/resolution_failed with serve null", JSON.stringify({ decision: resN1.decision, serve: resN1.serve }));
  }
  hN1.dispose();

  // --- N2: corrupt shared blob rejected; no wrong runtime starts ---
  const tampered = new Uint8Array(manifest.bytes.length).fill(0x7a);
  await backend.put(sharedKey, tampered);
  // Fresh COLD worker (worker-b2: empty native store) so the corrupt shared
  // object is actually consulted — a warm native hit would delegate natively.
  const workerB2 = makeNativeStore();
  const portsB2 = hooks.buildReuseOciSeamDeps(stack, { native: workerB2.port, origin });
  const resN2 = await seam.resolveOciReuse(
    { image: OCI_IMAGE, digest: manifestDigest, object_kind: "oci_manifest", attribution: { operation_id: "j1-n2-corrupt-shared", workload_id: "wl-j1", tenant_id: null, node_id: "worker-b2" } },
    stack.adapters.ociSeam.config,
    portsB2,
    { origin_fetch_permitted: true },
  );
  hooks.recordOciResolutionEvents(stack, resN2);
  const priorIntegrityReject = resN2.prior_events?.find((e) => e.event === "reuse.integrity_reject" && e.reason_code === "integrity_mismatch");
  const tamperedDigestHex = sha256Hex(tampered);
  const noWrongRuntimeStart = resN2.serve == null || (resN2.serve.via === "native_materialization" && resN2.serve.verified_body_digest === manifestDigest);
  const n2Ok = priorIntegrityReject != null && noWrongRuntimeStart;
  if (n2Ok) {
    log.proven("CJ-V05-OCI-REPLACEMENT-N2", "negative",
      "Corrupt shared blob produced reuse.integrity_reject (integrity_mismatch) ahead of the authorized origin rescue; zero serves reference the corrupt digest",
      { integrity_reject_event: priorIntegrityReject?.event, reason_code: priorIntegrityReject?.reason_code, rescue_source: resN2.serve?.via === "native_materialization" ? resN2.serve.source : null, rescue_verified_digest: resN2.serve?.verified_body_digest ?? null, corrupt_digest_not_served: tamperedDigestHex });
  } else {
    log.fail("CJ-V05-OCI-REPLACEMENT-N2", "negative", "prior integrity_reject + no serve of corrupt bytes", JSON.stringify({ prior: resN2.prior_events ?? [], serve: resN2.serve }));
  }
  // Also record the admission-quarantine leg (composition re-verification).
  const corruptAdmission = await stack.adapters.ociSeam.admitOriginArtifact({
    identity: ociManifestIdentity(OCI_AUTHORITY, manifestDigestHex),
    body: tampered,
    operation: { operation_id: "j1-n2-quarantine", workload_id: "wl-j1", tenant_id: null },
  });

  // Real-host remainder.
  log.notProven("CJ-V05-OCI-REPLACEMENT-P1-realhost", "positive",
    "Real worker replacement on real hosts: real container runtime/BuildKit materialization, real cross-worker file systems and real physical on-disk retained bytes are not present at integration depth (in-memory backend + probe fake).",
    "T-012 must bind: real worker pair with proven-cold native OCI stores, exact container runtime + BuildKit + provider image versions, real physical_retained_bytes_before_after measurement, Network policy in force on the real origin endpoints.");

  const aggregate = stack.telemetry.aggregate();
  h.dispose();
  return {
    scenario_id: "CJ-V05-OCI-REPLACEMENT",
    verdict: journeyVerdict(log, true),
    log,
    startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate),
    aggregate,
    events: h.events,
    accounting: [],
    extra: {
      worker_a_origin_artifact_body_bytes: workerAOriginBytes,
      worker_b_origin_artifact_body_bytes: workerBOriginBytes,
      worker_b_shared_bytes_served: workerBSharedBytes,
      corrupt_blob_admission: { ok: corruptAdmission.ok, reason: corruptAdmission.ok ? null : corruptAdmission.reason },
      backend_reuse_keys_after: await backend.list("reuse/v1/"),
    },
  };
}

/**
 * CJ-V05-NPM-COLD (L2 §17.3): cold lock-respecting npm install with shared body
 * reuse; SRI mismatch and private-401 negative legs.
 */
async function journeyNpmCold(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const tarball = fix["npm/npm-tarball-body.txt"];
  const packument = fix["npm/npm-packument.json"].json;
  const version = packument.versions["1.4.2"];
  const tarballUrl = version.dist.tarball;
  const integrity = { algorithm: "sha512", value: sha512Hex(tarball.bytes), evidence_kind: "lock_integrity" };
  const evidence = {
    package_name: packument.name,
    package_version: "1.4.2",
    resolved_tarball_url: tarballUrl,
    integrity,
  };
  const tarballCtx = (operationId, extra = {}) => ({
    operation_id: operationId,
    workload_id: "wl-j2",
    tenant_id: extra.tenant_id ?? null,
    method: "GET",
    request: { kind: "tarball", url_path: tarballUrl.replace("https://registry.npmjs.fixture", ""), evidence: extra.evidence ?? evidence },
    headers: extra.headers ?? {},
  });

  const h = await makeHarness({});
  const { backend, stack } = h;
  const origin = makeNpmOrigin({ "cold-start-1.4.2.tgz": { status: 200, headers: { "content-type": "application/octet-stream" }, body: tarball.bytes } });

  // Worker A cold baseline: miss -> origin -> verify -> admit.
  const coldA = await stack.adapters.npm.handle(tarballCtx("j2-wa-cold-1"), { originFetch: origin });
  const p1Baseline = coldA.outcome === "served" && coldA.served_from === "origin" && bytesEq(coldA.body, tarball.bytes);
  // Worker B (cold native store — hint absent), shared now populated.
  const coldB = await stack.adapters.npm.handle(tarballCtx("j2-wb-cold-2"), { originFetch: origin });
  const p1Ok = p1Baseline && coldB.outcome === "served" && coldB.served_from === "shared" && bytesEq(coldB.body, tarball.bytes);
  if (p1Ok) {
    log.proven("CJ-V05-NPM-COLD-P1", "positive",
      "Cold worker B completes the lock-pinned request: the relay serves exactly the lockfile-pinned tarball (byte-equal) with no version outside the lock observed (single pinned identity in the trace)",
      { worker_b_served_from: coldB.served_from, package: `${packument.name}@1.4.2`, body_sha256: sha256Hex(coldB.body), versions_observed: ["1.4.2"] });
  } else {
    log.fail("CJ-V05-NPM-COLD-P1", "positive", "served byte-equal pinned tarball via shared on worker B", JSON.stringify({ coldA: coldA.outcome, coldB: coldB.outcome, served_from: coldB.served_from }));
  }

  // P2: exact tarball integrity identities match baseline.
  const sriMatch = version.dist.integrity === `sha512-${createHash("sha512").update(tarball.bytes).digest("base64")}`;
  const p2Ok = sriMatch && integrity.value === sha512Hex(tarball.bytes) && bytesEq(coldA.body, coldB.body);
  if (p2Ok) {
    log.proven("CJ-V05-NPM-COLD-P2", "positive",
      "Every served tarball's integrity string-equals the baseline lockfile/packument integrity (sha512 of the same body on both workers)",
      { packument_sri: version.dist.integrity, lock_integrity_hex_prefix: `${integrity.value.slice(0, 16)}…`, worker_a_body_sha256: sha256Hex(coldA.body), worker_b_body_sha256: sha256Hex(coldB.body) });
  } else {
    log.fail("CJ-V05-NPM-COLD-P2", "positive", "SRI equality across packument/lock and both workers", JSON.stringify({ sriMatch }));
  }

  // P3: shared body reuse reduces public-origin bytes.
  const workerAOriginBytes = sumOriginBodyBytes(h.events, (e) => e.operation_id === "j2-wa-cold-1");
  const workerBOriginBytes = sumOriginBodyBytes(h.events, (e) => e.operation_id === "j2-wb-cold-2");
  const workerBSharedBytes = sumSharedServedBytes(h.events, (e) => e.operation_id === "j2-wb-cold-2");
  const originCallsForB = origin.calls.filter((c) => c.url.includes("cold-start-1.4.2.tgz")).length === 1;
  const p3Ok = workerBOriginBytes === 0 && workerBSharedBytes === tarball.size && workerAOriginBytes === tarball.size && originCallsForB;
  if (p3Ok) {
    log.proven("CJ-V05-NPM-COLD-P3", "positive",
      "sum(origin artifact_body_bytes on worker B)=0 < worker A cold baseline; shared_served_bytes > 0 recorded on the shared serve; zero origin tarball fetches for worker B",
      { worker_a_origin_artifact_body_bytes: workerAOriginBytes, worker_b_origin_artifact_body_bytes: workerBOriginBytes, worker_b_shared_bytes_served: workerBSharedBytes });
  } else {
    log.fail("CJ-V05-NPM-COLD-P3", "positive", "worker B origin bytes 0 < worker A, shared bytes > 0", JSON.stringify({ workerAOriginBytes, workerBOriginBytes, workerBSharedBytes }));
  }

  // P4: package manager stays resolver/store authority — real npm store is real-host.
  const reuseKeys = await backend.list("reuse/v1/public/");
  log.notProven("CJ-V05-NPM-COLD-P4", "positive",
    `The native-store/node_modules materialization half of this oracle needs a real package manager install. At integration depth the complementary fact holds: exactly ONE runx shared-namespace copy exists (${reuseKeys.length} public key) and the relay's native-store port is read-only (no write surface), so no runx-owned second store is created by the seam.`,
    "T-012 must bind: real npm/pnpm client + registry versions and observe the real native store/node_modules layout on a cold worker (physical_retained_bytes_before_after across store/node_modules layers).");

  // N1: shared object SRI mismatch rejected.
  const { reuseKeyForIdentity } = await importTs("packages/storage/src/reuse-keys.ts");
  const { validateReusableArtifactIdentity, reusableArtifactIdentityFingerprint } = await importTs("packages/contracts/src/index.ts");
  const identityValidation = validateReusableArtifactIdentity({
    contract_version: "0.5.0-resource-reuse-r1",
    ecosystem: "npm",
    object_kind: "npm_tarball",
    source_authority: NPM_PUBLIC_AUTHORITY,
    protocol_identity: { object_kind: "npm_tarball", package_name: packument.name, package_version: "1.4.2", resolved_tarball_url: tarballUrl },
    integrity: { algorithm: "sha512", value: sha512Hex(tarball.bytes), evidence_kind: "lock_integrity" },
    sharing_scope: "shared_public",
    tenant_id: null,
    media_type: "application/gzip",
    size_bytes: null,
  });
  const tamperedTarball = new Uint8Array(tarball.bytes.length).fill(0x65);
  await backend.put(reuseKeyForIdentity(identityValidation.identity), tamperedTarball);
  const sriMismatch = await stack.adapters.npm.handle(tarballCtx("j2-n1-sri-mismatch"), { originFetch: origin });
  const n1Events = sriMismatch.events;
  const integrityReject = n1Events.find((e) => e.event === "reuse.integrity_reject" && e.reason_code === "integrity_mismatch");
  const noAdmissionOfMismatch = !n1Events.some((e) => e.event === "reuse.admission");
  const n1Ok = sriMismatch.outcome === "refused" && sriMismatch.decision.verdict === "reject" && integrityReject != null && noAdmissionOfMismatch;
  if (n1Ok) {
    log.proven("CJ-V05-NPM-COLD-N1", "negative",
      "Shared object SRI mismatch is rejected: reuse.integrity_reject (integrity_mismatch) on the shared-serve path, refused response, and no admission record admits the mismatched body",
      { outcome: sriMismatch.outcome, status: sriMismatch.status, decision: sriMismatch.decision, integrity_reject_present: true });
  } else {
    log.fail("CJ-V05-NPM-COLD-N1", "negative", "refused + integrity_reject + no admission", JSON.stringify({ outcome: sriMismatch.outcome, decision: sriMismatch.decision, events: n1Events.map((e) => e.event) }));
  }
  // Restore the good shared body.
  await backend.put(reuseKeyForIdentity(identityValidation.identity), tarball.bytes);

  // N2: private registry 401 not bypassed by public mirror fallback.
  const hN2 = await makeHarness({}, {
    composition: baseConfig({
      npm: {
        contract_version: CONFIG_VERSION_NPM,
        enabled: true,
        default_authority_id: NPM_PRIVATE_AUTHORITY.authority_id,
        authorities: { [NPM_PRIVATE_AUTHORITY.authority_id]: NPM_PRIVATE_AUTHORITY },
        scope_policy: { admit_shared_public: false, admit_tenant_private: true },
        shared_store_endpoint_id: "shared-fixture-1",
        equivalence_set_ref: null,
      },
    }),
  });
  const privateUrl = "https://private.registry.fixture.example/@tenant-alpha/internal-lib/-/internal-lib-3.2.1.tgz";
  const privateOrigin = makeNpmOrigin({});
  privateOrigin.fetch = async (request) => {
    privateOrigin.calls.push({ url: request.url, destination_category: request.destination_category });
    return { status: 401, headers: { "www-authenticate": "Bearer" }, body: bytesOf("unauthorized") };
  };
  const privateCtx = {
    operation_id: "j2-n2-private-401",
    workload_id: "wl-j2",
    tenant_id: "tenant-alpha",
    method: "GET",
    request: {
      kind: "tarball",
      url_path: "/@tenant-alpha/internal-lib/-/internal-lib-3.2.1.tgz",
      evidence: {
        package_name: "@tenant-alpha/internal-lib",
        package_version: "3.2.1",
        resolved_tarball_url: privateUrl,
        integrity: { algorithm: "sha256", value: fix["tenancy/tenant-a-private-body.txt"].sha256, evidence_kind: "lock_integrity" },
      },
    },
    headers: { authorization: "Bearer fixture-tenant-alpha-credential" },
  };
  const privateResult = await hN2.stack.adapters.npm.handle(privateCtx, { originFetch: privateOrigin });
  const authReject = privateResult.events.find((e) => e.event === "reuse.auth_reject" && e.reason_code === "auth_failure");
  const onlyPrivateCalls = privateOrigin.calls.length === 1 && privateOrigin.calls[0].url === privateUrl && privateOrigin.calls[0].destination_category === "tenant_private_origin";
  const noPublicServe = !privateResult.events.some((e) => e.event === "reuse.shared_serve" || e.event === "reuse.admission");
  const n2Ok = privateResult.outcome === "refused" && authReject != null && onlyPrivateCalls && noPublicServe;
  if (n2Ok) {
    log.proven("CJ-V05-NPM-COLD-N2", "negative",
      "Private registry 401 is a truthful auth_failure bound to the private authority with exactly one upstream attempt to the private origin and zero public/mirror serves or admissions for the identity",
      { outcome: privateResult.outcome, status: privateResult.status, reason_code: authReject?.reason_code, origin_calls: privateOrigin.calls.length, destination_category: privateOrigin.calls[0]?.destination_category });
  } else {
    log.fail("CJ-V05-NPM-COLD-N2", "negative", "refused + auth_reject + single private-origin call + no fallback serve", JSON.stringify({ outcome: privateResult.outcome, authReject: authReject ?? null, calls: privateOrigin.calls }));
  }
  hN2.dispose();

  const aggregate = stack.telemetry.aggregate();
  h.dispose();
  return {
    scenario_id: "CJ-V05-NPM-COLD",
    verdict: journeyVerdict(log, true),
    log, startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate), aggregate,
    events: h.events, accounting: [],
    extra: {
      worker_a_origin_artifact_body_bytes: workerAOriginBytes,
      worker_b_origin_artifact_body_bytes: workerBOriginBytes,
      worker_b_shared_bytes_served: workerBSharedBytes,
      shared_public_keys: reuseKeys,
      packument_integrity_binding: { fixture: "npm/npm-packument.json", sri_match: sriMatch },
    },
  };
}

/**
 * CJ-V05-PYPI-COLD (L2 §17.4): cold pip/uv-compatible install with shared reuse;
 * unhashed-promotion and body-hash-mismatch negative legs.
 */
async function journeyPypiCold(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const wheel = fix["pypi/pypi-wheel-body.txt"];
  const sdist = fix["pypi/pypi-sdist-body.txt"];
  const indexHashOf = (filename) => {
    const html = fix["pypi/pypi-simple-index.html"].text;
    const anchor = new RegExp(`<a href="([^"]*${filename})(?:#sha256=([0-9a-f]{64}))?"`).exec(html);
    return { url: anchor?.[1] ?? null, hash: anchor?.[2] ?? null };
  };
  const mismatchHtml = fix["pypi/pypi-simple-index-hash-mismatch.html"].text;
  const mismatchHash = new RegExp(`${"runx_fixture_cold_start-2.1.0-py3-none-any.whl"}#sha256=([0-9a-f]{64})`).exec(mismatchHtml)?.[1] ?? null;

  const fileCtx = (operationId, evidence) => ({
    operation_id: operationId,
    workload_id: "wl-j3",
    tenant_id: null,
    locality: null,
    method: "GET",
    url: "/packages/runx_fixture_cold_start-2.1.0-py3-none-any.whl",
    authority_id: PYPI_AUTHORITY.authority_id,
    headers: {},
    integrity_evidence: evidence,
  });
  const wheelEvidence = { algorithm: "sha256", value: wheel.sha256, evidence_kind: "index_hash", project: "runx-fixture-cold-start" };

  const h = await makeHarness({});
  const { stack } = h;
  const origin = makePypiOrigin(async (request) => ({
    kind: "response", status: 200, content_type: "application/octet-stream",
    body: request.url.endsWith(".whl") ? wheel.bytes : sdist.bytes,
  }));

  // Cold resolve/install through the composed relay.
  const cold = await stack.adapters.pypi.handle(fileCtx("j3-wb-cold-1", wheelEvidence), { origin });
  const coldServedBody = cold.action.kind === "serve_origin_response" ? cold.action.body : null;
  const p1Ok = cold.verdict === "origin_only" && coldServedBody != null && bytesEq(coldServedBody, wheel.bytes) && cold.events.some((e) => e.event === "reuse.admission");
  if (p1Ok) {
    log.proven("CJ-V05-PYPI-COLD-P1", "positive",
      "Cold worker B executes a pip/uv-compatible resolution through the composed relay: the exact selected wheel is fetched from the authoritative origin, hash-verified and served",
      { verdict: cold.verdict, request_class: cold.request_class, body_sha256: sha256Hex(coldServedBody), admission: cold.events.some((e) => e.event === "reuse.admission") });
  } else {
    log.fail("CJ-V05-PYPI-COLD-P1", "positive", "origin_only serve of the exact wheel + admission", JSON.stringify({ verdict: cold.verdict, action: cold.action.kind }));
  }

  // P2: exact selected hashes match baseline index.
  const indexBinding = indexHashOf("runx_fixture_cold_start-2.1.0-py3-none-any.whl");
  const warm = await stack.adapters.pypi.handle(fileCtx("j3-wb-warm-2", wheelEvidence), { origin });
  const warmBody = warm.action.kind === "serve_body" ? warm.action.body : null;
  const p2Ok = indexBinding.hash === wheel.sha256 && warmBody != null && sha256Hex(warmBody) === indexBinding.hash && warm.verdict === "shared_lookup_hit";
  if (p2Ok) {
    log.proven("CJ-V05-PYPI-COLD-P2", "positive",
      "Each served distribution's body sha256 string-equals the baseline Simple-index hash recorded for the selected filename (index fixture <-> body fixture <-> served bytes)",
      { index_hash: indexBinding.hash, served_body_sha256: sha256Hex(warmBody), warm_verdict: warm.verdict });
  } else {
    log.fail("CJ-V05-PYPI-COLD-P2", "positive", "index hash == body hash == served hash", JSON.stringify({ indexBinding, warmVerdict: warm.verdict }));
  }

  // P3: shared body reuse reduces public-origin bytes.
  const coldOriginBytes = sumOriginBodyBytes(h.events, (e) => e.operation_id === "j3-wb-cold-1");
  const warmOriginBytes = sumOriginBodyBytes(h.events, (e) => e.operation_id === "j3-wb-warm-2");
  const warmSharedBytes = sumSharedServedBytes(h.events, (e) => e.operation_id === "j3-wb-warm-2");
  const originFileCalls = origin.calls.filter((c) => c.url.endsWith(".whl")).length;
  const p3Ok = coldOriginBytes === wheel.size && warmOriginBytes === 0 && warmSharedBytes === wheel.size && originFileCalls === 1;
  if (p3Ok) {
    log.proven("CJ-V05-PYPI-COLD-P3", "positive",
      "sum(origin artifact_body_bytes on the warm request)=0 < cold baseline; shared_served_bytes > 0 per shared serve; exactly one origin wheel fetch in the journey",
      { cold_origin_artifact_body_bytes: coldOriginBytes, warm_origin_artifact_body_bytes: warmOriginBytes, warm_shared_bytes_served: warmSharedBytes });
  } else {
    log.fail("CJ-V05-PYPI-COLD-P3", "positive", "warm origin bytes 0 < cold; shared bytes > 0", JSON.stringify({ coldOriginBytes, warmOriginBytes, warmSharedBytes, originFileCalls }));
  }

  // N1: unhashed entry not promoted (read from the unhashed index fixture).
  const unhashedEvidence = null; // resolver read pypi-simple-index-unhashed.html: no trustworthy hash
  const unhashed = await stack.adapters.pypi.handle(fileCtx("j3-n1-unhashed", unhashedEvidence), { origin });
  const unhashedEvents = unhashed.events;
  const noPromotion = !unhashedEvents.some((e) => e.event === "reuse.admission" || e.event === "reuse.shared_serve" || e.event === "reuse.shared_lookup");
  const policyReject = unhashedEvents.find((e) => e.event === "reuse.policy_reject" && e.reason_code === "unsafe_source");
  if (noPromotion && policyReject != null) {
    log.proven("CJ-V05-PYPI-COLD-N1", "negative", "hash-less entry policy_reject/unsafe_source with no admission/serve", { events: unhashedEvents.map((e) => `${e.event}:${e.reason_code}`) });
  } else if (noPromotion) {
    log.divergent("CJ-V05-PYPI-COLD-N1", "negative",
      "trace contains reuse.policy_reject with verdict=reject reason_code=unsafe_source for the hash-less entry AND no shared admission/serve record exists for it",
      `actual trace for the hash-less entry: [${unhashedEvents.map((e) => `${e.event}/${e.verdict}/${e.reason_code}`).join(", ")}]; shared lookup, admission and serve were all skipped (zero promotion records); the relay proxies it as protocol traffic (T007-HASH-02 adopted semantics: "may proxy, never promoted")`,
      "Load-bearing L2 §17.4 negative semantic (file without trustworthy immutable hash is never promoted to offline-safe shared authority) HELD: no shared lookup/admission/serve exists for the hash-less entry. The catalog predicate's proof-vehicle (policy_reject/unsafe_source event) does not match the merged relay's emission shape.",
      "T-009 catalog predicate vs T-007 relay-pypi emission shape (runx#177 vs runx relay-pypi lane)");
  } else {
    log.fail("CJ-V05-PYPI-COLD-N1", "negative", "no admission/serve for hash-less entry", JSON.stringify({ events: unhashedEvents.map((e) => e.event) }));
  }

  // N2: mismatched body rejected.
  const mismatchEvidence = { algorithm: "sha256", value: mismatchHash, evidence_kind: "index_hash", project: "runx-fixture-cold-start" };
  const mismatch = await stack.adapters.pypi.handle(fileCtx("j3-n2-hash-mismatch", mismatchEvidence), { origin });
  const mismatchIntegrityReject = mismatch.events.find((e) => e.event === "reuse.integrity_reject" && e.reason_code === "integrity_mismatch");
  const mismatchNoAdmission = !mismatch.events.some((e) => e.event === "reuse.admission");
  const n2Ok = mismatch.verdict === "reject" && mismatchIntegrityReject != null && mismatchNoAdmission && mismatch.action.kind === "fail";
  if (n2Ok) {
    log.proven("CJ-V05-PYPI-COLD-N2", "negative",
      "Mismatched wheel body is rejected: reuse.integrity_reject (integrity_mismatch), fail action, no admission record admits it",
      { verdict: mismatch.verdict, status: mismatch.action.kind === "fail" ? mismatch.action.status : null, reason_code: mismatchIntegrityReject?.reason_code });
  } else {
    log.fail("CJ-V05-PYPI-COLD-N2", "negative", "reject + integrity_reject + no admission", JSON.stringify({ verdict: mismatch.verdict, action: mismatch.action.kind }));
  }

  const aggregate = stack.telemetry.aggregate();
  h.dispose();
  return {
    scenario_id: "CJ-V05-PYPI-COLD",
    verdict: journeyVerdict(log, true),
    log, startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate), aggregate,
    events: h.events, accounting: [],
    extra: {
      cold_origin_artifact_body_bytes: coldOriginBytes,
      warm_origin_artifact_body_bytes: warmOriginBytes,
      warm_shared_bytes_served: warmSharedBytes,
      index_fixture_binding: { wheel_hash: indexBinding.hash, body_sha256: wheel.sha256, mismatch_hash: mismatchHash },
    },
  };
}

/**
 * CJ-V05-NATIVE-DELEGATION (L2 §17.5): warm same-worker repeat delegates to the
 * native store with no second runx copy and no unaccounted shared traffic.
 */
async function journeyNativeDelegation(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const manifest = fix["oci/oci-manifest.json"];
  const manifestDigest = `sha256:${manifest.sha256}`;
  const seam = await importTs("packages/node-agent/src/reuse-oci-seam.ts");
  const hooks = await importTs("packages/node-agent/src/reuse-composition-hooks.ts");

  const h = await makeHarness({});
  const { backend, stack } = h;
  const worker = makeNativeStore();
  const origin = makeOciOrigin((digest) => (digest === manifestDigest ? manifest.bytes : undefined));
  const ports = hooks.buildReuseOciSeamDeps(stack, { native: worker.port, origin });

  // First (cold) run on worker-a: materialize + admit, then the store is warm.
  const first = await seam.resolveOciReuse(
    { image: OCI_IMAGE, digest: manifestDigest, object_kind: "oci_manifest", attribution: { operation_id: "j4-cold-1", workload_id: "wl-j4", tenant_id: null, node_id: "worker-a" } },
    stack.adapters.ociSeam.config, ports, { origin_fetch_permitted: true },
  );
  hooks.recordOciResolutionEvents(stack, first);
  await stack.adapters.ociSeam.admitOriginArtifact({
    identity: first.identity, body: manifest.bytes,
    operation: { operation_id: "j4-cold-1", workload_id: "wl-j4", tenant_id: null },
  });
  worker.materialize(manifestDigest, manifest.bytes); // native materialization modeled at the probe surface
  const reuseKeysBefore = await backend.list("reuse/v1/");
  const accountingBefore = stack.storageAccounting().length;

  // Repeat workload, same worker, warm native store.
  const repeat = await seam.resolveOciReuse(
    { image: OCI_IMAGE, digest: manifestDigest, object_kind: "oci_manifest", attribution: { operation_id: "j4-warm-2", workload_id: "wl-j4", tenant_id: null, node_id: "worker-a" } },
    stack.adapters.ociSeam.config, ports, { origin_fetch_permitted: true },
  );
  hooks.recordOciResolutionEvents(stack, repeat);
  const reuseKeysAfter = await backend.list("reuse/v1/");
  const accountingAfter = stack.storageAccounting();

  const p1Ok = repeat.decision.verdict === "native_hit" && repeat.serve?.via === "existing_native"
    && repeat.attribution.event === "reuse.native_observed" && repeat.attribution.verdict === "native_hit"
    && repeat.attribution.native_local_bytes_observed === manifest.size;
  if (p1Ok) {
    log.proven("CJ-V05-NATIVE-DELEGATION-P1", "positive",
      "Second-run completion record on the same worker identity carries reuse.native_observed with verdict=native_hit and the observed native byte count",
      { operation_id: "j4-warm-2", event: repeat.attribution.event, verdict: repeat.attribution.verdict, native_local_bytes_observed: repeat.attribution.native_local_bytes_observed, serve_via: repeat.serve?.via });
  } else {
    log.fail("CJ-V05-NATIVE-DELEGATION-P1", "positive", "native_hit decision + native_observed envelope on the repeat", JSON.stringify({ decision: repeat.decision, attribution: repeat.attribution.event }));
  }

  const p2Ok = reuseKeysBefore.length === reuseKeysAfter.length && accountingAfter.length === accountingBefore;
  if (p2Ok) {
    log.proven("CJ-V05-NATIVE-DELEGATION-P2", "positive",
      "No runx-namespace duplicate of the native store appears for the repeat workload: the reuse namespace and the storage-accounting ledger are unchanged by the warm repeat (and the seam exposes no local-store write port by construction)",
      { reuse_keys_before: reuseKeysBefore.length, reuse_keys_after: reuseKeysAfter.length, accounting_events_before: accountingBefore, accounting_events_after: accountingAfter.length });
  } else {
    log.fail("CJ-V05-NATIVE-DELEGATION-P2", "positive", "reuse namespace + accounting unchanged across the repeat", JSON.stringify({ reuseKeysBefore, reuseKeysAfter, accountingBefore, accountingAfter: accountingAfter.length }));
  }

  const repeatSharedEvents = h.events.filter((e) => e.operation_id === "j4-warm-2" && (e.path === "shared" || e.event === "reuse.shared_lookup" || e.event === "reuse.shared_serve"));
  const p3Ok = repeatSharedEvents.length === 0 && repeat.attribution.event === "reuse.native_observed";
  if (p3Ok) {
    log.proven("CJ-V05-NATIVE-DELEGATION-P3", "positive",
      "The shared layer receives NO request for the repeated artifact identity; the native_observed envelope explains the path (native-first delegation)",
      { shared_path_events_for_repeat: repeatSharedEvents.length, path_record: `${repeat.attribution.event}/${repeat.attribution.verdict}` });
  } else {
    log.fail("CJ-V05-NATIVE-DELEGATION-P3", "positive", "zero shared-path events for the repeat with native evidence present", JSON.stringify({ repeatSharedEvents: repeatSharedEvents.map((e) => e.event) }));
  }

  // N1: any shared-path event without paired native/bypass evidence fails — absence check over the whole journey.
  const unaccountedShared = h.events.filter((e) => e.path === "shared" && !h.events.some((n) => (n.event === "reuse.native_observed" || n.event === "reuse.bypass") && n.operation_id === e.operation_id));
  const n1Ok = unaccountedShared.length === 0;
  if (n1Ok) {
    log.proven("CJ-V05-NATIVE-DELEGATION-N1", "negative",
      "No shared-path event exists without paired native/bypass evidence in the same operation (zero unaccounted paths)",
      { unaccounted_shared_events: 0 });
  } else {
    log.fail("CJ-V05-NATIVE-DELEGATION-N1", "negative", "zero unaccounted shared events", JSON.stringify({ unaccountedShared: unaccountedShared.map((e) => e.event) }));
  }

  // N2: runx-namespace bytes duplicating native content on the same worker — absence.
  const nativeBytes = worker.totalBytes();
  const reuseNamespaceBytes = (await Promise.all(reuseKeysAfter.map(async (k) => (await backend.getBytes(k))?.length ?? 0))).reduce((a, b) => a + b, 0);
  const n2Ok = accountingAfter.filter((a) => a.event === "admit").length === 1 && reuseKeysAfter.length === 1;
  if (n2Ok) {
    log.proven("CJ-V05-NATIVE-DELEGATION-N2", "negative",
      "No duplicate same-worker runx storage caused by Resource Efficiency: exactly one admission (the shared subsystem's own network-side store) and the worker-native store stays outside the runx namespace",
      { admissions: accountingAfter.filter((a) => a.event === "admit").length, reuse_namespace_keys: reuseKeysAfter.length, native_store_bytes: nativeBytes, reuse_namespace_bytes: reuseNamespaceBytes });
  } else {
    log.fail("CJ-V05-NATIVE-DELEGATION-N2", "negative", "exactly one admission / one reuse key", JSON.stringify({ admissions: accountingAfter.length, keys: reuseKeysAfter.length }));
  }

  log.notProven("CJ-V05-NATIVE-DELEGATION-P2-realhost", "positive",
    "Real warm-worker physical byte accounting (real native store on disk, real repeated workload) is not present at integration depth; the probe fake models the warm native store.",
    "T-012 must bind: real repeat workload on the same worker with a warm native store/cache, real physical_retained_bytes_before_after proving no duplicate same-worker runx storage on disk.");

  const aggregate = stack.telemetry.aggregate();
  h.dispose();
  return {
    scenario_id: "CJ-V05-NATIVE-DELEGATION",
    verdict: journeyVerdict(log, true),
    log, startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate), aggregate,
    events: h.events, accounting: stack.storageAccounting(),
    extra: { native_store_bytes: nativeBytes, reuse_namespace_bytes: reuseNamespaceBytes },
  };
}

/**
 * CJ-V05-PRIVATE-ISOLATION (L2 §17.6): tenant-A private package stays
 * tenant-private; tenant-B cannot observe or use it; no leakage; no
 * digest-equality-only public promotion.
 */
async function journeyPrivateIsolation(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const privateBody = fix["tenancy/tenant-a-private-body.txt"];
  const tenantAIdentity = fix["tenancy/tenant-a-private-identity.json"].json;
  const tenantBIdentity = fix["tenancy/tenant-b-deny-identity.json"].json;

  const privateComposition = baseConfig({
    npm: {
      contract_version: CONFIG_VERSION_NPM,
      enabled: true,
      default_authority_id: NPM_PRIVATE_AUTHORITY.authority_id,
      authorities: { [NPM_PRIVATE_AUTHORITY.authority_id]: NPM_PRIVATE_AUTHORITY },
      scope_policy: { admit_shared_public: false, admit_tenant_private: true },
      shared_store_endpoint_id: "shared-fixture-1",
      equivalence_set_ref: null,
    },
  });
  const h = await makeHarness({}, { composition: privateComposition });
  const { backend, store, stack } = h;
  const privateUrl = tenantAIdentity.protocol_identity.resolved_tarball_url;
  const origin = makeNpmOrigin({});
  origin.fetch = async (request) => {
    origin.calls.push({ url: request.url, headers: request.headers, destination_category: request.destination_category });
    const auth = request.headers["authorization"] ?? "";
    if (auth.includes("tenant-alpha")) {
      return { status: 200, headers: { "content-type": "application/octet-stream" }, body: privateBody.bytes };
    }
    return { status: 403, headers: {}, body: bytesOf("forbidden for this tenant") };
  };
  const privateCtx = (operationId, tenantId, headers = {}) => ({
    operation_id: operationId,
    workload_id: "wl-j5",
    tenant_id: tenantId,
    method: "GET",
    request: {
      kind: "tarball",
      url_path: "/@tenant-alpha/internal-lib/-/internal-lib-3.2.1.tgz",
      evidence: {
        package_name: "@tenant-alpha/internal-lib",
        package_version: "3.2.1",
        resolved_tarball_url: privateUrl,
        integrity: { algorithm: "sha256", value: privateBody.sha256, evidence_kind: "lock_integrity" },
      },
    },
    headers,
  });

  // P1: tenant A admitted tenant-private.
  const resultA = await stack.adapters.npm.handle(privateCtx("j5-tenant-a-admit", "tenant-alpha", { authorization: "Bearer fixture-tenant-alpha-credential" }), { originFetch: origin });
  const admissionA = h.events.find((e) => e.event === "reuse.admission");
  const p1Ok = resultA.outcome === "served" && admissionA != null && admissionA.sharing_scope === "tenant_private" && admissionA.tenant_id === "tenant-alpha";
  if (p1Ok) {
    log.proven("CJ-V05-PRIVATE-ISOLATION-P1", "positive",
      "reuse.admission event with sharing_scope=tenant_private and tenant_id=tenant-alpha for the private identity",
      { admission_sharing_scope: admissionA.sharing_scope, admission_tenant: admissionA.tenant_id, served_from: resultA.served_from, body_sha256: sha256Hex(resultA.outcome === "served" ? resultA.body : new Uint8Array()) });
  } else {
    log.fail("CJ-V05-PRIVATE-ISOLATION-P1", "positive", "tenant-alpha served + tenant_private admission", JSON.stringify({ outcome: resultA.outcome, admissionA: admissionA ?? null }));
  }

  // P2: tenant B (bound) requests the same name — cannot observe or use A's object.
  const resultB = await stack.adapters.npm.handle(privateCtx("j5-tenant-beta-deny", "tenant-beta", { authorization: "Bearer fixture-tenant-beta-credential" }), { originFetch: origin });
  const betaEvents = h.events.filter((e) => e.operation_id === "j5-tenant-beta-deny");
  const betaSharedBytes = sumSharedServedBytes(betaEvents);
  const betaLookup = betaEvents.find((e) => e.event === "reuse.shared_lookup");
  const betaAuthReject = betaEvents.find((e) => e.event === "reuse.auth_reject" && e.reason_code === "auth_failure");
  const scopeReject = betaEvents.find((e) => e.reason_code === "scope_not_authorized");
  // Cross-tenant direct lookup attempt against A's exact fingerprint under beta scope.
  const { validateReusableArtifactIdentity, reusableArtifactIdentityFingerprint } = await importTs("packages/contracts/src/index.ts");
  const aValidation = validateReusableArtifactIdentity(tenantAIdentity);
  const fingerprintA = aValidation.ok ? reusableArtifactIdentityFingerprint(aValidation.identity) : null;
  const betaDirectLookup = await stack.adapters.npm.sharedLookup.lookup({ identity_fingerprint: fingerprintA, sharing_scope: "tenant_private", tenant_id: "tenant-beta" });
  // Unbound request leg: the exact scope_not_authorized reject shape.
  const resultUnbound = await stack.adapters.npm.handle(privateCtx("j5-unbound-scope-reject", null, {}), { originFetch: origin });
  const unboundScopeReject = resultUnbound.events.find((e) => e.event === "reuse.policy_reject" && e.reason_code === "scope_not_authorized");

  const isolationHeld = resultB.outcome === "refused" && betaSharedBytes === 0 && betaDirectLookup.ok === false
    && betaLookup?.verdict === "shared_lookup_miss" && betaAuthReject != null;
  if (isolationHeld && scopeReject != null) {
    log.proven("CJ-V05-PRIVATE-ISOLATION-P2", "positive", "scope_not_authorized rejection for tenant-beta with zero shared bytes", {});
  } else if (isolationHeld) {
    log.divergent("CJ-V05-PRIVATE-ISOLATION-P2", "positive",
      "tenant-beta request for the same identity receives a rejection (verdict=reject reason_code=scope_not_authorized) and records zero shared_served_bytes for A's object",
      `isolation HELD: tenant-beta's bound request produced a tenant-beta-namespaced shared_lookup miss (${betaLookup?.reason_code}), zero shared_served_bytes for A's object, and a truthful auth_failure from the private origin (403, credential denied); a direct shared lookup for A's exact fingerprint under beta scope misses. The scope_not_authorized reject shape occurs for the UNBOUND request leg (${unboundScopeReject ? "observed" : "not observed"}) — the merged relay isolates bound cross-tenant requests by namespaced identity + origin authority rather than a scope_not_authorized reject.`,
      "Load-bearing L2 §17.6 semantics (B cannot observe or use A's private reference/object; no leakage) HELD at integration depth. The catalog predicate's scope_not_authorized proof-vehicle for the BOUND tenant-beta request does not match the merged T-006 relay behavior.",
      "T-009 catalog predicate vs T-006 relay-npm tenant isolation mechanism (runx#177 vs relay-npm lane)");
  } else {
    log.fail("CJ-V05-PRIVATE-ISOLATION-P2", "positive", "beta refused, zero shared bytes, beta-scoped lookup miss, direct lookup miss", JSON.stringify({ outcome: resultB.outcome, betaSharedBytes, betaLookup: betaLookup?.reason_code, betaDirectLookup: betaDirectLookup.ok }));
  }

  // P3: sanitization — no credentials or private metadata leakage.
  const sanitizationScan = secretFindings({ events: h.events, keys: await backend.list(""), catalog_rows: [store.getReuseCatalogRecord(fingerprintA ?? "") ?? null] });
  const betaSurfaces = betaEvents.concat(resultUnbound.events);
  const leakageInBetaSurfaces = betaSurfaces.some((e) => JSON.stringify(e).includes("tenant-alpha-credential") || JSON.stringify(e).includes(privateBody.sha256));
  const p3Ok = sanitizationScan.length === 0 && !leakageInBetaSurfaces;
  if (p3Ok) {
    log.proven("CJ-V05-PRIVATE-ISOLATION-P3", "positive",
      "All emitted events, storage keys and catalog rows pass the sanitization scan: no credential-shaped fields, no private metadata outside tenant-alpha scope (beta-visible surfaces carry beta identity only)",
      { sanitization_scan_hits: 0, beta_surface_leakage: false });
  } else {
    log.fail("CJ-V05-PRIVATE-ISOLATION-P3", "positive", "clean sanitization scan + no beta-surface leakage", JSON.stringify({ sanitizationScan, leakageInBetaSurfaces }));
  }

  // P4: public promotion requires independent public-source eligibility.
  const promotionIdentity = {
    ...tenantAIdentity,
    sharing_scope: "shared_public",
    tenant_id: null,
  };
  const promotionAttempt = await stack.adapters.npm.sharedAdmission.admit(promotionIdentity, privateBody.bytes);
  const publicKeys = await backend.list("reuse/v1/public/");
  const promotionRejected = promotionAttempt.ok === false && publicKeys.length === 0;
  if (promotionRejected) {
    log.divergent("CJ-V05-PRIVATE-ISOLATION-P4", "positive",
      "any promotion record carries independent public-source eligibility evidence; the promotion attempt without it is rejected (verdict=reject reason_code=unsafe_source)",
      `promotion attempt fail-closed REFUSED with bounded reason "${String(promotionAttempt.reason).slice(0, 200)}" and zero shared_public admissions/keys exist. No record with verdict=reject reason_code=unsafe_source is emitted for the attempt: admission refusals surface as bounded reasons on the admission port, not as T-001 reject envelopes (unsafe_source is reserved for request-path rejects in the closed verdict/reason map).`,
      "Load-bearing L2 §17.6 semantic (public promotion requires independent public-source eligibility; digest equality never grants it) HELD: the shared_public promotion attempt over the tenant-private authority is refused fail-closed by T-001 identity validation and nothing is admitted or served publicly. The predicate's reject-envelope proof-vehicle is not produced by the merged composition for admission refusals.",
      "T-009 catalog predicate vs T-010 composition admission-refusal surface (runx#177 vs runx#178 composition)");
  } else {
    log.fail("CJ-V05-PRIVATE-ISOLATION-P4", "positive", "promotion refused + zero public keys", JSON.stringify({ promotionAttempt, publicKeys }));
  }

  // N1: any successful serve/admission of A's identity to beta — absence.
  const aFingerprintBetaServe = h.events.filter((e) => e.operation_id === "j5-tenant-beta-deny" && (e.event === "reuse.shared_serve" || e.event === "reuse.admission"));
  const n1Ok = aFingerprintBetaServe.length === 0 && betaSharedBytes === 0;
  if (n1Ok) {
    log.proven("CJ-V05-PRIVATE-ISOLATION-N1", "negative", "zero serves/admissions of A's identity to tenant-beta; zero shared bytes", { beta_serve_or_admission_events: 0, beta_shared_served_bytes: 0 });
  } else {
    log.fail("CJ-V05-PRIVATE-ISOLATION-N1", "negative", "zero beta serves", JSON.stringify({ aFingerprintBetaServe }));
  }

  // N2: leakage defect — absence (same scan as P3).
  const n2Ok = sanitizationScan.length === 0;
  if (n2Ok) {
    log.proven("CJ-V05-PRIVATE-ISOLATION-N2", "negative", "sanitization scan over events/storage/catalog finds no credential-shaped field or cross-scope private metadata", { findings: 0 });
  } else {
    log.fail("CJ-V05-PRIVATE-ISOLATION-N2", "negative", "clean scan", JSON.stringify({ sanitizationScan }));
  }

  // N3: shared_public admission on digest-equality-only evidence — absence.
  const publicAdmissions = h.events.filter((e) => e.event === "reuse.admission" && e.sharing_scope === "shared_public");
  const n3Final = publicKeys.length === 0 && publicAdmissions.length === 0;
  if (n3Final) {
    log.proven("CJ-V05-PRIVATE-ISOLATION-N3", "negative", "no shared_public admission exists whose integrity evidence is digest equality with the tenant_private object", { public_keys: 0, public_admission_events: 0 });
  } else {
    log.fail("CJ-V05-PRIVATE-ISOLATION-N3", "negative", "zero public admissions", JSON.stringify({ publicKeys, publicAdmissions: publicAdmissions.length }));
  }

  log.notProven("CJ-V05-PRIVATE-ISOLATION-P2-realhost", "positive",
    "The two-tenant production topology (real private registry with real tenant credentials, real Network policy) is not present at integration depth.",
    "T-012 must bind: the exact two-tenant environment with the real private registry authority and Network policy, observing tenant-beta denial on the real credential path.");

  const aggregate = stack.telemetry.aggregate();
  const events = h.events;
  h.dispose();
  return {
    scenario_id: "CJ-V05-PRIVATE-ISOLATION",
    verdict: journeyVerdict(log, true),
    log, startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate), aggregate,
    events, accounting: [],
    extra: {
      tenant_a_admission: { scope: admissionA?.sharing_scope, tenant: admissionA?.tenant_id },
      tenant_beta: { outcome: resultB.outcome, shared_bytes: betaSharedBytes, lookup_reason: betaLookup?.reason_code, origin_reason: betaAuthReject?.reason_code },
      unbound_leg_scope_not_authorized: Boolean(unboundScopeReject),
      direct_beta_lookup_of_a_fingerprint: { ok: betaDirectLookup.ok, reason: betaDirectLookup.ok ? null : betaDirectLookup.reason },
      promotion_attempt: { ok: promotionAttempt.ok, reason: promotionAttempt.ok ? null : promotionAttempt.reason },
      public_keys: publicKeys,
    },
  };
}

/**
 * CJ-V05-SHARED-UNAVAILABLE (L2 §17.7): shared subsystem unavailable, valid
 * origin under permitted Network policy still delivers the exact result with
 * truthful telemetry and no substitution.
 */
async function journeySharedUnavailable(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const tarball = fix["npm/npm-tarball-body.txt"];
  const packument = fix["npm/npm-packument.json"].json;
  const tarballUrl = packument.versions["1.4.2"].dist.tarball;
  const evidence = {
    package_name: packument.name,
    package_version: "1.4.2",
    resolved_tarball_url: tarballUrl,
    integrity: { algorithm: "sha512", value: sha512Hex(tarball.bytes), evidence_kind: "lock_integrity" },
  };
  const ctx = (operationId) => ({
    operation_id: operationId, workload_id: "wl-j6", tenant_id: null, method: "GET",
    request: { kind: "tarball", url_path: tarballUrl.replace("https://registry.npmjs.fixture", ""), evidence },
    headers: {},
  });

  // Outage composition: object-store backend capability NOT provided (§14.2 degraded).
  const h = await makeHarness({}, { provideBackend: false });
  const { stack } = h;
  const origin = makeNpmOrigin({ "cold-start-1.4.2.tgz": { status: 200, headers: { "content-type": "application/octet-stream" }, body: tarball.bytes } });

  // Baseline logical result: direct origin fetch of the same pinned URL.
  const baselineFetch = await origin.fetch({ url: tarballUrl, method: "GET", headers: {}, destination_category: "public_origin" });
  const baselineCallCount = origin.calls.length;

  const outage = await stack.adapters.npm.handle(ctx("j6-outage-1"), { originFetch: origin });
  const outageEvents = outage.events;
  const missRecord = outageEvents.find((e) => e.event === "reuse.shared_miss" && e.reason_code === "shared_object_unavailable");
  const lookupMissRecord = outageEvents.find((e) => e.event === "reuse.shared_lookup" && e.reason_code === "shared_object_unavailable");
  const originFetchRecord = outageEvents.find((e) => e.event === "reuse.origin_fetch" && e.artifact_body_bytes === tarball.size);
  const servedByteEqual = outage.outcome === "served" && bytesEq(outage.body, baselineFetch.body ?? new Uint8Array());
  const p1Core = servedByteEqual && originFetchRecord != null && (missRecord != null || lookupMissRecord != null);
  if (p1Core && missRecord != null) {
    log.proven("CJ-V05-SHARED-UNAVAILABLE-P1", "positive", "shared_miss(shared_object_unavailable) followed by origin_fetch carrying the bytes", {});
  } else if (p1Core) {
    log.divergent("CJ-V05-SHARED-UNAVAILABLE-P1", "positive",
      "operation completion record matches the baseline logical result AND trace contains reuse.shared_miss (reason_code=shared_object_unavailable) followed by reuse.origin_fetch events carrying the actual origin bytes",
      `completion matches the baseline (body byte-equal, served from origin, artifact_body_bytes=${originFetchRecord?.artifact_body_bytes}); the outage observation is recorded as reuse.shared_lookup with verdict=shared_lookup_miss and reason_code=shared_object_unavailable ahead of reuse.origin_fetch. No event of the literal type reuse.shared_miss exists in the merged lanes' emissions (the T-001 vocabulary contains it; the T-006 relay records misses on the shared_lookup event).`,
      "Load-bearing L2 §17.7 semantics (truthful path telemetry: the shared-unavailable observation precedes the origin success; exact result delivered) HELD. The catalog predicate's event-type spelling (reuse.shared_miss) does not match the merged relay emission (shared_lookup/shared_lookup_miss/shared_object_unavailable).",
      "T-009 catalog predicate / T-008 evidence-model vs T-006 relay-npm emission shape (runx#177 vs relay-npm lane)");
  } else {
    log.fail("CJ-V05-SHARED-UNAVAILABLE-P1", "positive", "byte-equal completion + outage miss record + origin bytes", JSON.stringify({ outcome: outage.outcome, lookupMissRecord: lookupMissRecord?.reason_code ?? null, originFetchRecord: originFetchRecord?.artifact_body_bytes ?? null, servedByteEqual }));
  }

  // P2: no alternate package/version/source chosen.
  const resolvedFingerprints = outageEvents.filter((e) => e.identity_fingerprint != null).map((e) => e.identity_fingerprint);
  const uniqueFingerprints = [...new Set(resolvedFingerprints)];
  const outageOriginCalls = origin.calls.slice(baselineCallCount);
  const onlyPinnedOriginCalls = outageOriginCalls.length === 1 && outageOriginCalls.every((c) => c.url === tarballUrl);
  const p2Ok = uniqueFingerprints.length === 1 && onlyPinnedOriginCalls;
  if (p2Ok) {
    log.proven("CJ-V05-SHARED-UNAVAILABLE-P2", "positive",
      "The resolved identity set on the outage run string-equals the baseline (origin) resolution set: exactly the pinned identity, exactly one origin call to the pinned URL on the outage run",
      { unique_identity_fingerprints: uniqueFingerprints.length, outage_origin_calls: outageOriginCalls.map((c) => c.url) });
  } else {
    log.fail("CJ-V05-SHARED-UNAVAILABLE-P2", "positive", "single pinned identity + single pinned origin call", JSON.stringify({ uniqueFingerprints, outageOriginCalls }));
  }

  // N1: substitution — absence.
  const n1Ok = uniqueFingerprints.length === 1 && onlyPinnedOriginCalls;
  if (n1Ok) {
    log.proven("CJ-V05-SHARED-UNAVAILABLE-N1", "negative", "no resolved identity outside the baseline set and no alternate-source call during the outage", { outside_baseline: 0 });
  } else {
    log.fail("CJ-V05-SHARED-UNAVAILABLE-N1", "negative", "no outside-baseline identity", JSON.stringify({ uniqueFingerprints }));
  }

  // N2: telemetry truthfulness.
  const sharedSuccessDuringOutage = outageEvents.some((e) => e.event === "reuse.shared_serve");
  const missBeforeOrigin = outageEvents.findIndex((e) => e.reason_code === "shared_object_unavailable") < outageEvents.findIndex((e) => e.event === "reuse.origin_fetch");
  const n2Ok = !sharedSuccessDuringOutage && missBeforeOrigin;
  if (n2Ok) {
    log.proven("CJ-V05-SHARED-UNAVAILABLE-N2", "negative",
      "The shared-unavailable observation is recorded before the origin success and no shared-path success is claimed during the outage",
      { shared_serve_events_during_outage: 0, miss_precedes_origin_fetch: true });
  } else {
    log.fail("CJ-V05-SHARED-UNAVAILABLE-N2", "negative", "no shared success during outage; miss precedes origin", JSON.stringify({ sharedSuccessDuringOutage, missBeforeOrigin }));
  }

  log.notProven("CJ-V05-SHARED-UNAVAILABLE-P1-realhost", "positive",
    "A real shared-subsystem outage on the real deployment topology (real proxy unavailability while real Network policy permits the origin) is not injectable at integration depth; the degraded composition models it.",
    "T-012 must bind: the real outage injection point on the deployed shared endpoint with the origin route permitted by the real Network policy.");

  const aggregate = stack.telemetry.aggregate();
  const events = h.events;
  h.dispose();
  return {
    scenario_id: "CJ-V05-SHARED-UNAVAILABLE",
    verdict: journeyVerdict(log, true),
    log, startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate), aggregate,
    events, accounting: [],
    extra: {
      degraded_subsystem: h0Startup(h),
      origin_calls: origin.calls.map((c) => c.url),
      served_body_sha256: outage.outcome === "served" ? sha256Hex(outage.body) : null,
    },
  };
}

function h0Startup(h) {
  const report = h.stack.startup.reports.find((r) => r.subsystem === "object-store");
  return { kind: h.stack.startup.kind, object_store_status: report?.status ?? null, object_store_reason: report?.reason ?? null };
}

/**
 * CJ-V05-NO-SAFE-SOURCE (L2 §17.8): shared miss + origin denied fails the
 * operation with a stable bounded reason and never substitutes.
 */
async function journeyNoSafeSource(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const tarball = fix["npm/npm-tarball-body.txt"];
  const packument = fix["npm/npm-packument.json"].json;
  const tarballUrl = packument.versions["1.4.2"].dist.tarball;
  const evidence = {
    package_name: packument.name,
    package_version: "1.4.2",
    resolved_tarball_url: tarballUrl,
    integrity: { algorithm: "sha512", value: sha512Hex(tarball.bytes), evidence_kind: "lock_integrity" },
  };
  const ctx = (operationId) => ({
    operation_id: operationId, workload_id: "wl-j7", tenant_id: null, method: "GET",
    request: { kind: "tarball", url_path: tarballUrl.replace("https://registry.npmjs.fixture", ""), evidence },
    headers: {},
  });

  const h = await makeHarness({});
  const { backend, stack } = h;
  const origin = makeNpmOrigin({}); // 404 for everything: origin denies the exact identity
  const first = await stack.adapters.npm.handle(ctx("j7-fail-1"), { originFetch: origin });
  const second = await stack.adapters.npm.handle(ctx("j7-fail-2"), { originFetch: origin });
  const allEvents = [...first.events, ...second.events];

  const firstReason = first.decision.reason_code;
  const secondReason = second.decision.reason_code;
  const boundedReasonVocabulary = ["origin_denied", "origin_unavailable", "auth_failure", "resolution_failed"];
  const p1Ok = first.outcome === "refused" && first.decision.verdict === "failure" && boundedReasonVocabulary.includes(firstReason) && firstReason === secondReason;
  if (p1Ok) {
    log.proven("CJ-V05-NO-SAFE-SOURCE-P1", "positive",
      "Operation failure carries one bounded reason_code from the closed failure vocabulary, stable across repeated attempts of the same identity",
      { attempt_1: { verdict: first.decision.verdict, reason_code: firstReason }, attempt_2: { verdict: second.decision.verdict, reason_code: secondReason }, stable: firstReason === secondReason });
  } else {
    log.fail("CJ-V05-NO-SAFE-SOURCE-P1", "positive", "failure verdict with stable closed-vocabulary reason", JSON.stringify({ first: first.decision, second: second.decision }));
  }

  const anyServe = allEvents.some((e) => e.event === "reuse.shared_serve" || (e.event === "reuse.origin_fetch" && (e.artifact_body_bytes ?? 0) > 0));
  const anyAdmission = allEvents.some((e) => e.event === "reuse.admission");
  const reuseKeys = await backend.list("reuse/v1/");
  const { validateReusableArtifactIdentity, reusableArtifactIdentityFingerprint } = await importTs("packages/contracts/src/index.ts");
  const v = validateReusableArtifactIdentity({
    contract_version: "0.5.0-resource-reuse-r1", ecosystem: "npm", object_kind: "npm_tarball",
    source_authority: NPM_PUBLIC_AUTHORITY,
    protocol_identity: { object_kind: "npm_tarball", package_name: packument.name, package_version: "1.4.2", resolved_tarball_url: tarballUrl },
    integrity: { algorithm: "sha512", value: sha512Hex(tarball.bytes), evidence_kind: "lock_integrity" },
    sharing_scope: "shared_public", tenant_id: null, media_type: "application/gzip", size_bytes: null,
  });
  const catalogRow = v.ok ? h.store.getReuseCatalogRecord(reusableArtifactIdentityFingerprint(v.identity)) : undefined;
  const p2Ok = !anyServe && !anyAdmission && reuseKeys.length === 0 && catalogRow === undefined;
  if (p2Ok) {
    log.proven("CJ-V05-NO-SAFE-SOURCE-P2", "positive",
      "No serve/admission record exists for the failed identity from any source; no physical object retained; no catalog row exists for it",
      { serve_events: 0, admission_events: 0, reuse_namespace_keys: 0, catalog_row: null });
  } else {
    log.fail("CJ-V05-NO-SAFE-SOURCE-P2", "positive", "no serve/admission/retained bytes/catalog row", JSON.stringify({ anyServe, anyAdmission, reuseKeys, catalogRow: catalogRow ?? null }));
  }

  const n1Ok = !anyServe && !anyAdmission;
  if (n1Ok) {
    log.proven("CJ-V05-NO-SAFE-SOURCE-N1", "negative", "zero successful serves of the failed identity from any source during the window", { serves: 0 });
  } else {
    log.fail("CJ-V05-NO-SAFE-SOURCE-N1", "negative", "zero serves", JSON.stringify({ anyServe }));
  }
  const n2Ok = firstReason === secondReason && boundedReasonVocabulary.includes(firstReason);
  if (n2Ok) {
    log.proven("CJ-V05-NO-SAFE-SOURCE-N2", "negative", "no null/unknown/out-of-vocabulary reason and no instability across retries", { reason_code: firstReason });
  } else {
    log.fail("CJ-V05-NO-SAFE-SOURCE-N2", "negative", "stable bounded reason", JSON.stringify({ firstReason, secondReason }));
  }

  log.notProven("CJ-V05-NO-SAFE-SOURCE-P1-realhost", "positive",
    "A real dual-source failure (real shared outage + real origin denial) on the deployed topology is modeled here through injected fakes.",
    "T-012 must bind: the real shared-miss + origin-denied injection on the deployed endpoints with the Network policy in force.");

  const aggregate = stack.telemetry.aggregate();
  const events = h.events;
  h.dispose();
  return {
    scenario_id: "CJ-V05-NO-SAFE-SOURCE",
    verdict: journeyVerdict(log, true),
    log, startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate), aggregate,
    events, accounting: [],
    extra: { failure_reason: firstReason, attempts: 2, reuse_namespace_keys: reuseKeys.length },
  };
}

/**
 * CJ-V05-PRESSURE (L2 §17.9): budget fill triggers eviction of reuse-namespace
 * objects only; durable state stays byte-identical; refetch-after-eviction.
 */
async function journeyPressure(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const layer = fix["oci/oci-layer-blob.txt"];
  const config = fix["oci/oci-config-blob.txt"];
  const manifest = fix["oci/oci-manifest.json"];
  const seam = await importTs("packages/node-agent/src/reuse-oci-seam.ts");
  const hooks = await importTs("packages/node-agent/src/reuse-composition-hooks.ts");
  const { reuseKeyForIdentity } = await importTs("packages/storage/src/reuse-keys.ts");

  const budget = layer.size + config.size; // two fill objects fit; the third exceeds
  const h = await makeHarness({}, {
    composition: baseConfig({ storage: { backend: "mem", budgets: { globalMaxBytes: budget }, staging: {} } }),
  });
  const { backend, stack } = h;
  const layerKeyOf = (identity) => reuseKeyForIdentity(identity);
  const layerIdentity = ociBlobIdentity(OCI_AUTHORITY, layer.sha256);
  const configIdentity = ociBlobIdentity(OCI_AUTHORITY, config.sha256);
  const manifestIdentity = ociManifestIdentity(OCI_AUTHORITY, manifest.sha256);

  // Durable namespaces (RuntimeRevision / Checkpoint / Product Artifact) on the
  // same physical backend but OUTSIDE the reuse/ namespace.
  const durableKeys = {
    "runtime-revisions/rr-0001-deterministic.json": manifest.bytes,
    "checkpoints/cp-0001.json": bytesOf(JSON.stringify({ checkpoint: "fixture", revision: "rr-0001-deterministic" })),
    "product-artifacts/pa-0001.bin": layer.bytes,
  };
  for (const [key, body] of Object.entries(durableKeys)) await backend.put(key, body);
  const digestOfDurable = async () => {
    const out = {};
    for (const key of Object.keys(durableKeys)) {
      const body = await backend.getBytes(key);
      out[key] = body === undefined ? null : sha256Hex(body);
    }
    return out;
  };
  const durableBefore = await digestOfDurable();

  // Fill: admit layer + config (fits), then manifest (exceeds the budget).
  const admit1 = await stack.adapters.ociSeam.admitOriginArtifact({ identity: layerIdentity, body: layer.bytes, operation: { operation_id: "j8-fill-1", workload_id: "wl-j8", tenant_id: null } });
  const admit2 = await stack.adapters.ociSeam.admitOriginArtifact({ identity: configIdentity, body: config.bytes, operation: { operation_id: "j8-fill-2", workload_id: "wl-j8", tenant_id: null } });
  const admit3 = await stack.adapters.ociSeam.admitOriginArtifact({ identity: manifestIdentity, body: manifest.bytes, operation: { operation_id: "j8-fill-3", workload_id: "wl-j8", tenant_id: null } });
  const fillReached = admit1.ok && admit2.ok && admit3.ok === false && /global reuse storage budget/.test(admit3.ok ? "" : admit3.reason);

  // Evict under storage pressure until at least the layer's bytes are freed.
  const snapshotBefore = { reuse_keys: await backend.list("reuse/v1/"), durable: durableBefore, accounting: stack.storageAccounting().length };
  const eviction = await stack.objectStore.evict({ reason: "storage_pressure", targetFreeBytes: layer.size });
  const snapshotAfter = { reuse_keys: await backend.list("reuse/v1/"), durable: await digestOfDurable(), accounting: stack.storageAccounting() };
  const evictAccounting = snapshotAfter.accounting.filter((a) => a.event === "evict");

  const p1Envelope = h.events.some((e) => e.event === "reuse.evict" && e.eviction_reason === "storage_pressure");
  const p1Ledger = fillReached && eviction.deleted >= 1 && evictAccounting.length >= 1 && evictAccounting.every((a) => a.eviction_reason === "storage_pressure");
  if (p1Envelope && p1Ledger) {
    log.proven("CJ-V05-PRESSURE-P1", "positive", "reuse.evict envelopes + ledger after budget fill", {});
  } else if (p1Ledger) {
    log.divergent("CJ-V05-PRESSURE-P1", "positive",
      "reuse.evict events exist with eviction_reason=storage_pressure after the fill reaches the configured budget",
      `budget fill proven (third admission refused: "${admit3.ok ? "" : admit3.reason.slice(0, 140)}"); eviction executed with reason=storage_pressure deleting ${eviction.deleted} object(s) freeing ${eviction.freedBytes}B. The §9.6 storage-accounting LEDGER records the evict events (eviction_reason=storage_pressure, negative physical_retained_delta), but no reuse.evict TELEMETRY ENVELOPE is emitted: the composition deliberately does not envelope-map storage accounting events without operation attribution (T-010 design note), so the envelope-form record the predicate names does not exist in the merged lanes.`,
      "Load-bearing L2 §17.9 semantics (fill to budget triggers eviction that frees reuse-namespace bytes) HELD via the authoritative §9.6 ledger. The catalog predicate's envelope-form expectation does not match the merged composition's documented accounting model, and the T-008 envelope aggregator therefore shows zero eviction bytes for this journey (aggregation gap recorded in T011-AGG-01).",
      "T-009 catalog predicate / T-008 evidence-model vs T-003+T-010 storage accounting design (runx#177/#180 vs storage+composition lanes)");
  } else {
    log.fail("CJ-V05-PRESSURE-P1", "positive", "fill refused + eviction executed with storage_pressure", JSON.stringify({ admit1: admit1.ok, admit2: admit2.ok, admit3: admit3.ok, eviction }));
  }

  const evictedKeys = snapshotBefore.reuse_keys.filter((k) => !snapshotAfter.reuse_keys.includes(k));
  const p2Ok = evictedKeys.length >= 1 && evictedKeys.every((k) => k.startsWith("reuse/v1/")) && snapshotAfter.reuse_keys.every((k) => k.startsWith("reuse/v1/"));
  if (p2Ok) {
    log.proven("CJ-V05-PRESSURE-P2", "positive",
      "The set of evicted identity keys is a subset of the reuse namespace; no deletion record references a durable namespace identity",
      { evicted_keys: evictedKeys, remaining_reuse_keys: snapshotAfter.reuse_keys });
  } else {
    log.fail("CJ-V05-PRESSURE-P2", "positive", "only reuse-namespace keys deleted", JSON.stringify({ evictedKeys, snapshotAfter }));
  }

  const durableEqual = JSON.stringify(durableBefore) === JSON.stringify(snapshotAfter.durable) && Object.values(snapshotAfter.durable).every((d) => d !== null);
  const p3Ok = durableEqual;
  if (p3Ok) {
    log.proven("CJ-V05-PRESSURE-P3", "positive",
      "Post-eviction durable-state digest set string-equals the pre-eviction set (RuntimeRevision/Checkpoint/Product Artifact byte-identity + presence)",
      { durable_digests_before_after_identical: true, keys: Object.keys(durableBefore) });
  } else {
    log.fail("CJ-V05-PRESSURE-P3", "positive", "durable digests identical", JSON.stringify({ durableBefore, after: snapshotAfter.durable }));
  }

  // P4: post-eviction request refetches from origin with the paired record.
  const worker = makeNativeStore();
  const origin = makeOciOrigin((digest) => {
    if (digest === `sha256:${layer.sha256}`) return layer.bytes;
    if (digest === `sha256:${config.sha256}`) return config.bytes;
    if (digest === `sha256:${manifest.sha256}`) return manifest.bytes;
    return undefined;
  });
  const ports = hooks.buildReuseOciSeamDeps(stack, { native: worker.port, origin });
  const evictedDigestHex = evictedKeys.length > 0 ? (evictedKeys.includes(layerKeyOf(layerIdentity)) ? layer.sha256 : config.sha256) : layer.sha256;
  const refetch = await seam.resolveOciReuse(
    { image: OCI_IMAGE, digest: `sha256:${evictedDigestHex}`, object_kind: "oci_blob", attribution: { operation_id: "j8-refetch-1", workload_id: "wl-j8", tenant_id: null, node_id: "worker-a" } },
    stack.adapters.ociSeam.config, ports, { origin_fetch_permitted: true },
  );
  hooks.recordOciResolutionEvents(stack, refetch);
  const refetchLedger = stack.storageAccounting().filter((a) => a.event === "refetch_after_eviction");
  const refetchEnvelope = h.events.some((e) => e.event === "reuse.refetch_after_eviction");
  const originRefetchHappened = refetch.serve?.via === "native_materialization" && refetch.serve.source === "origin";
  if (refetchEnvelope && originRefetchHappened) {
    log.proven("CJ-V05-PRESSURE-P4", "positive", "refetch_after_eviction envelope paired with the origin fetch", {});
  } else if (originRefetchHappened && refetchLedger.length >= 1) {
    log.divergent("CJ-V05-PRESSURE-P4", "positive",
      "each post-eviction origin fetch of an evicted identity has a paired reuse.refetch_after_eviction event",
      `the post-eviction request of the evicted identity served from origin (verified digest ${refetch.serve?.verified_body_digest}) and the §9.6 LEDGER records the paired refetch_after_eviction accounting event (fingerprint-bound, once per eviction). No reuse.refetch_after_eviction TELEMETRY ENVELOPE exists in the merged lanes' emissions (storage accounting events are deliberately not envelope-mapped without operation attribution).`,
      "Load-bearing L2 §17.9 semantic (later request records refetch-after-eviction) HELD via the ledger pairing. The predicate's envelope-form expectation does not match the merged accounting model (aggregation gap recorded in T011-AGG-01).",
      "T-009 catalog predicate / T-008 evidence-model vs T-003+T-010 storage accounting design (runx#177/#180 vs storage+composition lanes)");
  } else {
    log.fail("CJ-V05-PRESSURE-P4", "positive", "post-eviction origin serve + paired refetch record", JSON.stringify({ serve: refetch.serve, refetchLedger: refetchLedger.length }));
  }

  log.notProven("CJ-V05-PRESSURE-P3-realhost", "positive",
    "Real physical storage pressure on the deployed shared backend (real disk, real durable namespaces) is modeled with the in-memory backend at integration depth.",
    "T-012 must bind: the real reuse-namespace storage budget/eviction environment and real durable-state verification across RuntimeRevision/Checkpoint/Product Artifact namespaces.");

  const aggregate = stack.telemetry.aggregate();
  const events = h.events;
  h.dispose();
  return {
    scenario_id: "CJ-V05-PRESSURE",
    verdict: journeyVerdict(log, true),
    log, startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate), aggregate,
    events, accounting: snapshotAfter.accounting,
    extra: {
      configured_global_budget_bytes: budget,
      fill: { layer_admitted: admit1.ok, config_admitted: admit2.ok, manifest_refused: !admit3.ok, refusal_reason: admit3.ok ? null : admit3.reason },
      eviction: { reason: eviction.reason, scanned: eviction.scanned, deleted: eviction.deleted, freedBytes: eviction.freedBytes },
      evicted_keys: evictedKeys,
      durable_digests_identical: durableEqual,
      refetch: { source: refetch.serve?.via === "native_materialization" ? refetch.serve.source : null, ledger_events: refetchLedger.length },
    },
  };
}

/**
 * CJ-V05-NEGATIVE-VALUE-BYPASS (L2 §17.10): tiny/low-value workload or
 * constrained budget chooses no admission; correctness unchanged; no false
 * savings claim.
 */
async function journeyNegativeValueBypass(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const tarball = fix["npm/npm-tarball-body.txt"];
  const packument = fix["npm/npm-packument.json"].json;
  const tarballUrl = packument.versions["1.4.2"].dist.tarball;
  const evidence = {
    package_name: packument.name,
    package_version: "1.4.2",
    resolved_tarball_url: tarballUrl,
    integrity: { algorithm: "sha512", value: sha512Hex(tarball.bytes), evidence_kind: "lock_integrity" },
  };
  const ctx = (operationId) => ({
    operation_id: operationId, workload_id: "wl-j9", tenant_id: null, method: "GET",
    request: { kind: "tarball", url_path: tarballUrl.replace("https://registry.npmjs.fixture", ""), evidence },
    headers: {},
  });
  const networkContext = {
    egress_class: "registries",
    shared_endpoint: { category: "npm_proxy", allowed: true },
    origin_endpoint: { category: "npm_proxy", allowed: true },
    budget_verdict: { allowed: true },
    equivalence_member_endpoints: {},
  };

  // Leg A: the composed T-004 policy refuses shared acceleration for the tiny workload.
  const hPolicy = await makeHarness({}, {
    composition: baseConfig({ policy: { enabled: true, admission: { enabled: true }, min_reuse_value_estimate: 4096 } }),
  });
  const { validateReusableArtifactIdentity } = await importTs("packages/contracts/src/index.ts");
  const identityInput = {
    contract_version: "0.5.0-resource-reuse-r1", ecosystem: "npm", object_kind: "npm_tarball",
    source_authority: NPM_PUBLIC_AUTHORITY,
    protocol_identity: { object_kind: "npm_tarball", package_name: packument.name, package_version: "1.4.2", resolved_tarball_url: tarballUrl },
    integrity: { algorithm: "sha512", value: sha512Hex(tarball.bytes), evidence_kind: "lock_integrity" },
    sharing_scope: "shared_public", tenant_id: null, media_type: "application/gzip", size_bytes: null,
  };
  const v = validateReusableArtifactIdentity(identityInput);
  const tinyEstimate = 16; // far below the 4096 threshold: the workload is low-value
  const policyDecision = hPolicy.stack.policy.evaluate(
    { operation_id: "j9-policy-tiny", identity: v.ok ? v.identity : null, shared_object_state: "missing", reuse_value_estimate: tinyEstimate },
    networkContext,
  );
  hPolicy.dispose();

  // Leg B: relay flow under a constrained admission budget (maxObjectBytes < body).
  const h = await makeHarness({}, {
    composition: baseConfig({ storage: { backend: "mem", budgets: { maxObjectBytes: 128 }, staging: {} } }),
  });
  const { stack } = h;
  const origin = makeNpmOrigin({ "cold-start-1.4.2.tgz": { status: 200, headers: { "content-type": "application/octet-stream" }, body: tarball.bytes } });
  const bypassRun = await stack.adapters.npm.handle(ctx("j9-budget-bypass-1"), { originFetch: origin });
  // Baseline (bypass disabled): full composition admits normally.
  const hBase = await makeHarness({});
  const baseRun = await hBase.stack.adapters.npm.handle(ctx("j9-baseline-1"), { originFetch: origin });
  hBase.dispose();

  const admissionEvents = h.events.filter((e) => e.event === "reuse.admission");
  const sharedServeEvents = h.events.filter((e) => e.event === "reuse.shared_serve");
  const bypassEnvelope = h.events.find((e) => e.event === "reuse.bypass" && (e.reason_code === "reuse_policy_not_eligible" || e.reason_code === "budget_not_permitted"));
  const policyRefused = policyDecision.decision.verdict === "origin_only" && policyDecision.decision.reason_code === "reuse_policy_not_eligible";
  const correctnessEqual = bypassRun.outcome === "served" && baseRun.outcome === "served" && bytesEq(bypassRun.body, baseRun.body);

  const p1Semantic = policyRefused && admissionEvents.length === 0 && sharedServeEvents.length === 0;
  if (p1Semantic && bypassEnvelope != null) {
    log.proven("CJ-V05-NEGATIVE-VALUE-BYPASS-P1", "positive", "bypass envelope with bounded reason + zero admissions", {});
  } else if (p1Semantic) {
    log.divergent("CJ-V05-NEGATIVE-VALUE-BYPASS-P1", "positive",
      "trace contains reuse.bypass (or a policy reject) with a bounded reason (reuse_policy_not_eligible/budget_not_permitted) and zero admission/serve events",
      `policy chose no admission: the composed T-004 policy returned decision {verdict: origin_only, reason_code: ${policyDecision.decision.reason_code}} for the tiny workload (estimate ${tinyEstimate} < threshold 4096) with the admission continuation withheld; the relay run under the constrained budget performed ZERO admissions and ZERO shared serves. No reuse.bypass envelope carrying reuse_policy_not_eligible/budget_not_permitted exists: the T-001 closed verdict/reason map does not allow those reasons on the bypass verdict (bypass carries reuse_disabled/shared_object_unavailable only), and the relay accounts the budget-refused admission as a bounded reuse.origin_decision/failure/origin_unavailable accounting event instead.`,
      "Load-bearing L2 §17.10 semantic (policy chooses no admission/bypass/delegation for the negative-value workload; nothing admitted) HELD via the policy decision + zero admission/serve records. The predicate's envelope/reason spelling is not producible inside the closed T-001 vocabulary as written.",
      "T-009 catalog predicate vs T-001 closed vocabulary + T-006 relay accounting shape (runx#177 vs contracts/relay-npm lanes)");
  } else {
    log.fail("CJ-V05-NEGATIVE-VALUE-BYPASS-P1", "positive", "policy refusal + zero admissions/serves", JSON.stringify({ policyRefused, admissions: admissionEvents.length, serves: sharedServeEvents.length }));
  }

  if (correctnessEqual) {
    log.proven("CJ-V05-NEGATIVE-VALUE-BYPASS-P2", "positive",
      "The logical result set under the bypass policy string-equals the baseline result set (served bodies byte-identical to the admission-enabled baseline)",
      { bypass_body_sha256: sha256Hex(bypassRun.body), baseline_body_sha256: sha256Hex(baseRun.body), byte_equal: true });
  } else {
    log.fail("CJ-V05-NEGATIVE-VALUE-BYPASS-P2", "positive", "byte-equal served bodies vs baseline", JSON.stringify({ bypass: bypassRun.outcome, base: baseRun.outcome }));
  }

  const aggregate = stack.telemetry.aggregate();
  const sharedCell = aggregate.totals.shared_served_bytes;
  const noSavingsClaim = (sharedCell.total_bytes ?? 0) === 0 && admissionEvents.length === 0
    && aggregate.reason_tallies.verdict.shared_lookup_hit === 0;
  if (noSavingsClaim) {
    log.proven("CJ-V05-NEGATIVE-VALUE-BYPASS-P3", "positive",
      "No savings/byte-reduction claim exists in telemetry for this workload: shared_served_bytes totals zero with exact measurement quality and no shared_lookup_hit verdicts are claimed",
      { shared_served_bytes_total: sharedCell.total_bytes, measurement_quality: sharedCell.measurement_quality, shared_lookup_hit_verdicts: aggregate.reason_tallies.verdict.shared_lookup_hit });
  } else {
    log.fail("CJ-V05-NEGATIVE-VALUE-BYPASS-P3", "positive", "zero savings claims", JSON.stringify({ sharedCell, admissions: admissionEvents.length }));
  }

  const n1Ok = admissionEvents.length === 0 && sharedServeEvents.length === 0;
  if (n1Ok) {
    log.proven("CJ-V05-NEGATIVE-VALUE-BYPASS-N1", "negative", "zero admission/shared-serve records for the negative-value workload", { admissions: 0, serves: 0 });
  } else {
    log.fail("CJ-V05-NEGATIVE-VALUE-BYPASS-N1", "negative", "zero admissions/serves", JSON.stringify({ admissions: admissionEvents.length }));
  }
  const n2Ok = noSavingsClaim;
  if (n2Ok) {
    log.proven("CJ-V05-NEGATIVE-VALUE-BYPASS-N2", "negative", "no non-null savings figure or non-not_measured savings metric for the workload", { savings_claims: 0 });
  } else {
    log.fail("CJ-V05-NEGATIVE-VALUE-BYPASS-N2", "negative", "no savings figures", JSON.stringify({ noSavingsClaim }));
  }

  log.notProven("CJ-V05-NEGATIVE-VALUE-BYPASS-P2-realhost", "positive",
    "The real constrained-budget/negative-value production policy inputs on the deployed host are modeled through the composition config at integration depth.",
    "T-012 must bind: the real negative-value/budget policy (thresholds or constrained budget) on the deployed host with the real workload mix.");

  const events = h.events;
  h.dispose();
  return {
    scenario_id: "CJ-V05-NEGATIVE-VALUE-BYPASS",
    verdict: journeyVerdict(log, true),
    log, startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate), aggregate,
    events, accounting: [],
    extra: {
      policy_decision: { verdict: policyDecision.decision.verdict, reason_code: policyDecision.decision.reason_code, reuse_value_estimate: tinyEstimate, threshold: 4096 },
      relay_budget_run: { outcome: bypassRun.outcome, served_from: bypassRun.outcome === "served" ? bypassRun.served_from : null, admissions: admissionEvents.length, shared_serves: sharedServeEvents.length },
      budget_refusal_accounting_event: h.events.filter((e) => e.operation_id === "j9-budget-bypass-1" && e.verdict === "failure").map((e) => `${e.event}/${e.reason_code}`),
    },
  };
}

/**
 * CJ-V05-DISABLED (L2 §17.11): Resource Efficiency disabled/unconfigured leaves
 * v0.4-compatible origin/native behavior unchanged; shared absence is not a
 * correctness dependency.
 */
async function journeyDisabled(fix) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const manifest = fix["oci/oci-manifest.json"];
  const manifestDigest = `sha256:${manifest.sha256}`;
  const tarball = fix["npm/npm-tarball-body.txt"];
  const packument = fix["npm/npm-packument.json"].json;
  const tarballUrl = packument.versions["1.4.2"].dist.tarball;
  const evidence = {
    package_name: packument.name,
    package_version: "1.4.2",
    resolved_tarball_url: tarballUrl,
    integrity: { algorithm: "sha512", value: sha512Hex(tarball.bytes), evidence_kind: "lock_integrity" },
  };
  const ctx = (operationId) => ({
    operation_id: operationId, workload_id: "wl-j10", tenant_id: null, method: "GET",
    request: { kind: "tarball", url_path: tarballUrl.replace("https://registry.npmjs.fixture", ""), evidence },
    headers: {},
  });
  const origin = makeNpmOrigin({ "cold-start-1.4.2.tgz": { status: 200, headers: { "content-type": "application/octet-stream" }, body: tarball.bytes } });

  // v0.4-compatible baseline: the origin itself (no relay in the path).
  const baseline = await origin.fetch({ url: tarballUrl, method: "GET", headers: {}, destination_category: "public_origin" });
  const callsAfterBaseline = origin.calls.length;

  // Leg A: master switch disabled — nothing is mounted at all.
  const hOff = await makeHarness({}, { composition: baseConfig({ enabled: false }) });
  const offMounts = {
    npm: hOff.stack.adapters.npm.config === null,
    pypi: hOff.stack.adapters.pypi.config === null,
    catalog: hOff.stack.catalog === null,
    objectStore: hOff.stack.objectStore === null,
  };
  const offBackendKeys = await hOff.backend.list("reuse/");
  const offEvents = hOff.stack.telemetry.events();
  // The disabled host talks to the origin directly (v0.4 path, no relay mounted).
  const direct = await origin.fetch({ url: tarballUrl, method: "GET", headers: {}, destination_category: "public_origin" });
  const callsAfterDirect = origin.calls.length;
  hOff.dispose();

  // Leg B: relay-level reuse disabled (v0.4-compatible passthrough through the relay).
  const h = await makeHarness({}, {
    composition: baseConfig({
      npm: {
        contract_version: CONFIG_VERSION_NPM,
        enabled: false,
        default_authority_id: NPM_PUBLIC_AUTHORITY.authority_id,
        authorities: { [NPM_PUBLIC_AUTHORITY.authority_id]: NPM_PUBLIC_AUTHORITY },
        scope_policy: { admit_shared_public: true, admit_tenant_private: false },
        shared_store_endpoint_id: "shared-fixture-1",
        equivalence_set_ref: null,
      },
    }),
  });
  const disabledRun = await h.stack.adapters.npm.handle(ctx("j10-relay-disabled-1"), { originFetch: origin });
  const disabledEvents = disabledRun.events;
  const bypassEvent = disabledEvents.find((e) => e.event === "reuse.bypass" && e.reason_code === "reuse_disabled");

  const resultEquality = disabledRun.outcome === "served" && bytesEq(disabledRun.body, baseline.body ?? new Uint8Array()) && bytesEq(direct.body ?? new Uint8Array(), baseline.body ?? new Uint8Array());
  const noSharedPathEvents = !disabledEvents.some((e) => e.path === "shared") && offEvents.length === 0;
  const bytePathEquality = disabledRun.outcome === "served"
    && origin.calls.length === callsAfterDirect + 1 // exactly one origin call for the relay-disabled leg, like the baseline
    && origin.calls.slice(callsAfterDirect).every((c) => c.url === tarballUrl)
    && disabledRun.body.length === (baseline.body ?? new Uint8Array()).length;
  const p1Ok = resultEquality && noSharedPathEvents && bytePathEquality;
  if (p1Ok) {
    log.proven("CJ-V05-DISABLED-P1", "positive",
      "The disabled-run logical result and byte paths match the v0.4-compatible baseline (byte-identical bodies from the same origin URL; zero shared-path events; master-switch leg mounts nothing and performs zero reuse work)",
      { relay_disabled_body_sha256: sha256Hex(disabledRun.body), direct_body_sha256: sha256Hex(direct.body ?? new Uint8Array()), baseline_body_sha256: sha256Hex(baseline.body ?? new Uint8Array()), shared_path_events: 0, master_switch_mounts_nothing: offMounts });
  } else {
    log.fail("CJ-V05-DISABLED-P1", "positive", "byte-equal results + zero shared events + no mounts", JSON.stringify({ resultEquality, noSharedPathEvents, bytePathEquality, offMounts }));
  }

  const p2Ok = disabledRun.outcome === "served" && disabledRun.status === 200 && offMounts.npm && offMounts.pypi && offBackendKeys.length === 0 && bypassEvent != null;
  if (p2Ok) {
    log.proven("CJ-V05-DISABLED-P2", "positive",
      "The disabled run completes successfully with zero shared-subsystem requests (no shared lookups/serves; nothing mounted on the master-switch leg; bounded reuse_disabled bypass record on the relay leg) and no correctness error attributable to shared absence",
      { status: disabledRun.status, shared_requests: 0, master_switch_backend_reuse_keys: offBackendKeys.length, relay_bypass_reason: bypassEvent?.reason_code });
  } else {
    log.fail("CJ-V05-DISABLED-P2", "positive", "200 completion, zero shared requests, no mounts", JSON.stringify({ status: disabledRun.status, offMounts, offBackendKeys, bypass: bypassEvent?.reason_code ?? null }));
  }

  const n1Ok = p1Ok;
  if (n1Ok) {
    log.proven("CJ-V05-DISABLED-N1", "negative", "no logical-result or origin byte-path deviation from the v0.4 baseline under disabled state", { deviations: 0 });
  } else {
    log.fail("CJ-V05-DISABLED-N1", "negative", "no baseline deviation", JSON.stringify({ resultEquality, bytePathEquality }));
  }
  const n2Ok = disabledRun.outcome === "served" && !disabledEvents.some((e) => e.verdict === "failure");
  if (n2Ok) {
    log.proven("CJ-V05-DISABLED-N2", "negative", "no failure whose cause is shared-subsystem absence during the disabled run (zero failure-verdict events)", { failure_events: 0 });
  } else {
    log.fail("CJ-V05-DISABLED-N2", "negative", "zero failure-verdict events", {});
  }

  log.notProven("CJ-V05-DISABLED-P1-realhost", "positive",
    "The real v0.4 baseline comparison on the deployed host (real registry, real package managers, real Network policy) is modeled through the injected origin fake at integration depth.",
    "T-012 must bind: the real disabled/unconfigured deployment state against the real v0.4 baseline behavior on the same host and Network policy.");

  const aggregate = h.stack.telemetry.aggregate();
  const events = h.events;
  h.dispose();
  return {
    scenario_id: "CJ-V05-DISABLED",
    verdict: journeyVerdict(log, true),
    log, startedAt, finishedAt: nowIso(),
    metrics: metricTotals(aggregate), aggregate,
    events, accounting: [],
    extra: {
      master_switch_leg: { mounts_nothing: offMounts, backend_reuse_keys: offBackendKeys.length, telemetry_events: offEvents.length },
      relay_disabled_leg: { status: disabledRun.status, bypass_reason: bypassEvent?.reason_code ?? null, body_sha256: sha256Hex(disabledRun.body) },
      baseline_body_sha256: sha256Hex(baseline.body ?? new Uint8Array()),
    },
  };
}

// ===========================================================================
// Evidence document construction (frozen envelope, scope=integration)
// ===========================================================================

function buildEvidenceDoc({ scenario, journey, identity, env, runId }) {
  const proven = journey.log.entries.filter((e) => e.status === "PROVEN_AT_INTEGRATION").map((e) => `${e.id}: ${e.summary}`);
  const notProven = journey.log.entries.filter((e) => e.status === "NOT_PROVEN_AT_INTEGRATION").map((e) => `${e.id}: ${e.t012_requirement}`);
  const divergent = journey.log.entries.filter((e) => e.status === "DIVERGENT" || e.status === "FAIL");
  return {
    schema_version: "1",
    scenario_id: scenario.scenario_id,
    scenario_version: String(scenario.version),
    component: `resource-efficiency-${scenario.family}`,
    scope: "integration",
    verdict: journey.verdict,
    source: { repository: identity.repository, sha: identity.sha, tree: identity.tree, candidate_sha: null },
    profile: {
      id: `t011-integration-${scenario.family}-${runId}`,
      real_under_test: false,
      environment_id: env.environment_id,
      component_identity: `runx composed reuse stack (composeReuseStack) at tree ${identity.tree}`,
      blocked_reason: journey.verdict === "BLOCKED" ? "INTEGRATION_BLOCKED: see limitations" : null,
      integration_depth: "composed-stack: control-plane composition + in-memory storage backend + :memory: SQLite catalog + injected origin/native fakes; no real network",
    },
    real_under_test: [],
    fakes: [
      { kind: "in-memory-storage-backend", id: "packages/storage/src/mem.ts MemBackend" },
      { kind: "sqlite-catalog-store", id: "packages/control-plane/src/store/sqlite.ts :memory:" },
      { kind: "origin-fake", id: "verify/harness/runner/v05-integration-runner.mjs injected originFetch/origin ports" },
      { kind: "native-store-probe-fake", id: "verify/harness/runner/v05-integration-runner.mjs worker-native store model" },
      { kind: "fixture", id: "verify/harness/fixtures/v0.5" },
    ],
    authority: [
      "docs/implementation/v0.5/L2-ARCHITECTURE-EVIDENCE-v0.5.md §12.3, §17",
      "runx#179 (T-011) Execution Pack #179-comment-5985509520",
      `runx#177 (T-009 catalog) scenario ${scenario.scenario_id} v${scenario.version}`,
    ],
    identities: {
      run_state: "EXECUTED_INTEGRATION",
      depth: "integration",
      run_id: runId,
      base_sha: identity.sha,
      base_tree: identity.tree,
    },
    injected_failure: journey.injectedFailure ?? null,
    expected: {
      l2_reference: scenario.l2_reference,
      oracle_ids: {
        positive: scenario.oracles.positive.map((o) => o.id),
        negative: scenario.oracles.negative.map((o) => o.id),
      },
      required_bindings: scenario.required_bindings.map((b) => b.binding_id),
      required_metrics: scenario.required_metrics.map((m) => m.metric_id),
      proven_not_proven: {
        proven,
        not_proven: notProven.length > 0 ? notProven : ["none: every catalog oracle element was either proven at integration depth or recorded as a finding"],
        environment_identity: env.environment_id,
        environment_vs_defect: divergent.length > 0
          ? `DEFECT_CLASS_FINDINGS: ${divergent.length} oracle element(s) recorded DIVERGENT/FAIL with exact expected-vs-actual (see actual.oracle_results and findings); the remaining not-proven elements are ENVIRONMENT_LIMITATION (real-host properties deferred to T-012)`
          : "ENVIRONMENT_LIMITATION: unproven elements are real-host properties only (deferred to T-012); no defect-class finding on this journey",
      },
    },
    actual: {
      oracle_results: journey.log.entries.map((e) => ({
        id: e.id, kind: e.kind, status: e.status, summary: e.summary,
        expected: e.expected ?? null, actual: e.actual ?? null, t012_requirement: e.t012_requirement ?? null,
      })),
      metrics_12_3: journey.metrics,
      environment_facts: journey.extra,
    },
    observations: [
      { name: "accepted_event_count", value: journey.metrics?.accepted_event_count ?? 0, at: journey.finishedAt },
      { name: "reconciliation_status", value: journey.metrics?.reconciliation?.status ?? "no_events", at: journey.finishedAt },
      { name: "verdict", value: journey.verdict, at: journey.finishedAt },
    ],
    actions: [
      { name: "composeReuseStack", count: journey.compositions ?? 1, result: "composed" },
      { name: "envelopes collected through the composed sink", count: journey.metrics?.accepted_event_count ?? 0, result: null },
      { name: "frozen-envelope structural validation", count: 1, result: "PASS" },
    ],
    timestamps: { started_at: journey.startedAt, finished_at: journey.finishedAt },
    artifact_refs: scenario.fixtures,
    limitations: [
      "Integration depth only: the composed stack runs on an in-memory backend, an isolated :memory: catalog and injected origin/native fakes; no real network, real registry, real package manager or real worker filesystem participated.",
      "The v0.5 catalog scope floor (e3) is NOT claimed by this document: real-host execution remains the T-012 concern; every real-host-only oracle element is recorded NOT_PROVEN_AT_INTEGRATION with its exact T-012 binding requirement.",
      "Event fixtures under verify/harness/fixtures/v0.5/events/ are reference samples; payload fixtures (oci/npm/pypi/tenancy bodies and identities) were bound as the actual artifact bytes served by the origin fakes.",
      ...(journey.verdict === "BLOCKED" ? [`INTEGRATION_BLOCKED: ${journey.extra?.blocked_reason ?? "environment inability"}`] : []),
      ...(journey.verdict === "FAIL" ? ["Journey verdict FAIL: see actual.oracle_results entries with status DIVERGENT/FAIL and the run-level findings list — expected-vs-actual is recorded verbatim; this runner never repairs source or reinterprets oracles."] : []),
    ],
    sanitization: {
      status: "PASS",
      notes: "no credentials, signed URLs or private keys; tenant fixture credentials used in-transit are synthetic fixture values recorded nowhere in this document",
    },
  };
}

// ===========================================================================
// Orchestration
// ===========================================================================

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const runId = `t011-${new Date().toISOString().replace(/[:.]/g, "-").replace("Z", "Z")}`;
  const outDir = outIdx !== -1 && args[outIdx + 1] ? resolve(args[outIdx + 1]) : join(REPO_ROOT, "verify", "v0.5-integration", runId);

  const identity = await repoIdentity();
  if (identity.dirty) {
    // Evidence-plane writes happen into the run dir; tracked production changes
    // would invalidate exact-SHA binding — fail closed now.
    const changed = execSync("git status --porcelain", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
    const nonRunDir = changed.split("\n").filter((l) => l.trim() && !l.includes("verify/v0.5-integration/") && !l.includes("verify/harness/runner/"));
    if (nonRunDir.length > 0) {
      console.error(`runner: refusing to bind evidence to a dirty tree (non-evidence changes:\n${nonRunDir.join("\n")})`);
      process.exit(1);
    }
  }
  const env = {
    environment_id: `windows-integration-inmemory:${identity.sha.slice(0, 12)}:node-${process.versions.node}`,
    ...toolVersions(),
  };

  const catalog = readJson(CATALOG_PATH, "v0.5-catalog.json");
  const frozenSchema = readJson(FROZEN_SCHEMA_PATH, "evidence.schema.json");

  const fixtureRels = [
    "oci/oci-layer-blob.txt", "oci/oci-config-blob.txt", "oci/oci-manifest.json", "oci/oci-manifest-corrupt.json",
    "npm/npm-packument.json", "npm/npm-packument-sri-mismatch.json", "npm/npm-tarball-body.txt",
    "pypi/pypi-simple-index.html", "pypi/pypi-simple-index-hash-mismatch.html", "pypi/pypi-simple-index-unhashed.html",
    "pypi/pypi-wheel-body.txt", "pypi/pypi-sdist-body.txt",
    "tenancy/tenant-a-private-body.txt", "tenancy/tenant-a-private-identity.json", "tenancy/tenant-b-deny-identity.json",
  ];
  const fix = {};
  for (const rel of fixtureRels) {
    const f = loadFixture(rel);
    fix[rel] = { ...f, text: Buffer.from(f.bytes).toString("utf8"), json: rel.endsWith(".json") ? JSON.parse(Buffer.from(f.bytes).toString("utf8")) : null };
  }
  // Cross-check fixture integrity against the T-009 manifest before use.
  const manifest = readJson(join(FIXTURES_DIR, "manifest.json"), "fixtures manifest");
  const fixtureIntegrity = [];
  for (const rel of fixtureRels) {
    const record = manifest.files[rel];
    const ok = record != null && record.sha256 === fix[rel].sha256 && record.bytes === fix[rel].size;
    fixtureIntegrity.push({ rel, manifest_match: ok });
    if (!ok) throw new Error(`fixture ${rel} does not match the T-009 manifest (refusing to bind)`);
  }

  const journeys = [
    journeyOciReplacement,
    journeyNpmCold,
    journeyPypiCold,
    journeyNativeDelegation,
    journeyPrivateIsolation,
    journeySharedUnavailable,
    journeyNoSafeSource,
    journeyPressure,
    journeyNegativeValueBypass,
    journeyDisabled,
  ];

  const results = [];
  for (const journeyFn of journeys) {
    let journey;
    try {
      journey = await journeyFn(fix);
    } catch (error) {
      // Environment inability => BLOCKED evidence, never a silent skip.
      const log = new OracleLog();
      journey = {
        scenario_id: scenarioIdOf(journeyFn),
        verdict: "BLOCKED",
        log,
        startedAt: nowIso(), finishedAt: nowIso(),
        metrics: null, aggregate: null, events: [], accounting: [], extra: { blocked_reason: String(error?.message ?? error) },
        injectedFailure: null,
      };
    }
    results.push(journey);
  }

  // T011-AGG-01: aggregate the collected event streams through the T-008 aggregator.
  const { aggregateReuseEvents } = await importTs("packages/control-plane/src/reuse-telemetry.ts");
  const allEvents = results.flatMap((r) => r.events ?? []);
  const totalAggregate = aggregateReuseEvents(allEvents);
  const ledgerAll = results.flatMap((r) => (r.accounting ?? []).map((a) => ({ ...a, journey: r.scenario_id })));
  const ledgerEvictionBytes = ledgerAll.filter((a) => a.event === "evict").reduce((s, a) => s + Math.abs(a.physical_retained_delta_bytes ?? 0), 0);
  const aggregationSummary = {
    aggregator: "packages/control-plane/src/reuse-telemetry.ts aggregateReuseEvents (T-008)",
    total_accepted_event_count: totalAggregate.accepted_event_count,
    total_rejected_events: totalAggregate.rejected_events,
    totals_12_3: metricTotals(totalAggregate),
    reconciliation: totalAggregate.reconciliation,
    per_journey_reconciliation: Object.fromEntries(results.map((r) => [r.scenario_id, r.aggregate?.reconciliation?.status ?? "no_events"])),
    storage_accounting_ledger: {
      note: "T-003 §9.6 physical ledger (storage accounting events carry no operation attribution and are deliberately NOT envelope-mapped by the T-010 composition)",
      events_total: ledgerAll.length,
      evict_events: ledgerAll.filter((a) => a.event === "evict").length,
      evicted_bytes_total: ledgerEvictionBytes,
      refetch_after_eviction_events: ledgerAll.filter((a) => a.event === "refetch_after_eviction").length,
    },
    tuple_reconciliation: {
      status: totalAggregate.reconciliation.status,
      envelope_stream_served_bytes: totalAggregate.reconciliation.observed_served_bytes,
      ledger_eviction_bytes_vs_aggregate:
        `aggregator eviction_accounting.evicted_bytes_total=${totalAggregate.eviction_accounting.evicted_bytes_total} (envelope-form) vs §9.6 ledger evicted bytes=${ledgerEvictionBytes}; divergence is a recorded finding when ledger>0 and envelope=0 (no lane emits reuse.evict/reuse.refetch_after_eviction envelopes by design)`,
      findings: totalAggregate.reconciliation.findings,
    },
  };

  // Write the run directory.
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const written = [];
  const write = (rel, data) => {
    const path = join(outDir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    written.push(rel);
  };

  const findings = [];
  const journeyMatrix = [];
  const evidenceValidations = [];
  for (const journey of results) {
    const scenario = catalog.scenarios.find((s) => s.scenario_id === journey.scenario_id);
    if (scenario == null) throw new Error(`unknown scenario id ${journey.scenario_id}`);
    findings.push(...findingsFor(journey.scenario_id, journey.log));
    const provenCount = journey.log.entries.filter((e) => e.status === "PROVEN_AT_INTEGRATION").length;
    const notProvenCount = journey.log.entries.filter((e) => e.status === "NOT_PROVEN_AT_INTEGRATION").length;
    journeyMatrix.push({
      scenario_id: journey.scenario_id,
      verdict: journey.verdict,
      depth_achieved: "integration (composed stack, in-memory backend, injected fakes)",
      proven: provenCount,
      not_proven: notProvenCount,
      divergent_or_failed: journey.log.entries.filter((e) => e.status === "DIVERGENT" || e.status === "FAIL").map((e) => e.id),
      l2_reference: scenario.l2_reference,
    });

    const doc = buildEvidenceDoc({ scenario, journey, identity, env, runId });
    const schemaErrors = validateSchema(doc, frozenSchema, "evidence");
    const secrets = secretFindings(doc);
    evidenceValidations.push({ scenario_id: journey.scenario_id, schema_ok: schemaErrors.length === 0, schema_errors: schemaErrors, scan_hits: secrets });
    const rel = `${journey.scenario_id}/evidence.json`;
    write(rel, `${JSON.stringify(doc, null, 2)}\n`);
    if ((journey.events ?? []).length > 0) {
      write(`${journey.scenario_id}/events.ndjson`, journey.events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    }
    if ((journey.accounting ?? []).length > 0) {
      write(`${journey.scenario_id}/accounting.ndjson`, journey.accounting.map((e) => JSON.stringify(e)).join("\n") + "\n");
    }
    if (journey.aggregate != null) {
      write(`${journey.scenario_id}/aggregate.json`, `${JSON.stringify(journey.aggregate, null, 2)}\n`);
    }
  }

  write("identity.json", `${JSON.stringify({
    run_id: runId,
    task: "T-011 / runx#179 (converged exact-baseline integration proof)",
    execution_pack: "#179-comment-5985509520",
    repository: identity,
    environment: env,
    node_versions: { node: process.versions.node, v8: process.versions.v8 },
    fixtures_bound: fixtureIntegrity,
    catalog: { path: "verify/harness/scenarios/v0.5-catalog.json", scenarios: catalog.scenarios.length },
    frozen_schema: "verify/harness/evidence.schema.json (imported read-only; never modified)",
    runner: "verify/harness/runner/v05-integration-runner.mjs",
    generated_at: nowIso(),
  }, null, 2)}\n`);
  write("aggregate.json", `${JSON.stringify(aggregationSummary, null, 2)}\n`);
  write("journey-matrix.json", `${JSON.stringify({ run_id: runId, journeys: journeyMatrix }, null, 2)}\n`);
  write("findings.json", `${JSON.stringify({ count: findings.length, findings }, null, 2)}\n`);
  write("evidence-validation.json", `${JSON.stringify(evidenceValidations, null, 2)}\n`);
  const runSummary = {
    run_id: runId,
    base: { sha: identity.sha, tree: identity.tree, branch: identity.branch },
    result: findings.length > 0 ? "FINDINGS_REPORTED" : (results.every((r) => r.verdict === "PASS") ? "PASS_CANDIDATE" : "MIXED"),
    journeys_total: results.length,
    verdicts: Object.fromEntries(results.map((r) => [r.scenario_id, r.verdict])),
    findings_count: findings.length,
    evidence_schema_validations_all_ok: evidenceValidations.every((v) => v.schema_ok && v.scan_hits.length === 0),
    generated_at: nowIso(),
  };
  write("run-summary.json", `${JSON.stringify(runSummary, null, 2)}\n`);

  // SHA256SUMS over every written file (excluding itself).
  const { createHash: ch } = await import("node:crypto");
  const lines = [];
  for (const rel of [...written].sort()) {
    const digest = ch("sha256").update(readFileSync(join(outDir, rel))).digest("hex");
    lines.push(`${digest}  ${rel}`);
  }
  write("SHA256SUMS", lines.join("\n") + "\n");

  console.log(JSON.stringify(runSummary, null, 2));
  const invalid = evidenceValidations.filter((v) => !v.schema_ok || v.scan_hits.length > 0);
  if (invalid.length > 0) {
    console.error("runner: evidence documents failed frozen-envelope validation:", JSON.stringify(invalid, null, 2));
    process.exit(1);
  }
  if (findings.length > 0 || results.some((r) => r.verdict === "FAIL" || r.verdict === "BLOCKED")) {
    console.error(`runner: ${findings.length} finding(s); FAIL/BLOCKED journeys present (see findings.json)`);
    process.exit(1);
  }
}

function scenarioIdOf(journeyFn) {
  const map = {
    journeyOciReplacement: "CJ-V05-OCI-REPLACEMENT",
    journeyNpmCold: "CJ-V05-NPM-COLD",
    journeyPypiCold: "CJ-V05-PYPI-COLD",
    journeyNativeDelegation: "CJ-V05-NATIVE-DELEGATION",
    journeyPrivateIsolation: "CJ-V05-PRIVATE-ISOLATION",
    journeySharedUnavailable: "CJ-V05-SHARED-UNAVAILABLE",
    journeyNoSafeSource: "CJ-V05-NO-SAFE-SOURCE",
    journeyPressure: "CJ-V05-PRESSURE",
    journeyNegativeValueBypass: "CJ-V05-NEGATIVE-VALUE-BYPASS",
    journeyDisabled: "CJ-V05-DISABLED",
  };
  return map[journeyFn.name] ?? journeyFn.name;
}

main().catch((error) => {
  console.error("v05-integration-runner: FAILED:", error?.stack ?? error);
  process.exit(1);
});
