# L2 Architecture Evidence — v0.3 Research Addendum (2026-09-29)

Status: **ADDITIVE / PARTIAL-L2 / PRE-FREEZE — SCOPE FROZEN; U-08 RESOLVED**  
Parent L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`  
Product/Scope authority: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`  
Planning branch: `version/v0.3.0`  
Parent planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Standard: `kaicreator-mm/ai-development-standard v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 0. Authority and scope

This document is an additive L2 checkpoint. It does not reopen already-frozen ADRs by analogy to external systems.

Issue #11 is resolved by `docs/PRD-v0.3-SCOPE-AUTHORITY.md`:

- v0.3 is a production-hardening / release-qualification successor to the current v0.2-derived implementation;
- multi-active / HA is **not required** for v0.3;
- hostile/untrusted multi-tenant execution is **not required** for v0.3;
- persistent Environment/Workspace/Snapshot semantics are **not required** for v0.3;
- Generic Job semantics remain at-least-once; no exactly-once product claim is introduced.

Therefore initial L2 UNKNOWN U-02 is resolved: the single-active SQLite architecture remains valid for v0.3. The `Store` port remains a future extension seam.

This addendum also records the now-adopted R002 evidence for U-08. U-01 remains pending Fresh Independent rereview under Issue #29.

## 1. Evidence sources

Project-local source originally inspected on `version/v0.3.0@3b7b64ff634364065d1f16c3b42517476dba82be`:

- `packages/control-plane/src/agent-gateway.ts`
- `packages/control-plane/src/store/sqlite.ts`
- `packages/control-plane/src/scheduler.ts`
- `packages/node-agent/src/agent.ts`
- `packages/node-agent/src/runner.ts`

Adjacent-system research remains supporting evidence only:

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

External evidence may influence architecture questions, but it cannot satisfy a runx executable Gate by itself.

## 2. U-08 — assignment redelivery and execution identity

### 2.1 Source facts

Current assignment delivery intentionally supports redelivery while a Job remains `Acquiring`:

```text
SqliteStore.nextAssignment()
  -> selects undelivered assignments
  -> also selects delivered assignments while Job state == Acquiring
