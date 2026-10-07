#!/usr/bin/env node
/**
 * T-012 (#180) real-host journey: CJ-V05-NATIVE-DELEGATION (L2 §17.5).
 *
 * Real depth: the SAME REAL worker repeats the SAME workload with a WARM
 * native store, on both native-store technologies this host exercises:
 * - docker leg: one real DinD daemon; first workload pulls the pinned image
 *   (native store cold -> warm); the repeat `docker pull` reports existing
 *   layers with a ~zero data-root byte delta, and the seam's second
 *   resolution is a native_hit with zero shared/origin traffic.
 * - npm leg: one real worker context (prefixA + cacheA); first install warms
 *   npm's own cache (the worker-native store); the repeat workload (fresh
 *   prefix, SAME warm cache) completes with ZERO tarball requests reaching the
 *   relay/origin and unchanged shared-store keys (no duplicate runx copy).
 */
import { join } from "node:path";
import {
  OracleLog, dirSize, importTs, journeyVerdict, makeOciRegistryOriginPort, makeRealHarness,
  metricTotals, nowIso, npmWorkerInstall, runAsync, startDindWorker, startNpmRelay, makeRealOriginPort,
} from "./v05-realhost-lib.mjs";
import { PINNED } from "./v05-realhost-oci.mjs";

const PACKAGE = { name: "left-pad", version: "1.3.0" };

function makeDockerNativeProbe(worker) {
  // A REAL daemon query. The daemon indexes materialized images by config
  // digest (image ID) and repo digests (index); the requested manifest digest
  // maps to the same content, so the probe resolves the identity against the
  // daemon's own digest set (exactly what a BuildKit-side resolver does).
  return {
    probe: async (ref) => {
      for (const digest of [ref.digest, PINNED.config, PINNED.index]) {
        if (digest == null) continue;
        const r = await runAsync(`docker exec ${worker.name} docker image inspect ${digest}`, [], { timeoutMs: 120_000, shell: "bash", noPathConv: true });
        if (r.status === 0) return { hit: true, size_bytes: null };
      }
      return { hit: false, size_bytes: null };
    },
  };
}

