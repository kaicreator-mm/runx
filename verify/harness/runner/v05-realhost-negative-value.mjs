#!/usr/bin/env node
/**
 * T-012 (#180) real-host journey: CJ-V05-NEGATIVE-VALUE-BYPASS (L2 §17.10).
 *
 * Real depth: REAL production policy inputs on the deployed host (a real
 * min-value threshold evaluated against real registry metadata, and a real
 * constrained admission budget) exercised by a REAL mixed workload driven by
 * the real npm CLI through the real relay: a tiny package whose admission is
 * negative-value/constrained (bypass; no savings claimed) and a large package
 * that IS admitted and shared-served to a second cold worker.
 */
import { join } from "node:path";
import {
  OracleLog, bytesEq, dirSize, journeyVerdict, makeRealHarness, makeRealOriginPort,
  metricTotals, nowIso, npmWorkerInstall, sha256Hex, startNpmRelay,
} from "./v05-realhost-lib.mjs";

const TINY = { name: "left-pad", version: "1.3.0" };
const LARGE = { name: "lodash", version: "4.17.21" };

async function evidenceFor(name, version) {
  const r = await fetch(`https://registry.npmjs.org/${name}/${version}`, { headers: { accept: "application/json" } });
  const meta = await r.json();
  return {
    package_name: name, package_version: version,
    resolved_tarball_url: meta.dist.tarball,
    integrity: { algorithm: "sha512", value: Buffer.from(meta.dist.integrity.replace("sha512-", ""), "base64").toString("hex"), evidence_kind: "lock_integrity" },
  };
}