```

`AgentGateway.heartbeat()` builds an assignment and marks it delivered before returning the heartbeat response.

`AgentLoop` continues heartbeat scheduling while assignment execution is dispatched asynchronously.

`JobRunner.execute()` accepts every received `JobAssignment` into its in-memory queue; the current runner path does not deduplicate by `assignment_id` before enqueueing.

Normally the first `Preparing` status advances the Job out of `Acquiring`, closing the redelivery condition. The relevant ambiguity window is:

```text
Agent receives assignment
-> assignment starts/queues locally
-> Preparing status is delayed/lost/unacknowledged
-> later heartbeat still succeeds
-> CP still observes Job=Acquiring
-> same immutable assignment is redelivered
-> runner receives the duplicate assignment
```

### 2.2 Adopted executable evidence

Research authority: Issue #25 / R002.

Exact evidence identity:

- source baseline: `3b7b64ff634364065d1f16c3b42517476dba82be`
- research branch: `research/v0.3-assignment-delivery`
- executable evidence HEAD: `7890632fa5c2d8567d0b9579dfc9acdb41c116b3`
- final research HEAD: `64940447e3a2f69b14be63c72aa9d1bd64004522`
- final tree: `3492136de817f48a56a7240fd1a21162160efef6`
- report: `docs/research/v0.3/R002-assignment-redelivery-report.md`
- required independent review: Issue #27 comment `5893973353`

Observed counterexample:

- same `assignment_id=asg-r002-immutable` with the same `job_id/job_attempt/lease_id/epoch` was delivered twice;
- the first `Preparing` status was deliberately delayed while subsequent heartbeat delivery continued;
- the duplicate assignment was queued by the real `AgentLoop + JobRunner` path;
- `RUNTIME_RUN_COUNT=2`;
- `EFFECT_COUNT=2`;
- no new Job attempt, retry authority or successor execution identity existed.

The Fresh Independent review returned:

```text
R002_INDEPENDENCE=PASS
EXACT_IDENTITY=PASS
EVIDENCE_STRENGTH=PASS
COUNTEREXAMPLE_VALIDITY=PASS
FIXTURE_INTEGRITY=PASS
BASELINE_FAILURE_CLASSIFICATION=PASS
CLASSIFICATION=NARROW_DELIVERY_DEDUPE
L2_ADOPTION=APPROVE_FAIL
E001_ROUTE=ACTIVATE_NARROW_CONTRACT
FINDINGS=P0:0,P1:0,P2:0,P3:0
FINAL=PASS
```

### 2.3 U-08 disposition

| ID | Previous state | Adopted result | Architecture disposition | Freeze effect |
|---|---|---|---|---|
| U-08 | EXECUTABLE_DEMO_REQUIRED | **RESOLVED / FAIL** | **NARROW_DELIVERY_DEDUPE** | Activate E001 to freeze the minimum assignment-delivery/dedupe/fencing contract. E002 remains blocked until E001 is frozen. |

What is proven:

> One immutable assignment identity can be redelivered during a delayed `Preparing` transition and can produce two underlying executions/effects because the current Agent delivery path does not deduplicate the immutable assignment before queueing.

What is **not** proven:

- general exactly-once Job execution;
- agent/runtime restart or ambiguous-start recovery semantics;
- whether a future broader recovery model needs explicit `ExecutionIdentity` / `RuntimeInstanceIdentity`;
- real E3 transport/runtime differences;
- provider Spot recovery correctness;
- release readiness.

### 2.4 Required narrow contract direction

E001 is now **ACTIVE** and must freeze the smallest contract sufficient to close the adopted counterexample without widening v0.3 scope:

1. an immutable assignment identity must be idempotent at the Agent delivery/queue admission boundary;
2. redelivery of the same immutable assignment may acknowledge/reconcile existing local work but must not enqueue a second underlying execution;
3. a legitimate successor execution must be authorized by an explicit new Job attempt/retry/recovery authority, not by heartbeat redelivery alone;
4. external-side-effect policy must not be bypassed by delivery ambiguity;
5. existing attempt/lease/epoch stale-result fencing remains authoritative unless E001 finds a concrete gap;
6. no general exactly-once guarantee is introduced;
7. broader runtime-incarnation identity is not introduced solely by analogy to Nomad/DSec/AgentENV/Cloudflare Computer.

Restart/ambiguous-start scenarios remain explicit open inputs for E001's contract/adversarial oracle; they are not silently declared solved by R002.

## 3. Research-derived constraints relevant to current v0.3

### C-11 — Enforcement-before-ready is independently supported, but still unproven locally

Cloudflare Computer (#13) and DSec (#21) support the ordering principle:

```text
select NetworkPolicy revision
-> bind/install enforcement
-> verify enforcement identity/currentness
-> Runtime READY
-> Assignment execution allowed
```

This strengthens #12 but does not resolve U-01. R001 has reported a decisive E3 FAIL, but the first review attempt #28 failed independence preflight and performed no technical review. Fresh Independent rereview authority is now #29.

Disposition: **CURRENT EVIDENCE INPUT / BLOCKING VIA #29 -> #12 ADOPTION**.

### C-12 — Desired placement and final node admission are distinct concerns

DSec (#21) provides strong external evidence for cluster-level placement followed by node-local admission based on fresher local state.

Current runx fixed-pool capacity reservation is atomically protected in SQLite, while the Agent reports best-effort CPU/memory/disk observations. No separate production NodeAdmission task is created solely by analogy.

Disposition: **STATIC RESEARCH / CONDITIONAL**. Escalate only if a concrete current correctness/safety defect is proven.

### C-13 — Infrastructure recovery remains distinct from Job replay

SkyPilot (#18), Nomad (#19), Cloudflare Computer (#13), and DSec (#21) reinforce:

```text
provider/resource replacement
!=
assignment redelivery
!=
application retry
```

R002 now proves that assignment redelivery can currently duplicate execution even though higher-level retry authority did not change. E001 must close that delivery seam while preserving the existing rule that `side_effects=external` is not automatically replayed.

Disposition: **CURRENT / E001 INPUT**.

### C-14 — Execution backend capability differences remain explicit future extension seams

DSec, E2B, AgentENV and Cloudflare Computer expose materially different execution backends/isolation classes behind stable APIs.

Potential future model:

```text
ExecutionBackend
  + explicit capability profile
