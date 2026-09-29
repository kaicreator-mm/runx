# L2 Architecture Evidence — v0.3 Research Addendum (2026-09-29)

Status: **ADDITIVE / PARTIAL-L2 / PRE-FREEZE**  
Parent L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`  
Planning branch: `version/v0.3.0`  
Parent planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Addendum source checkpoint before this file: `version/v0.3.0@3b7b64ff634364065d1f16c3b42517476dba82be`  
Standard: `kaicreator-mm/ai-development-standard v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 0. Authority and scope

This document is an additive L2 checkpoint produced after the initial v0.3 L2 was written. It does not reopen already-frozen ADRs by analogy to external systems and does not expand product scope while Issue #11 remains unresolved.

Its purposes are:

1. record new source-backed architecture evidence discovered while refining the Task DAG;
2. add a newly discovered execution-protocol UNKNOWN that can affect failure semantics;
3. route external research into `CURRENT`, `CONDITIONAL`, `FUTURE`, or `REJECT/DEFER` buckets;
4. prevent future sandbox/workspace research from silently entering the v0.3 release scope.

If this addendum conflicts with later accepted #11 product authority or with an exact-evidence amendment after #12/#25, the later explicit amendment must state the superseded decision. No implicit precedence is allowed.

## 1. New evidence sources

Project-local source inspected on `version/v0.3.0@3b7b64ff634364065d1f16c3b42517476dba82be`:

- `packages/control-plane/src/agent-gateway.ts`
- `packages/control-plane/src/store/sqlite.ts`
- `packages/control-plane/src/scheduler.ts`
- `packages/node-agent/src/agent.ts`
- `packages/node-agent/src/runner.ts`

Adjacent-system research is tracked in GitHub rather than treated as local runtime proof:

- #13 Cloudflare Computer
- #14 landscape index
- #15 GARM
- #16 Taskcluster Worker Manager
- #17 GitLab Fleeting
- #18 SkyPilot
- #19 Nomad
- #20 E2B Runtime
- #21 DeepSeek DSec
- #22 AgentENV
- #23 LLM-vendor execution-fabric convergence
- #24 future Environment/Workspace/Snapshot ADR input

External production/reference evidence may influence architecture questions, but it cannot satisfy a runx executable Gate by itself.

## 2. New Architecture UNKNOWN U-08 — assignment redelivery and execution identity

### Source facts

Current assignment delivery intentionally supports redelivery:

```text
SqliteStore.nextAssignment()
  -> selects undelivered assignments
  -> also selects delivered assignments while Job state == Acquiring
```

`AgentGateway.heartbeat()` builds an assignment and marks it delivered before returning the heartbeat response.

`AgentLoop` continues heartbeat scheduling while dispatching assignment execution asynchronously.

`JobRunner.execute()` pushes each received `JobAssignment` into an in-memory FIFO queue. The current queue path does not visibly deduplicate by `assignment_id` before enqueueing.

Normally, the first `Preparing` status advances the Job out of `Acquiring`, which closes the redelivery condition. The unresolved failure window is therefore:

```text
Agent receives assignment
-> assignment starts/queues locally
-> Preparing status is delayed/lost/unacknowledged
-> later heartbeat still succeeds
-> CP still observes Job=Acquiring
-> same assignment can be returned again
-> runner receives a duplicate immutable assignment identity
```

### UNKNOWN

| ID | UNKNOWN | Impact | Evidence disposition | Freeze effect |
|---|---|---|---|---|
| U-08 | Can assignment redelivery during an ambiguous/delayed `Preparing` transition cause the same immutable assignment to run more than once or repeat an external side effect? Are existing `job_id`/attempt/assignment/lease/epoch identities sufficient, or is explicit execution/runtime-incarnation identity needed? | Failure semantics, external-side-effect safety, recovery, execution contract | **EXECUTABLE_DEMO_REQUIRED (E2 initially)** — Issue #25 | v0.3 execution-delivery/fencing semantics are not fully frozen until #25 is adopted into L2. |

Research Demo authority: #25 — `[v0.3][Research][E2] Prove assignment redelivery cannot cause duplicate execution or side effects`.

### Required interpretation

The desired property is **not** general exactly-once Job execution.

The narrower requirement is:

> A single immutable assignment identity must not accidentally create a second underlying execution/effect merely because delivery or the first status transition is ambiguous. A successor execution must have explicit retry/recovery authority and distinguishable identity.

Issue #25 determines whether current mechanisms already satisfy that property or whether v0.3 requires an execution-delivery/fencing repair.

## 3. Research-derived constraints relevant to current v0.3

### C-11 — Enforcement-before-ready is now independently supported, but still unproven locally

