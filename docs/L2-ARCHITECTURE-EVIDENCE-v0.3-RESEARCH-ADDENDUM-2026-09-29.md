# L2 Architecture Evidence — v0.3 Research Addendum (2026-09-29)

Status: **ADDITIVE / STAGE-2 EVIDENCE ADOPTED — U-01 + U-08 RESOLVED**  
Parent L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`  
Product/Scope authority: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`  
Planning branch: `version/v0.3.0`  
Parent planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Standard: `kaicreator-mm/ai-development-standard v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 0. Authority and scope

This is the additive L2 authority for the v0.3 Stage-2 research results. It does not reopen already-frozen ADRs by analogy to external systems.

Issue #11 established the canonical v0.3 Product/Scope authority:

- v0.3 is a production-hardening / release-qualification successor;
- multi-active / HA is **not required**;
- hostile/untrusted multi-tenant execution is **not required**;
- persistent Environment/Workspace/Snapshot semantics are **not required**;
- Generic Job remains at-least-once; no exactly-once product claim is introduced.

Therefore U-02 remains resolved in favor of the single-active SQLite architecture for v0.3.

Stage-2 executable evidence is now decision-grade and adopted for both remaining UNKNOWNs:

- U-08 / R002 / #25: **FAIL — NARROW_DELIVERY_DEDUPE**, independently approved by #27;
- U-01 / R001 / #12: **FAIL — CURRENT_DEPLOYMENT_AND_MECHANISM_GAP**, independently approved by #29 after #28 was superseded for independence failure only.

## 1. Evidence authorities

### 1.1 R002 / U-08

- source baseline: `3b7b64ff634364065d1f16c3b42517476dba82be`
- executable evidence HEAD: `7890632fa5c2d8567d0b9579dfc9acdb41c116b3`
- final research HEAD: `64940447e3a2f69b14be63c72aa9d1bd64004522`
- final tree: `3492136de817f48a56a7240fd1a21162160efef6`
- report: `research/v0.3-assignment-delivery:docs/research/v0.3/R002-assignment-redelivery-report.md`
- Fresh Independent review: #27 comment `5893973353`

### 1.2 R001 / U-01

- source baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`
- final research HEAD: `50e303f6fc1266d3c6b6543108029bf89b73bc2d`
- final tree: `b0c6de296ac97dc4f8569532efc81b4953190ded`
- report: `research/v0.3-network-hard-gate:docs/research/v0.3/R001-network-hard-gate-report.md`
- evidence directory: `research/v0.3-network-hard-gate:docs/research/v0.3/R001-E3-evidence/`
- superseded review: #28 — independence preflight failed; no merits review
- Fresh Independent R1 review: #29 comment `5894419772`

