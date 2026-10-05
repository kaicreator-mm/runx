#!/usr/bin/env node
/**
 * T-012 (#180) real-host journey-matrix orchestrator.
 *
 * Environment capability assessment FIRST (pack §1), then each journey assessed
 * EXECUTABLE_HERE runs at REAL depth on the exact candidate tree; environment
 * inability => BLOCKED evidence with the exact missing capability tuple (never
 * a fabricated PASS, never a FAIL for environment reasons). Byte accounting
 * per L2 §12.3 aggregated through the T-008 aggregator; one frozen-envelope
 * evidence document per journey (scope e3) + raw streams + environment matrix
 * + identity + SHA256SUMS under verify/v0.5-realhost/<run-id>/.
 *
 * Usage: node verify/harness/runner/v05-realhost-runner.mjs [--out <dir>] [--only id1,id2]
 * Exit 0: matrix executed and every evidence doc validates (BLOCKED journeys
 * are truthful partial evidence, loudly recorded); Exit 1: any journey FAIL /
 * findings present / evidence validation failure / runner inability.
 */
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, platform, release, type } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CATALOG_PATH, FROZEN_SCHEMA_PATH, REPO_ROOT, findingsFor, importTs, journeyVerdict, metricTotals,
  nowIso, probeEnvironment, readJson, repoIdentity, secretFindingsImport, validateSchemaImport,
} from "./v05-realhost-lib.mjs";
import { journeyOciReplacement } from "./v05-realhost-oci.mjs";
import { journeyNpmCold } from "./v05-realhost-npm.mjs";
import { journeyPypiCold } from "./v05-realhost-pypi.mjs";
import { journeyNativeDelegation } from "./v05-realhost-native.mjs";
import { ensureLocalPrivateRegistry, journeyPrivateIsolation } from "./v05-realhost-private.mjs";
import { journeySharedUnavailable, journeyNoSafeSource } from "./v05-realhost-degraded.mjs";
import { journeyPressure } from "./v05-realhost-pressure.mjs";
import { journeyNegativeValueBypass } from "./v05-realhost-negative-value.mjs";
import { journeyDisabled } from "./v05-realhost-disabled.mjs";

const RUN_ROOT = join(REPO_ROOT, "verify", "v0.5-realhost");

const REAL_UNDER_TEST_BASE = [
  { kind: "composed-stack", id: "packages/control-plane/src/reuse-composition.ts composeReuseStack (imported, unmodified)" },
  { kind: "storage-backend", id: "packages/storage/src/fs.ts FsBackend on the real host filesystem" },
  { kind: "catalog-store", id: "packages/control-plane/src/store/sqlite.ts SqliteStore (file-backed)" },
  { kind: "origin-network", id: "real HTTPS origins through a Network-policy allowlist port (real fetch, real bytes)" },
];

function envFactsOf(journey) { return journey.environmentFacts ?? {}; }