```

v0.3 remains trusted Docker/VM worker semantics under ADR-009; hostile multi-tenant execution is out of scope.

Disposition: **DEFER / extension seam only**.

## 4. Future ADR boundary — Environment / Workspace / Snapshot

Issue #24 remains the canonical future bucket for:

- durable Environment/Workspace identity;
- pause/resume;
- snapshot/checkpoint/fork;
- remote durable/immutable backing vs local writable materialization/cache;
- snapshot compatibility identity;
- microVM/untrusted execution.

The accepted v0.3 Product authority states:

```text
Environment/Workspace/Snapshot = NON-BLOCKING / OUTSIDE v0.3 RELEASE DAG
```

No current decision selects SQLite/FUSE, 3FS, EROFS, OverlayBD, ublk, Firecracker, provider-volume snapshots, S3/CAS, or another specific mechanism.

## 5. Explicit non-adoptions from scale-specific external systems

Do not add to v0.3 solely because DSec/AgentENV use them:

- 3FS or another distributed filesystem dependency;
- custom EROFS/OverlayBD/ublk image paths;
- DAMON/memory-balloon/high-density memory overcommit;
- custom dockerd/runtime modifications;
- Firecracker/KVM;
- extreme per-node sandbox packing assumptions;
- generalized persistent workspaces/snapshots.

These require a future runx-specific Product need and evidence.

## 6. Stage-2 Gate state

G001 / #11: **DONE**.  
R002 / #25: **E2 FAIL ADOPTED INTO L2** after Fresh Independent PASS #27.  
R001 / #12: executable E3 result exists, but **L2 adoption remains blocked on Fresh Independent rereview #29** because #28 stopped at independence preflight.

Therefore full L2/Task DAG freeze is blocked by only:

1. **#29** — Fresh Independent R001 E3 rereview;
2. subsequent L2 adoption of #12 if #29 returns decision-grade PASS.

E001 may now be prepared/activated as an architecture contract concern, but production implementation E002 remains unstarted. N001 remains unactivated until R001 evidence is independently adopted.

## 7. Adopted routing for R002

The adopted route is:

```text
#25 E2 FAIL
+ #27 Fresh Independent PASS
-> U-08 RESOLVED / NARROW_DELIVERY_DEDUPE
-> E001 ACTIVE: freeze narrow assignment-delivery/dedupe/fencing contract
-> E002 remains BLOCKED until E001 contract freeze
-> V001 inherits the exact R002 failure oracle
```

No production patch is authorized by the research branch or by this L2 adoption.

## 8. Planning consequence

`docs/TASK-DAG-v0.3.md` remains **PRE-FREEZE** only because R001/U-01 has not yet completed independent adoption.

The planning authorities must now reflect:

- R002 DONE / adopted;
- E001 ACTIVE as narrow contract work;
- E002 BLOCKED_ON_E001;
- V001 must include the exact assignment-redelivery regression oracle;
- R001 review route is #29, not superseded #28;
- N001 remains pending R001 adoption;
- final Task Issue materialization still waits for both Stage-2 architecture evidence paths to be decision-grade and adopted.

Task PASS is not Release PASS. Integration/release work cannot claim execution-delivery correctness is closed until E001/E002 (if required) complete, and cannot claim network hard-gate correctness until R001 adoption plus N001/N002 and repeated E3 evidence complete.