External systems (#13–#24) remain supporting/static evidence only. They do not satisfy runx executable gates by themselves.

## 2. U-08 disposition — assignment redelivery / duplicate execution

Current assignment delivery may redeliver the same immutable assignment while a Job remains `Acquiring`. `AgentLoop` continues heartbeats while dispatching asynchronously, and `JobRunner.execute()` accepts each received assignment into its queue.

R002 reproduced the concrete ambiguity window:

```text
assignment received
-> first Preparing status delayed
-> heartbeat continues while CP still sees Acquiring
-> same immutable assignment redelivered
-> second copy admitted to runner queue
-> two runtime executions/effects
```

Observed evidence:

- same `assignment_id/job_id/job_attempt/lease_id/epoch` tuple on both deliveries;
- `RUNTIME_RUN_COUNT=2`;
- `EFFECT_COUNT=2`;
- no new attempt, retry authority or successor execution identity.

Fresh Independent #27 returned `FINAL=PASS`, `L2_ADOPTION=APPROVE_FAIL`, `CLASSIFICATION=NARROW_DELIVERY_DEDUPE`, `E001_ROUTE=ACTIVATE_NARROW_CONTRACT`, with P0/P1/P2/P3 all zero.

### Adopted result

| ID | Result | Classification | Consequence |
|---|---|---|---|
| U-08 | **RESOLVED / FAIL** | `NARROW_DELIVERY_DEDUPE` | E001 ACTIVE; E002 required after E001 contract freeze. |

Required contract direction:

1. one immutable assignment identity is idempotent at Agent delivery/queue admission;
2. same-assignment redelivery must reconcile existing local work, never authorize a second underlying execution;
3. successor execution requires explicit retry/recovery authority, not heartbeat redelivery;
4. existing attempt/lease/epoch fencing remains authoritative;
5. `side_effects=external` no-auto-replay is preserved;
6. no exactly-once Job claim is introduced;
7. cross-restart/ambiguous-start semantics remain outside what R002 proved and must not be falsely claimed closed.

E001 candidate contract is `docs/implementation/v0.3/contracts/E001-assignment-delivery-contract.md`; Fresh Independent contract rereview authority is #31 because #30 stopped at independence preflight and performed no merits review.

## 3. U-01 disposition — real network hard gate

R001 exercised a real Aliyun private elastic worker in the production-intended Woodpecker local-backend job context.

Decision-grade findings adopted from exact R001 evidence:

- the job execution context reached Aliyun provider metadata `100.100.100.200` with HTTP 200; the response body was discarded and no secret content was recorded;
- the live path had no per-job NetworkPolicy revision identity bound to admission/runtime readiness;
- no enforcer identity/currentness was observable at admission;
- no worker `nft` / `iptables` / `tc` / equivalent production enforcer was present on the exercised path;
- there was no packet-path byte/cost threshold enforcement seam;
- the shared `gost` proxy did not provide per-job ACL/accounting and was SG-unreachable from the disposable worker during the exercise;
- direct external timeout was caused by private topology and is **not** evidence of a job-specific hard gate.

Fresh Independent #29 returned:

```text
R001_R1_INDEPENDENCE=PASS
EXACT_IDENTITY=PASS
E3_REAL_UNDER_TEST=PASS
METADATA_COUNTEREXAMPLE=PASS
POLICY_BINDING_FINDING=PASS
BUDGET_ENFORCEMENT_FINDING=PASS
PROXY_CLASSIFICATION=PASS
DIRECT_BYPASS_CLASSIFICATION=PASS
EVIDENCE_SCOPE_BOUNDARY=PASS
CLASSIFICATION=CURRENT_DEPLOYMENT_AND_MECHANISM_GAP
L2_ADOPTION=APPROVE_FAIL
N001_ROUTE=ACTIVATE_CONTRACT_FREEZE
FINDINGS=P0:0,P1:0,P2:0,P3:0
FINAL=PASS
```

### Adopted result

| ID | Result | Classification | Consequence |
|---|---|---|---|
| U-01 | **RESOLVED / FAIL** | `CURRENT_DEPLOYMENT_AND_MECHANISM_GAP` plus policy-binding and budget-enforcement gaps | N001 ACTIVE to freeze target enforcement/readiness/evidence contract; N002 remains blocked until N001 freezes. |

What R001 **does not** prove:

- behavior through a reachable worker→proxy path;
- threshold enforcement under a future candidate enforcer;
- enforcer restart/fail-closed behavior;
- DNS/direct-IP bypass behavior against a real candidate enforcer;
- multi-region or multi-tenant completeness;
- release readiness.

### Required contract direction

N001 must freeze the target semantics needed to close the demonstrated gap, not pretend the current path already satisfies them:

1. explicit immutable NetworkPolicy revision identity;
2. explicit enforcement instance/revision identity and currentness;
3. policy selection → enforcement binding/install → currentness verification → Runtime READY ordering;
4. metadata deny is mandatory and independent of ordinary egress class;
5. egress classes (`none`, `registries`, `allowlist`, `internet`) are hard gates at the real packet boundary;
6. missing/stale/unknown policy and unavailable enforcement fail closed for new execution admission;
7. byte threshold action is enforced at the packet/enforcer boundary rather than inferred only from later node accounting;
8. cost threshold may be claimed only where a production-enforceable, decision-grade mechanism exists; otherwise the limitation is explicit;
9. evidence binds job/lease/policy/enforcer identities, counters and action without secrets;
10. N002 must repeat E3 against the implemented candidate before release qualification.

No specific implementation technology (eBPF, Squid, nftables, `gost`, service mesh, etc.) is selected merely by this L2 adoption.

## 4. Current architecture constraints retained

### C-11 Enforcement-before-ready

External Cloudflare Computer and DSec evidence supports the ordering principle, while R001 proves current runx does not implement a decision-grade version of it. N001 owns the target contract.

### C-12 Placement vs node-local admission

DSec motivates a separate node-local admission concern, but v0.3 creates no production NodeAdmission task solely by analogy. Escalate only if a concrete runx correctness gap is proven.

### C-13 Infrastructure recovery != assignment redelivery != application retry

This separation remains mandatory. E001 closes the demonstrated delivery seam without redefining provider recovery or application retry.

### C-14 Execution backend capabilities

Backend capability profiles remain a future extension seam. v0.3 stays on trusted Docker/VM worker semantics; hostile multi-tenant execution is out of scope.

## 5. Future ADR boundary

Issue #24 remains the future authority for Environment/Workspace/Snapshot identity, pause/resume, snapshot/fork, remote durable backing vs local writable materialization, and microVM/untrusted execution.

Do not pull 3FS, EROFS/OverlayBD/ublk, DAMON/balloon overcommit, custom dockerd/runtime changes, Firecracker/KVM, extreme density assumptions or generalized persistent workspaces into v0.3 without new Product authority and evidence.

## 6. Stage-2 disposition

- G001 / #11: **DONE**
- R002 / #25: **FAIL ADOPTED** via #27
- R001 / #12: **FAIL ADOPTED** via #29

Therefore the **Stage-2 executable architecture-evidence gate is CLOSED**.

The Task DAG may now be frozen/materialized with these activated concerns:

```text
E001 ACTIVE -> E002 after E001 contract freeze
N001 ACTIVE -> N002 after N001 contract freeze
```

E001/N001 are contract Tasks inside the implementation DAG; their own required contract reviews remain downstream Task gates and do not reopen Stage-2 research.

## 7. Planning consequence

The final v0.3 Task DAG must reflect:

- R001/R002 DONE / adopted;
- E001 ACTIVE, E002 BLOCKED_ON_E001;
- N001 ACTIVE, N002 BLOCKED_ON_N001;
- V001 inherits both exact research failure oracles;
- #31 is the current E001 contract review authority;
- N001 requires its own L3 + contract candidate + Fresh Independent contract review;
- implementation Task Issues may now be materialized from the frozen DAG;
- JIT task branches and exact-base Execution Packs are still created only when each Task becomes READY.

Task PASS is not Release PASS. INT001, exact-SHA VAL001, repeated real E3 and Version Closure remain required downstream.