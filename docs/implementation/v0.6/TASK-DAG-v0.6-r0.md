# runx v0.6 — Five-Lane Task DAG R0

Status: **R1 BOUNDED REPAIR CANDIDATE / fresh successor review REQUIRED / DAG Freeze NO / Task Issues NOT_AUTHORIZED / implementation NO**
R0 review authority: #337@6112926775 CHANGES_REQUIRED (P0=0/P1=1/P2=2). All R1 changes are DAG-only; frozen Product/L2 and existing source remain untouched.  
Controller: Issue #335  
Frozen L2 checkpoint: `e4dddb9bbb629d1bf7778e7e7c90297b8ef2c303`

## 1. Frozen authority

```ini
PROGRAM=#318
PRODUCT_FREEZE=#327_PASS
L2_FREEZE=#332_PASS
L2_FREEZE_SUCCESSOR=e4dddb9bbb629d1bf7778e7e7c90297b8ef2c303
L2_FREEZE_TREE=c3457e07fe7d262b255a2ad5054353940018ec10
L2_FREEZE_RECORD_PATH=docs/implementation/v0.6/L2-FREEZE-v0.6.md
L2_FREEZE_RECORD_BLOB=2ac3b5fe2515603eaa2b6bdf1742365a7e04899d
FROZEN_L2_PATH=docs/implementation/v0.6/L2-ARCHITECTURE-EVIDENCE-v0.6.md
FROZEN_L2_BLOB=b614628c4c2f5bc336fab13283d439fe98bc5fdb
FROZEN_PRD_BLOB=c389060c964b038c63281e7621a1badefbefe9b9
FROZEN_L1_BLOB=c613ac8e03e56b873caeb0a947471b72092b34d8
L2_REVIEW=#333@6112776823_PASS_FOR_L2_FREEZE_DECISION
ADS_PIN=kaicreator-mm/ai-development-standard@b9461d48d902a2c7c00adff6746afc7a02a0ac3e
```

The exact frozen Product and L2 objects are read-only inputs. A Task DAG node may implement a frozen seam but may not reinterpret it. Any semantic conflict returns to L2 amendment/review instead of being solved opportunistically in code.

## 2. DAG policy

Every eventual executable Task Issue/Pack must contain **Tests → Contract → Implementation → Failure Handling → Reference**, exact JIT base SHA, allowed write-set, negative oracles, validation commands/evidence destination, one concern/one PR and an independent review/merge gate. A dependency means the producer is reviewed and integrated into the authorized version baseline, not merely present in another worker's worktree.

Shared composition/export/store files have one explicit owner. Nodes may use new dedicated modules to stay parallel, but they must not concurrently edit central registries reserved to another node. JIT source re-read can narrow a write-set; widening into another active owner's files requires Controller serialization.

Conditional mechanisms are not promoted by this DAG:
- U-S1 NFS physical stale-writer fencing remains `E3 NOT_RUN`;
- U-N1 BuildKit/host egress remains `E3 NOT_RUN`;
- real provider fresh-boot, Native parity, ingress failed-withdraw/stream revocation and total cost remain `NOT_RUN`;
- **Conditional evidence disposition is not required provider PASS**: real validators return `QUALIFIED | NOT_QUALIFIED_DISABLED | BLOCKED_MISSING_EVIDENCE` for a specific *admitted mechanism/capability tuple*, with actual observed E3 receipts when required. `NOT_QUALIFIED_DISABLED` never grants that feature, never upgrades to PASS, and never substitutes a Frozen Product P0 critical journey. The Release Controller can qualify only a declared supported capability set whose frozen P0 journeys are actually satisfied; missing P0 behavior => HOLD or explicit Product contradiction/amendment, never silent waiver.
- containerd implementation is not a P0 node until measured parity/benefit justifies it;
- optional rclone/L3 archive is not release-critical and is omitted from the mandatory P0 source path.

## 3. Graph and waves

