// COMPG P3 re-run — revision-backed Generic Job lane driver (binding retry
// guidance: the driver prints result.message, not only last_error). Submit a
// job whose runtime ref IS the production-registered READY revision, poll to
// terminal, and prove the REAL gated lane executed it:
//   (a) terminal Completed + exit_code 0;
//   (b) the LANE MARKER artifact — written by the workload INSIDE the gated
//       container to /workspace/ecf-artifacts/ — collected through the
//       production artifact channel and cryptographically matched by
//       sha256 against the marker bytes;
//   (c) the job-log fetch is reported for the record: agent log-chunk
//       ingestion is a RECORDED PRE-EXISTING PRODUCT DEFECT at this base
//       (client POSTs {chunks} while /v1/agent/logs parses a bare array →
//       HTTP 400), routed to the Controller per the failure-matrix class
//       (product defect) — never silently treated as a lane failure.
const [CP, TOKEN, IMAGE, DIGEST] = process.argv.slice(2);
const MARKER_TEXT = "COMPG-P3-REVJOB-MARKER\n";
const { createHash } = await import("node:crypto");
const markerSha = createHash("sha256").update(Buffer.from(MARKER_TEXT, "utf8")).digest("hex");

const j = async (url, opts = {}) => {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
};
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const spec = {
  job: { idempotency_key: `compg-p3-${Date.now()}`, tenant: "default", source: "generic" },
  compute: { cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, arch: "x86_64", interruptible: true, max_seconds: 600, isolation: "vm_or_trusted_pool", regions: [], capabilities: [], billing: ["spot", "on_demand"] },
  runtime: { image: IMAGE, digest: DIGEST },
  storage: {},
  // egress_class "none": the gated lane's own compiler requires a scoped
  // proxy endpoint for "registries" (job-gate.ts CLASSES_WITH_PROXY) and this
  // tuple carries no proxy fixture (the NET001 real-tuple suite owns the
  // proxy legs). The lane oracle is unchanged: the job runs inside the REAL
  // gated netns with DNS-probe-gated readiness.
  network: { egress_class: "none", budget_action: "deny" },
  // The workload writes the lane marker into the gated container's artifact
  // dir (/workspace/ecf-artifacts — ECF_ARTIFACT_DIR), then lingers briefly
  // so the harness docker-filter capture observes the live lane containers.
  execution: {
    command: ["sh", "-c", `mkdir -p /workspace/ecf-artifacts && printf '${MARKER_TEXT.trim()}\n' > /workspace/ecf-artifacts/lane-marker.txt && echo COMPG-P3-REVJOB-MARKER && sleep 6`],
    timeout_seconds: 120,
    side_effects: "none",
    env: {},
  },
};
const sub = await j(`${CP}/v1/jobs`, { method: "POST", headers: H, body: JSON.stringify(spec) });
console.log("submit:", sub.status, sub.body?.job?.job_id);
const jobId = sub.body?.job?.job_id;
const deadline = Date.now() + 180000;
let job;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 500));
  job = (await j(`${CP}/v1/jobs/${jobId}`, { headers: H })).body?.job;
  if (job?.state === "Completed" || job?.state === "Failed") break;
}
// Binding retry guidance: print result.message (and the full result facts).
console.log("terminal state:", job?.state);
console.log("result.message:", job?.result?.message ?? null);
console.log("result.exit_code:", job?.result?.exit_code ?? null);
console.log("last_error:", job?.last_error ?? null);

// The LogStreamer flushes asynchronously; allow the final delivery attempts
// to land before reporting (expected empty — recorded product defect).
await new Promise((r) => setTimeout(r, 2500));
const logs = await j(`${CP}/v1/jobs/${jobId}/logs`, { headers: H });
const logText = JSON.stringify(logs.body);
console.log("logs response (first 200 chars):", logText.slice(0, 200));
console.log("lane marker in job logs:", logText.includes("COMPG-P3-REVJOB-MARKER"));

// (b) the marker artifact through the production artifact channel.
const artifacts = await j(`${CP}/v1/jobs/${jobId}/artifacts`, { headers: H });
const list = artifacts.body?.artifacts ?? [];
const markerArtifact = list.find((a) => a.uri?.endsWith("lane-marker.txt")) ?? null;
console.log("artifacts:", JSON.stringify(list.map((a) => ({ uri: a.uri, sha256: a.sha256.slice(0, 16), size: a.size_bytes }))));
console.log("marker artifact sha256 matches:", markerArtifact != null && markerArtifact.sha256 === markerSha);
console.log(
  job?.state === "Completed" && job?.result?.exit_code === 0 && markerArtifact != null && markerArtifact.sha256 === markerSha
    ? "P3-JOB-LANE PASS"
    : "P3-JOB-LANE FAIL",
);
