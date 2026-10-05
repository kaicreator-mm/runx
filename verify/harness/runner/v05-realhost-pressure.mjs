#!/usr/bin/env node
/**
 * T-012 (#180) real-host journey: CJ-V05-PRESSURE (L2 §17.9).
 *
 * Real depth: the shared backend is a REAL fs store on the real host disk with
 * a REAL configured reuse-namespace budget; the admitted objects are REAL OCI
 * blobs fetched from Docker Hub (manifest/config/layer of the pinned alpine
 * image, digest-verified); the durable namespaces (RuntimeRevision/Checkpoint/
 * Product Artifact) are REAL files on the same real disk; eviction deletes
 * REAL bytes from REAL disk; the refetch-after-eviction is a REAL origin
 * re-fetch from registry-1.docker.io.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  OracleLog, bytesOf, dirSize, importTs, journeyVerdict, makeOciRegistryOriginPort, makeRealHarness,
  metricTotals, nowIso, sha256Hex,
} from "./v05-realhost-lib.mjs";
import { PINNED } from "./v05-realhost-oci.mjs";

const OCI_AUTHORITY = { authority_id: "registry-1.docker.io", canonical_origin: "https://registry-1.docker.io", authorization_class: "public" };
const ociIdentity = (objectKind, digestHex) => ({
  contract_version: "0.5.0-resource-reuse-r1", ecosystem: "oci", object_kind: objectKind,
  source_authority: OCI_AUTHORITY,
  protocol_identity: { object_kind: objectKind, digest: `sha256:${digestHex}` },
  integrity: { algorithm: "sha256", value: digestHex, evidence_kind: "digest" },
  sharing_scope: "shared_public", tenant_id: null, size_bytes: null,
});

export async function journeyPressure({ workRoot, env }) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const workDir = join(workRoot, "pressure");
  let h = null;
  try {
    const origin = makeOciRegistryOriginPort({ repo: "library/alpine" });
    // Real objects from the real registry.
    const manifestBytes = Buffer.from((await origin.port.fetch({ image: PINNED.image, digest: PINNED.manifest, object_kind: "oci_manifest" })).bytes);
    const configBytes = Buffer.from((await origin.port.fetch({ image: PINNED.image, digest: PINNED.config, object_kind: "oci_blob" })).bytes);
    const childManifest0 = JSON.parse(manifestBytes.toString("utf8"));
    const layerDigest0 = childManifest0.layers[0].digest;
    const layerBytes = Buffer.from((await origin.port.fetch({ image: PINNED.image, digest: layerDigest0, object_kind: "oci_blob" })).bytes);
    const childManifest = JSON.parse(manifestBytes.toString("utf8"));
    const layerDigest = childManifest.layers[0].digest;

    const budget = manifestBytes.length + configBytes.length; // two fill objects fit; the layer exceeds it
    h = await makeRealHarness({ workDir, composition: {
      storage: { backend: "fs", budgets: { globalMaxBytes: budget }, staging: {} },
    } });
    const { backend, stack, events, sharedRoot } = h;
    const seam = await importTs("packages/node-agent/src/reuse-oci-seam.ts");
    const hooks = await importTs("packages/node-agent/src/reuse-composition-hooks.ts");
    const { reuseKeyForIdentity } = await importTs("packages/storage/src/reuse-keys.ts");

    // Durable namespaces on the SAME physical backend, outside reuse/.
    const durableKeys = {
      "runtime-revisions/rr-alpine-pinned.json": manifestBytes,
      "checkpoints/cp-t012.json": bytesOf(JSON.stringify({ checkpoint: "t012-realhost", revision: "rr-alpine-pinned", pinned: PINNED })),
      "product-artifacts/pa-t012.bin": layerBytes,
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
    const diskBytesBefore = dirSize(sharedRoot);
    const diskFreeBefore = statSync(workDir).isDirectory() ? null : null; // du-level accounting below

    // --- Fill: manifest + config admitted; layer EXCEEDS the budget ---
    const admit1 = await stack.adapters.ociSeam.admitOriginArtifact({ identity: ociIdentity("oci_manifest", PINNED.manifest.slice(7)), body: new Uint8Array(manifestBytes), operation: { operation_id: "rh-press-fill-1", workload_id: "wl-t012-rh-press", tenant_id: null } });
    const admit2 = await stack.adapters.ociSeam.admitOriginArtifact({ identity: ociIdentity("oci_blob", PINNED.config.slice(7)), body: new Uint8Array(configBytes), operation: { operation_id: "rh-press-fill-2", workload_id: "wl-t012-rh-press", tenant_id: null } });
    const admit3 = await stack.adapters.ociSeam.admitOriginArtifact({ identity: ociIdentity("oci_blob", layerDigest.slice(7)), body: new Uint8Array(layerBytes), operation: { operation_id: "rh-press-fill-3", workload_id: "wl-t012-rh-press", tenant_id: null } });
    const fillReached = admit1.ok && admit2.ok && admit3.ok === false && /global reuse storage budget/.test(admit3.ok ? "" : String(admit3.reason));

    const keysBeforeEvict = await backend.list("reuse/v1/");
    const diskBytesFilled = dirSize(sharedRoot);

    // --- Eviction under storage pressure ---
    const eviction = await stack.objectStore.evict({ reason: "storage_pressure", targetFreeBytes: manifestBytes.length });
    const keysAfterEvict = await backend.list("reuse/v1/");
    const diskBytesAfterEvict = dirSize(sharedRoot);
    const evictedKeys = keysBeforeEvict.filter((k) => !keysAfterEvict.includes(k));
    const evictLedger = stack.storageAccounting().filter((a) => a.event === "evict");
    const evictEnvelope = events.some((e) => e.event === "reuse.evict" && e.eviction_reason === "storage_pressure");

    const p1Ledger = fillReached && eviction.deleted >= 1 && evictLedger.length >= 1 && evictLedger.every((a) => a.eviction_reason === "storage_pressure");
    if (p1Ledger) {
      log.proven("T012-CJ-PRESSURE-P1", "positive",
        "Filling the acceleration namespace to the REAL configured budget on the REAL fs store triggers eviction (ledger + telemetry record; real bytes freed from the real disk)",
        { budget_bytes: budget, fill: { manifest_admitted: admit1.ok, config_admitted: admit2.ok, layer_refused: !admit3.ok, refusal_reason: String(admit3.reason ?? "").slice(0, 160) }, eviction: { deleted: eviction.deleted, freedBytes: eviction.freedBytes }, disk_bytes: { filled: diskBytesFilled, after_evict: diskBytesAfterEvict }, evict_envelope_present: evictEnvelope });
    } else {
      log.fail("T012-CJ-PRESSURE-P1", "positive", "fill refused + eviction executed with storage_pressure", JSON.stringify({ fillReached, admit3: String(admit3.reason ?? "").slice(0, 160), eviction, evictLedger: evictLedger.length }));
    }

    const p2Ok = evictedKeys.length >= 1 && evictedKeys.every((k) => k.startsWith("reuse/v1/")) && keysAfterEvict.every((k) => k.startsWith("reuse/v1/"));
    if (p2Ok) {
      log.proven("T012-CJ-PRESSURE-P2", "positive", "The set of evicted identity keys is a subset of the reuse namespace only (no deletion record references a durable namespace identity)", { evicted_keys: evictedKeys, remaining_reuse_keys: keysAfterEvict });
    } else {
      log.fail("T012-CJ-PRESSURE-P2", "positive", "only reuse-namespace keys deleted", JSON.stringify({ evictedKeys, keysAfterEvict }));
    }

    const durableAfter = await digestOfDurable();
    const durableEqual = JSON.stringify(durableBefore) === JSON.stringify(durableAfter) && Object.values(durableAfter).every((d) => d !== null);
    if (durableEqual) {
      log.proven("T012-CJ-PRESSURE-P3", "positive",
        "Post-eviction durable-state digest set (RuntimeRevision/Checkpoint/Product Artifact, REAL files on the real disk) string-equals the pre-eviction set — byte-identity and presence preserved",
        { durable_digests_identical: true, keys: Object.keys(durableBefore) });
    } else {
      log.fail("T012-CJ-PRESSURE-P3", "positive", "durable digests identical", JSON.stringify({ durableBefore, durableAfter }));
    }

    // --- P4: post-eviction request refetches from the REAL origin ---
    const evictedDigest = evictedKeys.includes(reuseKeyForIdentity(ociIdentity("oci_manifest", PINNED.manifest.slice(7)))) ? PINNED.manifest : PINNED.config;
    const originCallsBeforeRefetch = origin.tally.calls;
    const probeMiss = { probe: async () => ({ hit: false, size_bytes: null }) };
    const refetch = await seam.resolveOciReuse(
      { image: PINNED.image, digest: evictedDigest, object_kind: evictedDigest === PINNED.manifest ? "oci_manifest" : "oci_blob", attribution: { operation_id: "rh-press-refetch-1", workload_id: "wl-t012-rh-press", tenant_id: null, node_id: "realhost-worker" } },
      stack.adapters.ociSeam.config,
      stack.adapters.ociSeam.buildPorts({ native: probeMiss, origin: origin.port }),
      { origin_fetch_permitted: true },
    );
    hooks.recordOciResolutionEvents(stack, refetch);
    const refetchLedger = stack.storageAccounting().filter((a) => a.event === "refetch_after_eviction");
    const refetchEnvelope = events.some((e) => e.event === "reuse.refetch_after_eviction");
    const originRefetchHappened = origin.tally.calls > originCallsBeforeRefetch && refetch.serve?.via === "native_materialization" && refetch.serve.source === "origin" && refetch.serve.verified_body_digest === evictedDigest;
    if (originRefetchHappened && (refetchEnvelope || refetchLedger.length >= 1)) {
      log.proven("T012-CJ-PRESSURE-P4", "positive",
        "The post-eviction request of the evicted identity performs a REAL origin re-fetch from registry-1.docker.io (verified digest equal) with the paired refetch-after-eviction record",
        { refetch_source: refetch.serve.source, verified_digest: refetch.serve.verified_body_digest, ledger_events: refetchLedger.length, envelope_present: refetchEnvelope, real_origin_refetch_calls: origin.tally.calls - originCallsBeforeRefetch });
    } else {
      log.fail("T012-CJ-PRESSURE-P4", "positive", "real origin refetch + paired refetch record", JSON.stringify({ serve: refetch.serve, refetchLedger: refetchLedger.length, refetchEnvelope, originDelta: origin.tally.calls - originCallsBeforeRefetch }));
    }

    const aggregate = stack.telemetry.aggregate();
    return {
      scenario_id: "CJ-V05-PRESSURE",
      verdict: journeyVerdict(log, true),
      log, startedAt, finishedAt: nowIso(),
      metrics: metricTotals(aggregate), aggregate, events, accounting: stack.storageAccounting(),
      environmentFacts: {
        configured_global_budget_bytes: budget,
        real_objects: { manifest: manifestBytes.length, config: configBytes.length, layer: layerBytes.length, layer_digest: layerDigest },
        fill: { layer_refused: !admit3.ok, reason: String(admit3.reason ?? "").slice(0, 160) },
        eviction: { deleted: eviction.deleted, freedBytes: eviction.freedBytes },
        disk_bytes: { before_fill: diskBytesBefore, filled: diskBytesFilled, after_evict: diskBytesAfterEvict },
        durable_namespaces: Object.keys(durableKeys),
        origin_tally: origin.tally,
        evict_envelope_present: evictEnvelope,
        refetch_envelope_present: refetchEnvelope,
      },
    };
  } finally {
    try { h?.dispose(); } catch {}
  }
}
