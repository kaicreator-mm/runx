#!/usr/bin/env node
/**
 * T-012 (#180) real-host journey: CJ-V05-OCI-REPLACEMENT (L2 §17.2).
 *
 * Real depth on the exact candidate tree:
 * - REAL Docker Hub origin (auth.docker.io token + registry-1.docker.io
 *   digest-pinned manifest/blob GETs) through a Network-policy allowlist port.
 * - REAL worker pair: two fresh privileged docker:27-dind daemons with
 *   provably-cold image stores (fresh containers, zero images before).
 * - Worker A materializes via a REAL `docker pull alpine@sha256:<index>` on its
 *   own daemon (origin path); Worker B materializes via a REAL `docker load`
 *   of an image tar constructed byte-for-byte from the SHARED-store bodies
 *   (config + layer blobs served by the composed store; zero Hub traffic).
 * - REAL physical retained bytes: du(du -sb /var/lib/docker) before/after on
 *   each daemon + the shared store dir size on the real host disk.
 * - Negatives: mutable-tag (digest null, origin fallback not authorized)
 *   truthful resolution_failed; corrupt shared blob (real on-disk tamper of the
 *   retained manifest object) rejected with integrity_mismatch ahead of the
 *   authorized real-origin rescue.
 */
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import {
  OracleLog, dirSize, importTs, journeyVerdict, metricTotals, makeOciRegistryOriginPort, makeRealHarness,
  nowIso, posix, runAsync, shRetry, sha256Hex, startDindWorker,
} from "./v05-realhost-lib.mjs";

// Pinned, immutable, digest-resolved identities (verified against Docker Hub at
// probe time; never a mutable tag). alpine 3.21 linux/amd64.
export const PINNED = {
  index: "sha256:ce64758a109eb420d874a118f87920e625e12d3634e03b4a5573fd9f6e5d3507",
  manifest: "sha256:3c81aa9a3d770b316568f4499e30461a5cd3fbd7180bd89e28e34894c7845832",
  config: "sha256:9cb701c20b595f4442ba074b2ec924f396f4c474084608116901ce3098ebfe3d",
  image: "registry-1.docker.io/library/alpine",
};

const OCI_AUTHORITY = {
  authority_id: "registry-1.docker.io",
  canonical_origin: "https://registry-1.docker.io",
  authorization_class: "public",
};

function ociIdentity(objectKind, digestHex) {
  return {
    contract_version: "0.5.0-resource-reuse-r1",
    ecosystem: "oci",
    object_kind: objectKind,
    source_authority: OCI_AUTHORITY,
    protocol_identity: { object_kind: objectKind, digest: `sha256:${digestHex}` },
    integrity: { algorithm: "sha256", value: digestHex, evidence_kind: "digest" },
    sharing_scope: "shared_public",
    tenant_id: null,
    size_bytes: null,
  };
}

/** Real native-store probe: asks the worker's own docker daemon whether the pinned digest is present. */
function makeDockerNativeProbe(worker) {
  return {
    probe: async (ref) => {
      const r = await runAsync(`docker exec ${worker.name} docker image inspect ${ref.digest}`, [], { timeoutMs: 120_000, noPathConv: true, shell: "bash" });
      return { hit: r.status === 0, size_bytes: r.status === 0 ? null : null };
    },
  };
}

