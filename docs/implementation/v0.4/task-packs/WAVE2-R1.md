# v0.4 Wave 2 Task Packs — W2-R1

Controller/operator: claude-code:runx-v04-task-pack-controller; session: runx-v04-task-pack-w123-20261002; transport: github:kaicreator-mm.
Planning authority only. Six integration/API/UI concerns, six future PRs: RES001, RES002, API002, WIR001, UX001, UX002. No Builder execution, task branch, Execution Pack, code PR, merge, cloud effect, Candidate Freeze or Validation execution is authorized by this artifact.

## Exact shared frozen inputs (normative in every pack)

- Frozen PRD: docs/PRD-v0.4-DRAFT.md at commit 935a57334ec3781323537b7ad16432fb50d64a5a, tree 580bfb9d587d9889848fbf3c7067648875a91043, blob 9daa112560c7d93c8c8610a3823ce3bfa001c92c.
- Product Freeze: docs/implementation/v0.4/PRODUCT-FREEZE-v0.4.md at dcfc61b41d4c36f98926cf589b6fa0e47d9ad127, blob cb475f978110a0229879e13457d03face89a84d8.
- Frozen L2: docs/L2-ARCHITECTURE-EVIDENCE-v0.4.md at b099c8515af0b41c0dd4efc9d0efdf487865a017, blob d1d55d5aa5b06a1ff6226fa962ceab182af5d0b2; adoption #106 comment 5939950570.
- Frozen DAG: #108, DAG-v0.4-R1, Issue ID 5668768106, exact body UTF-8 SHA256 2b973c116a3fad674b8738ad64cccaeaf2377898054c7642177a832826ed2a3e; freeze #108 comment 5940698815; review #109 comment 5940168987. Repository checkpoint docs/TASK-DAG-v0.4.md at 615dadd01895a325be2246f99c9f037e4dd8ed33, blob 31b2b97f969f8071b6b075804e63ba413f1800c1.
- Upstream Task Packs: W0-R1 docs/implementation/v0.4/task-packs/WAVE0-R1.md at f23fdc95e3ce3887a10a1bc67c03beb832f1013f, blob 5d780015be4026684fd1315d759fc90caf21d82e; W1-R1 docs/implementation/v0.4/task-packs/WAVE1-R1.md in the same checkpoint commit as this file. Upstream kernels (e.g. ENV002-K1, CHK002-K3) are cited by ID and remain owned by their packs.
- ADS v4.0.0: kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5; runx project overrides apply within frozen authority.
- Integration/merge target: version/v0.4.0. v0.3 baseline 52428a2fdfac78abd11ed4f70525b49b9f71a49e.

## Common execution and acceptance rules

The W1-R1 "Common execution and acceptance rules" section (durable-pack vs JIT Execution Pack boundary, ADS §6 lifecycle and completion identities, semantic kernel/oracle ID convention, completion and evidence rules, ownership/gates, shared-file serialization slots S0–S5, failure routing, global forbidden scope, revision rule) is normative for every Wave 2 pack and is not repeated here. Wave 2 differences:

- RES001, RES002, API002, WIR001: RISK=high; REVIEW_POLICY=required (fresh independent exact-SHA concern review); L3_REQUIRED=YES; AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION. API002 additionally requires a mandatory security review focus (authentication, principal propagation, per-object authorization).
- UX001, UX002: RISK=medium; REVIEW_POLICY=recommended (independent review recommended, not a completion gate unless a security-relevant change is found); L3 optional (a short UI/state mapping note is still required in evidence); AGENT_FREEDOM=F2_ENGINEERING_DISCRETION for presentation/component structure only; authorization, lifecycle truth and API semantics remain fixed (F1-equivalent).
- S4 admin route/router registration order: API002 (application API routes) -> UX001 (shared UI router/menu ownership) -> UX002. S5 root manifests/lockfile/CLI composition belong to WIR001; RES001/RES002/API002/UX001/UX002 never edit them.
- UI tasks drive and display authoritative operation records only. A POST acceptance is never shown as lifecycle success.

## RES001 — Release Orchestration

RISK=high; REVIEW=required; L3=YES (ordering/effect truth); FREEDOM=F1; EXECUTOR=Strong-capable recommended; Strong-capable independent review. Branch slug `release-orchestration`.

