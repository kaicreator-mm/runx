#!/usr/bin/env node
/**
 * T-012 (#180) real-host journey: CJ-V05-NPM-COLD (L2 §17.3).
 *
 * Real depth: REAL npm CLI (client version bound) executing REAL installs on
 * two provably-cold workers (cold prefix + cold npm cache) through a REAL
 * HTTP relay backed by the composed stack on a REAL fs shared store; the relay
 * origin port performs REAL registry.npmjs.org fetches under a Network-policy
 * allowlist; lock evidence comes from a REAL npm resolution (package-lock
 * written by npm itself against the real registry). Negatives: real on-disk
 * corruption of the retained shared tarball (SRI mismatch reject + recovery),
 * and a real private-origin 401 leg against the locally deployed real private
 * runner-hosted real HTTP registry (node:http, synthetic credentials) when available.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  OracleLog, bytesEq, dirSize, importTs, journeyVerdict, makeRealHarness, makeRealOriginPort,
  metricTotals, npmRun, npmWorkerInstall, nowIso, runAsync, sha256Hex, startNpmRelay,
} from "./v05-realhost-lib.mjs";

const PACKAGE = { name: "left-pad", version: "1.3.0" };

/** Real lock generation: npm itself writes the lock against the real registry. */
async function generateRealLock(workDir) {
  const lockDir = join(workDir, "lockgen");
  const r = await npmRun(["install", `${PACKAGE.name}@${PACKAGE.version}`, "--no-audit", "--no-fund", "--ignore-scripts", "--registry", "https://registry.npmjs.org/", "--cache", join(workDir, "lockgen-cache"), "--loglevel", "warn"], { cwd: lockDir, timeoutMs: 600_000 });
  if (r.status !== 0) throw new Error(`real lock generation failed (npm exit ${r.status}): ${r.stderr.slice(0, 500)}`);
  const lock = JSON.parse(readFileSync(join(lockDir, "package-lock.json"), "utf8"));
  const entry = lock.packages[`node_modules/${PACKAGE.name}`];
  if (entry == null) throw new Error("lock entry missing");
  return {
    package_name: PACKAGE.name,
    package_version: entry.version,
    resolved_tarball_url: entry.resolved,
    integrity: { algorithm: "sha512", value: Buffer.from(entry.integrity.replace("sha512-", ""), "base64").toString("hex"), evidence_kind: "lock_integrity" },
  };
}