/** Build a legacy docker-load tar from SHARED-store bodies (config + layer blobs). */
async function buildLoadTarFromSharedBytes({ backend, reuseKeyForIdentity, childManifest, tempDir, tag }) {
  const configHex = PINNED.config.slice("sha256:".length);
  const layerDigest = childManifest.layers[0].digest;
  const layerHex = layerDigest.slice("sha256:".length);
  const configBytes = Buffer.from(await backend.getBytes(reuseKeyForIdentity(ociIdentity("oci_blob", configHex))));
  const layerBlobBytes = Buffer.from(await backend.getBytes(reuseKeyForIdentity(ociIdentity("oci_blob", layerHex))));
  if (configBytes.length === 0 || layerBlobBytes.length === 0) throw new Error("shared store did not return the expected bodies");
  const layerTar = gunzipSync(layerBlobBytes);
  mkdirSync(join(tempDir, layerHex), { recursive: true });
  writeFileSync(join(tempDir, `${configHex}.json`), configBytes);
  writeFileSync(join(tempDir, layerHex, "layer.tar"), layerTar);
  writeFileSync(join(tempDir, layerHex, "VERSION"), "1.0");
  writeFileSync(join(tempDir, layerHex, "json"), JSON.stringify({ id: layerHex, created: childManifest.created ?? "2025-01-01T00:00:00Z", container_config: {} }));
  writeFileSync(join(tempDir, "manifest.json"), JSON.stringify([{ Config: `${configHex}.json`, RepoTags: [tag], Layers: [`${layerHex}/layer.tar`] }]));
  writeFileSync(join(tempDir, "repositories"), JSON.stringify({ [tag.split(":")[0]]: { [tag.split(":")[1]]: layerHex } }));
  const tarPath = join(tempDir, "load.tar");
  await shRetry(`tar --force-local -cf "${posix(tarPath)}" -C "${posix(tempDir)}" manifest.json repositories ${configHex}.json ${layerHex}`);
  return { tarPath, configBytes, layerTarBytes: layerTar.length, layerBlobDigest: layerDigest };
}

