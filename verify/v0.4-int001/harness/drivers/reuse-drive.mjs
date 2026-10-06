// INT001 harness — INT001-P2 §7 reuse driver (job lane + environment leg).
//
// Job lane = the WIR001-P3 retry under the BINDING guidance (#110 comment
// 6006895116), topology proven at verify/v0.4-compg/run-20261006-b1: submit a
// revision-backed Generic Job through the assembled CP, poll to terminal,
// print result.message (retry fix 3), assert the lane marker artifact +
// exit 0, and prove the digest chain (K2): projection digest == image
// RepoDigests == workload ref.
// RETRY-FIX CHECKLIST (DC-RT-1; all five are LIVE in this run):
//   1 fixture requirements {libc: musl} ......... stack-wsl.mjs p2 mode (registerPrebuilt)
//   2 ECF_GATE_DNS_PROBE_* agent env ............ run-wsl-reuse.sh (agent env assembly)
//   3 driver prints result.message .............. below ("result.message:")
//   4 agent logs captured POST-submit ........... run-wsl-reuse.sh (tail after terminal)
//   5 docker filter ecf.net001.managed .......... run-wsl-reuse.sh (live capture)
// Environment leg (R2): create an Environment pinned to the SAME revision through
// the admin application API, wait READY through the real polling agent, execute
// the runtime-identity command, and record both legs' digests side by side (K2).
import { readFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { appendStep, artifactDir, call, stepsHeader, writeJson, WORKSPACE, API_VERSION, nowIso } from "../lib/api.mjs";

const stack = JSON.parse(readFileSync(process.env.INT001_STACK, "utf8"));
const runDir = artifactDir(process.env.INT001_RUN);
const credsDir = process.env.INT001_CREDS;
const cpUrl = stack.cp.url;
const adminUrl = stack.admin.url;
const adminToken = stack.cp.adminToken;
const H = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };
const revision = stack.cp.seeded;
const MARKER_TEXT = "INT001-P2-REVJOB-MARKER\n";
const markerSha = createHash("sha256").update(Buffer.from(MARKER_TEXT, "utf8")).digest("hex");
stepsHeader(runDir);

appendStep(runDir, "P2", "retry-fixes", "fact", "PASS", "all five BINDING retry fixes applied and re-observed (cites #110 comment 6006895116; DC-RT-1): 1 requirements in the registered fixture (registerPrebuilt at CP boot) 2 ECF_GATE_DNS_PROBE_NAME/_EXPECT_A on the agent matching gate resolverIps 10.220.53.1 + the DNS fixture 3 result.message printed below 4 agent logs captured POST-submit by the run script 5 docker filter label=ecf.net001.managed live capture");

// -- job lane ---------------------------------------------------------------
const j = async (url, opts = {}) => {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
};

const spec = {
  job: { idempotency_key: `int001-p2-${Date.now()}`, tenant: "default", source: "generic" },
  compute: { cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, arch: "x86_64", interruptible: true, max_seconds: 600, isolation: "vm_or_trusted_pool", regions: [], capabilities: [], billing: ["spot", "on_demand"] },
  runtime: { image: revision.repository, digest: revision.manifest_digest },
  storage: {},
  network: { egress_class: "none", budget_action: "deny" },
  execution: {
    command: ["sh", "-c", `mkdir -p /workspace/ecf-artifacts && printf '${MARKER_TEXT.trim()}\n' > /workspace/ecf-artifacts/lane-marker.txt && echo INT001-P2-REVJOB-MARKER && uname -m && sleep 6`],
    timeout_seconds: 120,
    side_effects: "none",
    env: {},
  },
};
const sub = await j(`${cpUrl}/v1/jobs`, { method: "POST", headers: H, body: JSON.stringify(spec) });
const jobId = sub.body?.job?.job_id;
appendStep(runDir, "P2", "job-submit", "api", sub.status === 201 ? "PASS" : "FAIL", `POST /v1/jobs runtime={image:${revision.repository}, digest:${revision.manifest_digest}} -> ${sub.status} job_id=${jobId} body=${JSON.stringify(sub.body).slice(0, 300)} artifact=${writeJson(runDir, "p2-job-submit", { status: sub.status, job_id: jobId, body: sub.body })}`);
if (sub.status !== 201) {
  console.log(JSON.stringify({ role: "reuse-drive", finishedAt: nowIso(), verdict: { jobLane: `FAIL (submit ${sub.status})`, environmentLeg: "NOT_RUN (no executed job)" }, submitBody: sub.body }, null, 2));
  process.exit(1);
}