Cloudflare Computer (#13) and DSec (#21) independently support the ordering principle:

```text
select NetworkPolicy revision
-> bind/install enforcement
-> verify enforcement identity/currentness
-> Runtime READY
-> Assignment execution allowed
```

This strengthens the architecture question in #12 but does not resolve U-01. #12 remains the E3 authority for the real runx worker/egress path.

Disposition: **CURRENT EVIDENCE INPUT / BLOCKING VIA #12**.

### C-12 — Desired placement and final node admission are distinct concerns

DSec (#21) provides strong external evidence for cluster-level placement followed by node-local admission based on fresher local state.

Current runx fixed-pool capacity reservation is atomically protected in SQLite, which prevents two Control Plane allocators from oversubscribing the same recorded ledger. However, the Agent also reports best-effort CPU/memory/disk observations, and the current assignment path does not establish a separate node-local admission/rejection protocol before enqueue.

Disposition for v0.3:

- **STATIC RESEARCH / CONDITIONAL** under #21;
- do not create a production NodeAdmission task solely by analogy;
- if #21/source analysis demonstrates a current correctness or safety gap rather than only future scale hardening, materialize a focused UNKNOWN/demo before L2 freeze.

### C-13 — Infrastructure recovery must remain distinct from Job replay

SkyPilot (#18), Nomad (#19), Cloudflare Computer (#13), and DSec (#21) reinforce the distinction:

```text
provider/resource replacement
!=
assignment redelivery
!=
application retry
```

runx already refuses automatic retry for `side_effects=external`. #25 must verify that delivery ambiguity does not bypass that higher-level retry policy.

Disposition: **CURRENT execution-semantics input**.

### C-14 — Execution backend capability differences must remain explicit

DSec, E2B, AgentENV, and Cloudflare Computer expose materially different execution backends/isolation classes behind stable APIs.

Potential future runx model:

```text
ExecutionBackend
  + explicit capability profile
```

This is useful architectural direction but current v0.3 still freezes trusted Docker/VM worker semantics under ADR-009.

Disposition: **DEFER / extension seam only**.

## 4. Future ADR boundary — Environment / Workspace / Snapshot

Issue #24 is the canonical future research bucket for:

- Environment/Workspace durable identity;
- pause/resume;
- snapshot/checkpoint/fork;
- remote durable/immutable backing vs local writable materialization/cache;
- snapshot compatibility identity;
- microVM/untrusted execution.

For v0.3:

```text
Environment/Workspace/Snapshot = NON-BLOCKING / OUTSIDE RELEASE DAG
```

unless #11 explicitly restores a product requirement that moves one of these semantics into current scope.

No current decision selects SQLite/FUSE, 3FS, EROFS, OverlayBD, ublk, Firecracker, provider-volume snapshots, S3/CAS, or any other specific mechanism.

## 5. Explicit non-adoptions from scale-specific external systems

Do not add to v0.3 solely because DSec/AgentENV use them:

- 3FS or another distributed filesystem dependency;
- custom EROFS/OverlayBD/ublk image paths;
- DAMON/memory-balloon/high-density memory overcommit mechanisms;
- custom dockerd/runtime modifications;
- Firecracker/KVM;
- extreme per-node sandbox packing assumptions;
- generalized persistent workspaces/snapshots.

These mechanisms require runx-specific product need and scale evidence.

## 6. Stage-2 Gate state after research refinement

Full L2/Task DAG freeze remains blocked by:

1. **G001 / #11** — canonical v0.3 product/scope authority;
2. **R001 / #12** — real network hard-gate E3 result and L2 adoption;
3. **R002 / #25** — assignment redelivery/execution ambiguity E2 result and L2 adoption.

#15–#24 are valuable static research inputs, but they are not all release blockers. They only become blocking when a finding is explicitly elevated into a current material UNKNOWN or required production concern.

## 7. Routing rule for #25

After #25:

### If PASS

- record that current assignment/attempt/lease/epoch model plus observed protocol behavior is sufficient for the tested delivery ambiguity;
- add the failure scenario to V001 regression/validation planning;
- do not create a production `ExecutionIdentity` feature merely by analogy to other systems.

### If FAIL — narrow duplicate-delivery defect

- freeze a focused assignment-delivery/deduplication contract;
- materialize one implementation concern with required review and exact failure-regression evidence;
- preserve at-least-once Job semantics while preventing accidental duplicate execution of one immutable assignment.

### If FAIL — broader runtime-incarnation ambiguity

- reopen the execution identity decision in L2;
- define whether `ExecutionIdentity` and/or `RuntimeInstanceIdentity` is required;
- only then materialize implementation tasks.

## 8. Planning consequence

`docs/TASK-DAG-v0.3.md` must remain PRE-FREEZE and must include #25 as a Stage-2 prerequisite. Integration/release work cannot claim the execution-delivery failure semantics are closed until #25 is dispositioned and any activated repair task is complete.
