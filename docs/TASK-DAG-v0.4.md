## Purpose and stage boundary

Task DAG Authority candidate **DAG-v0.4-R1** for Dockerfile Runtime + Resumable Environment. Controller/planner: codex:runx-v04-controller-20261002. This Issue is a durable planning/review subject, not an implementation work item, frozen DAG, Task Pack or Builder dispatch.

L2 Freeze is now explicit. This candidate must receive a fresh independent READ-ONLY review before Controller DAG Freeze. A repository planning checkpoint remains required under pinned ADS before downstream execution; it is deliberately not written during this Issue-only planning request. No implementation Task Issues/native execution dependencies, branches, PRs, packs, code or merges are authorized here.

## Frozen inputs and exact baseline

- Repository: kaicreator-mm/runx; version v0.4.0.
- PRD: [docs/PRD-v0.4-DRAFT.md](https://github.com/kaicreator-mm/runx/blob/935a57334ec3781323537b7ad16432fb50d64a5a/docs/PRD-v0.4-DRAFT.md), commit 935a57334ec3781323537b7ad16432fb50d64a5a, tree 580bfb9d587d9889848fbf3c7067648875a91043, exact blob **9daa112560c7d93c8c8610a3823ce3bfa001c92c**.
- Product Freeze record: docs/implementation/v0.4/PRODUCT-FREEZE-v0.4.md at dcfc61b41d4c36f98926cf589b6fa0e47d9ad127, blob cb475f978110a0229879e13457d03face89a84d8; #103 comment 5937730234.
- Product reviews: #104 comment 5935821956 historical CHANGES_REQUIRED; #105 comment 5936401982 PASS_FOR_FREEZE on the frozen successor.
- [#106 L2 Freeze terminal](https://github.com/kaicreator-mm/runx/issues/106#issuecomment-5939950570): PASS_FOR_L2_FREEZE / ARCHITECTURE_STATUS=FROZEN / IMPLEMENTATION_AUTHORIZATION=NO.
- [Exact L2 evidence](https://github.com/kaicreator-mm/runx/blob/b099c8515af0b41c0dd4efc9d0efdf487865a017/docs/L2-ARCHITECTURE-EVIDENCE-v0.4.md): commit **b099c8515af0b41c0dd4efc9d0efdf487865a017**, blob **d1d55d5aa5b06a1ff6226fa962ceab182af5d0b2**. Its retained candidate header is superseded only as stage state by the Controller adoption comment; content is unchanged.
- Planning/integration branch: **version/v0.4.0**; verified planning baseline **b099c8515af0b41c0dd4efc9d0efdf487865a017**. Future execution bases are JIT live exact SHAs, not permission to dispatch on this stale planning base.
- Completed v0.3 baseline: annotated v0.3.0 tag object 45dd2ed51ca1fb02918f2eb156e445c4c2534b61 → 52428a2fdfac78abd11ed4f70525b49b9f71a49e; #46 comment 5933267447. Preserve release non-claims; old evidence is not v0.4 PASS.
- Research #107: tested b2ad5ea2113dc97494550f92451ae5c132462325, report b237103ec8993dfb0aa41b0296cb0027c66f8dc3. #107 historical DAG review BLOCKED comment 5939363203 is preserved, not replaced or reinterpreted. #107 remains research evidence, not this DAG.
- ADS v4.0.0 pinned revision 88aa35a6ac6ceec859c7c1d9114828873842c0c5; PROJECT_OVERRIDES, task-dag template, lifecycle, work-item, validation, release and Execution Pack standards apply.

All references below to Product §N/L2 §N mean these exact frozen objects. RuntimeRevision is reusable by both Generic Job and Environment; Environment identity is separate from runtime; one /workspace root defines continuity; UI-first/API-machine scope and v0.3 tenant/network/ownership contracts remain binding.

## Decomposition rationale

Each node has one reviewable concern and one future PR when source changes are necessary. Contract nodes define ports/invariants, core nodes implement them, orchestration nodes compose existing ports, UI nodes present authoritative operations, validation/closure nodes do not silently repair source.

Four auxiliary nodes **ALLOC001, NET001, API002, WIR001** expose already-approved L2 §§3/6/9/12 seams. They add no Product capability: shared allocation adaptation, full gated OCI runtime adapter, authenticated API implementation and central wiring. These prevent ENV003/API001/INT001 from becoming catch-all implementation tasks. No auxiliary implementation Issue is created by this plan.

No node may modify another node's frozen contract without explicit amendment. Contract exports/shared schema version registration and central composition are serialized; disjoint adapters can proceed after their own prerequisites.

## Wave 0 — Contracts

| ID / concern | Dependencies | Frozen context and output / boundary | Expected tests and failure oracle | Acceptance evidence |
|---|---|---|---|---|
| RT001 RuntimeRevision Contract | — | Product P1/P2, §4.1/7; L2 §§3–5/11. Versioned BuildSource/BuildRequest/BuildBackend result and durable RuntimeRevisionRecord/legacy Job projection, digest/platform/provenance/tenant/retained-reference contract. Pure contracts; no backend implementation. | Input identity distinctions; manifest vs config ID; mutable/incomplete digest rejection; private scope; prebuilt compatibility; no Environment-private type. | Exact contract checkpoint + schema/projection tests and Job/Environment consumer signatures; immutable READY and failed/ambiguous publication predicates. |
| ENV001 Environment Contract | — | Product P3/P7, §§4.2/4.3/4.6/4.9; L2 §§4/6/8. Durable Environment/Owner/Operation/Execution, shared allocation-consumer and agent envelopes; generation/incarnation/lease/op fencing; domain service ports. revision_id is opaque until RT001 projection. | State admission/exclusion, token/input-key identity, stale owner rejection, execution-vs-allocation terminal distinction; deleted callbacks denied. | State/operation/failure matrix, ownership ports, typed capability negotiation and schema tests. No second scheduler. |
| CHK001 Checkpoint Contract | RT001, ENV001 | Product §§4.4–4.6; L2 §§4/7/8. PAX+manifest/versioned Workspace contract, immutable descriptor, membership/revision/current-pointer and staged restore ports; Save ownership CAS predicates. | Files/dirs/link representation/modes/exclusions; unsafe/special members, unsupported version, wrong Environment/tenant/revision/platform; publication ordering and prior-current failure oracle. | Codec/storage/publication interfaces, bounded fidelity and integrity oracle fixtures. No raw rootfs/volume contract. |
| API001 Application API Contract | RT001, ENV001, CHK001 | Product §§3.3/4.7/4.8; L2 §9. UI/machine DTOs for build/revision/environment/execution/history/checkpoint summary and durable operations; Principal port and authenticated admin→CP assertion contract, errors/conflicts/polling. | Viewer/cross-tenant/guessed IDs; machine scope; unconfigured principal fail-closed; idempotency/conflict/status and safe error/URL shapes. | API schemas + role/action matrix + request/response contract tests. No route implementation or new IAM/public CLI parity. |

RT001 and ENV001 may draft separate modules concurrently. Root exports and shared contract registration integrate serially; CHK001/API001 consume checkpointed contracts.

## Wave 1 — Core / approved adapters

| ID / concern | Dependencies | Frozen context and output / boundary | Expected tests and failure oracle | Acceptance evidence |
|---|---|---|---|---|
| RT002 Dockerfile Build Adapter | RT001 | L2 §§3/5; Product §4.1. Narrow configured trusted BuildKit/buildx adapter; authorized immutable context ingestion/staging, target/args/platform/.dockerignore delegation, result/provenance capture, safe secret references. | Real build target/ARG/ignore/cold publish; malformed/traversing context/Dockerfile, changed input, missing COPY, backend/push failure, unsupported secret capability; sanitize secrets. | Exact-SHA real BuildKit/registry tuple, captured in-run backend identity and command/result metadata; no engine/parser/DSL, dynamic builder scheduler or caller host socket/privilege options. |
| RT003 OCI Digest / Provenance Binding | RT002 | L2 §§4/5/11; Product §7. CP build/revision persistence service, publish-and-digest verification before READY, tenant identity, immutable legacy projection and authenticated Job+Environment revision lookup/reference retention. | Build success/push ambiguity stays non-READY; stale build token and wrong tenant reject; registry manifest/platform verification; DB restart; old prebuilt Job input remains valid. | Exact service/schema tests + independent cold digest retrieval, build→record trace and same revision consumer projection. Full assembled reuse owned by INT001. |
| ALLOC001 Shared Allocation Adaptation | ENV001, RT001 | L2 §6/11; existing frozen provider/lease/pool contracts. Factor Job/Environment acquisition/reservation inside existing Scheduler/LeaseManager; durable fixed-pool attachment, provider intent/effect identity and restart accounting. | Fixed-first placement, no double reservation, write-ahead/idempotent provider operations, exact ownership release, unsupported capacity and restart recovery; legacy Job regression. | Concern exact-SHA allocator/lease evidence; real provider tuple where provider behavior is claimed. No second scheduler/HA/advanced placement. |
| NET001 Gated OCI Runtime Adapter | RT001, ENV001 | L2 §6 and inherited N001/N002. Exact-digest bounded OCI command runtime + owned gate-holder namespace target, full existing compiler/readback/proxy/budget/watchdog hooks, inode/owner verification before launch, exact cleanup. | Real supported Linux: policy/readback and inode match; metadata/direct-IP/DNS/class/proxy/budget/tamper/watchdog/teardown/unsupported-cost; missing/mismatched holder refuses launch; no bridge/host/ProcessRuntime fallback; children reaped. | Exact-SHA complete real OCI+N001 tuple; mechanism probe H4 alone cannot pass. Preserve legacy identity/hash/gate behavior. |
| ENV002 Environment Lifecycle | ENV001, CHK001, RT003, ALLOC001 | L2 §§4/8/11. CP durable Environment service and additive Store migrations for Environment/owner/op/execution records; create/idle/transition exclusion, operation journal restart, logical Delete and safe retained references. Shared DB migration registration integrates serially with RT003. | One live owner/active op; request key/input mismatch; crash/reopen; failed partial create tracked; delete conflicts, tombstone rejects future use, referenced revision retained, deferred purge truthful. | Exact-SHA Store/domain tests, migration/old serialized Job/ref compatibility and rollback refusal; no Save codec/Release/Resume duplication. |
| ENV003 Runtime Ownership / Fencing | ENV002, NET001 | L2 §§6/8; Product §§4.2/4.3/6. Typed Environment agent command/result handlers and node owner-local runner; incarnation/generation/lease/op admission, one bounded execution, logs/history, true quiescence and Environment allocation retained at command terminal. Initial validated source seeding/empty prebuilt root uses CHK001 safe source layout. | Old token/result after replacement, agent reconnect/restart, duplicate admission, incompatible legacy agent rejected, reap+gate teardown before idle, no command side-effect replay and no Job terminal capacity release. | Exact protocol/runner/domain evidence and real bounded OCI quiescence; operator-loss is truthful unavailable/ambiguous, not normal RELEASED. Allocation and policy internals remain ALLOC001/NET001-owned. |
| CHK002 Workspace Save | CHK001, ENV003 | L2 §§7/8. Capture codec + immutable object transport and Save service; quiescence proof, reserve revision/token, durable upload, fenced atomic checkpoint/current publication; no compute release. | Real Linux file/dir/binary/link/mode fidelity and excluded state; special/traversal/link-ancestor entries fail; upload/crash-before-pointer/response-loss/stale CAS/overlap; failed Save keeps C1+allocation. | Exact codec/Store/storage tuple and negative state/effect counters. Production OSS/object transport proof where claimed; process death does not claim power-loss durability. |
| CHK003 Checkpoint Restore | CHK001, RT003 | L2 §7/8. Verified private staging extraction and install port for replacement root; digest/membership/version/platform validation and quotas; no lifecycle READY authority. | Missing/corrupt/wrong-tenant/Environment/current descriptor; traversal/absolute/duplicate/link-ancestor/special entries; interrupted staging; verify included bytes/modes/links and outside-root sentinel. | Exact Linux restore tuple, invalid-input negatives, staging/cleanup evidence. No historical rollback/fork or generic storage platform. |

## Wave 2 — Integration / UI

| ID / concern | Dependencies | Frozen context and output / boundary | Expected tests and failure oracle | Acceptance evidence |
|---|---|---|---|---|
| RES001 Release Orchestration | ENV003, CHK002, RT003 | Product P7/§4.6; L2 §8. Compose one RELEASE operation token with internal Save phase then existing exact-owner compute release. Own release service only. | First Release without manual Save; C1→work B→Release C2; Save failure release-call count=0; C2 committed/provider ambiguity stays RELEASING; retry same effect not new capture; no execute while unresolved. | Phase/effect journal + exact integrated release tests and real provider/fixed-pool ownership outcome where claimed; no false RELEASED. |
| RES002 Resume Orchestration | RES001, ENV003, CHK003, RT003 | Product §4.6; L2 §8. RELEASED admission, pin current descriptor, fresh generation allocation, exact revision materialization, staged restore/current-owner verification before READY; cleanup new partial owner only. | C2 restored on replacement; absent vs missing/corrupt/wrong checkpoint; stale owner/restore token, capability mismatch; failure non-READY, no current checkpoint deletion. | Exact integrated replacement/restore/continue tuple, ownership/digest/membership assertions and cleanup evidence. No lossless crash recovery promise. |
| API002 Authenticated Application API Adapter | API001, RT003, ENV003, CHK002, CHK003, RES001, RES002 | L2 §9. Implement admin UI/machine routes to same CP domain services; existing session/CSRF/Bearer, signed/authenticated request-bound principal propagation, every-object read/mutation/evidence authorization. | Viewer mutations, guessed IDs/cross-tenant logs/build/checkpoint/revision, machine scope, forged tenant/role/header/assertion, expired/unconfigured channel, CSRF; authoritative op poll/error outcomes. | Real admin↔CP auth integration + DTO tests. No independent Environment DB/IAM or UI authorization-only enforcement. |
| WIR001 Production Composition Convergence | RT003, ALLOC001, NET001, ENV003, CHK002, CHK003, RES001, RES002, API002 | L2 §§3/11/12. Register adapters/domain services/typed handlers/routes in existing composition roots, config/capability negotiation, serialized migration registry and pnpm workspace/dependency wiring. Business semantics stay with owner modules. | Clean install/typecheck/basic build; real assembled CP/agent/API smoke; fail-closed missing build/registry/storage/network/principal capability; old agent Job compatibility, migration startup/rollback checks. | One exact assembled baseline + central wiring/config inventory, no feature-to-unrelated-implementation imports. This is implementation convergence; INT001 is journey evidence, not a hidden wiring fix task. |
| UX001 Environment Management UI | API002, WIR001, RES001, RES002 | Product §4.7; L2 §9. Human create/upload/build-progress/revision select/list/detail/root disclosure/save/release/resume/delete, eligibility and truthful failed/ambiguous/purge status. | Browser lifecycle/authorization, invalid upload/build, Save conflict/error, Release failure/uncertainty, restore failure; UI polls durable op rather than treating POST as success. | Exact browser/route evidence for human management and exposed workspace boundary; no IDE/terminal platform or public CLI scope. |
| UX002 Execution / History UI | API002, WIR001, ENV003 | Product §§4.3/4.7; L2 §9. Explicit command/workdir UI, stdout/stderr/result/history and owner/runtime/revision diagnostics with private evidence access. Separate component modules from UX001. | One running execution, running-vs-idle/ambiguous truth, stale result presentation, viewer read-only and tenant history isolation, output sanitization. | Exact browser/API evidence; no editor/LSP/debugger/interactive Web IDE. Shared router registration serialized after UX001. |

## Wave 3 — Validation / closure

| ID / concern | Dependencies | Frozen context / boundary | Required validation / failure handling | Acceptance evidence |
|---|---|---|---|---|
| INT001 Critical Journey | UX001, UX002, WIR001 | Product §§5–7/12; L2 §12. Assembled UI journey and corroborating API/digest/owner/storage evidence; test harness/fixtures only, no source repair. | Real project/context→build→same revision Job+Environment→READY→work A/C1→work B→Release C2→compute closed/durable env→replacement→restore C2→A+B/fidelity/exclusions→continue. Also first Release/no manual Save and lifecycle/auth negatives. Defect=FAIL; environment=BLOCKED; route repair separately. | Exact candidate SHA/tree × real Linux/amd64/build-registry/storage/compute/UI toolchain × CJ profile; actual commands, process/digest/effect evidence. |
| VAL001 Independent Validation | INT001 | Product §12; L2 §12; pinned Validation/Release. Fresh Validator independently reconstructs exact candidate and required matrix; never fixes product. Hidden pack preparation may occur early independently; execution follows Candidate Freeze. | Full affected regression, real backend/cold replacement/UI, complete N001 OCI gate, currentness/crash/auth/fidelity negatives, provider/storage claims and inherited v0.3 side-effect/lease/network behavior. Required visible gates PASS on one candidate before Candidate Freeze; then independent Hidden Validation. FAIL/BLOCKED/NOT_RUN cannot become PASS. | Independent exact-SHA visible report + frozen candidate identity and private Hidden pack identity/checksum/result with public-safe summary; clean source, commands/exits, all mandatory tuples. |
| C001 Version Closure | VAL001 | Frozen Product/L2/approved DAG; dependency-complete validated candidate. Docs/architecture/API/known-limitations reconciliation and Release Qualification; no new feature. | Re-read frozen ref SHA/tree and all required gates, CJ/Hidden/real platform/production build and packaging/install where authority requires, CI only where project-required; compare final-main identity/content under release policy. Docs/config change creates successor requiring impact disposition/revalidation/refreeze/Hidden as applicable. | Controller Release Qualification PASS/FAIL/BLOCKED with exact candidate/final baseline, terminal tasks/deferred scope, evidence links and preserved non-claims. Planning approval or Task PASS is never Release PASS. No merge/tag is authorized by this DAG candidate. |

## Dependency graph — normative edge list

```mermaid
flowchart TD
  RT001 --> RT002 --> RT003
  ENV001 --> CHK001
  RT001 --> CHK001
  RT001 --> ALLOC001
  ENV001 --> ALLOC001
  RT001 --> NET001
  ENV001 --> NET001
  RT001 --> API001
  ENV001 --> API001
  CHK001 --> API001
  ENV001 --> ENV002
  CHK001 --> ENV002
  RT003 --> ENV002
  ALLOC001 --> ENV002
  ENV002 --> ENV003
  NET001 --> ENV003
  CHK001 --> CHK002
  ENV003 --> CHK002
  CHK001 --> CHK003
  RT003 --> CHK003
  RT003 --> RES001
  ENV003 --> RES001
  CHK002 --> RES001
  RES001 --> RES002
  RT003 --> RES002
  ENV003 --> RES002
  CHK003 --> RES002
  API001 --> API002
  RT003 --> API002
  ENV003 --> API002
  CHK002 --> API002
  CHK003 --> API002
  RES001 --> API002
  RES002 --> API002
  RT003 --> WIR001
  ALLOC001 --> WIR001
  NET001 --> WIR001
  ENV003 --> WIR001
  CHK002 --> WIR001
  CHK003 --> WIR001
  RES001 --> WIR001
  RES002 --> WIR001
  API002 --> WIR001
  API002 --> UX001
  WIR001 --> UX001
  RES001 --> UX001
  RES002 --> UX001
  API002 --> UX002
  WIR001 --> UX002
  ENV003 --> UX002
  UX001 --> INT001
  UX002 --> INT001
  WIR001 --> INT001
  INT001 --> VAL001 --> C001
```

Tables are the normative prerequisite set; graph repeats it. Transitive prerequisites remain real even where an extra edge is shown for clarity. No back edge from UI/API implementation to a contract or core node. Execution/validation cannot call a runtime READY without owner/image/root/gate predicates.

Waves describe decomposition layers, not global barriers: CHK003 can start after its own prerequisites while unrelated ownership work continues. No entire Wave needs to finish before the next starts.

## Parallel lanes / convergence

| Lane | Tasks | Entry / safe parallel progress | Serialization / convergence |
|---|---|---|---|
| Contract | RT001, ENV001 → CHK001 → API001 | RT001/ENV001 separate modules may draft concurrently | Shared exports, schema/protocol version decisions checkpoint serially; downstream consumes fixed interfaces |
| Build/revision | RT002 → RT003 | Runs beside allocation/network and checkpoint contract work after RT001 | RT003 owns build/revision Store additions; shared DB registration serialized with ENV002 |
| Existing allocation | ALLOC001 | Runs beside RT002/NET001; frozen consumer ports | Scheduler/lease/pool authority only; converges ENV002 |
| Gated runtime | NET001 | Runs beside build/allocator; fixed runtime/owner envelopes | Network/runtime adapter only; converges ENV003 |
| Environment | ENV002 → ENV003 | After own actual prerequisites | ENV002 owns durable lifecycle; ENV003 typed owner/result runner; no duplicate allocator or policy compiler |
| Workspace | CHK003 and CHK002 | Restore can proceed earlier; Save waits true owner/quiescence | Separate capture/restore modules; shared codec extraction allowed only CHK001-defined helpers and serialized registration |
| Orchestration/API | RES001 → RES002 → API002 → WIR001 | Endpoint/test preparation on API001 may happen early, not completion/dispatch bypass | Single owners of lifecycle handlers and central composition; WIR001 is convergence point |
| UI | UX001, UX002 | Independent management/work-history components after API/wiring | Shared router/navigation registration owned UX001 and serialized; no shared component editing without lease/routing agreement |
| Validation | INT001 → VAL001 → C001 | Fixtures/oracles/environment/Hidden-pack preparation may proceed independently once frozen inputs are stable | Execution requires dependency-complete exact candidate; private Hidden material stays out of Builder context; Closure is distinct authority |

## Write-set boundaries and shared-file discipline

These are planning ownership domains, not base-relative Execution Pack implementation maps. Final paths must be validated on the JIT base.

- RT001/ENV001/CHK001/API001: respective versioned modules/tests under packages/contracts; no other Task edits public contracts. Root exports/version registry serialized in the contract lane.
- RT002: cohesive packages/runtime-build adapter (if the selected package is introduced), source-context transport helpers and tests; no CP environment lifecycle.
- RT003: CP build/revision service + its Store table/helper/test ownership; no allocator or environment state machine.
- ALLOC001: existing CP scheduler/leases/pool allocation seam/tests; no alternate provider lifecycle.
- NET001: network namespace target + node-agent OCI runtime adapter modules/tests; no Store/API/Environment lifecycle.
- ENV002: CP environment domain + Environment Store/migrations/tests, tombstone/reference policy; no build engine or codec.
- ENV003: CP Environment-specific gateway handlers and node-agent Environment owner/command runner/tests; no broad generic Job runner rewrite.
- CHK002: checkpoint capture/publication service + immutable storage transport adapters/tests; CHK003: restore validation/staging/install modules/tests. Neither owns provider effects.
- RES001/RES002: distinct CP release/resume orchestration modules/tests. Neither reimplements Save codec, restore validator or lease transport.
- API002: existing admin auth/application route modules + authenticated CP service boundary/tests; domain service logic remains with core owners.
- WIR001: central packages/cli composition, CP server/gateway/agent registration entry points, config, root workspace/package manifests/lockfile and migration registration only. Owner nodes supply migrations/handlers; WIR001 registers them. Pre-convergence package-local compile fixtures may inject ports; no incomplete production registration.
- UX001/UX002: separate admin UI components/page modules/tests; UX001 owns shared router/menu registration with serialized merge.
- INT001: integration/CJ harness, bounded trusted fixtures and public-safe evidence; VAL001: independent validation reports and private Hidden storage; C001: version docs/closure evidence. Source defect repairs require separately authorized Builder work, never silent validator edits.

Shared CP Store file/index, gateway/server/runner entry points, root manifests/lockfile and admin router are **not parallel write sets**. If exact-base mapping places independently owned helpers in one shared file, serialize that edit or introduce a cohesive owner module within the approved concern; do not declare false parallelism. Future issue dependencies/dispatch locks must reflect any material write-set change; no stack is presumed. CLI remains composition root.

## Validation mapping / gate authority

| Frozen obligation | Concern owner(s) | Integration / closure owner |
|---|---|---|
| Backend Dockerfile semantics, safe source/context, secrets, complete immutable publication/provenance | RT001/RT002/RT003 | INT001 reuse/CJ; VAL001 real build-registry/cold pull |
| Public reusable revision + legacy prebuilt Job | RT001/RT003 | INT001 exact same digest Job+Environment; VAL001 v0.3 regression |
| Durable Environment, allocation/lease, current owner, one operation, migration/restart | ENV001/ALLOC001/ENV002/ENV003 | INT001 runtime replacement; VAL001 ownership/retry/crash regressions |
| Complete gated OCI, fail-closed launch/cleanup | NET001/ENV003 | VAL001 repeated supported-worker full N001 tuple; no H4 extrapolation |
| Workspace fidelity, excluded state, capture/current publication and failed Save | CHK001/CHK002 | INT001 A/C1/B/C2; VAL001 real Linux/storage and failure negatives |
| Digest/membership/staging restore-before-READY | CHK003/RES002 | INT001 replacement C2/continue; VAL001 corrupted/missing/wrong checkpoint |
| Save-then-Release; exact ownership effect and ambiguous truth | RES001 | INT001 first/manual-C1 Release; VAL001 real compute/lease effects |
| Principal/RBAC/tenant/UI+machine parity, private evidence | API001/API002; UI representation UX001/UX002 | INT001 human path/API corroboration; VAL001 forged/guessed-ID/cross-tenant/viewer negatives |
| Logical Delete/reference retention/truthful deferred purge | ENV002/API002/UX001 | INT001/VAL001 Delete journey; C001 limitations |
| Candidate Freeze → Hidden → qualification → final baseline | VAL001 visible/Hidden; C001 Controller | Version Closure only, never task-local PASS |

Minimal CI remains low-cost clean-checkout contract/typecheck/unit/basic-build checks. Real cloud/provider/OSS/image/bootstrap/full network and browser CJ obligations require actual authorized tuples. A local unit PASS or architecture probe cannot satisfy them. Matrix does not add mandatory Tencent, distribution or production deployment claims absent Frozen authority; claimed supported configurations must be tested honestly.

## Task Pack readiness requirements — not Task Packs

The per-node tables supply Context, Frozen contract reference, Dependencies, Expected tests, Implementation boundary, Failure handling and Acceptance evidence. Contract tasks create concrete versioned interfaces; later tasks must bind their exact completed identities. No unresolved scope is delegated to a Builder to invent.

After independent DAG PASS and Controller Freeze/checkpoint, each future Task Pack must include:
1. task identity/one concern, exact Frozen PRD/L2/DAG and completed contract references;
2. normative dependencies and explicit input/output; native dependency materialization later;
3. allowed ownership domain/forbidden scope, conflict routing and central-file serialization;
4. determinate acceptance and positive/negative/failure oracle from the table;
5. concern/integration/closure gate owner, real host/runtime/profile and evidence requirements;
6. risk, exactly one Review Policy, L3 requirement, granted F0/F1/F2 freedom and integration target;
7. failure classes: defect FAIL, absent environment BLOCKED, contradiction routed to Product/L2/planner; no silent redesign or weaker gates;
8. completion/closeout and required exact-SHA review/validation, evidence provenance and non-claims.

Initial policy: RT001/ENV001/CHK001/API001/RT002/RT003/ALLOC001/NET001/ENV002/ENV003/CHK002/CHK003/RES001/RES002/API002/WIR001/INT001 = high risk, required independent concern review (public contracts, security, correctness or high-blast-radius integration). UX001/UX002 = medium risk, recommended review; API002 owns mandatory security review. VAL001 = independent validation role, no self-PASS by Builder; C001 = high-risk Controller qualification with evidence audit, not an implementation PR review substitute. Strong-capability executors preferred for high-risk design/semantic concerns; bounded engineering executors may implement fixed ports with explicit freedom. L3 semantic/interface/failure seeds required for concurrency/currentness/network/auth concerns; UI L3 optional.

JIT Execution Pack binds live integration exact base only after dependencies complete; base drift is fail-closed per pinned standard. No Task Pack or Execution Pack has been generated. This candidate is suitable for independent readiness assessment; it is not a dispatchable task contract.

## Scope control and stop rule

No Docker platform/parser/build engine, Compose/Service/PaaS/ingress, microVM/hostile sandbox promise, generic Volume/distributed FS/full rootfs/memory snapshot/fork, HA/new scheduler/exactly-once, Web IDE/new IAM or public Management CLI parity. Existing v0.3 CLI and legacy Job behavior remain compatible. Future Service reuse remains only an identity seam.

Current stage:
PRODUCT_FREEZE=PASS
L2_FREEZE=PASS_FOR_L2_FREEZE
TASK_DAG=CANDIDATE_R1_PENDING_FRESH_INDEPENDENT_REVIEW
TASK_DAG_FREEZE=NOT_GRANTED
TASK_PACK=NOT_GENERATED
IMPLEMENTATION_AUTHORIZATION=NO
NEXT=FRESH_INDEPENDENT_READ_ONLY_DAG_REVIEW

Controller must consume independent terminal, repair through explicit candidate revision if required, then freeze/checkpoint planning authority before any subsequent Task Pack/materialization decision. Creating this Issue does not create executable implementation tasks.