### Context
CP Release service: one RELEASE operation token whose internal Save phase uses CHK002 capture/publication, then the exact owned compute release through ALLOC001's recorded effect identity. Owns the release service only.
### Frozen PRD reference
P7, §§4.2 ("successful Released implies a valid current Checkpoint"), 4.6 Release, 6 (journeys 10, 11), 5 (Release C2 step).
### Frozen L2 reference
§8 transition model row Release, Release protocol, failure/restart rows "Upload fails", "C2 committed, provider release uncertain", "CP restart during op"; §11 Provider delegation.
### Frozen DAG reference
Wave 2 RES001 row; ENV003 + CHK002 + RT003 -> RES001; RES001 -> RES002, API002, WIR001, UX001; Orchestration lane; S2 slot (release handler).
### Dependencies
ENV003, CHK002, RT003 completion identities (transitively ENV002, ALLOC001, CHK001, NET001).
### Contract
claim RELEASE (ENV002) from READY idle -> RELEASING phase SAVING: run the CHK002 Save procedure as an internal phase of the same op token (not a separate public Save; a concurrent public Save is excluded) -> on Tx2 success persist phase CHECKPOINT_COMMITTED(C2) atomically with the pointer move -> phase RELEASING_COMPUTE: persist release effect identity, then call ALLOC001 release for the exact recorded allocation/owner/epoch -> on RELEASED/ALREADY_RELEASED with verified ownership closure, one transaction sets state RELEASED, owner unset, current = C2, op terminal.
Save failure: op FAILED, Environment stays READY with owner and allocation; release calls = 0.
Release AMBIGUOUS/failure after C2: stay RELEASING with C2 current; retry only the same recorded effect under ownership guards; never recapture or replace C2 as a retry shortcut; Execute/Save/Resume/new Release rejected while unresolved.
First Release on an Environment that was never manually saved produces C1 internally; RELEASED never exists without a valid current checkpoint.
Restart: reconstruct phase; SAVING -> resolve per CHK002 failure rules (no implicit second capture under a stale token); CHECKPOINT_COMMITTED/RELEASING_COMPUTE -> verify/retry the same effect identity.
External runtime loss is reported as failure/unavailable, never as a normal RELEASED.
### Semantic kernel
RES001-K1 RELEASED(env) ⇒ current(env) is a committed checkpoint produced by this RELEASE op ∧ ownership closure verified ∧ owner unset.
RES001-K2 release call happens-after CHECKPOINT_COMMITTED durable.
RES001-K3 Save phase failure ⇒ release calls = 0 ∧ state READY ∧ owner retained.
RES001-K4 after CHECKPOINT_COMMITTED, retries reuse the same effect identity and never create a new checkpoint.
RES001-K5 RELEASING unresolved ⇒ no new execution/Save/Resume admitted.
### Tests
RES001-P1 first Release with no manual Save -> C1 then RELEASED; RES001-P2 C1 (manual) -> work B -> Release -> C2 current, compute released; RES001-N1 Release during execution/Save/Resume/another Release rejected; RES001-N2 concurrent public Save during release Save phase rejected; RES001-F1 Save phase failure -> release-call count 0, READY retained; RES001-F2 C2 committed + provider release timeout -> RELEASING with C2, no execute admitted; RES001-F3 retry after F2 uses same effect identity, no new capture; RES001-F4 CP restart in each phase converges without double release or recapture; RES001-F5 runtime loss is not RELEASED.
Real provider/fixed-pool ownership outcome only where claimed; otherwise fakes with explicit non-claim (VAL001 owns real effects).
### Failure handling
Common routing. Needing to reimplement Save codec, lease transport or provider calls -> boundary violation, stop.
### Implementation boundary
CP release orchestration module, its release handler registration (S2), tests. No Save codec, restore, allocator internals, API/UI, Store schema beyond ENV002 op-phase helpers.
### Acceptance evidence
L3 phase/effect journal; exact-SHA integrated release tests with effect counters; real ownership outcome record if claimed; non-claims.
### Allowed write set
CP release orchestration module(s), handler registration in S2 slot, tests, focused RES001 L3, verify/v0.4-res001/.
### Forbidden scope
Common forbidden scope; destructive Release-without-Save; autosave; separate public Save inside Release; recapture-as-retry; false RELEASED.
### JIT Execution Pack inputs
ENV003@, CHK002@, RT003@ merge SHAs (+ transitive ENV002@, ALLOC001@); S2 slot holder; material domains: control-plane environment domain, Save service, allocation seam, gateway registry.

