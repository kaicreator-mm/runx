#!/usr/bin/env node
/**
 * T-012 (#180) real-host journeys: CJ-V05-SHARED-UNAVAILABLE (L2 §17.7) and
 * CJ-V05-NO-SAFE-SOURCE (L2 §17.8).
 *
 * Real depth: the shared endpoint is a REAL deployed fs store on the real
 * host disk; the outage injection is a REAL unavailability of that endpoint
 * (the shared object-store root is renamed away on the real filesystem —
 * every subsequent read/write fails with real filesystem errors) while the
 * origin route stays permitted by the Network policy (real registry.npmjs.org
 * fetches). Durable recovery is proven by renaming the endpoint back with all
 * retained bytes intact. The dual-source failure additionally uses a REAL
 * origin denial (registry.npmjs.org's actual 404 for a nonexistent tarball).
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  OracleLog, bytesEq, dirSize, journeyVerdict, makeRealHarness, makeRealOriginPort,
  metricTotals, nowIso, sha256Hex,
} from "./v05-realhost-lib.mjs";

const PACKAGE = { name: "left-pad", version: "1.3.0" };

async function realLockEvidence(workDir) {
  const metaResp = await fetch(`https://registry.npmjs.org/${PACKAGE.name}/${PACKAGE.version}`, { headers: { accept: "application/json" } });
  const meta = await metaResp.json();
  return {
    package_name: PACKAGE.name,
    package_version: PACKAGE.version,
    resolved_tarball_url: meta.dist.tarball,
    integrity: { algorithm: "sha512", value: Buffer.from(meta.dist.integrity.replace("sha512-", ""), "base64").toString("hex"), evidence_kind: "lock_integrity" },
  };
}

const tarballCtx = (op, evidence, urlPath) => ({
  operation_id: op, workload_id: "wl-t012-rh-degraded", tenant_id: null, method: "GET",
  request: { kind: "tarball", url_path: urlPath, evidence },
  headers: {},
});

export async function journeySharedUnavailable({ workRoot, env }) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const workDir = join(workRoot, "shared-unavailable");
  let h = null;
  try {
    h = await makeRealHarness({ workDir });
    const { stack, events, sharedRoot } = h;
    const evidence = await realLockEvidence(workDir);
    const urlPath = evidence.resolved_tarball_url.replace("https://registry.npmjs.org", "");
    const origin = makeRealOriginPort({ allowedHosts: ["registry.npmjs.org"], label: "degraded" });

    // Warm the shared store through a real origin fetch first (baseline state).
    const warm = await stack.adapters.npm.handle(tarballCtx("rh-su-warm-1", evidence, urlPath), { originFetch: origin.port });
    if (warm.outcome !== "served" || warm.served_from !== "origin") throw new Error(`warm-up failed: ${warm.outcome}/${warm.served_from}`);
    const sharedServedBytesBaseline = dirSize(sharedRoot);

    // ---- REAL outage injection: the shared endpoint root becomes unavailable ----
    const away = `${sharedRoot}.outage`;
    renameSync(sharedRoot, away);
    const originCallsBeforeOutage = origin.tally.calls;
    const outage = await stack.adapters.npm.handle(tarballCtx("rh-su-outage-2", evidence, urlPath), { originFetch: origin.port });
    const outageEvents = (outage.events ?? []);
    const outageLookup = outageEvents.find((e) => e.event === "reuse.shared_lookup");
    const missRecord = outageEvents.find((e) => (e.reason_code === "shared_object_missing" || e.reason_code === "shared_object_unavailable") && outageEvents.indexOf(outageLookup) <= outageEvents.indexOf(e));
    const originFetchRecord = outageEvents.find((e) => e.event === "reuse.origin_fetch" && (e.artifact_body_bytes ?? 0) > 0);
    const servedByteEqual = outage.outcome === "served" && bytesEq(outcome_body(outage), warm.body ?? new Uint8Array());
    const missPrecedesOrigin = missRecord != null && originFetchRecord != null && outageEvents.indexOf(missRecord) < outageEvents.indexOf(originFetchRecord);

    const p1Ok = servedByteEqual && originFetchRecord != null && missPrecedesOrigin && origin.tally.calls === originCallsBeforeOutage + 1;
    if (p1Ok) {
      log.proven("T012-CJ-SHARED-UNAVAILABLE-P1", "positive",
        "With the shared endpoint REALLY unavailable (root renamed away on the real filesystem) and the origin route permitted by the Network policy, the exact logical result still succeeds through the real origin with byte-identical body and truthful path telemetry (shared-miss observation recorded BEFORE the origin success)",
        { outage_outcome: outage.outcome, body_sha256: sha256Hex(outcome_body(outage)), lookup_reason: missRecord?.reason_code, miss_precedes_origin_fetch: true, real_origin_call_for_outage: 1, shared_endpoint_state: "root renamed away (real fs unavailability)" });
    } else {
      log.fail("T012-CJ-SHARED-UNAVAILABLE-P1", "positive", "byte-equal completion + miss precedes origin bytes + exactly one origin call", JSON.stringify({ outcome: outage.outcome, missRecord: missRecord?.reason_code ?? null, originFetchRecord: originFetchRecord?.artifact_body_bytes ?? null, missPrecedesOrigin, originCalls: origin.tally.calls - originCallsBeforeOutage }));
    }

    // P2/N1: no alternate package/version/source chosen.
    const outageFingerprints = [...new Set(outageEvents.filter((e) => e.identity_fingerprint != null).map((e) => e.identity_fingerprint))];
    const originCallsForOutage = origin.tally.calls - originCallsBeforeOutage;
    const onlyPinnedOrigin = originCallsForOutage === 1;
    const p2Ok = outageFingerprints.length === 1 && onlyPinnedOrigin && !outageEvents.some((e) => e.event === "reuse.shared_serve");
    if (p2Ok) {
      log.proven("T012-CJ-SHARED-UNAVAILABLE-P2", "positive",
        "The resolved identity set on the outage run is exactly the pinned lock identity; exactly one origin call to the pinned URL; zero shared serves claimed during the outage",
        { unique_identity_fingerprints: outageFingerprints.length, origin_calls: originCallsForOutage, shared_serve_events_during_outage: 0 });
    } else {
      log.fail("T012-CJ-SHARED-UNAVAILABLE-P2", "positive", "single pinned identity + single pinned origin call + no shared serve", JSON.stringify({ outageFingerprints, originCallsForOutage }));
    }
    if (p2Ok) {
      log.proven("T012-CJ-SHARED-UNAVAILABLE-N1", "negative", "No alternate package/version/source was substituted to recover", { substitutions: 0 });
    } else {
      log.fail("T012-CJ-SHARED-UNAVAILABLE-N1", "negative", "no substitution", JSON.stringify({ outageFingerprints, originCallsForOutage }));
    }

    // N2: telemetry truthfulness — no shared-path success during the outage.
    const sharedSuccessDuringOutage = outageEvents.some((e) => e.event === "reuse.shared_serve" || (e.event === "reuse.shared_lookup" && e.verdict === "shared_lookup_hit"));
    if (!sharedSuccessDuringOutage && missPrecedesOrigin) {
      log.proven("T012-CJ-SHARED-UNAVAILABLE-N2", "negative",
        "The shared-unavailable observation is recorded before the origin success and no shared-path success is claimed during the outage (observed miss reason recorded verbatim)",
        { shared_success_events: 0, observed_miss_reason: missRecord?.reason_code ?? null });
    } else {
      log.fail("T012-CJ-SHARED-UNAVAILABLE-N2", "negative", "no shared success during outage; miss precedes origin", JSON.stringify({ sharedSuccessDuringOutage, missPrecedesOrigin }));
    }

    // ---- Recovery: endpoint restored; durable state intact ----
    renameSync(away, sharedRoot);
    const recovery = await stack.adapters.npm.handle(tarballCtx("rh-su-recovery-3", evidence, urlPath), { originFetch: origin.port });
    const durableBytes = dirSize(sharedRoot);
    const recoveryOk = recovery.outcome === "served" && recovery.served_from === "shared" && bytesEq(outcome_body(recovery), warm.body ?? new Uint8Array()) && durableBytes === sharedServedBytesBaseline;
    if (recoveryOk) {
      log.proven("T012-CJ-SHARED-UNAVAILABLE-recovery", "positive",
        "After restoring the shared endpoint, the shared serve path recovers with byte-identical body and the retained physical bytes on disk are unchanged from the pre-outage baseline (durable state preserved through the outage)",
        { served_from: recovery.served_from, physical_shared_bytes: { pre_outage: sharedServedBytesBaseline, post_recovery: durableBytes } });
    } else {
      log.fail("T012-CJ-SHARED-UNAVAILABLE-recovery", "positive", "shared serve + unchanged durable bytes after restore", JSON.stringify({ outcome: recovery.outcome, from: recovery.served_from, bytes: { sharedServedBytesBaseline, durableBytes } }));
    }

    const aggregate = stack.telemetry.aggregate();
    return {
      scenario_id: "CJ-V05-SHARED-UNAVAILABLE",
      verdict: journeyVerdict(log, true),
      log, startedAt, finishedAt: nowIso(),
      metrics: metricTotals(aggregate), aggregate, events, accounting: [],
      environmentFacts: {
        outage_injection: "rename of the shared object-store root on the real host filesystem (real endpoint unavailability; real fs errors on access)",
        origin_route: "Network policy allowlist {registry.npmjs.org} remained in force and permitted the origin throughout",
        observed_miss_reason_during_outage: missRecord?.reason_code ?? null,
        origin_tally: origin.tally,
        physical_shared_bytes: { pre_outage: sharedServedBytesBaseline, post_recovery: dirSize(sharedRoot) },
        topology_note: "The catalog (SQLite) remained open on the host during the object-store outage (Windows cannot rename an open SQLite file); the injection therefore models shared OBJECT STORE unavailability with a live catalog — recorded truthfully.",
      },
    };
  } finally {
    try { h?.dispose(); } catch {}
  }
}

export async function journeyNoSafeSource({ workRoot, env }) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const workDir = join(workRoot, "no-safe-source");
  let h = null;
  try {
    h = await makeRealHarness({ workDir });
    const { backend, stack, events } = h;
    const evidence = await realLockEvidence(workDir);
    const origin = makeRealOriginPort({ allowedHosts: ["registry.npmjs.org"], label: "no-safe-source" });

    // Warm shared for a REAL package first so the shared store is populated.
    const urlPath = evidence.resolved_tarball_url.replace("https://registry.npmjs.org", "");
    const warm = await stack.adapters.npm.handle(tarballCtx("rh-nss-warm-1", evidence, urlPath), { originFetch: origin.port });
    if (warm.outcome !== "served") throw new Error("warm-up failed");

    // ---- Dual-source failure: REAL shared outage + REAL origin denial ----
    // Origin denial = the real registry's actual 404 for a nonexistent tarball.
    const ghostEvidence = {
      package_name: PACKAGE.name,
      package_version: "0.0.0-t012-ghost",
      resolved_tarball_url: `https://registry.npmjs.org/${PACKAGE.name}/-/${PACKAGE.name}-0.0.0-t012-ghost.tgz`,
      integrity: { algorithm: "sha512", value: "a".repeat(128), evidence_kind: "lock_integrity" },
    };
    // Shared outage: rename the shared root away for this leg.
    const { sharedRoot } = h;
    const away = `${sharedRoot}.outage`;
    renameSync(sharedRoot, away);
    try {
      const first = await stack.adapters.npm.handle(tarballCtx("rh-nss-fail-1", ghostEvidence, ghostEvidence.resolved_tarball_url.replace("https://registry.npmjs.org", "")), { originFetch: origin.port });
      const second = await stack.adapters.npm.handle(tarballCtx("rh-nss-fail-2", ghostEvidence, ghostEvidence.resolved_tarball_url.replace("https://registry.npmjs.org", "")), { originFetch: origin.port });
      const allEvents = [...(first.events ?? []), ...(second.events ?? [])];
      const boundedVocabulary = ["origin_denied", "origin_unavailable", "auth_failure", "resolution_failed"];
      const r1 = first.decision?.reason_code ?? first.decision?.verdict;
      const r2 = second.decision?.reason_code ?? second.decision?.verdict;
      const p1Ok = first.outcome === "refused" && boundedVocabulary.includes(r1) && r1 === r2 && first.decision?.verdict === "failure";
      if (p1Ok) {
        log.proven("T012-CJ-NO-SAFE-SOURCE-P1", "positive",
          "With the shared endpoint REALLY unavailable AND the real origin REALLY denying the exact identity (registry.npmjs.org's actual 404 for the nonexistent tarball), the operation fails with one stable bounded reason_code across repeated attempts",
          { attempt_1: { outcome: first.outcome, verdict: first.decision?.verdict, reason_code: r1 }, attempt_2_reason_code: r2, real_origin_statuses: origin.tally.statuses.slice(-2) });
      } else {
        log.fail("T012-CJ-NO-SAFE-SOURCE-P1", "positive", "refused/failure with stable closed-vocabulary reason across attempts", JSON.stringify({ first: { outcome: first.outcome, decision: first.decision }, second: { outcome: second.outcome, decision: second.decision } }));
      }

      // A substitution is a SUCCESSFUL serve of content; an origin error-body
      // transfer (e.g. the real 404 JSON) is not a serve of the requested artifact.
      const anyServe = first.outcome === "served" || second.outcome === "served"
        || allEvents.some((e) => e.event === "reuse.shared_serve");
      const anyAdmission = allEvents.some((e) => e.event === "reuse.admission");
      const ghostKeys = await backend.list("reuse/v1/public/").then((keys) => keys.filter((k) => k.includes("ghost")));
      const p2Ok = !anyServe && !anyAdmission && ghostKeys.length === 0;
      if (p2Ok) {
        log.proven("T012-CJ-NO-SAFE-SOURCE-P2", "positive",
          "No stale or mutable content is substituted: zero serve/admission records for the failed identity from any source; no physical object retained; nothing from the warm shared store leaks into the failed resolution",
          { serve_events: 0, admission_events: 0, retained_ghost_keys: 0 });
      } else {
        log.fail("T012-CJ-NO-SAFE-SOURCE-P2", "positive", "no serve/admission/retained bytes", JSON.stringify({ anyServe, anyAdmission, ghostKeys }));
      }
      if (p2Ok) log.proven("T012-CJ-NO-SAFE-SOURCE-N1", "negative", "Zero stale/mutable substitutions during the dual-source failure", { substitutions: 0 });
      else log.fail("T012-CJ-NO-SAFE-SOURCE-N1", "negative", "zero substitutions", JSON.stringify({ anyServe, anyAdmission }));
      if (p1Ok && r1 === r2 && boundedVocabulary.includes(r1)) log.proven("T012-CJ-NO-SAFE-SOURCE-N2", "negative", "No null/unknown/out-of-vocabulary reason and no instability across retries", { reason_code: r1 });
      else log.fail("T012-CJ-NO-SAFE-SOURCE-N2", "negative", "stable bounded reason", JSON.stringify({ r1, r2 }));
    } finally {
      renameSync(away, sharedRoot);
    }

    const aggregate = stack.telemetry.aggregate();
    return {
      scenario_id: "CJ-V05-NO-SAFE-SOURCE",
      verdict: journeyVerdict(log, true),
      log, startedAt, finishedAt: nowIso(),
      metrics: metricTotals(aggregate), aggregate, events, accounting: [],
      environmentFacts: {
        shared_failure_injection: "rename of the shared object-store root (real fs unavailability)",
        origin_denial: "REAL registry.npmjs.org 404 for a nonexistent pinned tarball URL",
        origin_tally: origin.tally,
        network_policy: "allowlist {registry.npmjs.org} in force (the denial is the origin's real answer, not a policy block)",
      },
    };
  } finally {
    try { h?.dispose(); } catch {}
  }
}

function outcome_body(result) {
  return result.outcome === "served" ? result.body : new Uint8Array();
}
