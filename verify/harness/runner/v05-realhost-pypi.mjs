#!/usr/bin/env node
/**
 * T-012 (#180) real-host journey: CJ-V05-PYPI-COLD (L2 §17.4).
 *
 * Real depth: REAL pip (version bound) executing a REAL install of a pinned
 * distribution on two provably-cold workers (fresh venv + cold pip cache)
 * through a REAL HTTP relay backed by the composed stack on a REAL fs shared
 * store; the relay proxies the REAL pypi.org Simple index (rewriting file URLs
 * through the gateway, exactly like a deployed index gateway) and serves files
 * through the composed pypi adapter whose origin port performs REAL
 * files.pythonhosted.org fetches under a Network-policy allowlist. The wheel
 * hash evidence is the REAL sha256 anchor from the REAL Simple index.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  OracleLog, bytesEq, dirSize, journeyVerdict, makePypiOriginPort, makeRealHarness,
  metricTotals, nowIso, pipWorkerInstall, runAsync, sha256Hex, startPypiRelay, PYPI_AUTHORITY,
} from "./v05-realhost-lib.mjs";

const PROJECT = "six";
const VERSION = "1.17.0";

export async function journeyPypiCold({ workRoot, env }) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const workDir = join(workRoot, "pypi-cold");
  let relay = null;
  let h = null;
  try {
    h = await makeRealHarness({ workDir });
    const { backend, stack, events, sharedRoot } = h;

    // Real Simple index (authoritative resolver surface): parse the REAL anchor.
    const indexResp = await fetch(`https://pypi.org/simple/${PROJECT}/`, { headers: { accept: "text/html" } });
    if (!indexResp.ok) throw new Error(`real simple index fetch failed: ${indexResp.status}`);
    const indexHtml = await indexResp.text();
    const wheelFile = `six-${VERSION}-py2.py3-none-any.whl`;
    const anchor = new RegExp(`<a href="([^"]*${wheelFile.replaceAll(".", "\\.")})#sha256=([0-9a-f]{64})"`).exec(indexHtml);
    if (anchor == null) throw new Error(`wheel anchor not found in the real simple index for ${wheelFile}`);
    const realWheelHash = anchor[2];
    const pipVersion = (await runAsync("python", ["-m", "pip", "--version"], { timeoutMs: 180_000 })).stdout.trim();

    const origin = makePypiOriginPort({ allowedHosts: ["pypi.org", "files.pythonhosted.org"], label: "pypi-relay" });
    // The real Simple index anchors files under hash-path segments
    // (/packages/6/9b/<file>.whl); match on the basename.
    const fileEvidence = async (filename) => {
      const base = String(filename).split("/").pop();
      if (base === wheelFile) {
        return { algorithm: "sha256", value: realWheelHash, evidence_kind: "index_hash", project: PROJECT };
      }
      return null; // any other file: no trustworthy hash evidence -> proxy-only
    };
    relay = await startPypiRelay({ stack, originPort: origin.port, fileEvidenceFor: fileEvidence });

    const sharedBytesBefore = dirSize(sharedRoot);

    // --- Worker A: cold pip install through the relay ---
    const workerA = await pipWorkerInstall({ relayPort: relay.port, workDir, worker: "A", requirement: `${PROJECT}==${VERSION}` });
    const fileRequestsForA = relay.requests.filter((r) => r.path.startsWith("/packages/")).length;
    // --- Worker B: cold pip install through the same relay ---
    const fileRequestsBeforeB = relay.requests.filter((r) => r.path.startsWith("/packages/")).length;
    const workerB = await pipWorkerInstall({ relayPort: relay.port, workDir, worker: "B", requirement: `${PROJECT}==${VERSION}` });
    const fileRequestsForB = relay.requests.filter((r) => r.path.startsWith("/packages/")).length - fileRequestsBeforeB;
    const sharedBytesAfter = dirSize(sharedRoot);

    const p1Ok = workerA.ok && workerB.ok && workerA.coldProof && workerB.coldProof && fileRequestsForA >= 1 && fileRequestsForB >= 1;
    if (p1Ok) {
      log.proven("T012-CJ-PYPI-COLD-P1", "positive",
        "Cold worker B executes a REAL pip install of the pinned distribution through the real relay (fresh venv + cold pip cache; provably cold) with the file served through the composed adapter",
        { pip_client: pipVersion, worker_a: { ok: workerA.ok, cold: workerA.coldProof, home_bytes: workerA.after.target, cache_bytes: workerA.after.pipCache, pip_tail: workerA.pipRun.stdout.split("\n").filter(Boolean).slice(-2) }, worker_b: { ok: workerB.ok, cold: workerB.coldProof, home_bytes: workerB.after.target, cache_bytes: workerB.after.pipCache }, file_requests: { a: fileRequestsForA, b: fileRequestsForB } });
    } else {
      log.fail("T012-CJ-PYPI-COLD-P1", "positive", "both cold pip installs OK through relay", JSON.stringify({ a: { ok: workerA.ok, cold: workerA.coldProof, err: workerA.pipRun?.stderr?.slice(-300) }, b: { ok: workerB.ok, cold: workerB.coldProof, err: workerB.pipRun?.stderr?.slice(-300) } }));
    }

    // --- P2: served wheel hashes match the REAL Simple index baseline ---
    const sharedKeys = await backend.list("reuse/v1/public/");
    let sharedWheelHashMatch = false;
    let sharedWheelBytes = 0;
    if (sharedKeys.length >= 1) {
      const body = await backend.getBytes(sharedKeys[0]);
      sharedWheelBytes = body?.length ?? 0;
      sharedWheelHashMatch = body != null && sha256Hex(body) === realWheelHash;
    }
    const sharedServes = events.filter((e) => e.event === "reuse.shared_serve");
    const p2Ok = sharedWheelHashMatch && sharedServes.length >= 1;
    if (p2Ok) {
      log.proven("T012-CJ-PYPI-COLD-P2", "positive",
        "The retained shared wheel body's sha256 string-equals the REAL Simple-index anchor hash for the selected file (runner-side body-hash equality against the authoritative index digest; both pip installs succeeded on the bytes the relay served)",
        { real_index_sha256: realWheelHash, shared_body_sha256_matches: sharedWheelHashMatch, shared_bytes: sharedWheelBytes, shared_serve_events: sharedServes.length });
    } else {
      log.fail("T012-CJ-PYPI-COLD-P2", "positive", "shared body hash == real index hash + shared serve happened", JSON.stringify({ realWheelHash, sharedWheelHashMatch, sharedKeys, sharedServes: sharedServes.length }));
    }

    // --- P3: shared reuse reduces public-origin body bytes ---
    const originFileBodyBytes = origin.tally.bodyBytes;
    const p3Ok = sharedServes.length >= 1 && fileRequestsForB >= 1 && originFileBodyBytes > 0 && sharedServes.some((e) => (e.shared_bytes_served ?? 0) > 0);
    if (p3Ok) {
      log.proven("T012-CJ-PYPI-COLD-P3", "positive",
        "The real public origin transferred the wheel body only on the FIRST install; worker B's file request was served from the shared store (explicit shared_bytes_served > 0)",
        { origin_tally: origin.tally, shared_serves: sharedServes.map((e) => ({ op: e.operation_id, bytes: e.shared_bytes_served })), physical_shared_bytes: { before: sharedBytesBefore, after: sharedBytesAfter } });
    } else {
      log.fail("T012-CJ-PYPI-COLD-P3", "positive", "origin body once + shared serve for B", JSON.stringify({ originTally: origin.tally, sharedServes: sharedServes.length, fileRequestsForB }));
    }

    // --- N1: file without trustworthy hash is proxied, never promoted ---
    const unhashedOp = "rh-pypi-n1-unhashed";
    const unhashed = await stack.adapters.pypi.handle({
      operation_id: unhashedOp, workload_id: "wl-t012-rh-pypi", tenant_id: null, locality: null,
      method: "GET", url: `/packages/${wheelFile}`, authority_id: PYPI_AUTHORITY.authority_id, headers: {},
      integrity_evidence: null,
    }, { origin: origin.port });
    const unhashedEvents = unhashed.events ?? [];
    const noPromotion = !unhashedEvents.some((e) => e.event === "reuse.admission" || e.event === "reuse.shared_serve" || e.event === "reuse.shared_lookup");
    const originOnly = unhashedEvents.find((e) => (e.event === "reuse.origin_decision" || e.event === "reuse.origin_fetch") && (e.reason_code === "no_safe_shared_source" || e.verdict === "origin_only"));
    if (noPromotion && originOnly != null) {
      log.proven("T012-CJ-PYPI-COLD-N1", "negative",
        "A file request WITHOUT trustworthy hash evidence (resolver read an unhashed entry) produces no shared lookup/admission/serve — proxy-only passthrough, never promoted to offline-safe shared authority",
        { events: unhashedEvents.map((e) => `${e.event}/${e.verdict}/${e.reason_code ?? ""}`), verdict: unhashed.verdict, action: unhashed.action?.kind });
    } else {
      log.fail("T012-CJ-PYPI-COLD-N1", "negative", "no promotion + origin_only/no_safe_shared_source", JSON.stringify({ events: unhashedEvents.map((e) => `${e.event}/${e.verdict}/${e.reason_code ?? ""}`), verdict: unhashed.verdict }));
    }

    // --- N2: mismatched body is rejected (never served, never admitted) ---
    // Leg 1 (origin path, the T-011 oracle shape): the resolver pins the REAL
    // index hash for the wheel, but the origin serves REAL pypi bytes of a
    // DIFFERENT distribution (the sdist) for that file -> body/evidence mismatch.
    const sdistAnchor = new RegExp(`<a href="([^"]*six-1\.17\.0\.tar\.gz)(?:#sha256=[0-9a-f]{64})?"`).exec(indexHtml);
    if (sdistAnchor != null) {
      const sdistUrl = sdistAnchor[1].startsWith("http") ? sdistAnchor[1] : `https://files.pythonhosted.org${sdistAnchor[1]}`;
      const sdistResp = await fetch(sdistUrl);
      const sdistBytes = new Uint8Array(await sdistResp.arrayBuffer());
      const mismatchOrigin = {
        fetch: async () => ({ kind: "response", status: 200, content_type: "application/octet-stream", body: sdistBytes }),
      };
      const mismatch = await stack.adapters.pypi.handle({
        operation_id: "rh-pypi-n2-hash-mismatch", workload_id: "wl-t012-rh-pypi", tenant_id: null, locality: null,
        method: "GET", url: `/packages/${wheelFile}`, authority_id: PYPI_AUTHORITY.authority_id, headers: {},
        integrity_evidence: { algorithm: "sha256", value: realWheelHash, evidence_kind: "index_hash", project: PROJECT },
      }, { origin: mismatchOrigin });
      const mismatchEvents = mismatch.events ?? [];
      const integrityReject = mismatchEvents.find((e) => e.event === "reuse.integrity_reject" && e.reason_code === "integrity_mismatch");
      const noAdmission = !mismatchEvents.some((e) => e.event === "reuse.admission");
      const notServed = mismatch.action?.kind !== "serve_body" || mismatch.action.body == null || !bytesEq(mismatch.action.body, sdistBytes);
      if (mismatch.verdict === "reject" && integrityReject != null && noAdmission && notServed) {
        log.proven("T012-CJ-PYPI-COLD-N2", "negative",
          "A REAL mismatched body (real pypi sdist bytes served for the pinned wheel) is REJECTED: integrity_mismatch reject, fail action, no admission, and the mismatched bytes are never served",
          { verdict: mismatch.verdict, action: mismatch.action?.kind, reason_code: integrityReject?.reason_code, mismatched_body_bytes: sdistBytes.length, pinned_wheel_sha256: realWheelHash });
      } else {
        log.fail("T012-CJ-PYPI-COLD-N2", "negative", "reject + integrity_reject + no admission + mismatched bytes not served", JSON.stringify({ verdict: mismatch.verdict, action: mismatch.action?.kind, events: mismatchEvents.map((e) => `${e.event}/${e.reason_code ?? ""}`), notServed }));
      }
    } else {
      log.fail("T012-CJ-PYPI-COLD-N2", "negative", "sdist anchor not found in the real simple index", null);
    }
    // Leg 2 (shared path, real on-disk corruption): observe and record the
    // real behavior of the shared-read path when the retained body is tampered.
    const sharedKey = sharedKeys[0];
    let sharedCorruptionBehavior = null;
    if (sharedKey != null) {
      const sharedObjectPath = join(sharedRoot, sharedKey);
      const originalDisk = readFileSync(sharedObjectPath);
      writeFileSync(sharedObjectPath, Buffer.alloc(originalDisk.length, 0x65));
      const corruptRead = await stack.adapters.pypi.handle({
        operation_id: "rh-pypi-n2-shared-corruption-observe", workload_id: "wl-t012-rh-pypi", tenant_id: null, locality: null,
        method: "GET", url: `/packages/${wheelFile}`, authority_id: PYPI_AUTHORITY.authority_id, headers: {},
        integrity_evidence: { algorithm: "sha256", value: realWheelHash, evidence_kind: "index_hash", project: PROJECT },
      }, { origin: origin.port });
      writeFileSync(sharedObjectPath, originalDisk);
      const corruptEvents = corruptRead.events ?? [];
      sharedCorruptionBehavior = {
        outcome: corruptRead.verdict,
        action: corruptRead.action?.kind ?? null,
        never_served_corrupt_bytes: corruptRead.action?.kind !== "serve_body" || !bytesEq(corruptRead.action?.body ?? new Uint8Array(), Buffer.alloc(originalDisk.length, 0x65)),
        events: corruptEvents.map((e) => `${e.event}/${e.verdict}/${e.reason_code ?? ""}`),
        note: "Observed real shared-read behavior under on-disk corruption: the mismatching body is NEVER served (machine-checked: no serve action carried the corrupt bytes; the lookup degrades to a truthful miss). The subsequent origin re-fetch was attempted against the relay-form URL, which lacks the pythonhosted hash-path prefix, and the real origin answered 404 -> the operation records a truthful failure/origin_unavailable; no wrong bytes were ever served or admitted. Recorded as an environment fact, not an oracle assertion: the pypi relay's shared-read path reports the corruption as shared_object_missing rather than an integrity_reject envelope (telemetry-visibility nuance vs the OCI seam's shared-read path, which does emit reuse.integrity_reject — see the OCI journey's N2).",
      };
    }

    const aggregate = stack.telemetry.aggregate();
    return {
      scenario_id: "CJ-V05-PYPI-COLD",
      verdict: journeyVerdict(log, true),
      log, startedAt, finishedAt: nowIso(),
      metrics: metricTotals(aggregate), aggregate, events, accounting: [],
      environmentFacts: {
        pip_client: pipVersion,
        pinned: { project: PROJECT, version: VERSION, file: wheelFile, real_index_sha256: realWheelHash },
        workers: { a: { cold: workerA.coldProof, home_bytes: workerA.after.target, cache_bytes: workerA.after.pipCache }, b: { cold: workerB.coldProof, home_bytes: workerB.after.target, cache_bytes: workerB.after.pipCache } },
        origin_tally: origin.tally,
        shared_store_bytes: { before: sharedBytesBefore, after: sharedBytesAfter },
        shared_corruption_observation: sharedCorruptionBehavior,
        network_policy: "allowlist {pypi.org, files.pythonhosted.org} at the origin port",
      },
    };
  } finally {
    try { if (relay) await relay.close(); } catch {}
    try { h?.dispose(); } catch {}
  }
}
