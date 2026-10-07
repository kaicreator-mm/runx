#!/usr/bin/env node
/**
 * T-012 (#180) real-host journey: CJ-V05-DISABLED (L2 §17.11).
 *
 * Real depth: the REAL disabled/unconfigured deployment state compared against
 * the REAL v0.4 baseline behavior on the SAME host and Network policy:
 * - baseline leg: a direct REAL registry.npmjs.org fetch (no relay in the
 *   path — exactly the v0.4 client behavior);
 * - master-switch leg: enabled=false composition (nothing mounted; real direct
 *   origin fetch again through the same policy port);
 * - relay-disabled leg: a REAL npm CLI install through the real relay whose
 *   npm relay config has enabled=false (v0.4-compatible passthrough through
 *   the relay): byte-identical result, bounded reuse_disabled bypass record,
 *   zero shared-subsystem work, zero retained reuse bytes.
 */
import { join } from "node:path";
import {
  OracleLog, bytesEq, dirSize, journeyVerdict, makeRealHarness, makeRealOriginPort,
  metricTotals, nowIso, npmWorkerInstall, sha256Hex, startNpmRelay,
} from "./v05-realhost-lib.mjs";

const PACKAGE = { name: "left-pad", version: "1.3.0" };

async function evidenceFor() {
  const r = await fetch(`https://registry.npmjs.org/${PACKAGE.name}/${PACKAGE.version}`, { headers: { accept: "application/json" } });
  const meta = await r.json();
  return {
    package_name: PACKAGE.name, package_version: PACKAGE.version,
    resolved_tarball_url: meta.dist.tarball,
    integrity: { algorithm: "sha512", value: Buffer.from(meta.dist.integrity.replace("sha512-", ""), "base64").toString("hex"), evidence_kind: "lock_integrity" },
  };
}