### W0 — five independent frozen-contract lanes

- **C01 API/security contract** — command/query envelope, EffectiveContext and deployment-effective tenant/effect-ingress contract.
- **C02 Storage contract** — WorkspaceBinding/current-writer/mount intent and durable-storage separation.
- **C03 Network contract** — NetworkProfile/dependency authority/effect receipt and host/builder-path evidence vocabulary.
- **C04 Build/Execution contract** — BuildIntent/AdmittedExecutionPlan/ApplicationRevision/ImageQualification boundaries.
- **C05 Service/Exposure contract** — ServiceExecutionControl, ExposureRoutePlan/Receipt and IngressProvider contract.

W0 tasks own **new dedicated contract files + focused tests only**. `packages/contracts/src/index.ts` and shared export convergence are reserved to X01. Existing predecessor contract files are read-only unless the eventual Task Pack proves a minimal compatibility addition cannot live in a new file; such an exception must be serialized.

### W1 — shared authority foundations

- **T01 CP effective-tenant/effect-ingress guard** after C01.
- **K01 v0.6 persistence/migrations** after C02–C05.
- **B01 provider image qualification orchestration** after C04; can proceed independently of K01 where provider mechanics are pure, but persisted publication waits for K01/T01 integration.

### W2 — parallel implementation lanes

- **A01 Integration API/MCP facade core** after C01,T01,K01.
- **S01 WorkspaceBinding + NFS materialization core** after C02,T01,K01.
- **N01 NetworkProfile/proxy/BuildKit-host enforcement core** after C03,T01,K01.
- **R01 Docker baseline and conditional Native admitted execution core** after C04,T01,K01 for Docker/core work. Native-specific adapter/admission work is internally **gated by B01 integration**, without blocking independent Docker baseline changes; no Native code can be admitted/published without B01 facts and applicable Q04 proof. X01 still depends on both R01 and B01.
- **E01 Service long-running EXECUTE + fenced STOP core** after C05,T01,K01.
- **G01 Cell ingress guard + IngressProvider core** after C03,C05,T01,K01,N01,E01.

These six lane nodes are deliberately separate. They may run concurrently where dependencies and JIT write-sets are satisfied.

### W3 — UI/config projection

- **U01 Admin/CLI v0.6 configuration and truthful projections** after A01,S01,N01,B01,R01,E01,G01. U01 owns new page/config/projection modules and bounded nav/config surfaces, but not central server/composition registries.

### W4 — central single-writer convergence

- **X01 five-lane composition/export/route convergence** after A01,S01,N01,B01,R01,E01,G01,U01. X01 exclusively owns central package exports, CP/Admin server registrations/composition and final CLI cross-service wiring. No other active node may edit those central files.

### W5 — independent real validation lanes

After X01, run in parallel where host/provider prerequisites are available:

- **Q01 Security/API authority qualification** — one effective tenant, direct CP foreign signed invocation, MCP/HTTP/Admin equivalence and zero forbidden effects.
- **Q02 U-S1 real Workspace/NFS writer fencing** — two-host/replace/crash/zombie-writer fail-closed evidence.
- **Q03 U-N1 real BuildKit + host/NFS egress enforcement** — builder network and host path measured separately from job netns.
- **Q04 Cloud image fresh-boot + Native qualification** — real provider image create, distinct fresh boot, secret hygiene, ABI/network/isolation and Native admission.
- **Q06 Service/Ingress external currentness** — real private Worker, stable Cell guard, forced epoch rollover + failed provider withdraw, CP outage and long-lived stream revocation.

### W6 — cross-lane equivalence/cost

