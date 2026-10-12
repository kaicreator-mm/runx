// Q03 #310 — summarize the sqlite forensics snapshot for the terminal.
import { readFileSync } from "node:fs";
const p = process.argv[2];
const d = JSON.parse(readFileSync(p, "utf8"));
console.log("counts:", JSON.stringify(d.counts));
console.log("jobs:");
for (const j of d.jobs) console.log(" ", j.id, "|", j.tenant, "|", j.state, "|", String(j.idempotency_key).slice(0, 28));
console.log("bindings:", d.job_revision_bindings.length);
for (const b of d.job_revision_bindings) console.log(" ", b.tenant, "|", b.revision_id, "|", String(b.idempotency_key).slice(0, 28), "| fp", String(b.fingerprint).slice(0, 12));
console.log("references:", d.runtime_consumer_references.length);
for (const r of d.runtime_consumer_references) console.log(" ", JSON.stringify(r).slice(0, 160));
console.log("revisions:");
for (const r of d.runtime_revisions) console.log(" ", r.revision_id, "|", r.tenant, "|", r.state, "|", String(r.manifest_digest).slice(0, 22));
console.log("build_operations:");
for (const o of d.build_operations ?? []) console.log(" ", String(o.operation_id ?? "").slice(0, 30), "|", o.state, "|", String(o.error ?? "").slice(0, 60));
console.log("enforcement_bindings:", (d.enforcement_bindings ?? []).length);
for (const e of d.enforcement_bindings ?? []) console.log(" ", e.job_id, "|", e.status, "|", String(e.last_reason ?? "").slice(0, 40));