## RES002 — Resume Orchestration

RISK=high; REVIEW=required; L3=YES (restore-before-READY/currentness); FREEDOM=F1; EXECUTOR=Strong-capable recommended; real Linux replacement tuple; Strong-capable independent review. Branch slug `resume-orchestration`.

### Context
CP Resume service: from RELEASED with a valid current checkpoint, allocate fresh compute under a new owner generation, materialize the exact revision, restore the pinned current checkpoint (CHK003) and verify ownership/enforcer/currentness before READY. Cleanup only the new partial owner on failure.
### Frozen PRD reference
§§4.2, 4.6 Resume rules (NO_VALID_CHECKPOINT; invalid vs absent), 5 (replacement/restore C2/continue), 6 (journeys 12, 13, 14).
### Frozen L2 reference
§8 transition model row Resume, Resume protocol, failure rows "Restore partially extracted" and "Old owner/token completion arrives".
### Frozen DAG reference
Wave 2 RES002 row; RES001 + ENV003 + CHK003 + RT003 -> RES002; RES002 -> API002, WIR001, UX001; S2 slot (resume handler).
### Dependencies
RES001, ENV003, CHK003, RT003 completion identities.
### Contract
claim RESUME (ENV002) from RELEASED: if no current checkpoint reference -> NO_VALID_CHECKPOINT (terminal failure, not READY; the Environment is reported invalid/corrupt-state per PRD §4.6); pin current descriptor and op token; create fresh owner generation -> ALLOC001 acquire (via ENV002 create-owner helper) -> ENV003 materialize exact revision digest and fresh empty root -> CHK003 restore pinned descriptor into the new root (typed CHK003 outcomes surface as distinct errors) -> ENV003 enforcer/owner verification -> one transaction: CAS pinned checkpoint still current ∧ op token ∧ generation -> READY with new owner.
Failure at any step: Environment remains non-READY (RELEASED with recorded failure, or RESUMING-failed state per ENV001 matrix); release only the newly owned partial allocation through its recorded lease/owner; never delete/modify the current checkpoint; old generations stay fenced.
Superseded descriptor/token at completion -> rejected; stale prior owner results rejected (ENV003-K1).
### Semantic kernel
RES002-K1 READY after Resume ⇒ restored tree verified ≡ pinned current manifest ∧ actual digest = revision digest ∧ enforcer ready ∧ pinned still current.
RES002-K2 absent reference (NO_VALID_CHECKPOINT) ≠ referenced-but-invalid (CHK003 typed failure); both non-READY.
RES002-K3 failure ⇒ only new-generation resources released; current checkpoint unchanged.
RES002-K4 new generation > every previous generation; previous owners cannot mutate.
### Tests
RES002-P1 RELEASED with C2 -> replacement owner -> C2 restored -> READY -> continue execution sees A+B; RES002-N1 no current reference -> NO_VALID_CHECKPOINT, not READY; RES002-N2 missing/corrupt/wrong-Environment checkpoint -> distinct invalid-checkpoint failure, not READY; RES002-N3 capability-mismatched agent rejected; RES002-N4 stale owner/restore token completion rejected; RES002-N5 Resume while not RELEASED rejected; RES002-F1 restore failure -> non-READY, new allocation released, current checkpoint intact; RES002-F2 CP restart mid-Resume converges without READY claim; RES002-F3 old R1 late result after R2 READY rejected.
Real tuple: RES002-P2 replacement on different compute from the one that saved (Linux worker tuple).
### Failure handling
Common routing. Process/memory state is never restored; any request to do so is out of scope.
### Implementation boundary
CP resume orchestration module, resume handler registration (S2), tests. No restore validator reimplementation, allocator internals, API/UI, historical restore selection.
### Acceptance evidence
L3; exact-SHA integrated replacement/restore/continue tests; ownership/digest/membership assertions; cleanup evidence; real replacement tuple record; non-claims (no lossless crash recovery).
### Allowed write set
CP resume orchestration module(s), handler registration in S2 slot, tests, focused RES002 L3, verify/v0.4-res002/.
### Forbidden scope
Common forbidden scope; historical/rollback restore; fork; process reattachment; deleting current checkpoint on failure.
### JIT Execution Pack inputs
RES001@, ENV003@, CHK003@, RT003@ merge SHAs; S2 slot holder; Linux replacement tuple; material domains: environment domain, restore modules, allocation seam, gateway registry.

