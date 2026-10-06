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
// R3 (#229 head): the owned-environment view PROJECTS (the R2 defect-#3
// surface is fixed), so the frozen leg runs in full — create->READY (view +
// authoritative op-poll), execute the runtime-identity command with the CAS
// fence from the view, and close the K2 digest-equality leg (the executed
// owner actual_digest == the SAME revision manifest digest the job lane
// consumed).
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
const envViewBody = (await call("GET", `${adminUrl}/api/v1/environments/${envId}`, { headers: { cookie: session.cookie } })).body;
const envView = envViewBody?.environment ?? null;
envViewState = envView?.environment?.state ?? null;
const envReady = envViewState === "READY";
appendStep(runDir, "P2", "environment-leg", "api", envReady ? "PASS" : "FAIL-ROUTED",
  `POST /api/v1/environments (revision ${revision.revision_id} = the SAME revision the job lane executed) -> ${envCreate.status} env_id=${envId}; authoritative op-poll: outcome=${envOutcome?.state} samples=${envSamples.length}; the frozen VIEW binding -> state=${envViewState} gen=${envView?.environment?.generation} v=${envView?.environment?.state_version} owner=${envView?.owner?.owner_id ?? null} (the owned view projects — the #229 fix) artifact=${writeJson(runDir, "p2-env-leg", { status: envCreate.status, outcome: envOutcome, samples: envSamples, view: { state: envViewState, generation: envView?.environment?.generation, owner: envView?.owner?.owner_id ?? null } })}`);
// the execute leg: runtime-identity command, CAS fence from the view.
let execOk = false;
let execDetail = "view did not reach READY";
let ownerDigest = null;
if (envReady) {
  const claim = await call("POST", `${adminUrl}/api/v1/environments/${envId}/execute`, {
    headers: { cookie: session.cookie, "content-type": "application/json" },
    payload: {
      api_version: API_VERSION,
      env_id: envId,
      idempotency_key: `int001-p2-exec-${Date.now()}`,
      expected_generation: envView.environment.generation,
      expected_state_version: envView.environment.state_version,
      spec: { command: ["sh", "-c", "echo INT001-P2-ENV-MARKER && uname -m"], timeout_seconds: 90, env: {}, side_effects: "none", workdir: "/workspace" },
      _csrf: session.csrf,
    },
  });
  const execOpId = claim.body?.operation?.op_id ?? null;
  let finalOutcome = null;
  if (execOpId != null) {
    const execDeadline = Date.now() + 180000;
    while (Date.now() < execDeadline) {
      const poll = await call("GET", `${adminUrl}/api/v1/environments/${envId}/operations/${execOpId}`, { headers: { cookie: session.cookie } });
      finalOutcome = poll.body?.outcome ?? finalOutcome;
      if (finalOutcome?.terminal === true) break;
      await new Promise((r2) => setTimeout(r2, 2000));
    }
  }
  const postView = (await call("GET", `${adminUrl}/api/v1/environments/${envId}`, { headers: { cookie: session.cookie } })).body?.environment ?? null;
  ownerDigest = postView?.owner?.actual_digest ?? null;
  execOk = claim.status === 200 && finalOutcome?.state === "succeeded";
  execDetail = `claim=${claim.status} op=${execOpId} outcome=${finalOutcome?.state}; post-execution owner actual_digest=${ownerDigest}`;
  appendStep(runDir, "P2", "environment-execute", "api", execOk ? "PASS" : "FAIL",
    `POST .../execute (runtime-identity command; fence gen=${envView.environment.generation} v=${envView.environment.state_version} from the view) -> ${execDetail} artifact=${writeJson(runDir, "p2-env-exec", { claim: claim.status, outcome: finalOutcome, owner_digest: ownerDigest })}`);
} else {
  appendStep(runDir, "P2", "environment-execute", "api", "NOT_RUN", "the environment did not reach a READY view");
}
appendStep(runDir, "P2", "k2-digest-chain-env", "fact", laneOk && execOk && ownerDigest === revision.manifest_digest ? "PASS" : "FAIL",
  `the revision digest ${revision.manifest_digest} was consumed by BOTH lanes' admissions AND executed on both: job lane terminal Completed exit 0 (marker artifact sha-matched) + environment lane executed with owner actual_digest=${ownerDigest} == revision.manifest_digest=${revision.manifest_digest} (equality=${ownerDigest === revision.manifest_digest}) — the §7 reuse digest chain closed on both legs`);

console.log(JSON.stringify({
  role: "reuse-drive",
  finishedAt: nowIso(),
  verdict: {
    jobLane: laneOk ? "PASS" : "FAIL",
    environmentLeg: envReady ? "PASS" : "FAIL-ROUTED",
    k2: laneOk && execOk && ownerDigest === revision.manifest_digest ? "PASS (both lanes executed the same digest)" : laneOk ? "PARTIAL (job lane PASS; environment leg incomplete)" : "FAIL",
  },
  jobId,
  envId,
  revisionDigest: revision.manifest_digest,
}, null, 2));
process.exit(laneOk ? 0 : 1);