- **Q05 Docker/Native × Local/NFS equivalence + total-cost qualification** after the *terminal evidence/disposition* from Q01,Q02,Q03,Q04,Q06 (dependencies do not assert success). Run all *actually qualified* tuples, maintain a four-cell declared matrix with each unsupported/unqualified cell `NOT_RUN_UNSUPPORTED` plus exact failing precondition and underlying E3 evidence, and never call a partial matrix a full equivalence PASS. Compare functional outcomes separately from security/fence/network/filesystem behavior; cost includes image/snapshot, Worker disk, NFS/storage/network/object/compute and ingress. If a Frozen Product P0 journey cannot be delivered by any qualified mechanism, Q05 reports a Product blocker rather than relabeling failure as allowed omission.

### W7 — version closure

- **Q07 Full regression / Hidden Validation / packaging / Release Qualification** after Q01–Q06 terminal evidence/dispositions. Release may consider **only** an explicitly supported/qualified capability set and verified Product P0 journeys (including CJ2 Workspace continuity and CJ7 stable ingress); rejected/conditional options remain disabled and labeled unsupported, not quietly defaulted. If P0 has no qualified implementation or evidence is missing, HOLD / Product contradiction route. PR/Task PASS is not Release PASS.

Graph is acyclic. Conditional validator DAG edges mean **terminal disposition/evidence received**, not implicit real E3 PASS. Initial post-DAG-Freeze source wave is C01/C02/C03/C04/C05 in parallel; no implementation can start until this DAG itself is independently reviewed and frozen and executable Task Packs are materialized.

## 4. Node Task-Pack requirements

### C01 — API/security typed contracts

**Deps:** none.  
**Preferred write-set:** new `packages/contracts/src/v06-command.ts` (or equivalent dedicated file), focused tests. Shared `index.ts` reserved X01.

**Tests:** typed command/query/outcome; server-built EffectiveContext; configured deployment tenant differs from caller/admin selector; foreign signed assertion cannot become effective tenant; idempotency/input fingerprint; unsupported Docker-style operation typed failure.  
**Contract:** frozen D-04 and command/query surface only, no route/server implementation.  
**Implementation:** schemas/types/helpers with no second auth or scheduler.  
**Failure Handling:** malformed/foreign/missing deployment pin fail closed before effects.  
**Reference:** Frozen L2 §§4 and API lane #316.

### C02 — Storage/Workspace typed contracts

**Deps:** none.  
**Preferred write-set:** new contract module(s) for WorkspaceBinding/OwnerBinding/Storage intent; tests only.

**Tests:** stable Workspace identity vs Job/Environment attachment vs current writer Lease/epoch; RO app vs RW workspace; stale owner cannot become second RW READY; NFS cannot replace Checkpoint Save Tx2.  
**Contract:** bounded binding/materialization plan and typed stale/unavailable outcomes.  
**Implementation:** contract only.  
**Failure Handling:** unknown physical fence = BLOCKED_STALE_OWNER, not optimistic READY.  
**Reference:** Frozen L2 §5, U-S1, Product CJ2.

### C03 — Network typed contracts

**Deps:** none.  
**Preferred write-set:** new NetworkProfile/dependency authority/effect receipt contract module; tests.

**Tests:** protocol authority pin, allowed fallback, policy revision, lease/epoch context, BuildKit/host path distinct from job netns, proxy outage cannot widen egress.  
**Contract:** typed plans/effect receipts, no universal proxy authority.  
**Implementation:** contract only.  
**Failure Handling:** source/integrity/policy drift = deny/unavailable.  
**Reference:** Frozen L2 §6, U-N1, Product CJ3.

### C04 — Build/Execution typed contracts

**Deps:** none.  
**Preferred write-set:** new execution-plan/application-revision/image-qualification contract module(s); tests.

**Tests:** discriminated Docker/containerd/Native cases; Native requires qualified NodeImage + ApplicationRevision + isolation/network/ABI proof but no fake OCI; Docker requires OCI RuntimeRevision/digest/gate; backend switch only before effects.  
**Contract:** frozen D-08b.  
**Implementation:** contract only.  
**Failure Handling:** impossible plan = UNSUPPORTED/BLOCKED with zero effects.  
**Reference:** Frozen L2 §7, Product CJ4/CJ5.