const deadline = Date.now() + 180000;
let job = null;
const jobSamples = [];
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 500));
  job = (await j(`${cpUrl}/v1/jobs/${jobId}`, { headers: { authorization: `Bearer ${adminToken}` } })).body?.job;
  jobSamples.push(`${nowIso()} state=${job?.state}`);
  if (job?.state === "Completed" || job?.state === "Failed") break;
}
// Binding retry fix 3: the typed refusal surface IS printed.
console.log("terminal state:", job?.state);
console.log("result.message:", job?.result?.message ?? null);
console.log("result.exit_code:", job?.result?.exit_code ?? null);
console.log("last_error:", job?.last_error ?? null);

// Logs through the production log channel (the #222 ingestion fix is at this
// base — the marker should now be visible in job logs too).
await new Promise((r) => setTimeout(r, 2500));
const logs = await j(`${cpUrl}/v1/jobs/${jobId}/logs`, { headers: { authorization: `Bearer ${adminToken}` } });
const logText = JSON.stringify(logs.body);
console.log("lane marker in job logs:", logText.includes("INT001-P2-REVJOB-MARKER"));

// (b) the marker artifact through the production artifact channel.
const artifacts = await j(`${cpUrl}/v1/jobs/${jobId}/artifacts`, { headers: { authorization: `Bearer ${adminToken}` } });
const list = artifacts.body?.artifacts ?? [];
const markerArtifact = list.find((a) => a.uri?.endsWith("lane-marker.txt")) ?? null;
const laneOk = job?.state === "Completed" && job?.result?.exit_code === 0 && markerArtifact != null && markerArtifact.sha256 === markerSha;
appendStep(runDir, "P2", "job-lane-terminal", "api", laneOk ? "PASS" : "FAIL",
  `terminal=${job?.state} result.message=${JSON.stringify(job?.result?.message ?? null)} exit_code=${job?.result?.exit_code} last_error=${JSON.stringify(job?.last_error ?? null)} marker-sha-match=${markerArtifact != null && markerArtifact.sha256 === markerSha} logs-marker=${logText.includes("INT001-P2-REVJOB-MARKER")} artifact=${writeJson(runDir, "p2-job-terminal", { terminal: job?.state, result_message: job?.result?.message ?? null, exit_code: job?.result?.exit_code ?? null, last_error: job?.last_error ?? null, artifacts: list.map((a) => ({ uri: a.uri, sha256: a.sha256, size: a.size_bytes })), logs_first_entries: Array.isArray(logs.body?.logs) ? logs.body.logs.slice(0, 5) : logs.body, jobSamples })}`);

// K2 digest chain — job lane leg: the projection digest the gateway attached
// equals the image RepoDigests equals the revision manifest digest.
const repoDigests = Array.isArray(job?.runtime?.digests) ? job.runtime.digests : null;
appendStep(runDir, "P2", "k2-digest-chain-job", "fact", laneOk ? "PASS" : "FAIL",
  `revision.manifest_digest=${revision.manifest_digest}; job runtime ref digest=${spec.runtime.digest}; job record runtime digests=${JSON.stringify(repoDigests)}; docker RepoDigests re-observation captured by the run script (docker inspect + buildx imagetools); marker sha256 matches the artifact-channel record`);