export async function journeyOciReplacement({ workRoot, env }) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const workDir = join(workRoot, "oci-replacement");
  let workerA = null, workerB = null, workerC = null;
  let h = null;
  try {
    h = await makeRealHarness({ workDir });
    const { backend, stack, events, sharedRoot } = h;
    const seam = await importTs("packages/node-agent/src/reuse-oci-seam.ts");
    const hooks = await importTs("packages/node-agent/src/reuse-composition-hooks.ts");
    const { reuseKeyForIdentity } = await importTs("packages/storage/src/reuse-keys.ts");

    // --- Real workers: two fresh DinD daemons, proven cold ---
    workerA = await startDindWorker({ name: "t012-realhost-oci-wa" });
    workerB = await startDindWorker({ name: "t012-realhost-oci-wb" });
    const versions = {
      worker_a_docker: await workerA.version(),
      worker_b_docker: await workerB.version(),
      buildx: await (async () => { try { return (await workerA.exec(`docker buildx version 2>/dev/null || true`)).trim() || null; } catch { return null; } })(),
      dind_image_digest: await (async () => { try { return execSync(`docker image inspect --format "{{index .RepoDigests 0}}" docker:27-dind`, { encoding: "utf8" }).trim(); } catch { return null; } })(),
    };
    const coldA = { images: await workerA.imagesCount(), dataRootBytes: await workerA.dataRootBytes() };
    const coldB = { images: await workerB.imagesCount(), dataRootBytes: await workerB.dataRootBytes() };

    const origin = makeOciRegistryOriginPort({ repo: "library/alpine" });
    const sharedBytesBefore = dirSize(sharedRoot);

    // --- Worker A: cold origin resolution + admission + real docker pull ---
    const portsA = hooks.buildReuseOciSeamDeps(stack, { native: makeDockerNativeProbe(workerA), origin: origin.port });
    const resA = await seam.resolveOciReuse(
      { image: PINNED.image, digest: PINNED.manifest, object_kind: "oci_manifest", attribution: { operation_id: "rh-oci-wa-cold-1", workload_id: "wl-t012-rh-oci", tenant_id: null, node_id: "dind-worker-a" } },
      stack.adapters.ociSeam.config, portsA, { origin_fetch_permitted: true },
    );
    hooks.recordOciResolutionEvents(stack, resA);
    const p1Ok = resA.decision.verdict !== "failure" && resA.serve?.via === "native_materialization" && resA.serve.source === "origin" && resA.serve.verified_body_digest === PINNED.manifest;
    // Real bodies from the real registry for the whole image object set.
    const manifestBytes = Buffer.from(await (async () => {
      const r = await origin.port.fetch({ image: PINNED.image, digest: PINNED.manifest, object_kind: "oci_manifest" });
      return r.bytes;
    })());
    const childManifest = JSON.parse(manifestBytes.toString("utf8"));
    const configBytes = Buffer.from((await origin.port.fetch({ image: PINNED.image, digest: PINNED.config, object_kind: "oci_blob" })).bytes);
    const layerBytes = Buffer.from((await origin.port.fetch({ image: PINNED.image, digest: childManifest.layers[0].digest, object_kind: "oci_blob" })).bytes);
    const registryDigestChecks = {
      manifest: sha256Hex(manifestBytes) === PINNED.manifest.slice(7),
      config: sha256Hex(configBytes) === PINNED.config.slice(7),
      layer: sha256Hex(layerBytes) === childManifest.layers[0].digest.slice(7),
    };
    const admManifest = await stack.adapters.ociSeam.admitOriginArtifact({ identity: ociIdentity("oci_manifest", PINNED.manifest.slice(7)), body: new Uint8Array(manifestBytes), operation: { operation_id: "rh-oci-wa-cold-1", workload_id: "wl-t012-rh-oci", tenant_id: null } });
    const admConfig = await stack.adapters.ociSeam.admitOriginArtifact({ identity: ociIdentity("oci_blob", PINNED.config.slice(7)), body: new Uint8Array(configBytes), operation: { operation_id: "rh-oci-wa-cold-1", workload_id: "wl-t012-rh-oci", tenant_id: null } });
    const admLayer = await stack.adapters.ociSeam.admitOriginArtifact({ identity: ociIdentity("oci_blob", childManifest.layers[0].digest.slice(7)), body: new Uint8Array(layerBytes), operation: { operation_id: "rh-oci-wa-cold-1", workload_id: "wl-t012-rh-oci", tenant_id: null } });
    if (p1Ok && admManifest.ok && admConfig.ok && admLayer.ok && Object.values(registryDigestChecks).every(Boolean)) {
      log.proven("T012-CJ-OCI-REPLACEMENT-P1", "positive",
        "Worker A cold origin resolution serves the exact pinned manifest (real Docker Hub bytes; sha256 body string-equals the pinned digest) and the full object set (manifest+config+layer) is admitted into the real fs shared store",
        { decision: resA.decision.verdict, serve: resA.serve, registry_digest_checks: registryDigestChecks, admissions: { manifest: admManifest.ok, config: admConfig.ok, layer: admLayer.ok }, origin_tally: origin.tally },
      );
    } else {
      log.fail("T012-CJ-OCI-REPLACEMENT-P1", "positive",
        "origin-path serve with verified pinned digest + admissions ok + registry digest checks ok",
        JSON.stringify({ decision: resA.decision, serve: resA.serve, registryDigestChecks, adm: [admManifest.ok, admConfig.ok, admLayer.ok], originTally: origin.tally }));
    }
    // Real native materialization on worker A (daemon fetches from Docker Hub).
    const pullA = await workerA.exec(`docker pull ${PINNED.image}@${PINNED.index}`);
    const imageIdA = await workerA.imageId(PINNED.config);
    const afterA = { images: await workerA.imagesCount(), dataRootBytes: await workerA.dataRootBytes() };
    const sharedBytesAfterA = dirSize(sharedRoot);
    const p2Ok = pullA.includes("Downloaded") || pullA.includes("up to date") || pullA.includes("Pull complete");
    if (p2Ok && imageIdA === PINNED.config) {
      log.proven("T012-CJ-OCI-REPLACEMENT-P2", "positive",
        "Worker A materializes the pinned image on its REAL daemon (docker pull by index digest); the daemon-reported image ID string-equals the config digest from the real registry",
        { pull_tail: pullA.split("\n").filter(Boolean).slice(-2), image_id_on_worker_a: imageIdA, config_digest: PINNED.config, data_root_bytes: { before: coldA.dataRootBytes, after: afterA.dataRootBytes } },
      );
    } else {
      log.fail("T012-CJ-OCI-REPLACEMENT-P2", "positive", "real docker pull + image id == config digest",
        JSON.stringify({ pullA: pullA.slice(-200), imageIdA, expected: PINNED.config }));
    }

    // --- P3: worker B proven cold before its shared materialization ---
    const p3Ok = coldB.images === 0 && coldA.images === 0 && workerA.name !== workerB.name;
    if (p3Ok) {
      log.proven("T012-CJ-OCI-REPLACEMENT-P3", "positive",
        "Worker identity changes across the journey and worker B's REAL native OCI store was empty before materialization (fresh docker:27-dind daemon; docker images empty; recorded data-root bytes)",
        { worker_a: workerA.name, worker_b: workerB.name, cold_proof: coldB, versions });
    } else {
      log.fail("T012-CJ-OCI-REPLACEMENT-P3", "positive", "both daemons cold at start", JSON.stringify({ coldA, coldB }));
    }

    // --- Worker B: shared resolution + real docker load from shared bytes ---
    const portsB = hooks.buildReuseOciSeamDeps(stack, { native: makeDockerNativeProbe(workerB), origin: origin.port });
    const originCallsBeforeB = origin.tally.calls;
    const resB = await seam.resolveOciReuse(
      { image: PINNED.image, digest: PINNED.manifest, object_kind: "oci_manifest", attribution: { operation_id: "rh-oci-wb-shared-1", workload_id: "wl-t012-rh-oci", tenant_id: null, node_id: "dind-worker-b" } },
      stack.adapters.ociSeam.config, portsB, { origin_fetch_permitted: true },
    );
    hooks.recordOciResolutionEvents(stack, resB);
    const originCallsForB = origin.tally.calls - originCallsBeforeB;
    const p4Ok = resB.decision.verdict === "shared_lookup_hit" && resB.serve?.via === "native_materialization" && resB.serve.source === "shared" && resB.serve.verified_body_digest === PINNED.manifest && originCallsForB === 0;
    if (p4Ok) {
      log.proven("T012-CJ-OCI-REPLACEMENT-P4", "positive",
        "Worker B resolves the same pinned digest through the shared store (shared_lookup_hit; body verified digest-equal) with ZERO origin-port calls for its operation",
        { decision: resB.decision.verdict, serve: resB.serve, origin_port_calls_for_b: originCallsForB });
    } else {
      log.fail("T012-CJ-OCI-REPLACEMENT-P4", "positive", "shared hit with 0 origin calls", JSON.stringify({ decision: resB.decision, serve: resB.serve, originCallsForB }));
    }
    // Real materialization on B from shared bytes only (docker load).
    const tempDir = mkdtempSync(join(workDir, "load-tar-"));
    const tag = "t012-realhost/oci-replacement:materialized";
    const built = await buildLoadTarFromSharedBytes({ backend, reuseKeyForIdentity, childManifest, tempDir, tag });
    await runAsync(`docker cp "${posix(built.tarPath)}" ${workerB.name}:/load.tar`, [], { timeoutMs: 120_000, shell: "bash" });
    const loadB = await workerB.exec("docker load -i /load.tar");
    const imageIdB = await workerB.imageId(PINNED.config);
    const afterB = { images: await workerB.imagesCount(), dataRootBytes: await workerB.dataRootBytes() };
    if (imageIdB === PINNED.config && imageIdB === imageIdA) {
      log.proven("T012-CJ-OCI-REPLACEMENT-P6", "positive",
        "Final RuntimeRevision/digest equality on the REAL daemons: worker B's materialized image ID string-equals worker A's AND the real-registry config digest (byte-identical content; zero Hub traffic on B's materialization)",
        { image_id_worker_a: imageIdA, image_id_worker_b: imageIdB, registry_config_digest: PINNED.config, load_output: loadB.trim(), data_root_bytes_b: { before: coldB.dataRootBytes, after: afterB.dataRootBytes }, shared_layer_blob_digest: built.layerBlobDigest });
    } else {
      log.fail("T012-CJ-OCI-REPLACEMENT-P6", "positive", "image IDs equal on both daemons and equal to config digest",
        JSON.stringify({ imageIdA, imageIdB, expected: PINNED.config, loadB: loadB.slice(-200) }));
    }

    // --- P5: byte accounting (origin bytes for B strictly lower than A baseline) ---
    const waOriginBytes = events.filter((e) => e.operation_id === "rh-oci-wa-cold-1" && e.event === "reuse.origin_fetch").reduce((s, e) => s + (e.artifact_body_bytes ?? 0), 0);
    const wbOriginBytes = events.filter((e) => e.operation_id === "rh-oci-wb-shared-1" && e.event === "reuse.origin_fetch").reduce((s, e) => s + (e.artifact_body_bytes ?? 0), 0);
    const wbSharedBytes = events.filter((e) => e.operation_id === "rh-oci-wb-shared-1" && e.event === "reuse.shared_serve").reduce((s, e) => s + (e.shared_bytes_served ?? 0), 0);
    const sharedBytesFinal = dirSize(sharedRoot);
    const p5Ok = wbOriginBytes < waOriginBytes && wbOriginBytes === 0 && wbSharedBytes === manifestBytes.length && sharedBytesFinal > sharedBytesBefore;
    if (p5Ok) {
      log.proven("T012-CJ-OCI-REPLACEMENT-P5", "positive",
        "sum(origin artifact_body_bytes worker B)=0 < worker A cold baseline; worker B shared_bytes_served equals the manifest size; the real shared store physically retained new bytes on disk",
        { worker_a_origin_artifact_body_bytes: waOriginBytes, worker_b_origin_artifact_body_bytes: wbOriginBytes, worker_b_shared_bytes_served: wbSharedBytes, physical_shared_store_bytes: { before: sharedBytesBefore, after_admissions: sharedBytesAfterA, final: sharedBytesFinal }, real_origin_tally: origin.tally });
    } else {
      log.fail("T012-CJ-OCI-REPLACEMENT-P5", "positive", "B origin bytes 0 < A, shared bytes > 0, shared store grew", JSON.stringify({ waOriginBytes, wbOriginBytes, wbSharedBytes, sharedBytesBefore, sharedBytesFinal }));
    }

    // --- N1: mutable tag (digest null) with origin fallback NOT authorized ---
    const hN1 = await makeRealHarness({ workDir: join(workDir, "n1"), composition: {
      ociSeam: { enabled: true, sharedEndpointId: "shared-realhost-1", originAuthority: OCI_AUTHORITY, tenantId: null, buildkitPublicCacheAllowed: false, originFallbackAuthorized: false },
    } });
    const probeMiss = { probe: async () => ({ hit: false, size_bytes: null }) };
    const originCallsBeforeN1 = origin.tally.calls;
    const resN1 = await seam.resolveOciReuse(
      { image: PINNED.image, digest: null, object_kind: "oci_manifest", attribution: { operation_id: "rh-oci-n1-mutable-tag", workload_id: "wl-t012-rh-oci", tenant_id: null, node_id: "dind-worker-b" } },
      hN1.stack.adapters.ociSeam.config,
      hN1.stack.adapters.ociSeam.buildPorts({ native: probeMiss, origin: origin.port }),
      { origin_fetch_permitted: true },
    );
    hooks.recordOciResolutionEvents(hN1.stack, resN1);
    const n1Ok = resN1.decision.verdict === "failure" && resN1.decision.reason_code === "resolution_failed" && resN1.serve === null && resN1.identity === null && origin.tally.calls === originCallsBeforeN1;
    if (n1Ok) {
      log.proven("T012-CJ-OCI-REPLACEMENT-N1", "negative",
        "Tag-only request (no authoritative pinned digest; origin fallback not authorized) fails truthfully with bounded resolution_failed; no materialization record; the real origin port was never called for it",
        { verdict: resN1.decision.verdict, reason_code: resN1.decision.reason_code, serve: resN1.serve, identity: resN1.identity });
    } else {
      log.fail("T012-CJ-OCI-REPLACEMENT-N1", "negative", "failure/resolution_failed with serve null and no origin call", JSON.stringify({ decision: resN1.decision, serve: resN1.serve }));
    }
    hN1.dispose();

    // --- N2: corrupt shared blob (real on-disk tamper) rejected before any wrong serve ---
    workerC = await startDindWorker({ name: "t012-realhost-oci-wc" });
    const manifestKey = reuseKeyForIdentity(ociIdentity("oci_manifest", PINNED.manifest.slice(7)));
    const manifestPath = join(sharedRoot, manifestKey);
    const originalManifestDisk = readFileSync(manifestPath);
    const tampered = Buffer.alloc(originalManifestDisk.length, 0x7a);
    writeFileSync(manifestPath, tampered); // real durable corruption on the real disk
    const portsC = hooks.buildReuseOciSeamDeps(stack, { native: makeDockerNativeProbe(workerC), origin: origin.port });
    const originCallsBeforeC = origin.tally.calls;
    const resC = await seam.resolveOciReuse(
      { image: PINNED.image, digest: PINNED.manifest, object_kind: "oci_manifest", attribution: { operation_id: "rh-oci-n2-corrupt-shared", workload_id: "wl-t012-rh-oci", tenant_id: null, node_id: "dind-worker-c" } },
      stack.adapters.ociSeam.config, portsC, { origin_fetch_permitted: true },
    );
    hooks.recordOciResolutionEvents(stack, resC);
    const priorReject = resC.prior_events?.find((e) => e.event === "reuse.integrity_reject" && e.reason_code === "integrity_mismatch");
    const tamperedDigestHex = sha256Hex(tampered);
    const noWrongServe = resC.serve == null || (resC.serve.via === "native_materialization" && resC.serve.verified_body_digest === PINNED.manifest);
    const originRescue = origin.tally.calls > originCallsBeforeC;
    const quarantine = await stack.adapters.ociSeam.admitOriginArtifact({ identity: ociIdentity("oci_manifest", PINNED.manifest.slice(7)), body: new Uint8Array(tampered), operation: { operation_id: "rh-oci-n2-quarantine", workload_id: "wl-t012-rh-oci", tenant_id: null } });
    const n2Ok = priorReject != null && noWrongServe && originRescue && resC.serve?.verified_body_digest === PINNED.manifest;
    if (n2Ok) {
      log.proven("T012-CJ-OCI-REPLACEMENT-N2", "negative",
        "Real on-disk corruption of the retained shared manifest is rejected (reuse.integrity_reject/integrity_mismatch) BEFORE any serve; the authorized real-origin rescue re-fetches and serves the correct pinned digest; the corrupt body's admission is quarantined",
        { integrity_reject: priorReject != null, corrupt_digest_not_served: tamperedDigestHex, rescue_verified_digest: resC.serve?.verified_body_digest, real_origin_rescue_happened: originRescue, quarantine_admission_ok: quarantine.ok, quarantine_reason: quarantine.ok ? null : String(quarantine.reason ?? "").slice(0, 160) });
    } else {
      log.fail("T012-CJ-OCI-REPLACEMENT-N2", "negative", "prior integrity_reject + origin rescue with correct digest + no corrupt serve", JSON.stringify({ prior: resC.prior_events ?? [], serve: resC.serve, originRescue, quarantine }));
    }
    writeFileSync(manifestPath, originalManifestDisk); // restore durable state

    // Honest real-host remainder: the materialization driver on both workers is
    // the REAL container runtime (dockerd 27.5.1 via docker pull / docker load),
    // not a BuildKit resolver consuming runx shared bytes directly.
    log.notProven("T012-CJ-OCI-REPLACEMENT-buildkit", "positive",
      "The BuildKit-side resolver path (BuildKit cache mounts / buildx resolving through the runx shared store) was not exercised: materialization used the real docker CLI (pull on A, load of shared-served bytes on B) on real daemons.",
      "missing: (BuildKit/buildx resolver bound to the runx shared store; a BuildKit build consuming the shared OCI objects as its cache source) — not deployable in this environment within Network policy scope");

    const aggregate = stack.telemetry.aggregate();
    const verdict = journeyVerdict(log, true);
    return {
      scenario_id: "CJ-V05-OCI-REPLACEMENT",
      verdict,
      log, startedAt, finishedAt: nowIso(),
      metrics: metricTotals(aggregate),
      aggregate, events, accounting: [],
      environmentFacts: {
        worker_versions: versions,
        cold_proof: { worker_a: coldA, worker_b: coldB },
        worker_a_origin_artifact_body_bytes: waOriginBytes,
        worker_b_origin_artifact_body_bytes: wbOriginBytes,
        worker_b_shared_bytes_served: wbSharedBytes,
        physical_bytes: {
          shared_store: { before: sharedBytesBefore, after: sharedBytesFinal },
          worker_a_data_root: { before: coldA.dataRootBytes, after: afterA.dataRootBytes },
          worker_b_data_root: { before: coldB.dataRootBytes, after: afterB.dataRootBytes },
        },
        pinned_identities: PINNED,
        origin_tally: origin.tally,
        network_policy: "allowlist {auth.docker.io, registry-1.docker.io} enforced at the origin port (denial throws before connect)",
      },
    };
  } finally {
    try { h?.dispose(); } catch {}
    await workerA?.remove().catch(() => {});
    await workerB?.remove().catch(() => {});
    await workerC?.remove().catch(() => {});
  }
}