### C05 — Service/Exposure typed contracts

**Deps:** none.  
**Preferred write-set:** new service/exposure contract modules; tests.

**Tests:** Service projects desire over one active Environment EXECUTE; stop control tuple includes execution/owner/generation/incarnation/lease/epoch; route plan carries deployment/policy/owner/target/generation/expiry; P0 HTTP(S), Docker gated OCI Service only.  
**Contract:** D-09a–e.  
**Implementation:** contract only.  
**Failure Handling:** ambiguous owner/route never reported healthy/stopped.  
**Reference:** Frozen L2 §8, Product CJ7.

### T01 — CP effective deployment tenant / effect-ingress guard

**Deps:** C01.  
**Exclusive write-set:** new CP guard module plus bounded `packages/control-plane/src/application-gateway.ts` changes and focused tests; central `server.ts/api.ts/composition.ts` reserved X01.

**Tests:** valid HMAC selected foreign admin tenant via direct CP invoke, HTTP, MCP and Admin causes zero Store/secret/provider/subprocess effect; missing/drifted deployment pin fails closed; same deployment positive.  
**Contract:** exactly one immutable CP deployment security domain.  
**Implementation:** central reusable assertion invoked before v0.6 effects; compatibility endpoints not silently redefined.  
**Failure Handling:** DENIED/NOT_VISIBLE/UNAVAILABLE with redacted audit and no downstream calls.  
**Reference:** D-04 and #330 P2-01 closure.

### K01 — v0.6 persistence / migration owner

**Deps:** C02,C03,C04,C05.  
**Exclusive write-set:** `packages/control-plane/src/store/schema.ts`, `migrations.ts`, `sqlite.ts` and dedicated tests. No gateway/server registration.

**Tests:** migration/reopen/rollback; uniqueness/idempotency/CAS; records for only frozen v0.6-owned state (Workspace bindings, network revisions/status, image/application refs, Service/Exposure/receipts); no duplicate Job/Environment/Lease/RuntimeRevision authority; unknown schema fails closed.  
**Contract:** existing SQLite Store remains sole transactional persistence owner.  
**Implementation:** minimal new tables/repositories, opaque secret refs only.  
**Failure Handling:** ambiguous external effects remain UNKNOWN; DB rollback does not fabricate provider success.  
**Reference:** Frozen L2 §9.

### B01 — provider image qualification orchestration

**Deps:** C04.  
**Preferred write-set:** bounded `packages/cli/src/node-images.ts`, provider Aliyun/Tencent image lifecycle/facts modules and new qualification tests/evidence helpers; CP central composition reserved X01.

**Tests:** deterministic preparation completion, credential cleanup, quiesce, CreateImage polling, **distinct fresh-instance** proof requirement, provider/region/arch/disk-minimum pins; AVAILABLE alone not QUALIFIED.  
**Contract:** NodeImageRevision host-image authority stays separate from ApplicationRevision/OCI RuntimeRevision.  
**Implementation:** reuse provider APIs; repair fixed-timer/global-promotion hazards minimally.  
**Failure Handling:** provider ambiguity/failed fresh boot => IMAGE_UNQUALIFIED; cleanup bounded.  
**Reference:** Frozen L2 D-07, Product CJ4.

### A01 — Integration API/MCP core

**Deps:** C01,T01,K01.  
**Preferred write-set:** new CP command/query service and new HTTP/MCP/Docker-style facade modules/tests. No central `server.ts/api.ts/index.ts` registration.

**Tests:** MCP/HTTP share same service method/context/idempotency; allowed command list only; Docker-style unsupported operations explicit; no raw shell/docker.sock/provider key; foreign tenant rejected pre-effect.  
**Contract:** facade only; CP remains authority.  
**Implementation:** bounded adapters over existing Job/Environment/Build/Storage/Service owners.  
**Failure Handling:** unsupported/unavailable/forbidden truthful; no legacy error squeezing.  
**Reference:** Frozen L2 §4 and Product CJ1.

