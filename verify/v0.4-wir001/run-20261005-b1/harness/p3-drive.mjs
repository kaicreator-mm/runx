// WIR001-P3 revision-backed Generic Job lane driver: submit a job whose
// runtime ref IS the seeded READY revision (busybox@manifest-digest), poll to
// terminal, assert the gated-OCI lane executed it (marker + exit code).
const [CP, TOKEN] = process.argv.slice(2);
const j = async (url, opts = {}) => {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
};
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const spec = {
  job: { idempotency_key: `p3-${Date.now()}`, tenant: "default", source: "generic" },
  compute: { cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, arch: "x86_64", interruptible: true, max_seconds: 600, isolation: "vm_or_trusted_pool", regions: [], capabilities: [], billing: ["spot", "on_demand"] },
  runtime: { image: "busybox", digest: "sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e" },
  storage: {},
  network: { egress_class: "registries", budget_action: "deny" },
  execution: { command: ["sh", "-c", "echo WIR001-P3-REVJOB-MARKER"], timeout_seconds: 120, side_effects: "none", env: {} },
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
console.log("terminal state:", job?.state, "exit:", job?.result?.exit_code, "error:", job?.last_error);
const logs = await j(`${CP}/v1/jobs/${jobId}/logs`, { headers: H });
const text = JSON.stringify(logs.body);
console.log("lane marker in logs:", text.includes("WIR001-P3-REVJOB-MARKER"));
console.log(job?.state === "Completed" && job?.result?.exit_code === 0 && text.includes("WIR001-P3-REVJOB-MARKER") ? "P3-JOB-LANE PASS" : "P3-JOB-LANE FAIL");