## API002 — Authenticated Application API Adapter

RISK=high; REVIEW=required + mandatory security review; L3=YES (auth); FREEDOM=F1; EXECUTOR=Strong-capable required for L3/principal propagation; lower-cost may implement route mechanics against the bound pack; Strong-capable independent security review. Branch slug `application-api-adapter`.

### Context
Implement API001 application routes in the existing admin service over the same CP domain services (RT003, ENV002/ENV003 execution, CHK002 Save, RES001 Release, RES002 Resume, Delete, operation polling, checkpoint summary), using existing sessions+CSRF (forms) and Bearer (machines), and an authenticated request-bound principal propagation from admin to CP verified before domain entry.
### Frozen PRD reference
P5, §§3.2, 3.3, 4.7 (actions), 4.8, 6 (journeys 15–17, 19).
### Frozen L2 reference
§2 admin server/users row, §9 in full, §3 admin/control-plane responsibilities, §10 U8.
### Frozen DAG reference
Wave 2 API002 row; API001 + RT003 + ENV003 + CHK002 + CHK003 + RES001 + RES002 -> API002; API002 -> WIR001, UX001, UX002; S4 slot holder first.
### Dependencies
API001, RT003, ENV003, CHK002, CHK003, RES001, RES002 completion identities. Endpoint/test preparation on API001 may start earlier (DAG Orchestration lane) but completion/dispatch waits for all.
### Contract
Routes for the API001 families (builds/context upload, runtime-revisions, environments list/detail/create, executions/history/logs, Save, Release, Resume, Delete, operation polling, checkpoint summary) returning API001 DTOs and durable operation identity/phase/terminal outcome; mutations are asynchronous with truthful polling.
Principal: resolved by existing admin identity machinery (session or Bearer token -> user/token identity, role, tenant). Non-admin tenant derives only from the verified principal; body/query/header cannot widen it. Viewer never mutates; operator mutates within tenant; admin cross-tenant targeting is deliberate and audited; machine credentials inherit role+tenant.
Admin -> CP: authenticated internal channel or signed request-bound assertion binding method, path, body hash, tenant, role, issuance/expiry, nonce/op key; CP verifies before domain entry; replayed nonce, expired, mismatched method/path/body or missing verifier -> reject. Arbitrary X-Tenant/X-Role headers or the bare CP service token are not principal proof. New routes fail closed if the verifier/identity channel is unconfigured. Agent result endpoints keep separate agent authentication + ENV003 fencing.
Per-object authorization on every read and mutation, including guessed IDs, logs/history, build evidence, private revision, checkpoint summary and signed artifact access; signed URLs are issued only after the same check, short-lived and never persisted in logs/provenance. Not-visible is indistinguishable from absent for non-admin.
Safe errors per API001 outcome matrix; no credentials/signed URLs/foreign-object existence in errors. Idempotency keys map to domain operations (same key+input -> same op). Legacy API routes unchanged; new capability is not exposed through unauthenticated legacy routes. CSRF required for session-authenticated mutations.
### Semantic kernel
API002-K1 domain entry ⇒ CP-verified principal assertion bound to (method, path, body hash, nonce, expiry).
API002-K2 tenant(effective) = tenant(principal) for non-admin, independent of request fields.
API002-K3 mutate ⇒ role ∈ {operator, admin} ∧ object visible ∧ (session ⇒ CSRF valid).
API002-K4 read(object) ⇒ visible(principal, object) for every object kind including logs/evidence/signed artifact.
API002-K5 response(mutation) reports durable op state, never optimistic success.
### Tests
API002-P1 operator full lifecycle via API with polling; API002-P2 machine Bearer equivalent outcomes; API002-P3 admin audited cross-tenant read; API002-N1 viewer create/build/execute/save/release/resume/delete all denied; API002-N2 guessed foreign IDs for environment/execution logs/checkpoint/revision/build evidence -> not-visible; API002-N3 machine token beyond role/tenant denied; API002-N4 forged X-Tenant/X-Role/body tenant ignored or rejected; API002-N5 assertion tampered method/path/body/expired/replayed nonce rejected at CP; API002-N6 verifier unconfigured -> new routes fail closed; API002-N7 session mutation without CSRF rejected; API002-N8 errors leak no credentials/signed URLs/foreign existence; API002-F1 POST then op failure surfaces truthful terminal; API002-F2 same idempotency key retried returns same op; API002-F3 legacy route regression unchanged.
Real integration: API002-P4 admin service ↔ CP service with real authenticated channel (local multi-process acceptable; record topology).
### Failure handling
Common routing. Any need for a new IAM store, role or token type -> ARCHITECTURE_CONTRADICTION.
### Implementation boundary
Admin application route modules, principal propagation/assertion signing (admin) and verification (CP boundary), authorization checks, tests. Domain logic stays with core owners. No UI pages, no new Environment DB/IAM, no CLI composition.
### Acceptance evidence
L3 role/action/object matrix mapped to routes; exact-SHA DTO/route/auth tests; real admin↔CP integration record; mandatory security review record.
### Allowed write set
Admin application route/auth modules, CP principal-verification boundary module, route registration in S4 slot (first holder), tests, focused API002 L3, verify/v0.4-api002/.
### Forbidden scope
Common forbidden scope; new IAM; UI authorization-only enforcement; persisted signed URLs; trusting caller tenant/role; public CLI parity; historical restore endpoints.
### JIT Execution Pack inputs
API001@, RT003@, ENV003@, CHK002@, CHK003@, RES001@, RES002@ merge SHAs; S4 slot; material domains: admin server/users/auth, control-plane server boundary, contracts application API module.

