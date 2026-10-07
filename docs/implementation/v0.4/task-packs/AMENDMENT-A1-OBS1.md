# v0.4 Task Pack Amendment A1 — OBS-1 Generic Job gated-OCI lane

Controller: claude-code:runx-v04-controller; session runx-v04-dispatch-20261002; transport github:kaicreator-mm.
Decision record: #135 (analysis `v0.4-OBS1-A1`, comment 5948820579, by chatgpt-web:runx-analyst; Controller decision on #135). Planning authority only; no code, branch, Execution Pack or dispatch is created by this amendment.

## Revision identities

| Revised pack | Predecessor | Successor | Change |
|---|---|---|---|
| NET001 | W1-R1 §NET001 (WAVE1-R1.md @ b418ca97edda627557426fefdc7db75162f69424) | **W1-R2 §NET001** = W1-R1 §NET001 + this amendment §A | revision-backed Generic Job lane through the same adapter |
| WIR001 | W2-R1 §WIR001 (WAVE2-R1.md @ b418ca97edda627557426fefdc7db75162f69424) | **W2-R2 §WIR001** = W2-R1 §WIR001 + this amendment §B | capability-selected routing of revision-backed Jobs, fail closed |
| INT001 | W3-R1 §INT001 | unchanged; its OBS-1 JIT input is resolved by §C | — |

All other W1-R1/W2-R1/W3-R1 packs are unchanged and keep revision R1. Where this amendment and the predecessor section conflict, this amendment governs for that task. Frozen PRD/L2/DAG unchanged; native dependency edges unchanged (0 added/removed): NET001 depends only on RT001/ENV001 contracts; the RT003 service and the NET001 adapter meet in WIR001, which already depends on both.

## Basis (verified by the Controller at version/v0.4.0@6e1a478bd1dafa295e867d2e73f1f201a9ff2a70)

- PRD §§7, 12.4 require one READY RuntimeRevision executed by both a Generic Job and an Environment as the same `image@sha256`; PRD §10 keeps the v0.3 hard gate in force; PRD §11 protects legacy Job behavior.
- L2 §5 step 6 requires Job and Environment both to materialize `repository@manifest_digest`; L2 §6 forbids bridge/host/ProcessRuntime fallback.
- Source: the real node-agent entrypoint makes the N002 gate mandatory; with a gate present `JobRunner` refuses non-ProcessRuntime backends; `ProcessRuntime.materialize()` is a no-op. Hence no qualified tuple executes a Generic Job by OCI digest under the gate, and an ungated Docker Job tuple is not v0.3-qualified (v0.3 Release Qualification §§2–4, #46 comment 5933267447). Option B (reuse an existing tuple) fails; Option C (Product/L2 amendment) is unnecessary.

## §A — NET001 (W1-R2) additions

Contract addition: the adapter's consumer-neutral typed workload identity covers a **revision-backed Generic Job execution** (a Job whose runtime resolves to a READY RuntimeRevision projection) in addition to Environment executions. For such a Job the adapter performs the same materialize-by-manifest-digest → holder → install → readback/inode/owner verification → launch → collect → teardown sequence. Job lifecycle authority (assignment dedupe/fencing, side-effect/retry authority, status/log/artifact handling, storage credentials, NetworkSpec budget/actions, timeout/abort) stays with the existing Job path; the adapter only executes the process inside the gate. The legacy prebuilt-Job path, its wire schema, gate identity/hash and policy semantics are unchanged.

Boundary change: replaces the W1-R1 statement "no legacy Job runner behavior changes" with: legacy Job observable behavior is unchanged; an **additive** Job-runner branch may hand a revision-backed Job (only when the node advertises the gated-OCI capability) to this adapter. No ProcessRuntime/bridge/host fallback for that lane.

Semantic kernel additions:
- NET001-K6 revision-backed Job launch ⇒ actual executed manifest digest = RT001 projection digest ∧ NET001-K1 holds for that execution before process creation.
- NET001-K7 gated-OCI capability absent/incompatible or holder missing for a revision-backed Job ⇒ typed refusal before RUNNING; never executed via ProcessRuntime or an ungated runtime.
- NET001-K8 for identical legacy prebuilt-Job inputs, Job lifecycle outcomes (dedupe, retry/side-effect authority, status, logs, artifacts, gate identity/hash) are regression-identical.

Oracle additions: NET001-P3 (real Linux) revision-backed Generic Job runs `repository@digest` through the adapter with full N001 readback; recorded container image digest equals the projection digest. NET001-N13 revision-backed Job with missing capability/holder refused before RUNNING with zero processes launched. NET001-N14 attempted fallback path absent (no ProcessRuntime launch for the lane). NET001-F4 Job teardown reaps descendants and removes holder/gate. NET001-F5 legacy Job dedupe/retry/status/log/artifact/network regression suites unchanged.

Allowed write set addition: the additive revision-backed-Job branch in the node-agent Job runner (S3 slot) and its tests. Forbidden: changing legacy Job admission/gate behavior for prebuilt Jobs.

## §B — WIR001 (W2-R2) additions

Contract addition: compose the RT003-resolved Job runtime consumer with NET001 so that a revision-backed Generic Job is assigned only to an agent advertising the consumer-neutral gated-OCI capability; with no such capable agent the Job is not dispatched to an incapable agent and surfaces a typed fail-closed outcome. Legacy prebuilt Jobs keep their existing dispatch and runtime selection. WIR001 registers and selects; executor semantics stay NET001's, lookup semantics RT003's.

Semantic kernel additions:
- WIR001-K5 dispatch(revision-backed Job, agent) ⇒ agent advertises gated-OCI capability.
- WIR001-K6 legacy prebuilt Job dispatch/runtime selection unchanged.

Oracle additions: WIR001-P3 assembled smoke: one READY revision executed as a Generic Job (via NET001) and as an Environment command on a capable local tuple. WIR001-N2b revision-backed Job with only legacy/incapable agents ⇒ typed fail-closed, never sent. WIR001-F4 legacy prebuilt Job end-to-end regression on the assembled build.

## §C — INT001 (unchanged pack; OBS-1 JIT input resolved)

INT001 proves, on one exact candidate and the real supported gated tuple, that one READY RuntimeRevision ID/digest is executed by both a Generic Job (through the NET001 lane) and an Environment, recording actual executed digests, Job and Environment full gate admission/readback/teardown, and `Job digest = Environment digest = revision manifest digest`. INT001 proves only; routing defects return to NET001/WIR001. VAL001 independently repeats the reuse assertion and includes the Generic Job lane in real gated-OCI/N001 validation with no-fallback proof.

## Contingency

If merged RT001/ENV001 contracts cannot represent the revision-backed Job consumer or the gated-OCI capability without changing those contracts, the NET001/WIR001 JIT Execution Pack generation stops as `TASK_PACK_DEFECT` and routes to #110 for a W0 contract amendment. That is not currently evidence of a DAG/L2/Product contradiction.

AMENDMENT=A1
SUCCESSOR_REVISIONS=NET001:W1-R2, WIR001:W2-R2
DAG_EDGES_CHANGED=0
IMPLEMENTATION_AUTHORIZATION=NO