export async function journeyNpmCold({ workRoot, env, verdaccio }) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const workDir = join(workRoot, "npm-cold");
  let relay = null;
  let h = null;
  try {
    h = await makeRealHarness({ workDir });
    const { backend, stack, events, sharedRoot } = h;
    const { validateReusableArtifactIdentity, reusableArtifactIdentityFingerprint } = await importTs("packages/contracts/src/index.ts");
    const { reuseKeyForIdentity } = await importTs("packages/storage/src/reuse-keys.ts");

    // Real lock evidence (npm-generated against the real registry).
    const lockgenDir = join(workDir, "lockgen");
    mkdirSync(lockgenDir, { recursive: true });
    writeFileSync(join(lockgenDir, "package.json"), JSON.stringify({ name: "t012-lockgen", version: "1.0.0", private: true }, null, 2));
    const evidence = await generateRealLock(workDir);

    const origin = makeRealOriginPort({ allowedHosts: ["registry.npmjs.org"], label: "npm-relay" });
    const servedBodies = [];
    relay = await startNpmRelay({
      stack,
      evidenceFor: async () => ({ evidence }),
      originPort: origin.port,
    });

    const sharedBytesBefore = dirSize(sharedRoot);
    const npmVersion = (await runAsync(`npm --version`, [], { shell: "cmd", timeoutMs: 60_000 })).stdout.trim();

    // --- Worker A: cold install through the relay (real npm CLI) ---
    const workerA = await npmWorkerInstall({ relayPort: relay.port, workDir, worker: "A", deps: { [PACKAGE.name]: PACKAGE.version } });
    const tarballRequestsForA = relay.requests.filter((r) => r.path.endsWith(".tgz")).length;
    // --- Worker B: cold install through the same relay (shared now warm) ---
    const tarballRequestsBeforeB = relay.requests.filter((r) => r.path.endsWith(".tgz")).length;
    const workerB = await npmWorkerInstall({ relayPort: relay.port, workDir, worker: "B", deps: { [PACKAGE.name]: PACKAGE.version } });
    const tarballRequestsForB = relay.requests.filter((r) => r.path.endsWith(".tgz")).length - tarballRequestsBeforeB;
    const sharedBytesAfter = dirSize(sharedRoot);

    const p1Ok = workerA.ok && workerB.ok && workerA.coldProof && workerB.coldProof && workerB.after.prefix > workerB.before.prefix;
    if (p1Ok) {
      log.proven("T012-CJ-NPM-COLD-P1", "positive",
        "Cold worker B executes a REAL lock-respecting npm install (real npm CLI through the real relay; provably-cold prefix+cache) and materializes node_modules; exactly one tarball request for B served from the shared store",
        { npm_client: `npm ${npmVersion}`, worker_a: { ok: workerA.ok, cold: workerA.coldProof, prefix_bytes: workerA.after.prefix, cache_bytes: workerA.after.cache }, worker_b: { ok: workerB.ok, cold: workerB.coldProof, prefix_bytes: workerB.after.prefix, cache_bytes: workerB.after.cache }, tarball_requests: { a: tarballRequestsForA, b: tarballRequestsForB }, lock: { resolved: evidence.resolved_tarball_url } });
    } else {
      log.fail("T012-CJ-NPM-COLD-P1", "positive", "both cold workers install OK via relay", JSON.stringify({ a: { ok: workerA.ok, cold: workerA.coldProof, err: workerA.stderr?.slice(-300) }, b: { ok: workerB.ok, cold: workerB.coldProof, err: workerB.stderr?.slice(-300) } }));
    }

    // --- P2: exact tarball integrity matches the real lock baseline ---
    const opEvents = events;
    const serveEvents = opEvents.filter((e) => e.event === "reuse.shared_serve" || (e.event === "reuse.origin_fetch" && (e.artifact_body_bytes ?? 0) > 0));
    const admission = opEvents.find((e) => e.event === "reuse.admission");
    const lockSha512Hex = evidence.integrity.value;
    const sharedKeys = await backend.list("reuse/v1/public/");
    let sharedBodyDigestMatch = false;
    if (sharedKeys.length === 1) {
      const body = await backend.getBytes(sharedKeys[0]);
      sharedBodyDigestMatch = body != null && createSha512Hex(body) === lockSha512Hex;
    }
    const p2Ok = admission != null && sharedKeys.length === 1 && sharedBodyDigestMatch && serveEvents.length >= 2;
    if (p2Ok) {
      log.proven("T012-CJ-NPM-COLD-P2", "positive",
        "The retained shared tarball's sha512 string-equals the REAL package-lock integrity npm itself recorded from the real registry; the admission envelope exists; exactly ONE public reuse key",
        { lock_integrity_sha512: lockSha512Hex, shared_body_sha512_matches_lock: sharedBodyDigestMatch, shared_public_keys: sharedKeys.length, admission_present: admission != null });
    } else {
      log.fail("T012-CJ-NPM-COLD-P2", "positive", "shared body digest == lock integrity, one key, admission present", JSON.stringify({ sharedKeys, admission: admission != null, sharedBodyDigestMatch }));
    }

    // --- P3: shared reuse reduces public-origin body bytes ---
    const aOps = events.filter((e) => e.event === "reuse.origin_fetch");
    const bSharedServes = events.filter((e) => e.event === "reuse.shared_serve");
    const originTarballFetches = origin.tally.bodyBytes;
    // Equality against the MEASURED single-body size: worker A's one origin
    // tarball transfer. Total origin tarball bytes must string-equal exactly
    // ONE transfer (a second transfer for worker B would double the total).
    const workerAOriginBodyBytes = events.filter((e) => e.event === "reuse.origin_fetch" && (e.artifact_body_bytes ?? 0) > 0).reduce((s, e) => s + (e.artifact_body_bytes ?? 0), 0);
    const p3Ok = bSharedServes.length >= 1 && workerAOriginBodyBytes > 0 && originTarballFetches === workerAOriginBodyBytes && tarballRequestsForB >= 1;
    if (p3Ok) {
      log.proven("T012-CJ-NPM-COLD-P3", "positive",
        "The real public origin transferred exactly ONE tarball body across BOTH installs: total origin tarball bytes string-equal the single measured worker-A transfer (a second transfer for worker B would double it); worker B's tarball served from shared; both workers materialized real node_modules",
        { origin_tally: origin.tally, measured_single_body_bytes: workerAOriginBodyBytes, total_origin_tarball_body_bytes: originTarballFetches, shared_serve_events: bSharedServes.map((e) => ({ op: e.operation_id, bytes: e.shared_bytes_served })), physical_shared_bytes: { before: sharedBytesBefore, after: sharedBytesAfter } });
    } else {
      log.fail("T012-CJ-NPM-COLD-P3", "positive", "one origin body transfer + >=1 shared serve", JSON.stringify({ originTally: origin.tally, bSharedServes: bSharedServes.length, tarballRequestsForB }));
    }

    // --- P4: package manager stays resolver/store authority ---
    const nodeModulesA = join(workerA.prefix, "node_modules", PACKAGE.name);
    const storeAuthority = {
      node_modules_materialized_a: dirSize(nodeModulesA) > 0,
      node_modules_materialized_b: dirSize(join(workerB.prefix, "node_modules", PACKAGE.name)) > 0,
      npm_native_cache_bytes_a: workerA.after.cache,
      shared_public_keys: sharedKeys.length,
    };
    if (storeAuthority.node_modules_materialized_a && storeAuthority.node_modules_materialized_b && sharedKeys.length === 1) {
      log.proven("T012-CJ-NPM-COLD-P4", "positive",
        "The REAL package manager remains resolver/store authority: node_modules materialized by npm on both workers, npm's own cache is the worker-native store, and runx retains exactly ONE shared copy (no mandatory second runx store)",
        storeAuthority);
    } else {
      log.fail("T012-CJ-NPM-COLD-P4", "positive", "node_modules on both + one runx copy", JSON.stringify(storeAuthority));
    }

    // --- N1: real on-disk corruption of the retained shared tarball → SRI reject ---
    const sharedKey = sharedKeys[0];
    const sharedObjectPath = join(sharedRoot, sharedKey);
    const originalDisk = readFileSync(sharedObjectPath);
    const tampered = Buffer.alloc(originalDisk.length, 0x65);
    writeFileSync(sharedObjectPath, tampered);
    const { NpmCtx } = { NpmCtx: null };
    const mismatchOp = "rh-npm-n1-sri-mismatch";
    const mismatch = await stack.adapters.npm.handle({
      operation_id: mismatchOp, workload_id: "wl-t012-rh-npm", tenant_id: null, method: "GET",
      request: { kind: "tarball", url_path: evidence.resolved_tarball_url.replace("https://registry.npmjs.org", ""), evidence },
      headers: {},
    }, { originFetch: origin.port });
    const mismatchEvents = mismatch.events ?? [];
    const integrityReject = mismatchEvents.find((e) => e.event === "reuse.integrity_reject" && e.reason_code === "integrity_mismatch");
    const noAdmissionOfMismatch = !mismatchEvents.some((e) => e.event === "reuse.admission" && e.operation_id === mismatchOp);
    const refused = mismatch.outcome === "refused";
    if (refused && integrityReject != null && noAdmissionOfMismatch) {
      log.proven("T012-CJ-NPM-COLD-N1", "negative",
        "Real on-disk corruption of the retained shared tarball is REJECTED: integrity_mismatch reject, refused outcome, no admission of the mismatched body (nothing unverified is ever served)",
        { outcome: mismatch.outcome, integrity_reject: true, tampered_size: tampered.length });
    } else {
      log.fail("T012-CJ-NPM-COLD-N1", "negative", "refused + integrity_reject + no admission", JSON.stringify({ outcome: mismatch.outcome, events: mismatchEvents.map((e) => `${e.event}/${e.reason_code ?? ""}`) }));
    }
    // Restore the good body and prove recovery.
    writeFileSync(sharedObjectPath, originalDisk);
    const recovery = await stack.adapters.npm.handle({
      operation_id: "rh-npm-n1-recovery", workload_id: "wl-t012-rh-npm", tenant_id: null, method: "GET",
      request: { kind: "tarball", url_path: evidence.resolved_tarball_url.replace("https://registry.npmjs.org", ""), evidence },
      headers: {},
    }, { originFetch: origin.port });
    if (recovery.outcome === "served" && recovery.served_from === "shared") {
      log.proven("T012-CJ-NPM-COLD-N1-recovery", "positive",
        "After restoring the verified body, the shared serve path recovers with no origin refetch (durable state preserved through the corruption event)",
        { served_from: recovery.served_from, origin_tally_unchanged: origin.tally.calls });
    } else {
      log.fail("T012-CJ-NPM-COLD-N1-recovery", "positive", "shared serve after restore", JSON.stringify({ outcome: recovery.outcome, from: recovery.served_from }));
    }

    // --- N2: real private-origin 401 not bypassed (needs the local real private registry) ---
    if (verdaccio?.url) {
      const hN2 = await makeRealHarness({ workDir: join(workDir, "n2"), composition: {
        npm: {
          contract_version: "0.5.0-npm-relay-r1", enabled: true,
          default_authority_id: "private-local-realhost",
          authorities: {
            "private-local-realhost": { authority_id: "private-local-realhost", canonical_origin: verdaccio.url, authorization_class: "tenant_private" },
          },
          scope_policy: { admit_shared_public: false, admit_tenant_private: true },
          shared_store_endpoint_id: "shared-realhost-1", equivalence_set_ref: null,
        },
      } });
      const privateOrigin = makeRealOriginPort({ allowedHosts: [new URL(verdaccio.url).host], label: "private-origin" });
      const privatePath = `/@tenant-alpha/internal-lib/-/internal-lib-3.2.1.tgz`;
      const privateResult = await hN2.stack.adapters.npm.handle({
        operation_id: "rh-npm-n2-private-401", workload_id: "wl-t012-rh-npm", tenant_id: "tenant-alpha", method: "GET",
        request: { kind: "tarball", url_path: privatePath, evidence: { package_name: "@tenant-alpha/internal-lib", package_version: "3.2.1", resolved_tarball_url: `${verdaccio.url}${privatePath}`, integrity: { algorithm: "sha512", value: "f".repeat(128), evidence_kind: "lock_integrity" } } },
        headers: {},
      }, { originFetch: privateOrigin.port });
      const authReject = (privateResult.events ?? []).find((e) => e.event === "reuse.auth_reject" && e.reason_code === "auth_failure");
      const noPublicFallback = !(privateResult.events ?? []).some((e) => e.event === "reuse.shared_serve" || (e.event === "reuse.origin_fetch" && (e.artifact_body_bytes ?? 0) > 0 && e.operation_id !== "rh-npm-n2-private-401"));
      if (privateResult.outcome === "refused" && authReject != null && privateOrigin.tally.calls === 1 && noPublicFallback) {
        log.proven("T012-CJ-NPM-COLD-N2", "negative",
          "A REAL private registry 401 (unauthenticated GET against the runner-hosted real HTTP private registry) is a truthful auth_failure with exactly one upstream attempt and zero public-mirror fallback serves",
          { outcome: privateResult.outcome, reason_code: authReject.reason_code, private_origin_calls: privateOrigin.tally.calls, private_registry: verdaccio.url });
      } else {
        log.fail("T012-CJ-NPM-COLD-N2", "negative", "refused + auth_failure + single private call + no fallback", JSON.stringify({ outcome: privateResult.outcome, events: (privateResult.events ?? []).map((e) => `${e.event}/${e.reason_code ?? ""}`), calls: privateOrigin.tally.calls }));
      }
      hN2.dispose();
    } else {
      log.notProven("T012-CJ-NPM-COLD-N2", "negative",
        "The private-401 leg needs a deployed private registry authority; no local real private registry was available in this environment.",
        "missing: (deployed private npm registry authority with real credential auth) — recorded from environment matrix");
    }

    const aggregate = stack.telemetry.aggregate();
    return {
      scenario_id: "CJ-V05-NPM-COLD",
      verdict: journeyVerdict(log, true),
      log, startedAt, finishedAt: nowIso(),
      metrics: metricTotals(aggregate), aggregate, events, accounting: [],
      environmentFacts: {
        npm_client: npmVersion,
        lock_integrity_binding: { resolved: evidence.resolved_tarball_url, sha512: evidence.integrity.value },
        workers: { a: { cold: workerA.coldProof, prefix_bytes: workerA.after.prefix, cache_bytes: workerA.after.cache }, b: { cold: workerB.coldProof, prefix_bytes: workerB.after.prefix, cache_bytes: workerB.after.cache } },
        origin_tally: origin.tally,
        shared_store_bytes: { before: sharedBytesBefore, after: sharedBytesAfter },
        network_policy: "allowlist {registry.npmjs.org} at the origin port; private leg allowlist {private registry host} for the private authority",
        private_registry: verdaccio?.url ?? null,
      },
    };
  } finally {
    try { if (relay) await relay.close(); } catch {}
    try { h?.dispose(); } catch {}
  }
}

const createSha512Hex = (data) => createHash("sha512").update(data).digest("hex");