## WIR001 — Production Composition Convergence

RISK=high; REVIEW=required; L3=YES (capability/config fail-closed inventory); FREEDOM=F1; EXECUTOR=lower-cost LOCAL_BUILDER eligible after JIT pack (repository wiring per MODEL_USAGE_POLICY §3) with Strong-capable independent review. Branch slug `composition-convergence`.

### Context
Register owner-supplied adapters, domain services, typed handlers, routes and migrations in the existing composition roots (CLI composition root, CP server/gateway, node-agent entry), configuration and capability negotiation, serialized migration registry, and pnpm workspace/dependency wiring. Implementation convergence only; business semantics stay with owner modules.
### Frozen PRD reference
§§11 (v0.3 compatibility), 12 (exact-candidate assembly), P5 (CLI behavior compatible; no new management CLI).
### Frozen L2 reference
§3 (cli composition root), §11 migration/rollback and capability negotiation, §12 serial convergence of scheduler/gateway/CLI wiring.
### Frozen DAG reference
Wave 2 WIR001 row; RT003 + ALLOC001 + NET001 + ENV003 + CHK002 + CHK003 + RES001 + RES002 + API002 -> WIR001; WIR001 -> UX001, UX002, INT001; sole S5 owner.
### Dependencies
RT003, ALLOC001, NET001, ENV003, CHK002, CHK003, RES001, RES002, API002 completion identities (all nine).
### Contract
Composition: CP builds RT003 revision service (replacing the injected-lookup-only registry while preserving legacy lookup semantics), ENV002 domain, ALLOC001 allocation entry, CHK002/RES001/RES002 services, ENV003 handler registry, API002 principal verifier; node-agent registers NET001 adapter, ENV003 runner, CHK002 capture, CHK003 restore; admin registers API002 routes (UX routes are UX-owned).
Configuration: builder/registry, storage backing, network gate tuple, principal channel and Environment capability flags are explicit config. Missing/invalid required capability -> new Environment/build admission disabled with explicit reason (fail closed) while legacy Job paths keep working.
Migrations: one ordered registry of owner-supplied migrations; startup migration on a v0.3 DB; old binary refuses newer schema; no destructive down-migration.
Capability negotiation: CP advertises/accepts agent capabilities; never sends Environment commands to legacy agents.
Workspace wiring: root manifests/lockfile/tsconfig/vitest project registration for any package introduced earlier; no new external dependency without a recorded need from an owner pack.
No feature module imports an unrelated implementation package to bypass ports.
### Semantic kernel
WIR001-K1 required capability missing ⇒ new feature admission disabled ∧ legacy Job path operational.
WIR001-K2 every owner-supplied migration registered exactly once in owner order; startup on v0.3 DB succeeds; older binary refuses.
WIR001-K3 composition graph uses only owner ports (no cross-implementation imports).
WIR001-K4 no Environment command reaches an agent lacking capability.
### Tests
WIR001-P1 clean `pnpm install --frozen-lockfile`, typecheck, build/basic smoke; WIR001-P2 assembled CP+agent+admin start and one smoke create/execute via API on a local tuple; WIR001-N1 each missing capability (build, registry, storage, network gate, principal channel) fails closed with reason; WIR001-N2 legacy agent receives only Job work; WIR001-F1 migration startup on a copied v0.3 DB; WIR001-F2 older binary refuses migrated DB; WIR001-F3 legacy Generic Job end-to-end regression on the assembled build.
### Failure handling
Common routing. A semantic defect discovered in an owner module is routed to that owner (new authorized Builder work), never fixed silently in wiring.
### Implementation boundary
Composition roots, config schema/loader, migration registry, capability negotiation wiring, root manifests/lockfile, tests/smoke. No business semantics, no UI pages.
### Acceptance evidence
L3 wiring/config/capability inventory; one exact assembled baseline SHA with clean install/typecheck/test/smoke; fail-closed matrix results; migration/rollback-refusal evidence. INT001 owns journey evidence.
### Allowed write set
CLI composition root, CP server/gateway/agent registration entry points, node-agent entry, config, root package.json/pnpm-workspace.yaml/pnpm-lock.yaml/tsconfig/vitest root config (S5), migration registry, tests, focused WIR001 L3, verify/v0.4-wir001/.
### Forbidden scope
Common forbidden scope; owner business logic edits; new public CLI commands; UI.
### JIT Execution Pack inputs
Nine merge SHAs; S1–S5 slot history; material domains: packages/cli, control-plane server/gateway/config, node-agent entry, admin server, root manifests.