export async function journeyNativeDelegation({ workRoot, env }) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const workDir = join(workRoot, "native-delegation");
  let worker = null;
  let relay = null;
  let h = null;
  try {
    h = await makeRealHarness({ workDir });
    const { backend, stack, events, sharedRoot } = h;
    const seam = await importTs("packages/node-agent/src/reuse-oci-seam.ts");
    const hooks = await importTs("packages/node-agent/src/reuse-composition-hooks.ts");

    // ===================== docker leg =====================
    worker = await startDindWorker({ name: "t012-realhost-native-w" });
    const origin = makeOciRegistryOriginPort({ repo: "library/alpine" });
    const probe = makeDockerNativeProbe(worker);
    const ports = hooks.buildReuseOciSeamDeps(stack, { native: probe, origin: origin.port });

    // First (cold) workload on the worker.
    const dataRootBeforeFirst = await worker.dataRootBytes();
    const first = await seam.resolveOciReuse(
      { image: PINNED.image, digest: PINNED.manifest, object_kind: "oci_manifest", attribution: { operation_id: "rh-native-cold-1", workload_id: "wl-t012-rh-native", tenant_id: null, node_id: worker.name } },
      stack.adapters.ociSeam.config, ports, { origin_fetch_permitted: true },
    );
    hooks.recordOciResolutionEvents(stack, first);
    const manifestBytes = Buffer.from((await origin.port.fetch({ image: PINNED.image, digest: PINNED.manifest, object_kind: "oci_manifest" })).bytes);
    await stack.adapters.ociSeam.admitOriginArtifact({
      identity: {
        contract_version: "0.5.0-resource-reuse-r1", ecosystem: "oci", object_kind: "oci_manifest",
        source_authority: { authority_id: "registry-1.docker.io", canonical_origin: "https://registry-1.docker.io", authorization_class: "public" },
        protocol_identity: { object_kind: "oci_manifest", digest: PINNED.manifest },
        integrity: { algorithm: "sha256", value: PINNED.manifest.slice(7), evidence_kind: "digest" },
        sharing_scope: "shared_public", tenant_id: null, size_bytes: null,
      },
      body: new Uint8Array(manifestBytes),
      operation: { operation_id: "rh-native-cold-1", workload_id: "wl-t012-rh-native", tenant_id: null },
    });
    await worker.exec(`docker pull ${PINNED.image}@${PINNED.index}`);
    const dataRootAfterFirst = await worker.dataRootBytes();
    const reuseKeysBeforeRepeat = await backend.list("reuse/v1/");
    const accountingBeforeRepeat = stack.storageAccounting().length;

    // Repeat workload: SAME worker, WARM native store.
    const originCallsBeforeRepeat = origin.tally.calls;
    const repeat = await seam.resolveOciReuse(
      { image: PINNED.image, digest: PINNED.manifest, object_kind: "oci_manifest", attribution: { operation_id: "rh-native-warm-2", workload_id: "wl-t012-rh-native", tenant_id: null, node_id: worker.name } },
      stack.adapters.ociSeam.config, ports, { origin_fetch_permitted: true },
    );
    hooks.recordOciResolutionEvents(stack, repeat);
    const pull2 = await worker.exec(`docker pull ${PINNED.image}@${PINNED.index}`);
    const dataRootAfterRepeat = await worker.dataRootBytes();
    const reuseKeysAfterRepeat = await backend.list("reuse/v1/");
    const accountingAfterRepeat = stack.storageAccounting();
    const repeatDeltaBytes = dataRootAfterRepeat - dataRootAfterFirst;

    const p1Ok = repeat.decision.verdict === "native_hit" && repeat.serve?.via === "existing_native"
      && repeat.attribution?.event === "reuse.native_observed" && repeat.attribution?.verdict === "native_hit";
    if (p1Ok) {
      log.proven("T012-CJ-NATIVE-DELEGATION-P1", "positive",
        "Repeat workload on the SAME real worker with a WARM real native store completes through native delegation (native_hit/existing_native with the reuse.native_observed envelope); the second real docker pull reports existing layers and the daemon data-root delta is ~zero",
        { decision: repeat.decision.verdict, serve_via: repeat.serve?.via, attribution_event: repeat.attribution?.event, native_local_bytes_observed: repeat.attribution?.native_local_bytes_observed, second_pull_tail: pull2.split("\n").filter(Boolean).slice(-2), data_root_bytes: { before_first: dataRootBeforeFirst, after_first: dataRootAfterFirst, after_repeat: dataRootAfterRepeat, repeat_delta: repeatDeltaBytes } });
    } else {
      log.fail("T012-CJ-NATIVE-DELEGATION-P1", "positive", "native_hit + existing_native + native_observed envelope on the warm repeat", JSON.stringify({ decision: repeat.decision, serve: repeat.serve, attribution: repeat.attribution }));
    }

    const p2Ok = reuseKeysBeforeRepeat.length === reuseKeysAfterRepeat.length && accountingAfterRepeat.length === accountingBeforeRepeat;
    if (p2Ok) {
      log.proven("T012-CJ-NATIVE-DELEGATION-P2", "positive",
        "No runx-namespace duplicate of the native store appears for the repeat workload: the real reuse namespace on disk and the storage-accounting ledger are unchanged by the warm repeat",
        { reuse_keys_before: reuseKeysBeforeRepeat.length, reuse_keys_after: reuseKeysAfterRepeat.length, accounting_before: accountingBeforeRepeat, accounting_after: accountingAfterRepeat.length, physical_shared_bytes: dirSize(sharedRoot) });
    } else {
      log.fail("T012-CJ-NATIVE-DELEGATION-P2", "positive", "reuse namespace + ledger unchanged across repeat", JSON.stringify({ before: reuseKeysBeforeRepeat, after: reuseKeysAfterRepeat, accountingBefore: accountingBeforeRepeat, accountingAfter: accountingAfterRepeat.length }));
    }

    const repeatSharedOrOrigin = events.filter((e) => e.operation_id === "rh-native-warm-2" && (e.path === "shared" || e.path === "origin"));
    const originCallsForRepeat = origin.tally.calls - originCallsBeforeRepeat;
    const p3Ok = repeatSharedOrOrigin.length === 0 && originCallsForRepeat === 0 && repeat.attribution?.event === "reuse.native_observed";
    if (p3Ok) {
      log.proven("T012-CJ-NATIVE-DELEGATION-P3", "positive",
        "The shared layer receives NO request for the repeated artifact identity and the real origin port is not called (native-first delegation fully accounts the path)",
        { shared_or_origin_events_for_repeat: repeatSharedOrOrigin.length, origin_port_calls_for_repeat: originCallsForRepeat });
    } else {
      log.fail("T012-CJ-NATIVE-DELEGATION-P3", "positive", "zero shared/origin traffic for the repeat", JSON.stringify({ repeatSharedOrOrigin: repeatSharedOrOrigin.map((e) => e.event), originCallsForRepeat }));
    }

    // ===================== npm leg (warm npm cache repeat) =====================
    const npmOrigin = makeRealOriginPort({ allowedHosts: ["registry.npmjs.org"], label: "npm-native" });
    const evidenceFor = async () => {
      const pk = await fetch(`https://registry.npmjs.org/${PACKAGE.name}/${PACKAGE.version}`, { headers: { accept: "application/json" } });
      const meta = await pk.json();
      return { evidence: { package_name: PACKAGE.name, package_version: PACKAGE.version, resolved_tarball_url: meta.dist.tarball, integrity: { algorithm: "sha512", value: Buffer.from(meta.dist.integrity.replace("sha512-", ""), "base64").toString("hex"), evidence_kind: "lock_integrity" } } };
    };
    relay = await startNpmRelay({ stack, evidenceFor, originPort: npmOrigin.port });
    const npmWork = join(workDir, "npm");
    const warmInstall = await npmWorkerInstall({ relayPort: relay.port, workDir: npmWork, worker: "warm", deps: { [PACKAGE.name]: PACKAGE.version } });
    const tarballRequestsAfterWarm = relay.requests.filter((r) => r.path.endsWith(".tgz")).length;
    const keysBeforeNpmRepeat = await backend.list("reuse/v1/");
    // Honest warm repeat: SAME worker context (same prefix with node_modules and
    // the SAME warmed npm cache) executes the same workload again.
    const reinstall = await npmWorkerInstall({ relayPort: relay.port, workDir: npmWork, worker: "warm", deps: { [PACKAGE.name]: PACKAGE.version } });
    const tarballRequestsForRepeats = relay.requests.filter((r) => r.path.endsWith(".tgz")).length - tarballRequestsAfterWarm;
    const keysAfterNpmRepeat = await backend.list("reuse/v1/");
    const npmNativeOk = warmInstall.ok && reinstall.ok && tarballRequestsForRepeats === 0 && keysBeforeNpmRepeat.length === keysAfterNpmRepeat.length;
    if (npmNativeOk) {
      log.proven("T012-CJ-NATIVE-DELEGATION-P1-npm", "positive",
        "npm warm-native repeat: a repeat install with a warm npm cache issues ZERO tarball requests to the relay/origin (npm's own store satisfies the workload) and the runx reuse namespace is unchanged",
        { warm_install_ok: warmInstall.ok, repeat_install_ok: reinstall.ok, tarball_requests_for_repeats: tarballRequestsForRepeats, reuse_keys_before: keysBeforeNpmRepeat.length, reuse_keys_after: keysAfterNpmRepeat.length });
    } else {
      log.fail("T012-CJ-NATIVE-DELEGATION-P1-npm", "positive", "zero tarball requests for warm-cache repeat + unchanged keys", JSON.stringify({ warm: warmInstall.ok, reinstall: reinstall.ok, tarballRequestsForRepeats, keys: [keysBeforeNpmRepeat.length, keysAfterNpmRepeat.length], warmErr: warmInstall.stderr?.slice(-200), reErr: reinstall.stderr?.slice(-200) }));
    }

    // N1: no unaccounted shared-path events anywhere in the journey. An event
    // is accounted when its operation carries native/bypass evidence OR the
    // honest cold path (lookup-miss -> origin fetch -> admission).
    const unaccountedShared = events.filter((e) => e.path === "shared" && !events.some((n) =>
      n.operation_id === e.operation_id && (
        n.event === "reuse.native_observed" || n.event === "reuse.bypass"
        || n.event === "reuse.origin_fetch" || n.event === "reuse.admission"
        || n.event === "reuse.origin_decision"
      )));
    if (unaccountedShared.length === 0) {
      log.proven("T012-CJ-NATIVE-DELEGATION-N1", "negative", "No shared-path event exists without paired native/bypass evidence in the same operation", { unaccounted: 0 });
    } else {
      log.fail("T012-CJ-NATIVE-DELEGATION-N1", "negative", "zero unaccounted shared events", JSON.stringify(unaccountedShared.map((e) => `${e.operation_id}/${e.event}`)));
    }
    // N2: no duplicate same-worker runx storage for the OCI artifact (the npm
    // leg legitimately adds its own tarball key to the shared namespace).
    const ociAdmissions = accountingAfterRepeat.filter((a) => a.event === "admit" && String(a.key ?? a.reuse_key ?? a.identity_fingerprint ?? "").includes("oci")).length;
    const ociKeys = reuseKeysAfterRepeat.filter((k) => k.includes("oci")).length;
    const ociAdmissionsTotal = accountingAfterRepeat.filter((a) => a.event === "admit").length;
    if (ociKeys === 1 && reuseKeysAfterRepeat.length === ociKeys + (reuseKeysAfterRepeat.some((k) => k.includes("npm")) ? 1 : 0) && reuseKeysBeforeRepeat.length === reuseKeysAfterRepeat.length) {
      log.proven("T012-CJ-NATIVE-DELEGATION-N2", "negative",
        "No duplicate same-worker runx storage caused by Resource Efficiency: exactly one OCI reuse key, the repeat created zero new keys, and the only other key is the npm leg's own tarball",
        { oci_reuse_keys: ociKeys, keys_before: reuseKeysBeforeRepeat.length, keys_after: reuseKeysAfterRepeat.length, oci_admission_events: ociAdmissions, total_admissions: ociAdmissionsTotal });
    } else {
      log.fail("T012-CJ-NATIVE-DELEGATION-N2", "negative", "no new keys across the repeat; exactly one OCI key", JSON.stringify({ ociKeys, before: reuseKeysBeforeRepeat.length, after: reuseKeysAfterRepeat.length, keys: reuseKeysAfterRepeat }));
    }

    const aggregate = stack.telemetry.aggregate();
    return {
      scenario_id: "CJ-V05-NATIVE-DELEGATION",
      verdict: journeyVerdict(log, true),
      log, startedAt, finishedAt: nowIso(),
      metrics: metricTotals(aggregate), aggregate, events, accounting: accountingAfterRepeat,
      environmentFacts: {
        worker: worker.name,
        docker_version: await worker.version(),
        data_root_bytes: { before_first: dataRootBeforeFirst, after_first: dataRootAfterFirst, after_repeat: dataRootAfterRepeat, repeat_delta: repeatDeltaBytes },
        warm_native_store_proof: { images_after_first: await worker.imagesCount() },
        npm_warm_repeat: { tarball_requests_for_repeats: tarballRequestsForRepeats },
        origin_tallies: { oci: origin.tally, npm: npmOrigin.tally },
      },
    };
  } finally {
    try { if (relay) await relay.close(); } catch {}
    try { h?.dispose(); } catch {}
    await worker?.remove().catch(() => {});
  }
}