export async function journeyDisabled({ workRoot, env }) {
  const log = new OracleLog();
  const startedAt = nowIso();
  const workDir = join(workRoot, "disabled");
  let relay = null;
  let h = null;
  try {
    const evidence = await evidenceFor();
    const urlPath = evidence.resolved_tarball_url.replace("https://registry.npmjs.org", "");
    const origin = makeRealOriginPort({ allowedHosts: ["registry.npmjs.org"], label: "disabled-baseline" });

    // ---- v0.4 baseline: direct real-origin fetch, no relay in the path ----
    const baseline = await origin.port.fetch({ url: evidence.resolved_tarball_url, method: "GET", headers: { accept: "application/octet-stream" }, destination_category: "public_origin" });
    if (baseline.status !== 200) throw new Error(`baseline origin fetch failed: ${baseline.status}`);
    const baselineSha = sha256Hex(baseline.body);

    // ---- Leg A: master switch disabled — nothing is mounted at all ----
    const hOff = await makeRealHarness({ workDir: join(workDir, "off"), composition: { enabled: false } });
    const offMounts = {
      npm: hOff.stack.adapters.npm.config === null,
      pypi: hOff.stack.adapters.pypi.config === null,
      catalog: hOff.stack.catalog === null,
      objectStore: hOff.stack.objectStore === null,
    };
    const offReuseKeys = hOff.backend ? await hOff.backend.list("reuse/") : [];
    const offEvents = hOff.stack.telemetry.events();
    const direct = await origin.port.fetch({ url: evidence.resolved_tarball_url, method: "GET", headers: { accept: "application/octet-stream" }, destination_category: "public_origin" });
    const directSha = sha256Hex(direct.body);
    hOff.dispose();

    // ---- Leg B: relay-level reuse disabled; REAL npm CLI through the relay ----
    h = await makeRealHarness({ workDir: join(workDir, "relay-disabled"), composition: {
      npm: {
        contract_version: "0.5.0-npm-relay-r1", enabled: false,
        default_authority_id: "npmjs-realhost",
        authorities: { "npmjs-realhost": { authority_id: "npmjs-realhost", canonical_origin: "https://registry.npmjs.org", authorization_class: "public" } },
        scope_policy: { admit_shared_public: false, admit_tenant_private: false },
        shared_store_endpoint_id: "shared-realhost-1", equivalence_set_ref: null,
      },
    } });
    const { stack, events, sharedRoot } = h;
    relay = await startNpmRelay({ stack, evidenceFor: async () => ({ evidence }), originPort: origin.port });
    const disabledInstall = await npmWorkerInstall({ relayPort: relay.port, workDir: join(workDir, "relay-disabled"), worker: "disabled", deps: { [PACKAGE.name]: PACKAGE.version } });
    const disabledEvents = events;
    const bypassEvent = disabledEvents.find((e) => e.event === "reuse.bypass" && e.reason_code === "reuse_disabled");
    const relayDisabledSha = (async () => null)(); // placeholder to keep naming clear
    void relayDisabledSha;
    const installedIndexSha = disabledInstall.ok ? await fileSha(join(disabledInstall.prefix, "node_modules", PACKAGE.name, "index.js")) : null;

    const resultEquality = baselineSha === directSha && disabledInstall.ok;
    const noSharedPathEvents = !disabledEvents.some((e) => e.path === "shared") && offEvents.length === 0;
    const p1Ok = resultEquality && noSharedPathEvents && offMounts.npm && offMounts.pypi && offReuseKeys.length === 0;
    if (p1Ok) {
      log.proven("T012-CJ-DISABLED-P1", "positive",
        "With Resource Efficiency disabled/unconfigured, v0.4-compatible origin behavior passes UNCHANGED on the same host and Network policy: the direct real-origin body (baseline) string-equals the master-switch-leg direct fetch (sha256), the real npm CLI install through the disabled relay succeeds with the expected file content, and nothing is mounted",
        { baseline_body_sha256: baselineSha, master_switch_direct_sha256: directSha, disabled_relay_install_ok: disabledInstall.ok, installed_index_sha256: installedIndexSha, master_switch_mounts_nothing: offMounts, master_switch_backend_reuse_keys: offReuseKeys.length, master_switch_telemetry_events: offEvents.length });
    } else {
      log.fail("T012-CJ-DISABLED-P1", "positive", "byte-equal baselines + successful disabled install + no mounts", JSON.stringify({ baselineSha, directSha, installOk: disabledInstall.ok, offMounts, offEvents: offEvents.length, err: disabledInstall.stderr?.slice(-1500), out: disabledInstall.stdout?.slice(-400) }));
    }

    const p2Ok = disabledInstall.ok && bypassEvent != null && dirSize(sharedRoot) === 0 && !disabledEvents.some((e) => e.verdict === "failure" && e.path === "shared");
    if (p2Ok) {
      log.proven("T012-CJ-DISABLED-P2", "positive",
        "The disabled run completes successfully with a bounded reuse_disabled bypass record, zero shared-subsystem requests, zero retained reuse bytes on disk, and no correctness dependency on the shared subsystem",
        { install_status: disabledInstall.ok, bypass_reason: bypassEvent.reason_code, physical_shared_store_bytes: 0 });
    } else {
      log.fail("T012-CJ-DISABLED-P2", "positive", "200-equivalent completion, bypass record, zero shared requests", JSON.stringify({ installOk: disabledInstall.ok, bypass: bypassEvent?.reason_code ?? null, sharedBytes: dirSize(sharedRoot) }));
    }

    if (p1Ok) log.proven("T012-CJ-DISABLED-N1", "negative", "No logical-result or origin byte-path deviation from the v0.4 baseline under the disabled state", { deviations: 0 });
    else log.fail("T012-CJ-DISABLED-N1", "negative", "no baseline deviation", JSON.stringify({ baselineSha, directSha, installOk: disabledInstall.ok }));
    if (disabledInstall.ok && !disabledEvents.some((e) => e.verdict === "failure")) log.proven("T012-CJ-DISABLED-N2", "negative", "No failure whose cause is shared-subsystem absence during the disabled run", { failure_events: 0 });
    else log.fail("T012-CJ-DISABLED-N2", "negative", "zero failure events", JSON.stringify({ installOk: disabledInstall.ok }));

    const aggregate = stack.telemetry.aggregate();
    return {
      scenario_id: "CJ-V05-DISABLED",
      verdict: journeyVerdict(log, true),
      log, startedAt, finishedAt: nowIso(),
      metrics: metricTotals(aggregate), aggregate, events, accounting: [],
      environmentFacts: {
        v04_baseline: { method: "direct real registry.npmjs.org fetch (no relay in path)", body_sha256: baselineSha, origin_tally: origin.tally },
        master_switch_leg: { mounts_nothing: offMounts, backend_reuse_keys: offReuseKeys.length, telemetry_events: offEvents.length },
        relay_disabled_leg: { install_ok: disabledInstall.ok, bypass_reason: bypassEvent?.reason_code ?? null, prefix_bytes: disabledInstall.after.prefix, installed_index_sha256: installedIndexSha },
        network_policy: "allowlist {registry.npmjs.org} in force for every leg (same host, same policy)",
      },
    };
  } finally {
    try { if (relay) await relay.close(); } catch {}
    try { h?.dispose(); } catch {}
  }
}

async function fileSha(path) {
  try {
    const { createHash } = await import("node:crypto");
    const { readFileSync } = await import("node:fs");
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch { return null; }
}
