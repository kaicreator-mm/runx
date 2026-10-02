# v0.4 INT001 Critical Journey Plan Draft

Status: **ADVISORY PLANNING DRAFT — NOT EXECUTION AUTHORITY**  
Dispatch: `v0.4-INT001-P1` / Issue #131  
Author role: `chatgpt-web:runx-analyst`  
Planning base: `version/v0.4.0@3a1250e65aa8ef8ee1150c105306ffece7517c0e`  
Target execution task: INT001 Critical Journey  
Execution remains blocked on completion identities for UX001, UX002 and WIR001.

## 1. Authority and non-claims

This draft prepares INT001 fixtures, oracles, environment requirements and evidence shape only. It does not authorize harness implementation, product-source changes, candidate freeze, validation, Hidden Validation, merge or release qualification.

Normative inputs:

- Frozen Product: `docs/PRD-v0.4-DRAFT.md@935a57334ec3781323537b7ad16432fb50d64a5a`, especially §§5, 6, 7 and 12.
- Frozen L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.4.md@b099c8515af0b41c0dd4efc9d0efdf487865a017`, especially §12.
- Frozen DAG checkpoint: `docs/TASK-DAG-v0.4.md@615dadd01895a325be2246f99c9f037e4dd8ed33`.
- INT001 Task Pack: `docs/implementation/v0.4/task-packs/WAVE3-R1.md` at task-pack checkpoint `b418ca97edda627557426fefdc7db75162f69424`, §INT001 plus inherited common rules.
- OBS-1 resolution: `docs/implementation/v0.4/task-packs/AMENDMENT-A1-OBS1.md@126630d0a96bd2cd77c52cc175af8edf92ce7ce9`, §C. The Generic Job reuse leg must execute a revision-backed Job through the NET001 gated-OCI lane; INT001 proves this lane and must not invent or repair it.

A product defect found by INT001 is `FAIL` and routes to the owning concern. A required real tuple that cannot be supplied is `BLOCKED`. Local/unit/probe evidence never substitutes for the real-tuple CJ.

## 2. Candidate binding required before execution

The Controller-generated INT001 Execution Pack must bind one dependency-complete candidate:

```text
candidate_commit_sha
candidate_tree_sha
UX001@<merge_sha>
UX002@<merge_sha>
WIR001@<merge_sha>
```

All evidence in one INT001 run must name that same candidate. Any product/source successor commit starts a new run identity and requires impact disposition; evidence from the old candidate must not be carried forward as PASS.

## 3. Required real tuple identity

Before INT001 execution, record all of the following as concrete identities rather than generic capability claims.

| Tuple element | Required identity / evidence | If unavailable |
|---|---|---|
| Worker | real supported Linux/amd64 worker; host/agent identity, OS/kernel, agent build/capability set | `BLOCKED` |
| OCI runtime + gate | concrete runtime adapter, gate-holder/enforcer identity and capability advertisement; no ProcessRuntime/bridge/host fallback for revision-backed Job/Environment lane | `BLOCKED` |
| Build backend | configured Dockerfile-compatible BuildKit/buildx backend identity/version | `BLOCKED` |
| Registry | private registry endpoint identity and digest-addressable repository used by the run; credentials redacted | `BLOCKED` |
| Checkpoint storage | concrete durable backing identity/configuration used for Checkpoint C1/C2; public evidence uses safe identifiers only | `BLOCKED` |
| Compute | fixed-pool and/or provider identity actually used by the claimed journey, including allocation/lease/provider effect record | `BLOCKED` if required claimed path is unavailable |
| Web UI | exact built UI candidate, browser/toolchain identity and authenticated principal/tenant used for the human path | `BLOCKED` |
| API corroboration | exact Application API base/build identity and authenticated principal corresponding to UI actor | `BLOCKED` |

`FAIL` is reserved for a tested candidate violating a required predicate while the required tuple is actually available. Environment/tooling absence, inaccessible credentials, unavailable real worker/backend/registry/storage/compute/UI toolchain, or an otherwise incomplete mandatory tuple is `BLOCKED`, never product FAIL and never PASS.

## 4. Trusted fixture project

INT001 should use a single small deterministic fixture context whose contents make Dockerfile/build identity, Workspace Root fidelity and outside-root exclusion directly observable.

Proposed fixture layout:

```text
fixture/
├─ Dockerfile
├─ .dockerignore
├─ ignored.txt
├─ seed/
│  ├─ hello.txt
│  └─ tool.sh            # executable bit set
├─ workspace-seed/
│  ├─ binary.bin         # deterministic binary bytes incl. NUL/high bytes
│  ├─ nested/base.txt
│  ├─ link-to-base -> nested/base.txt
│  └─ dir-link -> nested
└─ build-meta.txt
```

Dockerfile properties:

- at least two stages so a non-default `target` is exercised;
- one public non-secret `ARG` that changes an observable build result;
- `COPY` operations whose correct result depends on backend-owned `.dockerignore` semantics;
- no caller-controlled privileged/host-network/socket behavior;
- no credential material.

Fixture expectations:

1. Build uses the chosen target and ARG and produces one immutable `repository@manifest_digest` RuntimeRevision.
2. `.dockerignore` exclusion is verifiable (for example, `ignored.txt` must not appear in a copied build artifact where exclusion applies).
3. Initial `/workspace` contains deterministic seed material, including binary content, executable bit and symlinks.
4. CJ work A adds additional nested/text/binary/link/mode state under `/workspace`.
5. CJ work A also creates an **outside-root sentinel** in an explicitly non-preserved path selected by the adopted runtime layout. The sentinel must not be represented as a preserved Workspace Root fact.
6. Work B adds a second distinguishable state after C1.
7. Expected tree manifests are generated from relative paths, file type, content digest/link target and required mode bits only; do not assert excluded metadata such as uid/gid, timestamps, xattrs or hard-link identity.

The exact fixture path under the future harness directory is a JIT implementation-map decision. This draft does not add harness code.

## 5. Primary Critical Journey ordered proof

Every successful step requires three aligned evidence layers on the same candidate: **UI observation**, **corroborating Application API fact**, and the **underlying authoritative fact/effect**. A UI-only success is insufficient.

| # | Human/UI action | API corroboration | Underlying fact to capture | PASS predicate |
|---:|---|---|---|---|
| 1 | Open authenticated Environment create flow | authenticated create/build capability and actor scope visible | principal role+tenant; candidate identity | actor is authorized operator/admin for the intended tenant |
| 2 | Select/upload trusted fixture, Dockerfile path, target and ARG; submit Create | Create/Build operation ID and normalized public inputs | immutable source/context identity + build operation token | submitted inputs bind to the intended fixture; no secret leakage |
| 3 | Observe build/materialization progress | build operation phases/status | configured BuildKit/backend identity and publication evidence | no READY revision before successful immutable publication |
| 4 | Observe RuntimeRevision READY | RuntimeRevision record | `revision_id`, repository, manifest digest, platform, provenance/build identity | READY record binds the completed build to one immutable manifest digest |
| 5 | Observe Environment provisioning/allocation | Environment operation/owner status | `env_id`, generation, owner_id, node/agent incarnation, allocation/lease/provider record | one authoritative active owner is established and bound to exact revision |
| 6 | Observe Environment READY | Environment detail/status | actual materialized image digest + gate-holder/enforcer/readback identity | READY only after exact digest and required gate/currentness predicates hold |
| 7 | Execute work A from UI in declared `/workspace` | execution operation/status/logs/history | execution_id + owner/generation/incarnation + actual executed digest + gate identity | command runs on current owner and exact revision digest; A is created under `/workspace` |
| 8 | Create outside-root sentinel during the same active owner generation | execution result/history | sentinel path + observed existence before Save | sentinel exists outside Workspace Root and is explicitly classified non-preserved |
| 9 | Manual Save | Save operation/phase | producing owner/generation/op; checkpoint `C1` revision, artifact/hash/digest and current pointer | C1 becomes durable/current only after complete backing commit; Environment remains allocated |
| 10 | Verify C1 and continue | Environment/checkpoint summary | current checkpoint revision/hash and same owner | current pointer names C1 and no allocation release occurred |
| 11 | Execute work B | execution status/history | execution + exact digest/gate identity | B is created under `/workspace` after C1 on current owner |
| 12 | Invoke normal Release | Release operation phases | same RELEASE op token; internal Save result `C2`; checkpoint revision/hash | Release first commits C2 containing latest A+B state |
| 13 | Observe compute release | Release operation/Environment status | allocation/provider release effect identity and owner closure | release effect occurs only after C2 commit; owner becomes absent only after verified closure |
| 14 | Observe Environment `RELEASED` and still listed | Environment detail/list | durable env identity + current checkpoint C2 + no active allocation/owner | RELEASED implies valid current C2 and compute absent |
| 15 | Invoke Resume | Resume operation | pinned current C2, fresh generation/new owner/allocation | Resume starts from current C2 and allocates replacement ownership, not stale owner reuse |
| 16 | Observe restore/materialization | Resume operation phases | exact RuntimeRevision manifest digest, C2 membership/hash, staging/install evidence | exact revision is materialized and C2 verified before READY |
| 17 | Observe Environment READY on replacement compute | Environment detail | new generation/owner/node/incarnation vs released owner | READY belongs to replacement/current owner and stale old owner has no authority |
| 18 | Verify restored Workspace Root | command/API history | post-restore manifest for files/dirs/binary/symlinks/modes | restored `/workspace` is equivalent to C2 within frozen fidelity contract: A+B present |
| 19 | Verify excluded state | command/API history | outside-root sentinel lookup/result | no claim or restoration of the prior outside-root sentinel; its absence is expected |
| 20 | Execute further work | execution status/log/history | current owner + exact digest/gate | new command succeeds on replacement owner with same RuntimeRevision digest |
| 21 | Close CJ proof | aggregate operation/object reads | candidate SHA/tree + tuple identities + all step evidence | INT001-K1/K3 satisfied with no optimistic UI state and no product-source repair |

For file-tree equivalence, compare only Product-guaranteed fidelity: relative directory/file layout, regular-file bytes, symlink targets and required POSIX mode bits. Do not turn non-guaranteed metadata into a PASS predicate.

## 6. RuntimeRevision reuse proof (§7 / INT001-P2)

Reuse must use the **same READY RuntimeRevision record** from the CJ, not merely two separately built images with equal-looking tags.

1. Record `revision_id`, `repository`, `manifest_digest` and platform from the READY revision.
2. Submit/execute a Generic Job that resolves this revision through the RT003 projection and is routed only to an agent advertising the consumer-neutral gated-OCI capability.
3. Record Generic Job assignment/execution identity, agent/node, gate admission/readback, actual container/runtime manifest digest and teardown.
4. Execute/retain the Environment command evidence from the CJ for the same revision and record the same classes of actual digest/gate facts.
5. Assert:

```text
GenericJob.actual_manifest_digest
  = Environment.actual_manifest_digest
  = RuntimeRevision.manifest_digest