### S01 — WorkspaceBinding + NFS materialization

**Deps:** C02,T01,K01.  
**Preferred write-set:** new CP workspace-binding service, storage NFS/binding adapter modules and node-agent workspace mount module/tests. Existing checkpoint Tx2 code read-only unless a minimal adapter hook is independently proven necessary.

**Tests:** RO app + one trusted RW workspace; exact owner Lease/epoch/current attachment; restart/replacement; stale old writer blocks successor RW until proven fenced; NFS outage preserves last committed checkpoint; arbitrary caller export/path injection denied.  
**Contract:** NFS is conditional shared workspace mechanism, never durability authority.  
**Implementation:** bounded mount plan + observation, no universal POSIX/object layer.  
**Failure Handling:** STALE_OWNER/BINDING_UNAVAILABLE/INTERRUPTED, no second RW READY.  
**Reference:** Frozen L2 §5, U-S1.

### N01 — NetworkProfile / dependency locality / host-path enforcement

**Deps:** C03,T01,K01.  
**Preferred write-set:** new network profile/effect modules, bounded existing relay/npm/PyPI and build-adapter network config hooks; no central CP server registration.

**Tests:** P0 npm/PyPI relays, OCI/BuildKit mirror/digest/source provenance and bounded generic HTTP(S) forwarding; proxy failure no widened egress; BuildKit builder context separately configured/measured; Cell NFS host route separate from job netns; metadata denied; DNS/proxy drift invalidates readiness. Git/Maven/Go/OS package adapter implementations are OPTIONAL only after separate demand/evidence, not assumed P0.  
**Contract:** protocol-specific mechanisms + bounded Squid, no universal dependency authority/TLS interception.  
**Implementation:** reuse current JobGate/reuse policy/relay modules and native OCI/BuildKit configs. Squid is a bounded forwarding adapter, not a universal package cache; Git/Maven/Go/OS package backends are not implicitly in this task.  
**Failure Handling:** POLICY_DENIED/UNAVAILABLE, never fallback-origin drift.  
**Reference:** Frozen L2 §6, U-N1.

### R01 — admitted execution / Docker baseline / conditional Native

**Deps:** C04,T01,K01 for Docker/core admission; B01 integration is a **local stage gate** before Native-specific code/effects and prior to the final Native admission terminal.  
**Preferred write-set:** new CP execution-plan admission module and bounded node-agent runtime/native modules/tests. Existing gated Docker remains independently valid and does not wait for image bake. Service control files reserved E01.

**Tests:** Docker verified OCI/digest/gate path unchanged; Native only dedicated qualified VM with app digest/ABI/network/isolation; wrong provider/arch or missing proof zero effects; no post-effect backend switch/replay; P0 Service rejects Native/containerd.  
**Contract:** discriminated AdmittedExecutionPlan is admission result, not a second RuntimeRevision authority.  
**Implementation:** Stage A may implement Docker/core admission after C04,T01,K01 and be reviewed/integrated independently; Stage B Native integration consumes B01's verified image contract after B01 PR merge, under the same R01 owner and a bounded follow-on concern/PR only if required by one-concern/one-PR. This internal gate does not create a new Task DAG node or a duplicate runtime identity. Native stays OFF/UNSUPPORTED until B01/Q04 proof. Reuse OCI gated runtime and existing ProcessRuntime only after explicit eligibility; containerd remains unsupported unless later evidence/task amendment.  
**Failure Handling:** UNSUPPORTED/BLOCKED before worker/provider effect.  
**Reference:** Frozen L2 D-08/D-08b.

### E01 — Service long-running execution + fenced STOP

**Deps:** C05,T01,K01.  
**Exclusive concern:** CP Service desired/observed service + active EXECUTE control; bounded Environment/agent command extensions and node-agent exact OCI drain/termination tests. No ingress/provider code.