## UX001 — Environment Management UI

RISK=medium; REVIEW=recommended; L3=optional (UI state-mapping note required in evidence); FREEDOM=F2 presentation (semantics F1-fixed); EXECUTOR=lower-cost LOCAL_BUILDER eligible after JIT pack (local UI per MODEL_USAGE_POLICY §3). Branch slug `environment-management-ui`.

### Context
Human Web UI for Environment management in the existing admin UI: list, create (authorized context upload, Dockerfile path, build progress/failure), detail (Environment and RuntimeRevision state, Workspace Root disclosure, Save, Save-then-Release, Resume, Delete), eligibility and truthful failed/ambiguous/purge status. Owns the shared UI router/menu registration.
### Frozen PRD reference
P5, §§3.1, 4.7 (List, Create, Detail), 4.4 last paragraph (Workspace Root disclosure), 4.9, 6 (journey 19).
### Frozen L2 reference
§9 (UI polls authoritative operation records; same domain services), §3 admin responsibilities.
### Frozen DAG reference
Wave 2 UX001 row; API002 + WIR001 + RES001 + RES002 -> UX001; UX001 -> INT001; S4 second holder (owns router/menu).
### Dependencies
API002, WIR001, RES001, RES002 completion identities.
### Contract
Pages/components consume only API002 routes. List: tenant-visible Environments, human-readable state, compute allocated yes/no, current checkpoint summary, authorized Open/Resume/Delete. Create: context upload/select, Dockerfile path, build/resource/network inputs required by the P0 journey; shows build op progress and actionable sanitized failure. Detail: Environment/revision/digest state, explicit Workspace Root path and "outside this root is not preserved; special files rejected" disclosure, Save, Release (labelled Save-then-Release), Resume (current checkpoint), Delete with logical-delete/purge-pending truth.
Controls reflect role (viewer sees no mutation controls) and lifecycle eligibility from API state; disabled controls are presentation only — server authority still decides. After a mutation the UI polls the operation until terminal and renders failed/ambiguous/RELEASING outcomes truthfully; it never shows optimistic success. Product vocabulary over Lease/provider internals.
### Semantic kernel
UX001-K1 rendered lifecycle state = last polled authoritative state; no client-side success inference.
UX001-K2 mutation controls absent for viewer; eligibility derived from API state.
UX001-K3 Workspace Root and exclusions are always disclosed on Detail and Create.
### Tests
Browser (headless acceptable, record toolchain): UX001-P1 create -> build progress -> READY; UX001-P2 Save, Release, Resume, Delete flows with polling to terminal; UX001-N1 viewer sees no mutation controls and direct mutation attempts surface server denial; UX001-N2 invalid upload/Dockerfile path shows actionable error; UX001-N3 Save conflict rendered; UX001-F1 Release Save-failure rendered as failure with READY retained; UX001-F2 RELEASING/uncertain rendered as in-progress, not RELEASED; UX001-F3 Resume restore failure rendered non-READY; UX001-F4 purge pending shown after Delete.
### Failure handling
Common routing. Missing API data for a required display is routed to API002/API001 owner, not faked client-side.
### Implementation boundary
Admin UI pages/components/router/menu registration and UI tests. No API/domain changes, no IDE/terminal platform.
### Acceptance evidence
UI state-mapping note; exact browser/route evidence with screenshots or DOM assertions for each oracle; toolchain identity.
### Allowed write set
Admin UI Environment management components/pages, shared router/menu registration (S4), UI tests, verify/v0.4-ux001/.
### Forbidden scope
Common forbidden scope; Web IDE/editor/terminal platform; public CLI; UI-only authorization; historical checkpoint browsing.
### JIT Execution Pack inputs
API002@, WIR001@, RES001@, RES002@ merge SHAs; S4 slot; UI toolchain; material domains: admin UI/router.