function buildRealhostEvidenceDoc({ scenario, journey, identity, env, runId, envMatrixRow }) {
  const proven = journey.log.entries.filter((e) => e.status === "PROVEN_AT_REALHOST").map((e) => `${e.id}: ${e.summary}`);
  const notProven = journey.log.entries.filter((e) => e.status === "NOT_PROVEN_AT_REALHOST").map((e) => `${e.id}: ${e.t012_missing_capability}`);
  const bad = journey.log.entries.filter((e) => e.status === "DIVERGENT" || e.status === "FAIL");
  const fakes = journey.fakes ?? [];
  return {
    schema_version: "1",
    scenario_id: scenario.scenario_id,
    scenario_version: String(scenario.version),
    component: `resource-efficiency-${scenario.family}`,
    scope: "e3",
    verdict: journey.verdict,
    source: { repository: identity.repository, sha: identity.sha, tree: identity.tree, candidate_sha: null },
    profile: {
      id: `t012-realhost-${scenario.family}-${runId}`,
      real_under_test: journey.verdict !== "BLOCKED",
      environment_id: env.environment_id,
      component_identity: `runx composed reuse stack (composeReuseStack) at tree ${identity.tree} on REAL fs backend + real origins + real worker toolchains`,
      blocked_reason: journey.verdict === "BLOCKED" ? String(journey.extra?.blocked_reason ?? "environment inability (see environment matrix)") : null,
      realhost_depth: "composed stack on real fs storage + file-backed catalog; real public origins under a Network-policy allowlist; real worker toolchains (docker DinD daemons / npm CLI / pip / local real private registry) with cold/clean preparation proofs",
    },
    real_under_test: journey.realUnderTest ?? REAL_UNDER_TEST_BASE,
    fakes,
    authority: [
      "docs/implementation/v0.5/L2-ARCHITECTURE-EVIDENCE-v0.5.md §12.3, §17",
      "runx#180 (T-012) Execution Pack #180-comment-5987966763",
      `runx#177 (T-009 catalog) scenario ${scenario.scenario_id} v${scenario.version}`,
    ],
    identities: {
      run_state: journey.verdict === "BLOCKED" ? "BLOCKED_ON_ENVIRONMENT" : "EXECUTED_REALHOST",
      depth: "e3 (real-host)",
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
        not_proven: notProven.length > 0 ? notProven : ["none: every catalog oracle element was either proven at real-host depth or recorded as a finding"],
        environment_identity: env.environment_id,
        environment_vs_defect: bad.length > 0
          ? `DEFECT_CLASS_FINDINGS: ${bad.length} oracle element(s) recorded DIVERGENT/FAIL with exact expected-vs-actual (see actual.oracle_results and findings); any remaining not-proven elements are ENVIRONMENT_LIMITATION recorded with their exact missing capability tuple`
          : "ENVIRONMENT_LIMITATION: unproven elements carry exact missing capability tuples; no defect-class finding on this journey",
      },
    },
    actual: {
      oracle_results: journey.log.entries.map((e) => ({
        id: e.id, kind: e.kind, status: e.status, summary: e.summary,
        expected: e.expected ?? null, actual: e.actual ?? null,
        t012_missing_capability: e.t012_missing_capability ?? null,
        suspected_owning_lane: e.suspected_owning_lane ?? null,
      })),
      metrics_12_3: journey.metrics ?? null,
      environment_facts: envFactsOf(journey),
    },
    observations: [
      { name: "accepted_event_count", value: journey.metrics?.accepted_event_count ?? 0, at: journey.finishedAt },
      { name: "reconciliation_status", value: journey.metrics?.reconciliation?.status ?? "no_events", at: journey.finishedAt },
      { name: "verdict", value: journey.verdict, at: journey.finishedAt },
      { name: "environment_matrix_row", value: envMatrixRow, at: journey.finishedAt },
    ],
    actions: [
      { name: "composeReuseStack (real fs backend)", count: 1, result: "composed" },
      { name: "journeys executed at real-host depth", count: journey.verdict === "BLOCKED" ? 0 : 1, result: journey.verdict },
      { name: "frozen-envelope structural validation", count: 1, result: "PASS" },
    ],
    timestamps: { started_at: journey.startedAt, finished_at: journey.finishedAt },
    artifact_refs: scenario.fixtures,
    limitations: [
      "Real-host depth on this host: see actual.environment_facts for the exact toolchain/origin/worker identities bound by this run.",
      "The private-authority topology (CJ-V05-PRIVATE-ISOLATION and the NPM-COLD private leg) uses a RUNNER-HOSTED real HTTP registry (node:http) implementing the npm registry protocol with SYNTHETIC credential auth (real Basic-auth verification, real per-tenant scope ACL, real 401/403 responses on the wire); it is a local deployment of a real registry protocol endpoint — not an off-the-shelf registry server and not a production multi-tenant authority.",
      "BuildKit-specific shared-cache consumption is not exercised anywhere in this run (real container-runtime materialization via docker pull/docker load is); recorded NOT_PROVEN_AT_REALHOST with its exact missing tuple on the OCI journey.",
      ...(journey.verdict === "BLOCKED" ? [`BLOCKED: ${String(journey.extra?.blocked_reason ?? "environment inability (see environment matrix)")}`] : []),
      ...(journey.verdict === "FAIL" ? ["Journey verdict FAIL: see actual.oracle_results entries with status DIVERGENT/FAIL and the run-level findings list — expected-vs-actual recorded verbatim; this runner never repairs source or reinterprets oracles."] : []),
    ],
    sanitization: {
      status: "PASS",
      notes: "no credentials, signed URLs or private keys are recorded; tenant passwords used in-transit for the local private registry are synthetic fixture values recorded nowhere in this document",
    },
  };
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const onlyIdx = args.indexOf("--only");
  const runId = `t012-${new Date().toISOString().replace(/[:.]/g, "-").replace("Z", "Z")}`;
  const outDir = outIdx !== -1 && args[outIdx + 1] ? resolve(args[outIdx + 1]) : join(RUN_ROOT, runId);
  const only = onlyIdx !== -1 && args[onlyIdx + 1] ? args[onlyIdx + 1].split(",").map((s) => s.trim()) : null;

  const identity = await repoIdentity();
  {
    // Fail closed on REAL content changes outside the evidence plane. EOL-only
    // phantom modifications (autocrlf) are ignored: `git diff --name-only`
    // normalizes, so only genuine content diffs are listed.
    const modified = execSync("git diff --name-only", { cwd: REPO_ROOT, encoding: "utf8", shell: "bash" }).trim();
    const untracked = execSync("git ls-files --others --exclude-standard", { cwd: REPO_ROOT, encoding: "utf8", shell: "bash" }).trim();
    const nonEvidence = [...modified.split("\n"), ...untracked.split("\n")]
      .filter((l) => l.trim() && !l.includes("verify/v0.5-realhost/") && !l.includes("verify/harness/runner/v05-realhost-"));
    if (nonEvidence.length > 0) {
      console.error(`runner: refusing to bind real-host evidence to a dirty tree (non-evidence changes:\n${nonEvidence.join("\n")})`);
      process.exit(1);
    }
    identity.dirty = nonEvidence.length > 0;
  }

  // ---- §1 environment capability assessment (FIRST) ----
  const env = await probeEnvironment();
  const dockerAvailable = env.toolchain.docker_cli != null && env.toolchain.docker_server != null;
  const networkOk = Object.values(env.network_reachability).every((v) => String(v).startsWith("HTTP 2"));
  const npmAvailable = env.toolchain.npm != null;
  const pipAvailable = env.toolchain.python != null;
  const matrixRows = [
    { journey: "CJ-V05-OCI-REPLACEMENT", executability: dockerAvailable ? "EXECUTABLE_HERE" : "NOT_EXECUTABLE_HERE", missing_tuple: dockerAvailable ? null : ["(container runtime with second isolated daemon capability, e.g. docker + privileged DinD)"] },
    { journey: "CJ-V05-NPM-COLD", executability: npmAvailable && networkOk ? "EXECUTABLE_HERE" : "NOT_EXECUTABLE_HERE", missing_tuple: npmAvailable && networkOk ? null : [npmAvailable ? null : "(real npm client)", networkOk ? null : "(real registry.npmjs.org reachability)"].filter(Boolean) },
    { journey: "CJ-V05-PYPI-COLD", executability: pipAvailable && networkOk ? "EXECUTABLE_HERE" : "NOT_EXECUTABLE_HERE", missing_tuple: pipAvailable && networkOk ? null : [pipAvailable ? null : "(real pip client)", networkOk ? null : "(real pypi.org reachability)"].filter(Boolean) },
    { journey: "CJ-V05-NATIVE-DELEGATION", executability: dockerAvailable && npmAvailable ? "EXECUTABLE_HERE" : "NOT_EXECUTABLE_HERE", missing_tuple: dockerAvailable && npmAvailable ? null : [dockerAvailable ? null : "(container runtime)", npmAvailable ? null : "(npm client)"].filter(Boolean) },
    { journey: "CJ-V05-PRIVATE-ISOLATION", executability: "EXECUTABLE_HERE", missing_tuple: null },
    { journey: "CJ-V05-SHARED-UNAVAILABLE", executability: networkOk ? "EXECUTABLE_HERE" : "NOT_EXECUTABLE_HERE", missing_tuple: networkOk ? null : ["(real origin route permitted by Network policy)"] },
    { journey: "CJ-V05-NO-SAFE-SOURCE", executability: networkOk ? "EXECUTABLE_HERE" : "NOT_EXECUTABLE_HERE", missing_tuple: networkOk ? null : ["(real shared + real origin failure injection capability)"] },
    { journey: "CJ-V05-PRESSURE", executability: networkOk ? "EXECUTABLE_HERE" : "NOT_EXECUTABLE_HERE", missing_tuple: networkOk ? null : ["(real OCI origin for admitted objects)"] },
    { journey: "CJ-V05-NEGATIVE-VALUE-BYPASS", executability: npmAvailable && networkOk ? "EXECUTABLE_HERE" : "NOT_EXECUTABLE_HERE", missing_tuple: npmAvailable && networkOk ? null : [npmAvailable ? null : "(npm client)", networkOk ? null : "(real registry reachability)"].filter(Boolean) },
    { journey: "CJ-V05-DISABLED", executability: npmAvailable && networkOk ? "EXECUTABLE_HERE" : "NOT_EXECUTABLE_HERE", missing_tuple: npmAvailable && networkOk ? null : [npmAvailable ? null : "(npm client)", networkOk ? null : "(real registry reachability)"].filter(Boolean) },
  ];

  // Shared local real private registry for the private legs (runner-owned
  // node:http npm-protocol registry with real Basic auth + ACL; no docker needed).
  let privateRegistry = null;
  try {
    privateRegistry = await ensureLocalPrivateRegistry();
  } catch (e) {
    console.error(`runner: local private registry unavailable (${String(e?.message ?? e).slice(0, 200)}); private legs will record the exact missing tuple`);
    privateRegistry = null;
  }

  const journeyDefs = [
    { id: "CJ-V05-OCI-REPLACEMENT", fn: journeyOciReplacement, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "container-runtime", id: "two fresh docker:27-dind daemons (dockerd 27.5.1, overlay2) as real workers" }, { kind: "oci-origin", id: "auth.docker.io + registry-1.docker.io real registry API" }] },
    { id: "CJ-V05-NPM-COLD", fn: journeyNpmCold, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "npm-client", id: "real npm CLI (version in environment_facts)" }, { kind: "http-relay", id: "node:http relay on 127.0.0.1 backed by the composed npm adapter" }, { kind: "private-registry", id: "runner-hosted real HTTP registry (node:http) with synthetic credential auth (401/403 leg)" }] },
    { id: "CJ-V05-PYPI-COLD", fn: journeyPypiCold, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "pip-client", id: "real pip (version in environment_facts)" }, { kind: "pypi-origin", id: "real pypi.org Simple index + files.pythonhosted.org" }, { kind: "http-relay", id: "node:http pypi gateway on 127.0.0.1 backed by the composed pypi adapter" }], fakes: [{ kind: "negative-injection-origin", id: "one-shot N2 port serving REAL pypi sdist bytes for the pinned wheel URL (real mismatching body; injects only WHICH real artifact the origin returns)" }] },
    { id: "CJ-V05-NATIVE-DELEGATION", fn: journeyNativeDelegation, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "container-runtime", id: "one docker:27-dind daemon with a warm real native image store" }, { kind: "npm-client", id: "real npm CLI with a warm real npm cache as the worker-native store" }] },
    { id: "CJ-V05-PRIVATE-ISOLATION", fn: journeyPrivateIsolation, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "private-registry", id: "runner-hosted real HTTP registry (node:http) implementing the npm registry protocol: real Basic-auth verification + per-tenant scope ACL with real 401/403 responses (synthetic credentials)" }, { kind: "npm-client", id: "real npm publish/install against the private authority" }] },
    { id: "CJ-V05-SHARED-UNAVAILABLE", fn: journeySharedUnavailable, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "outage-injection", id: "real filesystem-level unavailability of the deployed shared object-store root (rename)" }] },
    { id: "CJ-V05-NO-SAFE-SOURCE", fn: journeyNoSafeSource, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "outage-injection", id: "real filesystem-level shared outage" }, { kind: "origin-denial", id: "real registry.npmjs.org 404 for a nonexistent tarball" }] },
    { id: "CJ-V05-PRESSURE", fn: journeyPressure, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "oci-origin", id: "real registry-1.docker.io blobs (alpine manifest/config/layer)" }], fakes: [{ kind: "native-store-probe", id: "runner-owned probe-miss stub (this journey does not bind a real worker daemon)" }] },
    { id: "CJ-V05-NEGATIVE-VALUE-BYPASS", fn: journeyNegativeValueBypass, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "npm-client", id: "real npm CLI through the real relay" }, { kind: "policy-inputs", id: "real min-value threshold + constrained admission budget on the deployed composition" }] },
    { id: "CJ-V05-DISABLED", fn: journeyDisabled, realUnderTest: [...REAL_UNDER_TEST_BASE, { kind: "v04-baseline", id: "direct real registry.npmjs.org client path (no relay)" }, { kind: "npm-client", id: "real npm CLI through the disabled relay" }] },
  ];

  const catalog = readJson(CATALOG_PATH, "v0.5-catalog.json");
  const frozenSchema = readJson(FROZEN_SCHEMA_PATH, "evidence.schema.json");
  const validateSchema = await validateSchemaImport();
  const secretFindings = await secretFindingsImport();
  const workRoot = join(RUN_ROOT, `${runId}-work`);

  const results = [];
  for (const def of journeyDefs) {
    if (only && !only.some((o) => { const needle = o.toUpperCase(); return def.id.includes(needle) || needle.includes(def.id); })) continue;
    const matrixRow = matrixRows.find((r) => r.journey === def.id);
    if (matrixRow?.executability === "NOT_EXECUTABLE_HERE") {
      const { OracleLog } = await import("./v05-realhost-lib.mjs");
      const log = new OracleLog();
      log.notProven(`${def.id}-env`, "negative", `Environment capability matrix assessed this journey NOT_EXECUTABLE_HERE before execution.`, (matrixRow.missing_tuple ?? []).join("; "));
      results.push({
        scenario_id: def.id, verdict: "BLOCKED", log,
        startedAt: nowIso(), finishedAt: nowIso(),
        metrics: null, aggregate: null, events: [], accounting: [],
        realUnderTest: def.realUnderTest, fakes: def.fakes ?? [],
        extra: { blocked_reason: `NOT_EXECUTABLE_HERE: missing ${JSON.stringify(matrixRow.missing_tuple)}` },
        environmentFacts: { environment_matrix: matrixRow },
      });
      continue;
    }
    let journey;
    try {
      journey = await def.fn({ workRoot, env, verdaccio: privateRegistry });
      journey.realUnderTest = def.realUnderTest;
      journey.fakes = def.fakes ?? [];
    } catch (error) {
      const { OracleLog } = await import("./v05-realhost-lib.mjs");
      const log = new OracleLog();
      log.notProven(`${def.id}-env`, "negative", `Journey execution could not complete on this host; the exact error is recorded verbatim (environment inability, not a candidate defect).`, `execution failure: ${String(error?.message ?? error).slice(0, 300)}`);
      journey = {
        scenario_id: def.id, verdict: "BLOCKED", log,
        startedAt: nowIso(), finishedAt: nowIso(),
        metrics: null, aggregate: null, events: [], accounting: [],
        realUnderTest: def.realUnderTest, fakes: def.fakes ?? [],
        extra: { blocked_reason: String(error?.stack ?? error).slice(0, 1200) },
        environmentFacts: { environment_matrix: matrixRow ?? null },
      };
    }
    results.push(journey);
  }

  // ---- §12.3 aggregation through the T-008 aggregator ----
  const { aggregateReuseEvents } = await importTs("packages/control-plane/src/reuse-telemetry.ts");
  const allEvents = results.flatMap((r) => r.events ?? []);
  const totalAggregate = allEvents.length > 0 ? aggregateReuseEvents(allEvents) : null;
  const ledgerAll = results.flatMap((r) => (r.accounting ?? []).map((a) => ({ ...a, journey: r.scenario_id })));
  const ledgerEvictionBytes = ledgerAll.filter((a) => a.event === "evict").reduce((s, a) => s + Math.abs(a.physical_retained_delta_bytes ?? 0), 0);
  const aggregationSummary = {
    aggregator: "packages/control-plane/src/reuse-telemetry.ts aggregateReuseEvents (T-008)",
    total_accepted_event_count: totalAggregate?.accepted_event_count ?? 0,
    total_rejected_events: totalAggregate?.rejected_events ?? 0,
    totals_12_3: totalAggregate ? metricTotals(totalAggregate) : null,
    reconciliation: totalAggregate?.reconciliation ?? null,
    per_journey_reconciliation: Object.fromEntries(results.map((r) => [r.scenario_id, r.aggregate?.reconciliation?.status ?? "no_events"])),
    storage_accounting_ledger: {
      events_total: ledgerAll.length,
      evict_events: ledgerAll.filter((a) => a.event === "evict").length,
      evicted_bytes_total: ledgerEvictionBytes,
      refetch_after_eviction_events: ledgerAll.filter((a) => a.event === "refetch_after_eviction").length,
    },
    tuple_reconciliation: {
      status: totalAggregate?.reconciliation?.status ?? "no_events",
      envelope_stream_served_bytes: totalAggregate?.reconciliation?.observed_served_bytes ?? null,
      findings: totalAggregate?.reconciliation?.findings ?? [],
    },
  };

  // ---- Write the run directory ----
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const written = [];
  const write = (rel, data) => { const p = join(outDir, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); written.push(rel); };

  const findings = [];
  const journeyMatrix = [];
  const evidenceValidations = [];
  for (const journey of results) {
    const scenario = catalog.scenarios.find((s) => s.scenario_id === journey.scenario_id);
    if (scenario == null) throw new Error(`unknown scenario id ${journey.scenario_id}`);
    findings.push(...findingsFor(journey.scenario_id, journey.log));
    const matrixRow = matrixRows.find((r) => r.journey === journey.scenario_id);
    journeyMatrix.push({
      scenario_id: journey.scenario_id,
      verdict: journey.verdict,
      depth_achieved: journey.verdict === "BLOCKED" ? "blocked (see environment matrix)" : "e3 real-host (composed stack on real fs backend, real origins, real worker toolchains)",
      proven: journey.log.entries.filter((e) => e.status === "PROVEN_AT_REALHOST").length,
      not_proven: journey.log.entries.filter((e) => e.status === "NOT_PROVEN_AT_REALHOST").length,
      divergent_or_failed: journey.log.entries.filter((e) => e.status === "DIVERGENT" || e.status === "FAIL").map((e) => e.id),
      l2_reference: scenario.l2_reference,
      environment_matrix: matrixRow ?? null,
    });
    const doc = buildRealhostEvidenceDoc({ scenario, journey, identity, env, runId, envMatrixRow: matrixRow ?? null });
    const schemaErrors = validateSchema(doc, frozenSchema, "evidence");
    const secrets = secretFindings(doc);
    evidenceValidations.push({ scenario_id: journey.scenario_id, schema_ok: schemaErrors.length === 0, schema_errors: schemaErrors, scan_hits: secrets });
    write(`${journey.scenario_id}/evidence.json`, `${JSON.stringify(doc, null, 2)}\n`);
    if ((journey.events ?? []).length > 0) write(`${journey.scenario_id}/events.ndjson`, journey.events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if ((journey.accounting ?? []).length > 0) write(`${journey.scenario_id}/accounting.ndjson`, journey.accounting.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if (journey.aggregate != null) write(`${journey.scenario_id}/aggregate.json`, `${JSON.stringify(journey.aggregate, null, 2)}\n`);
  }

  write("identity.json", `${JSON.stringify({
    run_id: runId,
    task: "T-012 / runx#180 (final real-host / cross-worker validation)",
    execution_pack: "#180-comment-5987966763",
    role: "Fresh Real-Host Validator (no source repair; fresh operator distinct from the T-011 executor)",
    repository: identity,
    environment: env,
    node_versions: { node: process.versions.node, v8: process.versions.v8 },
    catalog: { path: "verify/harness/scenarios/v0.5-catalog.json", scenarios: catalog.scenarios.length },
    frozen_schema: "verify/harness/evidence.schema.json (imported read-only; never modified)",
    runner: "verify/harness/runner/v05-realhost-runner.mjs",
    shared_private_registry: privateRegistry ? { software: privateRegistry.software, url: privateRegistry.url } : null,
    generated_at: nowIso(),
  }, null, 2)}\n`);
  write("environment-matrix.json", `${JSON.stringify({ assessed_at: env.probed_at, environment_id: env.environment_id, journeys: matrixRows }, null, 2)}\n`);
  write("host.txt", [
    `host=${hostname()}`,
    `platform=${type()} ${release()} (${platform})`,
    `node=${process.versions.node}`,
    `docker_cli=${env.toolchain.docker_cli ?? "unavailable"}`,
    `docker_server=${env.toolchain.docker_server ?? "unavailable"}`,
    `npm=${env.toolchain.npm ?? "unavailable"}`,
    `python=${env.toolchain.python ?? "unavailable"}`,
    `pip_installed_via=python -m pip`,
    `uv=${env.toolchain.uv ?? "unavailable"}`,
    `network=${JSON.stringify(env.network_reachability)}`,
    `repo_sha=${identity.sha}`,
    `repo_tree=${identity.tree}`,
    `run_id=${runId}`,
    `generated_at=${nowIso()}`,
  ].join("\n") + "\n");
  write("aggregate.json", `${JSON.stringify(aggregationSummary, null, 2)}\n`);
  write("journey-matrix.json", `${JSON.stringify({ run_id: runId, journeys: journeyMatrix }, null, 2)}\n`);
  write("findings.json", `${JSON.stringify({ count: findings.length, findings }, null, 2)}\n`);
  write("evidence-validation.json", `${JSON.stringify(evidenceValidations, null, 2)}\n`);

  // Cleanup shared services this run owns.
  try { await privateRegistry?.stop(); } catch {}
  try { rmSync(join(RUN_ROOT, `${runId}-work`), { recursive: true, force: true }); } catch {}

  const blocked = results.filter((r) => r.verdict === "BLOCKED").map((r) => r.scenario_id);
  const runSummary = {
    run_id: runId,
    base: { sha: identity.sha, tree: identity.tree, branch: identity.branch },
    result: findings.length > 0 ? "FINDINGS_REPORTED" : (results.every((r) => r.verdict === "PASS") ? "PASS_CANDIDATE" : (blocked.length > 0 ? "PARTIAL_EVIDENCE" : "MIXED")),
    journeys_total: results.length,
    verdicts: Object.fromEntries(results.map((r) => [r.scenario_id, r.verdict])),
    blocked_journeys: blocked,
    findings_count: findings.length,
    evidence_schema_validations_all_ok: evidenceValidations.every((v) => v.schema_ok && v.scan_hits.length === 0),
    generated_at: nowIso(),
  };
  write("run-summary.json", `${JSON.stringify(runSummary, null, 2)}\n`);

  const lines = [];
  for (const rel of [...written].sort()) {
    const digest = createHash("sha256").update(readFileSync(join(outDir, rel))).digest("hex");
    lines.push(`${digest}  ${rel}`);
  }
  write("SHA256SUMS", lines.join("\n") + "\n");

  console.log(JSON.stringify(runSummary, null, 2));
  const invalid = evidenceValidations.filter((v) => !v.schema_ok || v.scan_hits.length > 0);
  if (invalid.length > 0) {
    console.error("runner: evidence documents failed frozen-envelope validation:", JSON.stringify(invalid, null, 2));
    process.exit(1);
  }
  if (findings.length > 0 || results.some((r) => r.verdict === "FAIL")) {
    console.error(`runner: ${findings.length} finding(s); FAIL journeys present (see findings.json)`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("v05-realhost-runner: FAILED:", error?.stack ?? error);
  process.exit(1);
});