**Tests:** READY Environment→one active long-running EXECUTE; STARTED not terminal; STOP control binds exact execution/owner/generation/incarnation/Lease+epoch and is idempotent; route eligibility revoked before drain; exact container + gate/holder teardown then terminal; Save/Release only after idle; crash mid-drain/provider ambiguity blocks replacement and side-effect replay.  
**Contract:** no second EnvironmentOperation/allocator.  
**Implementation:** bounded control intent on existing owner channel.  
**Failure Handling:** STOP_PENDING/DRAINING/AMBIGUOUS truthful.  
**Reference:** D-09a/b/c, #330 P1-01 closure.

### G01 — Cell ingress guard + IngressProvider

**Deps:** C03,C05,T01,K01,N01,E01.  
**Preferred write-set:** new Network ingress guard/provider modules + focused CP currentness read service adapter; no central server registration.

**Tests:** provider always targets stable approved Cell guard, never Worker; each new request/connection checks current CP deployment/policy/owner/lease/epoch/incarnation/execution/route generation/target; CP unavailable denies; epoch rollover invalidates old route even if provider withdraw fails; streams close/revalidate; direct Worker/public bypass => UNSUPPORTED_INGRESS.  
**Contract:** enforcement component, not scheduler/lifecycle authority.  
**Implementation:** provider-neutral port with Cloudflare candidate adapter; explicit public policy only.  
**Failure Handling:** INGRESS_UNAVAILABLE/EXPOSURE_STALE, no stale-cache allow.  
**Reference:** D-09d/e, #330 P1-02 closure.

### U01 — Admin/CLI configuration and truthful projections

**Deps:** A01,S01,N01,B01,R01,E01,G01.  
**Preferred write-set:** new Admin UI/config/projection modules, bounded `packages/admin/src/pages.ts` and CLI config/command modules. `admin/src/server.ts`, `control-plane/src/server.ts/api.ts/composition.ts`, `cli/src/compose.ts` reserved X01.

**Tests:** one effective tenant; no arbitrary NFS path/provider secret/raw proxy command; truthful UNKNOWN/UNAVAILABLE vs healthy; Service public exposure requires explicit confirmation; conditional Native/NFS/Cloudflare shown as conditional; secrets never echoed.  
**Contract:** UI/CLI are projections/facades, not state authorities.  
**Implementation:** reuse existing SSR/menu/command patterns.  
**Failure Handling:** unavailable evidence never displayed as qualified/default.  
**Reference:** frozen five lanes and L2 §§4–10.

### X01 — central five-lane convergence

**Deps:** A01,S01,N01,B01,R01,E01,G01,U01,T01,K01.  
**Exclusive write-set:** `packages/contracts/src/index.ts`, central CP `index.ts/server.ts/api.ts/composition.ts`, Admin `server.ts`, final CLI `compose.ts`/central registrations and any unavoidable shared package export file.

**Tests:** real composed process has configured tenant guard, required verifier/channel and all v0.6 routes wired exactly once; no duplicate scheduler/store/service; all lane positive paths and foreign/stale/unavailable negatives; predecessor v0.5.1 behavior regression set; frozen L2 blobs/docs untouched.  
**Contract:** glue only around reviewed lane modules.  
**Implementation:** central single-writer registration/export wiring.  
**Failure Handling:** absent dependency fails startup/route qualification instead of silently disabling security.  
**Reference:** Frozen L2 authority map and Product CJ1–CJ8.

### Q01 — real security/API authority qualification

**Deps:** X01. Source read-only validator.  
**Evidence write-set:** dedicated `verify/v0.6-security-api/` or closure evidence directory only.

**Tests:** direct CP valid signed foreign tenant, HTTP/MCP/Admin equivalence, role/CSRF/idempotency, no docker.sock/raw host/provider secret, forbidden effects zero; same deployment positive.  
**Failure:** executed FAIL/BLOCKED, never inferred PASS.  
**Reference:** D-04, CJ1/CJ8.