## UX002 — Execution / History UI

RISK=medium; REVIEW=recommended; L3=optional (state-mapping note required); FREEDOM=F2 presentation (semantics F1-fixed); EXECUTOR=lower-cost LOCAL_BUILDER eligible after JIT pack. Branch slug `execution-history-ui`.

### Context
Explicit command/workdir execution surface, stdout/stderr/result display, execution history and owner/runtime/revision diagnostics with private evidence access, as components separate from UX001.
### Frozen PRD reference
§§4.3, 4.7 Environment Detail (basic command surface, execution history), 6 (journeys 15, 16, 19).
### Frozen L2 reference
§9; §4 Execution record fields.
### Frozen DAG reference
Wave 2 UX002 row; API002 + WIR001 + ENV003 -> UX002; UX002 -> INT001; S4 third holder (router registration after UX001).
### Dependencies
API002, WIR001, ENV003 completion identities; router registration rebases after UX001 merge.
### Contract
Execution form: explicit argv (or a clearly displayed argv split), env entries, workdir defaulting to the Workspace Root; submit returns an execution/op id; UI polls until terminal. Shows one running execution, running vs idle vs ambiguous truth, stdout/stderr (sanitized, escaped, bounded with truncation marker), exit/result, execution history with owner/generation/revision digest diagnostics; a stale/rejected result is shown as rejected, never as current output. Viewer read-only history within own tenant; private evidence through API002-authorized access only.
### Semantic kernel
UX002-K1 displayed execution status = authoritative status; ambiguous shown as ambiguous.
UX002-K2 output rendering is escaped (no HTML/script injection) and bounded.
UX002-K3 viewer: no execute control; history tenant-scoped.
### Tests
UX002-P1 execute command and view output/history; UX002-N1 second execution while running shows rejection; UX002-N2 viewer read-only; UX002-N3 foreign-tenant history not visible; UX002-N4 output with HTML/ANSI/control characters rendered inert; UX002-F1 ambiguous/interrupted execution rendered truthfully.
### Failure handling
Common routing.
### Implementation boundary
Admin UI execution/history components and their router entries, UI tests. No editor/LSP/debugger/interactive terminal platform, no API changes.
### Acceptance evidence
UI state-mapping note; exact browser/API evidence per oracle; toolchain identity.
### Allowed write set
Admin UI execution/history components, router entries in S4 after UX001, UI tests, verify/v0.4-ux002/.
### Forbidden scope
Common forbidden scope; Web IDE/editor/LSP/debugger; interactive PTY terminal platform; shared UX001 component edits without a recorded routing agreement.
### JIT Execution Pack inputs
API002@, WIR001@, ENV003@ (+ UX001@ for router rebase) merge SHAs; S4 slot; material domains: admin UI/router.

TASK_PACK_REVISION=W2-R1
READINESS=REVIEW_CHECKPOINT_PENDING
IMPLEMENTATION_AUTHORIZATION=NO