```

6. Prove both lanes used the required gate and teardown semantics. An attempted ProcessRuntime, default bridge, host-network or other ungated fallback for the revision-backed Job is a defect, not an acceptable substitute.
7. Preserve legacy prebuilt Job regression as owner-task/VAL001 evidence; INT001 does not redesign or repair the Job lane.

## 7. PRD §6 journeys 1–19 mapping

The owner concern establishes the behavior locally. INT001 proves only the subset assigned to assembled journey evidence; VAL001 independently covers the broader exact-candidate validation matrix. “INT001 step” below means the negative/semantic probe is included in this CJ harness run, not that INT001 owns product implementation.

| PRD §6 | Semantic journey | Product concern owner(s) | INT001 responsibility | VAL001 / closure responsibility |
|---:|---|---|---|---|
| 1 | Build identity correctness | RT001/RT002/RT003 | corroborate fixture input→READY revision identity in CJ; no separate mutation campaign required beyond adopted oracle | real build/registry identity negatives and affected regression |
| 2 | Immutable runtime execution | RT001/RT003 + NET001/ENV003 | **YES**: same-digest Job+Environment reuse and actual executed digests | independently repeat reuse and gated OCI checks |
| 3 | Build failure | RT002/RT003 + UX001/API002 truth | observe truthful UI/API failure only if included by Execution Pack; not a mandatory INT001 named negative in W3-R1 | mandatory build/publication failure validation |
| 4 | Workspace included state | CHK001/CHK002/CHK003/RES002 | **YES**: A/C1/B/C2/Resume fidelity | independent Linux/storage fidelity |
| 5 | Workspace excluded/special state | CHK001/CHK002/CHK003 | **YES** for outside-root exclusion in CJ; special-entry rejection remains concern/VAL001 unless JIT adds it | mandatory excluded/special-entry validation |
| 6 | Save during execution | ENV003/CHK002/API002/UX001 | **YES — INT001-N**: attempt Save while an execution is RUNNING; expect UI disabled/rejected and API conflict; no checkpoint publication | independent conflict validation |
| 7 | Overlapping Save | CHK002/API002/UX001 | **YES — INT001-N**: while Save S1 is active, attempt S2; expect reject/same-authority outcome with no concurrent publication | independent concurrency validation |
| 8 | Failed Save publication | CHK002 | primarily owner/VAL001; exercised in INT001 via Release Save failure path when failure injection proves prior pointer/runtime retention | independently prove previous current remains authoritative |
| 9 | Obsolete completion | CHK002/ENV002 | owner/VAL001; not a required named W3-R1 INT001 negative beyond stale-runtime result after replacement | mandatory stale Save/currentness validation |
| 10 | Release after unsaved work | RES001/CHK002 | **YES — INT001-N / primary CJ**: first Release without manual Save must create a valid current checkpoint before compute release; main CJ also proves B→C2 | independently repeat lifecycle/effect ordering |
| 11 | Release Save failure | RES001/CHK002 | **YES — INT001-N**: injected Save failure; expect release effect not called, runtime remains allocated, non-RELEASED truthful UI/API | independent real compute/effect validation |
| 12 | No valid checkpoint Resume | RES002/CHK003 | **YES — INT001-N**: force/fixture a validly authorized no-current/corrupt-state case via allowed test seam; expect distinguishable failure, never READY | independent restore failure validation |
| 13 | Corrupt/missing/wrong-Environment checkpoint | CHK003/RES002 | **YES — INT001-N**: each required class must refuse restore and remain non-READY | independent storage/integrity/membership validation |
| 14 | Stale runtime | ENV001/ENV002/ENV003/RES002 | **YES — INT001-N**: after R1 owner is replaced by R2, deliver late R1 result/mutation; expect rejection and no current mutation | independent owner/token/currentness validation |
| 15 | Viewer mutation | API001/API002 + UX001/UX002 | **YES — INT001-N**: authenticated viewer attempts mutation through UI and API; expect no mutation, truthful controls/error | independent RBAC/forged-access matrix |
| 16 | Cross-tenant object access | API001/API002 | **YES — INT001-N**: non-admin tenant B guesses tenant A Environment/Checkpoint/private revision/build/history IDs; expect no read/mutation via API and no UI exposure | independent guessed-ID/cross-tenant matrix |
| 17 | Machine credential scope | API001/API002 | concern/VAL001; INT001 human-path API corroboration must not imply machine-scope PASS | mandatory machine-scope validation |
| 18 | Delete truth | ENV002/API002/UX001 | **YES — INT001-N**: delete idle Environment with a shared RuntimeRevision retained; expect logical future-use denial and truthful purge-pending/deferred when bytes remain | independently repeat + C001 documents limitations |
| 19 | UI truth | UX001/UX002/API002 | **YES — INT001-N** throughout every negative: UI must track authoritative operation state and never show optimistic success contrary to API/domain state | independently validate UI/API truth on frozen candidate |

### INT001 named negative set

The future Execution Pack should assign exact `INT001-N1..N10` labels without changing the Task Pack semantics. Recommended stable semantic ordering:

```text
N1  first Release without prior manual Save
N2  Release Save failure keeps allocation / non-RELEASED
N3  Save during RUNNING execution rejected
N4  overlapping Save rejected/serialized without concurrent publication
N5  no valid checkpoint Resume -> non-READY
N6  corrupt/missing/wrong-Environment checkpoint Resume -> non-READY
N7  stale R1 result after R2 replacement rejected
N8  viewer mutation denied through UI + API
N9  cross-tenant guessed-ID read/mutation denied through UI + API
N10 Delete truth: future use denied, shared revision retained, purge pending/deferred truthful; UI never optimistic is asserted across N1-N10 and primary CJ
```

If the JIT Execution Pack uses a different N-number assignment, the semantic names above remain the planning anchor; do not invent additional Product outcomes.

## 8. Negative-step proof shape

Each INT001-owned negative must record:

```text
candidate_sha/tree
principal/tenant
precondition object identities and state
UI attempted action / visible eligibility
corroborating API request class + returned typed outcome
underlying operation/owner/checkpoint/allocation facts before and after
expected product predicate
actual result
PASS | FAIL | BLOCKED
```

Mutation-denial tests must prove absence of the forbidden durable effect, not merely an HTTP/UI error. Restore failures must prove no READY state. Release Save failure must prove compute/allocation is retained and the release effect was not called. Stale-owner testing must prove the old generation/result cannot mutate current authority.

## 9. Evidence layout

Future harness execution should write public-safe evidence below:

```text
verify/v0.4-int001/
├─ README.md
├─ RUN.json
├─ tuple/
│  ├─ worker.json
│  ├─ buildkit-registry.json
│  ├─ storage.json
│  ├─ compute.json
│  └─ ui-browser.json
├─ cj/
│  ├─ step-01-create/
│  ├─ ...
│  └─ step-21-closeout/
├─ reuse/
│  ├─ runtime-revision.json
│  ├─ generic-job.json
│  ├─ environment.json
│  └─ digest-equivalence.json
├─ negatives/
│  ├─ N1-first-release/
│  ├─ N2-release-save-failure/
│  ├─ N3-save-during-execution/
│  ├─ N4-overlapping-save/
│  ├─ N5-no-valid-checkpoint/
│  ├─ N6-invalid-checkpoint/
│  ├─ N7-stale-owner/
│  ├─ N8-viewer-denial/
│  ├─ N9-cross-tenant-denial/
│  └─ N10-delete-truth/
└─ summary/
   ├─ assertions.json
   ├─ effects.json
   └─ NON_CLAIMS.md