### Q02 — U-S1 real NFS stale-writer qualification

**Deps:** X01,S01. Source read-only validator.  
**Tests:** two real hosts/owners, active writer crash/network partition/replacement, stale mount write attempt, successor RW withheld until physical fence proven; RO app and checkpoint durability.  
**Failure:** record `NOT_QUALIFIED_DISABLED` with E3 negative evidence, keep NFS RW OFF. Product CJ2 must still be actually satisfied by an admitted alternative or Q07 remains HOLD (no unconditional waiver).  
**Reference:** U-S1/CJ2.

### Q03 — U-N1 real BuildKit/host egress qualification

**Deps:** X01,N01. Source read-only validator.  
**Tests:** BuildKit builder egress vs ordinary Job netns, NFS host route, allowed protocol proxies/origins, proxy failure, metadata deny, measured bytes/readback.  
**Failure:** record `NOT_QUALIFIED_DISABLED` for any unproven proxy/host-binding mode and keep it OFF; missing evidence is `BLOCKED_MISSING_EVIDENCE`, never a silent allowance or policy widening.  
**Reference:** U-N1/CJ3.

### Q04 — real Cloud image + Native qualification

**Deps:** X01,B01,R01. Source read-only real-provider validator.  
**Tests:** prepare→CreateImage→distinct fresh boot→agent/ABI/network/deps/secret cleanup; qualified Native admission and Docker baseline; provider minimum disk facts.  
**Failure:** record `NOT_QUALIFIED_DISABLED` for real-provider image/Native tuple that fails, preserve tested Docker baseline without false parity; required CJ4 image reuse still needs a qualified path or explicit Product disposition before release.  
**Reference:** D-07/D-08, CJ4.

### Q06 — real Service/Ingress currentness qualification

**Deps:** X01,E01,G01. Source read-only real external-route validator.  
**Tests:** Worker has no public IP; stable endpoint through guard; forced epoch rollover + failed provider withdraw; old endpoint denies and never hits retired execution; CP outage deny; existing stream revocation; provider/tunnel false health.  
**Failure:** record `NOT_QUALIFIED_DISABLED` for failed chosen ingress provider/guard tuple; Exposure remains UNAVAILABLE, never stale allow. Frozen CJ7 must still have an actual qualified implementation or release HOLD.  
**Reference:** D-09d/e, CJ7.

### Q05 — four-cell equivalence + total cost

**Deps:** Q01,Q02,Q03,Q04,Q06. Source read-only evaluator; fixes go back to owning source task.  
**Tests:** record the exact four-cell Docker+Local / Docker+NFS / Native+Local / Native+NFS matrix on pinned app/input. Execute only admitted qualified cells; mark each failed prerequisite cell `NOT_RUN_UNSUPPORTED` (not PASS or equivalence) and compare remaining output/fence/network/storage failures. Record end-to-end cost including image/snapshot, minimum Worker disk, shared storage, traffic/object/compute/ingress.  
**Contract:** measured qualified default/subset decision only, not feature implementation.  
**Failure:** no default promotion when equivalence/security/cost negative or unknown; if CJ5 or other frozen P0 journey is uncovered, Q07 remains HOLD and routes to Product authority rather than treating a disabled feature as a PASS.  
**Reference:** CJ5/CJ6.

### Q07 — Version Closure / Release Qualification

**Deps:** Q01,Q02,Q03,Q04,Q05,Q06.  
**Tests:** affected + full regression, CJ1–CJ8 **over the declared supported capability set**, restart/migration/outages, applicable confidential Hidden Validation, packaging/install/rollback, independent release review and baseline/tag checks. Preserve negative evidence and explicit disabled-feature matrix.  
**Contract:** Release Qualification is separate from all PR/Task reviews.  
**Implementation:** evidence/closure only; source defects return to owning concerns.  
**Failure:** HOLD on uncovered Frozen Product P0/CJ, P0/P1 release defect or unverified required tuple; optional failed provider/feature remains `NOT_QUALIFIED_DISABLED` with honest disclosure, never a blanket waiver or fabricated validation PASS.  
**Reference:** Program #318 G5 and pinned ADS.