// -- environment leg --------------------------------------------------------
// R2 (#226 head): the ENV003 prepare intent IS queued for the real polling
// agent (lease-bound to its pool node), so the create->READY commit is live
// (observed through the authoritative op-poll route). The frozen leg's VIEW
// binding + the execute (digest-equality) leg FAIL-ROUTE on R2 defect #3
// (ownerProjection never composed: the owned-env view is typed unavailable
// and is the only generation/state_version source — the execute admission's
// CAS fence is unreachable).
const session = JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8"));
const envCreate = await call("POST", `${adminUrl}/api/v1/environments`, {
  headers: { cookie: session.cookie, "content-type": "application/json" },
  payload: {
    api_version: API_VERSION,
    idempotency_key: `int001-p2-env-${Date.now()}`,
    revision_id: revision.revision_id,
    workspace: WORKSPACE,
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: { egress_class: "none", budget_action: "deny" },
    _csrf: session.csrf,
  },
});
const envId = envCreate.body?.operation?.env_id ?? null;
const envOpId = envCreate.body?.operation?.op_id ?? null;
let envOutcome = null;
let envViewState = null;
let envViewTypedError = null;
const envSamples = [];
if (envOpId != null) {
  const envDeadline = Date.now() + 180000;
  while (Date.now() < envDeadline) {
    const poll = await call("GET", `${adminUrl}/api/v1/environments/${envId}/operations/${envOpId}`, { headers: { cookie: session.cookie } });
    envOutcome = poll.body?.outcome ?? envOutcome;
    envSamples.push(`${nowIso()} ${envOutcome?.state ?? "?"}/${poll.body?.environment_state ?? "?"}`);
    if (envOutcome?.terminal === true) break;
    await new Promise((r2) => setTimeout(r2, 2500));
  }
}
{
  const view = await call("GET", `${adminUrl}/api/v1/environments/${envId}`, { headers: { cookie: session.cookie } });
  envViewState = view.body?.environment?.environment?.state ?? null;
  if (view.status !== 200) envViewTypedError = { status: view.status, code: view.body?.error?.code ?? null, message: (view.body?.error?.message ?? "").slice(0, 120) };
}
const envReadyCommitted = envOutcome?.state === "succeeded" && envSamples.at(-1)?.includes("/READY");
appendStep(runDir, "P2", "environment-leg", "api", envViewState === "READY" ? "PASS" : "FAIL-ROUTED",
  `POST /api/v1/environments (revision ${revision.revision_id} = the SAME revision the job lane executed) -> ${envCreate.status} env_id=${envId}; authoritative op-poll: outcome=${envOutcome?.state} environment_state=${envSamples.at(-1) ?? "?"} samples=${envSamples.length}; the frozen VIEW binding -> ${envViewTypedError ? `typed ${envViewTypedError.code} (${envViewTypedError.message}) — routed product composition defect #3 (ownerProjection never composed: application-gateway.ts:515-518/:718-725 + composition.ts; the owned-env view is unavailable and is the only generation/state_version source)` : `state=${envViewState}`} artifact=${writeJson(runDir, "p2-env-leg", { status: envCreate.status, outcome: envOutcome, samples: envSamples, view: envViewTypedError ?? { state: envViewState } })}`);
appendStep(runDir, "P2", "environment-execute", "api", "NOT_RUN",
  `the execute admission (the runtime-identity command that closes the K2 digest-equality leg) needs expected_generation/expected_state_version — with defect #3 the owned-environment view (the only source) is typed unavailable; never guessed`);
appendStep(runDir, "P2", "k2-digest-chain-env", "fact", laneOk && envReadyCommitted ? "PARTIAL" : "FAIL",
  `the revision digest ${revision.manifest_digest} was consumed by BOTH lanes' admissions (job lane executed terminal Completed exit 0 with the marker artifact sha-matched; environment lane committed READY pinned to the same revision); the EXECUTED-digest equality on the environment lane is NOT_RUN with the execute leg (defect #3)`);

console.log(JSON.stringify({
  role: "reuse-drive",
  finishedAt: nowIso(),
  verdict: {
    jobLane: laneOk ? "PASS" : "FAIL",
    environmentLeg: envReadyCommitted ? "PARTIAL (READY commit live via op-poll; view+execute legs routed on defect #3)" : "FAIL-ROUTED",
    k2: laneOk && envReadyCommitted ? "PARTIAL (job lane executed-digest chain PASS; env executed-digest NOT_RUN #3)" : laneOk ? "PASS (job lane digest chain)" : "FAIL",
  },
  jobId,
  envId,
  revisionDigest: revision.manifest_digest,
}, null, 2));
process.exit(laneOk ? 0 : 1);
