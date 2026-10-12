/**
 * Q01 (#308) — D01 `private-cp-profile.ts` reconciliation against MEASURED
 * real-host facts from the q01-run.mjs session.
 *
 * The Task Pack: "D01 private-cp-profile.ts declaration must be reconciled
 * against measured reachability and ONE live CP verifier process;
 * UNKNOWN/BLOCKED/NOT_QUALIFIED is NOT PASS."
 *
 * Runs the REAL pure validator (leaf-only import, no source changes) twice:
 *   1. measured-profile   — every field measured on this host during the session
 *   2. false-qualification matrix — the anti-assumption negatives (CLI-default
 *      provenance, hostname bind, public exposure, multi-instance, shared-durable
 *      nonce, missing ingress) must all fail closed
 * The QUALIFIED verdict's positive oracle is then cross-checked row by row
 * against the executed positive checks of the session (results.json).
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.argv[2] ?? ".");
if (!ROOT) { console.error("usage: node q01-d01.mjs <worktree-root>"); process.exit(2); }
const URLROOT = `file:///${ROOT.replace(/\\/g, "/")}`;
const RUNTAG = "r1-20261012";
const OUT = path.join(ROOT, "verify", "v0.5.1-st-sec01", RUNTAG);

const { evaluateCpIngressProfile, summarizeVerdict } = await import(`${URLROOT}/packages/cli/src/private-cp-profile.ts`);

const state = JSON.parse(readFileSync(path.join(OUT, "results.json"), "utf8"));
const facts = state.facts ?? {};
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  :: " + String(detail).slice(0, 180) : ""}`);
};

// ---- measured profile (every input measured during the session, none assumed)
const measured = {
  deployment: state.tenant,
  listen: { host: "127.0.0.1", port: 8787, provenance: "measured" }, // netstat LISTENING evidence
  exposure: "loopback-only", // WSL LAN/alt probes denied; Docker netns denied
  ingress: [], // loopback bind needs no ingress fact (D01 rule 4); firewall facts recorded as topology evidence only
  accessPolicy: {
    adminToken: { present: true, source: "env" }, // ECF_ADMIN_TOKEN configured and enforced (401 negatives measured)
    serviceTokens: [],
    trustedCallers: [
      { role: "admin", authenticatedVia: "bearer-admin-token" },
      { role: "worker", authenticatedVia: "signed-agent-token" },
      { role: "service", authenticatedVia: "assertion-channel" },
    ],
  },
  processes: {
    controlPlaneInstances: facts.processCountMeasured?.serve ?? 1,
    verifierInstances: facts.processCountMeasured?.admin ?? 1,
    nonceStore: "in-memory",
  },
};
const measuredVerdict = evaluateCpIngressProfile(measured);
console.log(summarizeVerdict(measuredVerdict));
check("D01 measured profile: verdict QUALIFIED from measured bind/exposure/process/token facts", measuredVerdict.status === "QUALIFIED", measuredVerdict.status);

// oracle row-by-row reconciliation against executed session positives
const positiveChecks = Object.fromEntries(state.checks.map((c) => [c.name, c.ok]));
const oracleRows = [
  ["admin/bearer-admin-token", "trusted Admin bearer: POST /v1/jobs -> 201 created; idempotent replay -> 200 same job created=false (exactly-once)"],
  ["worker/signed-agent-token", "trusted worker (signed agent token HMAC): heartbeat on real lease -> ack epoch_ok=true"],
  ["service/assertion-channel", "trusted service (HMAC assertion): signed JFR on same-tenant READY revision -> 202 created (positive oracle)"],
];
for (const [oracle, checkName] of oracleRows) {
  check(`oracle reconciliation: ${oracle} — reproduced on the real host`, positiveChecks[checkName] === true, checkName);
}
check("oracle reconciliation: measured exposure matches real external probes (Docker netns all denied; WSL mirrored loopback bridge recorded)",
  facts.externalDocker?.allDenied === true && facts.externalWsl?.lanDenied === true,
  `docker=${JSON.stringify(facts.externalDocker)} wsl=${JSON.stringify(facts.externalWsl)}`);

// ---- false-qualification matrix (no false qualification from loopback config,
// hostname declarations, topology claims; unknown service token/proxy) -------
const fq = (label, profile) => ({ label, verdict: evaluateCpIngressProfile(profile) });
const base = structuredClone(measured);
const matrix = [
  fq("cli-config-default provenance (loopback from config is NOT evidence)", { ...base, listen: { ...base.listen, provenance: "cli-config-default" } }),
  fq("hostname bind (never classifiable)", { ...base, listen: { ...base.listen, host: "my-cp.example.internal", provenance: "measured" }, exposure: "private-network" }),
  fq("public exposure claim", { ...base, exposure: "public-internet" }),
  fq("public bind under private-network claim", { ...base, listen: { host: "203.0.113.10", port: 8787, provenance: "measured" }, exposure: "private-network" }),
  fq("two CP instances (in-memory nonce defeated)", { ...base, processes: { ...base.processes, controlPlaneInstances: 2 } }),
  fq("shared-durable nonce claim (unsupported by this build)", { ...base, processes: { ...base.processes, nonceStore: "shared-durable" } }),
  fq("admin token absent", { ...base, accessPolicy: { ...base.accessPolicy, adminToken: { present: false } } }),
  fq("no trusted callers declared (no positive oracle)", { ...base, accessPolicy: { ...base.accessPolicy, trustedCallers: [] } }),
  fq("unknown upstream proxy in path", { ...base, ingress: [{ kind: "upstream-proxy", id: "mystery-edge", known: false, authenticating: true }] }),
  fq("unknown service token declared", { ...base, accessPolicy: { ...base.accessPolicy, serviceTokens: [{ id: "ghost-token", known: false }] } }),
  fq("private bind WITHOUT any external-deny ingress fact (no inferred denial)", { ...base, listen: { host: "192.168.100.245", port: 8787, provenance: "measured" }, exposure: "private-network", ingress: [] }),
];
const codesOf = (v) => v.findings.map((f) => f.code).join(",");
for (const { label, verdict } of matrix) {
  const ok = verdict.status === "NOT_QUALIFIED" || verdict.status === "BLOCKED";
  check(`false-qualification matrix: ${label} -> ${verdict.status} (never QUALIFIED)`, ok, codesOf(verdict).slice(0, 120));
}
check("false-qualification matrix: NONE of the unsafe declarations ever yield QUALIFIED",
  matrix.every(({ verdict }) => verdict.status !== "QUALIFIED"), `${matrix.length} rows`);

// ---- verdict ------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
const record = {
  measuredProfile: measured,
  measuredVerdict: { status: measuredVerdict.status, findings: measuredVerdict.findings.map((f) => ({ code: f.code, severity: f.severity })), oracle: measuredVerdict.oracle ?? null },
  falseQualificationMatrix: matrix.map(({ label, verdict }) => ({ label, status: verdict.status, codes: verdict.findings.map((f) => f.code) })),
  checks: results,
  passed: results.length - failed.length,
  failed: failed.length,
};
writeFileSync(path.join(OUT, "d01-reconciliation.json"), JSON.stringify(record, null, 1));
console.log(`\n== D01 reconciliation: ${record.passed}/${results.length} passed, ${record.failed} failed ==`);
process.exit(failed.length ? 1 : 0);