## 5. Write-set concurrency reservations

1. **W0 C01–C05** use separate new contract files. No W0 task edits `packages/contracts/src/index.ts`.
2. **K01** is the only source task allowed to modify `control-plane/src/store/{schema,migrations,sqlite}.ts`.
3. **T01** owns the existing `application-gateway.ts` effective-tenant boundary before later integration.
4. **B01/R01/E01/G01** must not share a central file without Controller serialization; prefer dedicated modules. E01 exclusively owns Service stop-control modifications to active Environment/agent command flow.
5. **U01** must not edit `admin/src/server.ts` or final CLI composition.
6. **X01** is the exclusive central registry/composition writer and starts only after all producer PRs it integrates are merged/reviewed.
7. Q validators are source read-only; validation failure fixes are separate PRs assigned back to the owning concern, not stealth edits in evidence tasks.

## 6. Critical journey coverage

| Product journey | DAG owner(s) |
|---|---|
| CJ1 MCP/HTTP build→revision→launch/logs/terminate | C01,T01,A01,R01,X01,Q01,Q07 |
| CJ2 Workspace replaceable Worker continuity/fencing | C02,S01,Q02,Q05,Q07 |
| CJ3 dependency proxies/BuildKit provenance and traffic | C03,N01,Q03,Q05,Q07 |
| CJ4 Cloud image create/reuse/fresh boot | C04,B01,R01,Q04,Q05,Q07 |
| CJ5 Docker/Native × Local/NFS equivalence | R01,S01,Q02,Q04,Q05 |
| CJ6 total measured cost | B01,S01,N01,G01,Q05 |
| CJ7 stable Service/Exposure from private Worker | C05,E01,G01,Q06,Q07 |
| CJ8 migration/restart/denial/provider/NFS outage | K01,T01,X01,Q01–Q07 |

No Product journey is owned solely by a planning assertion; each has source implementation plus an explicit validation/closure owner.

## 7. Independent DAG Review / Freeze boundary

This file is a candidate only. A **fresh independent reviewer** must bind exact PR HEAD/tree/blob and frozen L2 authority, then adversarially verify:

- graph acyclicity and dependency sufficiency;
- five W0 tasks actually disjoint;
- K01/T01/X01 single-writer reservations;
- no missing Service STOP or ingress stale-route authority;
- real U-S1/U-N1/Image/Ingress/equivalence/cost gates remain NOT_RUN until validators execute, with tri-state qualified/disabled/missing dispositions and NO release of uncovered Product P0 critical journeys;
- containerd/rclone are not silently promoted;
- Task Packs are small enough for bounded builders and contain the five required slots;
- no implementation Issue/worker is dispatched before separate DAG Freeze.

**R1 bounded repair mapping:** RUNX337-P1-01 = tri-state conditional evidence Q01–Q07 and strict P0 journey release rule; RUNX337-P2-01 = Docker/core R01 unblocked from B01 while Native stage gates B01/Q04; RUNX337-P2-02 = N01 initial ecosystem P0 narrowed to npm/PyPI/OCI/BuildKit and bounded HTTP. All require fresh independently reviewed exact R1 HEAD/blob, no author self-PASS.

Verdict: `PASS_FOR_DAG_FREEZE | CHANGES_REQUIRED | BLOCKED`.

Only after a valid review PASS may the Controller create a separate Task DAG Freeze record and then materialize executable Task Issues/Packs. Until that point:

```ini
TASK_DAG_FREEZE=NO
TASK_ISSUES=NOT_AUTHORIZED
LOCAL_BUILDERS=NOT_AUTHORIZED
IMPLEMENTATION=NO
REAL_E3=NOT_RUN
RELEASE_QUALIFIED=NO
```