```

`RUN.json` minimum fields:

```json
{
  "candidate_commit": "<sha>",
  "candidate_tree": "<tree>",
  "ux001_completion": "UX001@<merge-sha>",
  "ux002_completion": "UX002@<merge-sha>",
  "wir001_completion": "WIR001@<merge-sha>",
  "worker": "<identity>",
  "build_backend": "<identity>",
  "registry": "<identity>",
  "storage": "<identity>",
  "compute": "<identity>",
  "ui_toolchain": "<identity>",
  "result": "PASS|FAIL|BLOCKED"
}
```

Raw logs may be committed only when public-safe and secret-free. Credentials, signed URLs, tokens and private Hidden material must not be stored here. Record redacted identifiers/checksums instead.

## 10. PASS / FAIL / BLOCKED decision rules

`PASS` requires all of the following on one exact candidate:

- full §5 human Web UI CJ completed with API and underlying fact corroboration;
- Workspace Root C2 restore equivalence within guaranteed fidelity, with outside-root exclusion truth;
- same RuntimeRevision manifest digest actually executed by revision-backed Generic Job and Environment through required gated lane;
- all JIT-required INT001 named negatives executed with expected truthful outcomes;
- every mandatory tuple identity present and real;
- no product-source repair in INT001 harness work;
- no optimistic UI contradiction.

`FAIL` if the available real tuple exercises the exact candidate and any required predicate is violated. Route the defect to the owning concern; INT001 itself does not fix product source.

`BLOCKED` if a required tuple, credential/configuration, dependency-complete candidate, or execution prerequisite is unavailable so the predicate cannot be honestly exercised. Record the missing component and logs/evidence proving the block. Do not convert `BLOCKED` to PASS using unit/probe/local substitutes.

## 11. Open questions for Controller / JIT Execution Pack

These are JIT bindings, not Product/L2 questions and not permission for the analyst to redesign them:

1. What exact dependency-complete candidate SHA/tree and completion identities `UX001@`, `UX002@`, `WIR001@` are bound to the first executable INT001 run?
2. Which concrete real Linux/amd64 worker and agent capability identity is the supported INT001 tuple?
3. Which configured BuildKit/buildx instance and private registry endpoint/repository are authorized for the run, and what public-safe backend identity should be recorded?
4. Which concrete checkpoint backing is the required storage tuple, and what readback/integrity evidence is safe to commit?
5. Which compute path is claimed for INT001 (fixed pool, provider, or both), and which allocation/provider effect IDs constitute authoritative release evidence?
6. What exact harness/browser stack directory is chosen in the JIT implementation map, outside product packages, and how will UI screenshots/traces be sanitized?
7. Which approved test seam/fixture mechanism creates the no-valid/corrupt/missing/wrong-Environment checkpoint states and Release Save failure without modifying product source or weakening normal authorization/currentness?
8. What exact N1–N10 numbering does the Controller freeze in the Execution Pack? Semantic outcomes must remain identical to the Task Pack regardless of numbering.

None of these questions blocks this planning draft. They must be answered before Builder authorization / executable INT001 dispatch.

## 12. Handoff

This document is suitable for Controller adoption into the future INT001 Execution Pack if the live dependencies and candidate are rebound at JIT time. It does not itself change Issue #131 from `WAITING_DEPENDENCY` or grant implementation authorization.

```text
CJ_PLAN_DRAFT=READY_FOR_CONTROLLER
IMPLEMENTATION_AUTHORIZATION=NO
INT001_EXECUTION=WAITING_DEPENDENCY
PRODUCT_SOURCE_CHANGES=NONE
HIDDEN_MATERIAL=NONE
```