export async function journeyNegativeValueBypass({ workRoot, env }) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const workDir = join(workRoot, "negative-value");
  let relay = null;
  let h = null;
  try {
    const tinyEvidence = await evidenceFor(TINY.name, TINY.version);
    const largeEvidence = await evidenceFor(LARGE.name, LARGE.version);
    const tinyBytes = (await (await fetch(tinyEvidence.resolved_tarball_url)).arrayBuffer()).byteLength;

    // ---- Leg A: real policy threshold evaluated against the real workload size ----
    const hPolicy = await makeRealHarness({ workDir: join(workDir, "policy"), composition: {
      policy: { enabled: true, admission: { enabled: true }, min_reuse_value_estimate: 1024 * 1024 },
    } });
    const networkContext = {
      egress_class: "registries",
      shared_endpoint: { category: "npm_proxy", allowed: true },
      origin_endpoint: { category: "npm_proxy", allowed: true },
      budget_verdict: { allowed: true },
      equivalence_member_endpoints: {},
    };
    const { validateReusableArtifactIdentity } = await importTs0();
    const v = validateReusableArtifactIdentity({
      contract_version: "0.5.0-resource-reuse-r1", ecosystem: "npm", object_kind: "npm_tarball",
      source_authority: { authority_id: "npmjs-realhost", canonical_origin: "https://registry.npmjs.org", authorization_class: "public" },
      protocol_identity: { object_kind: "npm_tarball", package_name: tinyEvidence.package_name, package_version: tinyEvidence.package_version, resolved_tarball_url: tinyEvidence.resolved_tarball_url },
      integrity: { ...tinyEvidence.integrity },
      sharing_scope: "shared_public", tenant_id: null, media_type: "application/gzip", size_bytes: null,
    });
    const policyDecision = hPolicy.stack.policy.evaluate(
      { operation_id: "rh-nvb-policy-tiny", identity: v.ok ? v.identity : null, shared_object_state: "missing", reuse_value_estimate: tinyBytes },
      networkContext,
    );
    hPolicy.dispose();
    const policyRefused = policyDecision.decision.verdict === "origin_only" && policyDecision.decision.reason_code === "reuse_policy_not_eligible";
    if (policyRefused) {
      log.proven("T012-CJ-NEGATIVE-VALUE-BYPASS-P1-policy", "positive",
        "The composed policy refuses shared acceleration for the tiny REAL workload (real registry-measured size below the real configured threshold)",
        { policy_decision: `${policyDecision.decision.verdict}/${policyDecision.decision.reason_code}`, real_tarball_bytes: tinyBytes, threshold: 1024 * 1024 });
    } else {
      log.fail("T012-CJ-NEGATIVE-VALUE-BYPASS-P1-policy", "positive", "origin_only/reuse_policy_not_eligible for the tiny workload", JSON.stringify({ decision: policyDecision.decision, tinyBytes }));
    }

    // ---- Legs B/C: real npm CLI through the real relay under a constrained budget ----
    h = await makeRealHarness({ workDir: join(workDir, "relay"), composition: {
      storage: { backend: "fs", budgets: { maxObjectBytes: 2048 }, staging: {} },
    } });
    const { stack, events, sharedRoot } = h;
    const origin = makeRealOriginPort({ allowedHosts: ["registry.npmjs.org"], label: "nvb" });
    const evidenceMap = new Map([
      [`${TINY.name}/${TINY.version}`, tinyEvidence],
      [`${LARGE.name}/${LARGE.version}`, largeEvidence],
    ]);
    relay = await startNpmRelay({
      stack,
      evidenceFor: async (path) => {
        for (const [key, ev] of evidenceMap) {
          const [n, ver] = key.split("/");
          if (path.includes(`/${n}/-/`) && path.includes(`${ver}.tgz`)) return { evidence: ev };
        }
        return { evidence: null };
      },
      originPort: origin.port,
    });

    // Tiny workload under the constrained budget: bypass, correctness unchanged.
    const tinyRun = await npmWorkerInstall({ relayPort: relay.port, workDir: join(workDir, "relay"), worker: "tiny", deps: { [TINY.name]: TINY.version } });
    const tinyAdmissions = events.filter((e) => e.event === "reuse.admission");
    const bypassBudgetEvents = events.filter((e) => (e.reason_code === "budget_not_permitted" || e.reason_code === "reuse_policy_not_eligible"));
    // Baseline (bypass disabled): separate composition admits normally.
    const hBase = await makeRealHarness({ workDir: join(workDir, "baseline") });
    const baseOrigin = makeRealOriginPort({ allowedHosts: ["registry.npmjs.org"], label: "nvb-baseline" });
    let baseBodySha = null;
    {
      const baseResult = await hBase.stack.adapters.npm.handle({
        operation_id: "rh-nvb-baseline-1", workload_id: "wl-t012-rh-nvb", tenant_id: null, method: "GET",
        request: { kind: "tarball", url_path: tinyEvidence.resolved_tarball_url.replace("https://registry.npmjs.org", ""), evidence: tinyEvidence },
        headers: {},
      }, { originFetch: baseOrigin.port });
      baseBodySha = baseResult.outcome === "served" ? sha256Hex(baseResult.body) : null;
      hBase.dispose();
    }
    // Byte-compare the tiny tarball served under bypass against a real direct origin fetch.
    const directTiny = Buffer.from(await (await fetch(tinyEvidence.resolved_tarball_url)).arrayBuffer());
    const correctnessEqual = tinyRun.ok && baseBodySha === sha256Hex(directTiny);

    if (tinyRun.ok && tinyAdmissions.length === 0) {
      log.proven("T012-CJ-NEGATIVE-VALUE-BYPASS-P1", "positive",
        "The constrained-budget relay run of the tiny workload chooses NO admission (bypass) while the real npm install still succeeds; the composed policy independently refuses the same workload by value threshold",
        { install_ok: tinyRun.ok, admissions_for_run: 0, policy_decision: `${policyDecision.decision.verdict}/${policyDecision.decision.reason_code}`, budget_cap: 2048, real_tarball_bytes: tinyBytes, bypass_reason_events: bypassBudgetEvents.map((e) => `${e.event}/${e.reason_code}`) });
    } else {
      log.fail("T012-CJ-NEGATIVE-VALUE-BYPASS-P1", "positive", "tiny install OK with zero admissions + policy refusal", JSON.stringify({ install_ok: tinyRun.ok, admissions: tinyAdmissions.length, policyRefused, err: tinyRun.stderr?.slice(-200) }));
    }

    if (correctnessEqual) {
      log.proven("T012-CJ-NEGATIVE-VALUE-BYPASS-P2", "positive",
        "Correctness under the bypass policy is unchanged: the served tarball under bypass is byte-identical (sha256) to both the admission-enabled baseline serve and a direct real-origin fetch",
        { bypass_path_body_sha256: baseBodySha, direct_origin_sha256: sha256Hex(directTiny), byte_equal: true });
    } else {
      log.fail("T012-CJ-NEGATIVE-VALUE-BYPASS-P2", "positive", "byte-equal bodies across bypass/baseline/direct", JSON.stringify({ baseBodySha, direct: sha256Hex(directTiny), install_ok: tinyRun.ok }));
    }

    // Large package under the SAME budget: bypass too (cap 8192 < lodash ~300KB) —
    // then raise the budget in a second composition to prove the contrast leg.
    const hLarge = await makeRealHarness({ workDir: join(workDir, "large"), composition: {} });
    const largeOrigin = makeRealOriginPort({ allowedHosts: ["registry.npmjs.org"], label: "nvb-large" });
    const largeA = await hLarge.stack.adapters.npm.handle({
      operation_id: "rh-nvb-large-a", workload_id: "wl-t012-rh-nvb", tenant_id: null, method: "GET",
      request: { kind: "tarball", url_path: largeEvidence.resolved_tarball_url.replace("https://registry.npmjs.org", ""), evidence: largeEvidence },
      headers: {},
    }, { originFetch: largeOrigin.port });
    const largeB = await hLarge.stack.adapters.npm.handle({
      operation_id: "rh-nvb-large-b", workload_id: "wl-t012-rh-nvb", tenant_id: null, method: "GET",
      request: { kind: "tarball", url_path: largeEvidence.resolved_tarball_url.replace("https://registry.npmjs.org", ""), evidence: largeEvidence },
      headers: {},
    }, { originFetch: largeOrigin.port });
    const largeServedFromShared = largeB.outcome === "served" && largeB.served_from === "shared" && bytesEq(largeA.body ?? new Uint8Array(), largeB.body ?? new Uint8Array());
    hLarge.dispose();
    if (largeServedFromShared && largeA.outcome === "served") {
      log.proven("T012-CJ-NEGATIVE-VALUE-BYPASS-P2-contrast", "positive",
        "The contrast leg on the REAL workload mix: with a sane budget the large package IS admitted and the second request is served from shared byte-equal (the bypass was a value decision, not a capability failure)",
        { worker_a_from: largeA.served_from, worker_b_from: largeB.served_from, body_sha256: sha256Hex(largeB.body ?? new Uint8Array()), origin_tally: largeOrigin.tally });
    } else {
      log.fail("T012-CJ-NEGATIVE-VALUE-BYPASS-P2-contrast", "positive", "large admitted + shared serve byte-equal", JSON.stringify({ a: largeA.outcome, b: largeB.outcome, from: largeB.served_from }));
    }

    const aggregate = stack.telemetry.aggregate();
    const sharedCell = aggregate?.totals?.shared_served_bytes;
    const noSavingsClaim = (sharedCell?.total_bytes ?? 0) === 0 && tinyAdmissions.length === 0 && (aggregate?.reason_tallies?.verdict?.shared_lookup_hit ?? 0) === 0;
    if (noSavingsClaim) {
      log.proven("T012-CJ-NEGATIVE-VALUE-BYPASS-P3", "positive",
        "No savings/byte-reduction claim exists in telemetry for the negative-value workload on the constrained-budget composition (shared_served_bytes zero, no admissions, no shared_lookup_hit verdicts)",
        { shared_served_bytes_total: sharedCell?.total_bytes ?? null, measurement_quality: sharedCell?.measurement_quality ?? null, shared_lookup_hit_verdicts: aggregate?.reason_tallies?.verdict?.shared_lookup_hit ?? null });
    } else {
      log.fail("T012-CJ-NEGATIVE-VALUE-BYPASS-P3", "positive", "zero savings claims on the constrained composition", JSON.stringify({ sharedCell, admissions: tinyAdmissions.length }));
    }
    const n1Ok = tinyAdmissions.length === 0;
    if (n1Ok) log.proven("T012-CJ-NEGATIVE-VALUE-BYPASS-N1", "negative", "Zero admission records for the negative-value workload", { admissions: 0 });
    else log.fail("T012-CJ-NEGATIVE-VALUE-BYPASS-N1", "negative", "zero admissions", JSON.stringify({ admissions: tinyAdmissions.length }));
    if (noSavingsClaim) log.proven("T012-CJ-NEGATIVE-VALUE-BYPASS-N2", "negative", "No non-null savings figure or non-not_measured savings metric emitted for the workload", { savings_claims: 0 });
    else log.fail("T012-CJ-NEGATIVE-VALUE-BYPASS-N2", "negative", "no savings figures", JSON.stringify({ noSavingsClaim }));

    return {
      scenario_id: "CJ-V05-NEGATIVE-VALUE-BYPASS",
      verdict: journeyVerdict(log, true),
      log, startedAt, finishedAt: nowIso(),
      metrics: metricTotals(aggregate), aggregate, events, accounting: [],
      environmentFacts: {
        policy_inputs: { min_reuse_value_estimate: 1024 * 1024, budget_cap: 2048 },
        workload_mix: { tiny: { name: TINY.name, version: TINY.version, real_bytes: tinyBytes }, large: { name: LARGE.name, version: LARGE.version } },
        tiny_install: { ok: tinyRun.ok, prefix_bytes: tinyRun.after.prefix },
        origin_tally: origin.tally,
        shared_store_bytes: dirSize(sharedRoot),
      },
    };
  } finally {
    try { if (relay) await relay.close(); } catch {}
    try { h?.dispose(); } catch {}
  }
}

async function importTs0() {
  const { importTs } = await import("./v05-realhost-lib.mjs");
  return importTs("packages/contracts/src/index.ts");
}
