# v0.4 Wave 0 Task Packs — W0-R1

Controller/operator: codex:runx-v04-task-pack-controller; session: runx-v04-task-pack-20261002; transport: github:kaicreator-mm.
Planning authority only. Four contract concerns, four future PRs. No Builder execution, code PR, merge, cloud effect, Candidate Freeze or Validation execution is authorized by this artifact.

## Exact shared frozen inputs (normative in every pack)

- Frozen PRD: docs/PRD-v0.4-DRAFT.md at commit 935a57334ec3781323537b7ad16432fb50d64a5a, tree 580bfb9d587d9889848fbf3c7067648875a91043, blob 9daa112560c7d93c8c8610a3823ce3bfa001c92c.
- Product Freeze: docs/implementation/v0.4/PRODUCT-FREEZE-v0.4.md at dcfc61b41d4c36f98926cf589b6fa0e47d9ad127, blob cb475f978110a0229879e13457d03face89a84d8.
- Frozen L2: docs/L2-ARCHITECTURE-EVIDENCE-v0.4.md at b099c8515af0b41c0dd4efc9d0efdf487865a017, blob d1d55d5aa5b06a1ff6226fa962ceab182af5d0b2; adoption #106 comment 5939950570.
- Frozen DAG: #108, DAG-v0.4-R1, Issue ID 5668768106, exact body UTF-8 SHA256 2b973c116a3fad674b8738ad64cccaeaf2377898054c7642177a832826ed2a3e; freeze #108 comment 5940698815. Review #109 comment 5940168987 PASS_FOR_TASK_DAG_FREEZE.
- ADS v4.0.0: kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5; runx PROJECT_OVERRIDES apply within frozen authority.
- Integration/merge target: version/v0.4.0. v0.3 baseline 52428a2fdfac78abd11ed4f70525b49b9f71a49e.
- Historical draft/adoption-pending headers remain unchanged; exact freeze terminals govern stage status. #108 repository planning checkpoint is still pending as declared by its body; must be resolved before any downstream execution, without modifying its frozen decomposition.

## Common execution and acceptance rules

These are durable Task Packs, not exact-base Execution Packs. Allowed write sets below are concern ownership domains; validate actual file maps on the JIT base. No base-relative patch, line map, task branch or Execution Pack is produced now.
Each task: RISK=high; REVIEW_POLICY=required for the future implementation PR, fresh independent concern review on current exact candidate SHA. L3_REQUIRED=YES: versioned interface, semantic predicates, positive/negative/failure oracles, owner attribution; no production implementation seed. AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION: implement fixed frozen semantics; syntax/module layout may vary, public semantics/security/currentness cannot. Unknown semantic choices route to Controller rather than Builder invention.
Completion requires one concern PR to version/v0.4.0, contracts and focused positive/negative tests, clean typecheck and affected regression, independent exact-SHA review PASS, task acceptance/evidence audit and separately authorized integration. Record head/tested SHA, target/base, commands/exits, real host/toolchain/profile, tests/fixture identities, sanitised results and limits. No task is complete merely because this pack exists.
Concern Builder supplies test evidence; independent Reviewer owns required concern review; Controller accepts concern completion. INT001 owns assembled CJ/reuse; VAL001 independent version Validation; C001 Release Qualification. Pure contract tests prove schemas/predicates only, not actual storage/provider/network/build/restore/cloud/UI behavior. All code/test/review/Validation gates currently NOT_RUN.
Shared contracts exports/version registry are serialized: RT001 first, ENV001 next, then CHK001, API001 for shared-file integration. Disjoint drafts may overlap; no concurrent edits to shared exports. Do not change package manifests/lockfile, CLI composition, CP Store/gateway/server or admin router here; WIR001 owns central wiring. If JIT mapping needs a shared edit, record its one owner and serialization; a wider write set needs explicit pack revision.
Failures: invalid input -> typed safe rejection; implementation defect -> FAIL; required environment unavailable -> BLOCKED with command/exit/log if started; missing dependency -> WAITING_DEPENDENCY and no dispatch. TASK_PACK_DEFECT / ARCHITECTURE_CONTRADICTION / EXECUTION_PACK_INVALID route to owning Controller; no silent redesign, weaker oracle or self-promotion. Preserve all frozen inputs and original evidence.
Global forbidden scope: Product/L2/DAG edits; backend/Store/route/UI/provider implementations; new scheduler/IAM; Docker parser/build engine/DSL; Service/PaaS/Compose/ingress; microVM/hostile sandbox; generic PV/distributed FS/rootfs/memory snapshot/fork; HA/exactly-once; public management CLI parity; P1 promotion; credentials/signed URLs/private Hidden data in GitHub. No merge or Validation-stage entry in this generation phase.
Frozen pack changes require a new explicit revision and affected readiness decision. Task Issues reference exact pack identity and contain routing/current metadata; they must not duplicate these packs.

## RT001 — RuntimeRevision Contract

### Context
Define the single reusable immutable runtime identity for Generic Job and Environment. The existing runtime projection is a compatibility boundary, not a durable tenant build registry. RT002 owns backend invocation; RT003 owns persistence/publication implementation.
### Frozen PRD reference
Shared exact PRD above, P1/P2/P6, §§3.3/4.1/7/10/11. Complete immutable manifest publication is required before READY; prebuilt Job remains valid.
### Frozen L2 reference
Shared exact L2 above, §§3–5/11: BuildSource, BuildOperation, RuntimeRevisionRecord, ConsumerReference, configured BuildBackend and legacy projection.
### Frozen DAG reference
Shared exact DAG above, Wave 0 RT001 row; RT001 -> RT002 -> RT003; downstream CHK001/ALLOC001/NET001/API001 consume RT001.
### Dependencies
None. ENV001 independent drafting; shared exports integrate in common order. Completion identities are bound later by JIT packs, never guessed from current planning SHA.
### Contract
Versioned pure BuildSource/BuildRequest/BuildBackend result ports: tenant-authorized immutable context object/hash, safe relative Dockerfile path, source/build identity, public target/args/platform and backend/frontend/provenance references. Conservative full-context fingerprint distinguishes material inputs without parsing Dockerignore. Secret inputs are references to configured capability, never secret values.
RuntimeRevisionRecord binds server revision ID, tenant/visibility, dockerfile-or-prebuilt source kind, source/build identity, platform, immutable repository+manifest digest, created time, private evidence and compatible legacy projection. READY implies successful build, complete retrievable publication/selected platform verification and current build token/input/tenant; ambiguous publication is non-READY. READY digest cannot mutate.
Manifest digest differs from config image ID and mutable tag; prebuilt index/platform resolution is explicit. Kernel/libc requirements cannot be inferred from a hash. A Job and an Environment consume the same authorized revision projection, with no Environment-private type or mandatory revision ID for old prebuilt callers.
Retained consumer reference is tenant/revision/consumer kind+ID; uncertainty means retain, no destructive GC. Backend owns Dockerfile/target/ARG/ignore execution and cache mechanics; contract owns identity/provenance/currentness.
### Tests
Positive: dockerfile/prebuilt shapes, stable normalized same-input identity, legacy prebuilt Job projection and same revision signatures for Job+Environment.
Negative: materially changed context/ignore/target/arg/platform distinguish inputs; mutable tag-only/config-ID/incomplete digest/unsupported platform rejected; wrong tenant/private evidence rejected; unsupported secret capability fails closed.
Failure oracle: build success plus push timeout cannot construct READY; stale token/wrong immutable input cannot publish; retained reference forbids purge. Test pure fixtures/predicates only.
### Failure handling
Apply common failure routing. Preserve failed/ambiguous build facts and safe errors; no fabricated digest, READY or provenance. No real build retry/push/GC code here.
### Implementation boundary
Pure versioned declarations, validators/projections and contract tests only. No buildx subprocess, registry client, storage/service migration, source transport, allocator or Job/Environment execution changes.
### Acceptance evidence
Exact contract/L3 checkpoint, field/invariant matrix, schema and negative fixtures, compatible Job+Environment consumer signatures, immutable READY/non-READY predicates, no Environment-private runtime. Common exact-SHA tests and independent review evidence required for later task completion; real reuse/build claims deferred to owners.
### Allowed write set
RT001-owned versioned modules, pure compatibility projection/validators and tests under packages/contracts; focused RT001 L3/docs/evidence. Shared exports/version registry only during RT001 serialized slot, additive compatibility only.
### Forbidden scope
Common forbidden scope; RT002/RT003 implementation, ENV/CHK/API public contracts, NodeImage redefinition, existing Job wire breaking change, dynamic builder scheduling, registry deletion or secret value transport.

## ENV001 — Environment Contract

### Context
Define durable Environment authority independent of transient compute and bounded command lifetime. Preserve existing Scheduler/Lease/Pool/provider and side-effect/no-replay authority.
### Frozen PRD reference
Shared exact PRD above, P3/P7, §§3.3/4.2/4.3/4.5/4.6/4.9/11.
### Frozen L2 reference
Shared exact L2 above, §§4/6/8/11: Environment/Owner/Operation/Execution records, typed allocation consumer and outbound agent envelopes.
### Frozen DAG reference
Shared exact DAG above, Wave 0 ENV001 row. ENV001 and RT001 -> CHK001; ENV001 feeds ALLOC001/NET001/ENV002/API001.
### Dependencies
None. revision_id stays opaque until RT001 projection is checkpointed; no drafting dependency is added. Shared registry/export integration follows RT001 serially.
### Contract
Environment carries tenant, revision ID, workspace contract/root, compute/network defaults, state, generation/state_version, current owner/checkpoint, next checkpoint revision, active op, tombstone. Environment identity survives release/replacement; P0 at most one live owner/active operation and one command at a time.
Owner includes allocation/fixed reservation or lease+epoch, node, agent incarnation, materialization, actual digest, workspace instance and enforcer/capability identities. Typed Job-or-Environment allocation consumer port delegates existing scheduler authority, never fake forever-Job rows.
Operation binds immutable input hash/idempotency key, expected generation/state_version, kind/phase, pinned owner/checkpoint/effect identity and terminal result/error. Same key+same input observes same op; same key+different input conflicts. No automatic replay of an ambiguous side-effect command.
Command/result envelopes bind env/generation/owner/incarnation/op/execution and lease epoch as applicable; all must match current authority. Capability negotiation rejects legacy/incompatible Environment agents but preserves supported legacy Job flow.
Admission matrix: Create -> tracked preparation -> READY only after owner/image/root/enforcer verification; Execute retains Environment allocation, idle only after owned descendants/container reap and gate teardown; Save requires READY/current owner/idle and exclusion; Release owns internal Save then exact ownership release, never RELEASED before valid checkpoint and closure; Resume starts RELEASED with pinned valid current checkpoint, fresh generation and no READY before restore verification; Delete excludes conflicting ops, closes exact ownership then tombstones. Loss/interruption is truthful unavailable/ambiguous, not normal RELEASED; tombstones deny all later use/callbacks. Save/current artifact details belong CHK001.
### Tests
Positive: durable ID survives owner replacement; lifecycle admission, opaque revision reference, current envelope/capability shapes, same-key same-input result.
Negative: two owners/ops/commands, execute while transition, Save while running, duplicate-key changed input, wrong generation/owner/incarnation/epoch/op, callback after Delete, unsupported Environment capability.
Failure oracle: command terminal does not free Environment reservation; shell-parent exit alone not quiescence; stale replacement result cannot mutate; loss cannot imply RELEASED/transparent replay; failed Save implies release-effect count zero in pure orchestration predicates.
### Failure handling
Common routing; distinguish denied/conflict/unsupported, unavailable/ambiguous and terminal error. Timeout never authorizes new concurrent writer or implicit user-command replay. No provider effects here.
### Implementation boundary
Pure records/state/admission/fencing predicates and service/allocation/wire ports plus tests. No CP lifecycle Store/migration, gateway/runner, provider/lease implementation, network gate or release/resume orchestration.
### Acceptance evidence
Complete origin/action/precondition/success/failure matrix; ownership and operation key matrix; typed allocation and capability signatures; execution-terminal-vs-allocation-terminal distinction; exact schemas/negative tests and common later required review/checkpoint evidence.
### Allowed write set
ENV001-owned versioned modules/pure validators/semantic predicates/tests under packages/contracts; focused ENV001 L3/docs/evidence. Additive shared export/registry integration only in ENV001 slot after RT001.
### Forbidden scope
Common forbidden scope; second scheduler/lease authority, fake Job lifecycle, ProcessRuntime/ungated fallback, backend/runtime runner implementation, CHK publication schema duplication, transparent recovery/process reattachment, automatic side-effect replay, multi-active owner.

## CHK001 — Checkpoint Contract

### Context
Define bounded workspace fidelity, immutable descriptor and publication/restore ports. A checkpoint is not a generic byte-upload or full-runtime snapshot. Capture/Save belongs CHK002; restore belongs CHK003.
### Frozen PRD reference
Shared exact PRD above, P4/P7, §§3.3/4.4–4.6/4.9.
### Frozen L2 reference
Shared exact L2 above, §§4/7/8/11: one POSIX /workspace, bounded PAX+canonical manifest, immutable object backing, transactional pointer and private staged replacement.
### Frozen DAG reference
Shared exact DAG above, Wave 0 CHK001 row; RT001 + ENV001 -> CHK001; CHK001 feeds ENV002/CHK002/CHK003/API001.
### Dependencies
RT001 and ENV001 accepted, checkpointed and integrated contracts. Drafting may prepare fixtures, but no completion/dispatch before exact completion identities. Consume their authority; do not redeclare runtime/owner schemas.
### Contract
Versioned Workspace contract records root=/workspace and bounded canonical manifest entries: safe relative path, directory/regular file/symlink type, ordinary POSIX mode, file size/hash or opaque link target. Preserve regular/binary bytes, tree and executable bits; link targets represented without following outside bytes. Explicit excluded metadata: UID/GID, ACL/xattr/timestamps/hard-link identity; outside-root/rootfs/memory/process/foreign mounts excluded. Unsupported socket/device/FIFO/special entries reject entire Save, never silent incomplete success.
Reject absolute/parent traversal, duplicate paths, link-ancestor writes, unsupported version, size/quota overflow and forbidden types. Source seeding shares safe layout rules without hooks/ENTRYPOINT execution; no ingestion implementation here.
Immutable Checkpoint descriptor: ID, tenant, Environment membership, monotonic revision (gaps permitted), workspace version, pinned RuntimeRevision/platform compatibility, archive+manifest hashes/size, immutable object refs, producing op/owner/generation and commit time. Signed URLs are transient authorized transport, not persisted identity.
Save port/predicates: current READY/idle owner and unique op reservation -> monotonic revision/token -> true-quiescent capture -> completed durable put/bytes-size-hash verification -> one short fenced transaction inserts checkpoint and advances current pointer together. All I/O outside metadata transaction. Check env/tenant/generation/owner/op/state_version; stale CAS cannot publish. Failed/partial upload, stale completion or crash-before-pointer keeps prior current and allocation; object presence alone is not currentness. Same request retry observes durable op, no implicit recapture.
Restore port: pin current descriptor, verify membership/version/revision/platform/hash before extraction; fresh private staging, validate entries, files/directories then links, apply modes and recheck manifest; same-filesystem staged install only after success. Restore never owns lifecycle READY; caller completes owner/enforcer/currentness checks. Absent current reference and missing/corrupt/wrong descriptor are distinct failures.
### Tests
Positive schema/manifest fixtures: nested directories, text/binary files, executable modes and symlink targets; compatible current descriptor and commit predicate.
Negative: special entries, absolute/traversal/duplicate/link-ancestor, wrong tenant/env/revision/platform/version, corrupt archive/manifest/size, quotas; prove rejected descriptor cannot yield install/current success.
Failure oracle: C1 stays current on failed upload/crash-before-pointer/stale CAS; response-loss same-key returns same op; revision never regresses; no current pointer before durable complete backing; partial restore cannot install/READY. Test outside-root sentinel in bounded oracle fixture specifications; actual real codec/OS/storage proof belongs CHK002/CHK003.
### Failure handling
Common routing. Unsupported entry/limit is actionable complete-operation failure; artifact orphan remains non-authoritative. Preserve prior current; do not release compute or delete current checkpoint on restore failure. Backing availability BLOCKED is never a durability PASS.
### Implementation boundary
Pure descriptor/manifest schemas, canonical identity rules, publication CAS predicates and capture/storage/staged-restore interfaces plus contract fixtures/tests. No tar codec, object adapter/upload, SQLite transaction/migration, filesystem extraction/install, Save service or runtime effects.
### Acceptance evidence
Versioned codec/storage/publication/restore signatures, exact fidelity/exclusion table, integrity/membership/currentness oracle and positive/negative/failure fixtures; predicates consume RT001/ENV001 identities; common exact-SHA tests/checkpoint/review evidence later. No claim of real power-loss/OSS/Linux fidelity from fixtures.
### Allowed write set
CHK001-owned versioned contract modules/pure validators/predicates/tests under packages/contracts; focused CHK001 L3/docs/evidence and bounded public-safe oracle fixtures. Shared exports/version registry in CHK001 slot only after RT001/ENV001.
### Forbidden scope
Common forbidden scope; CHK002/CHK003 codec or storage implementation, foreign-mount traversal, historical restore/fork/rollback API, full rootfs/volume format, silent unsupported-entry omission, Store/provider/release effects, unscoped GC.

## API001 — Application API Contract

### Context
Define a stable shared UI/machine application surface over the same domain services and durable operation truth. API002 owns routes/auth adapter; UX001/UX002 own human presentation.
### Frozen PRD reference
Shared exact PRD above, P5, §§3.3/4.7/4.8 plus §§4.1–4.6/4.9 outcome semantics.
### Frozen L2 reference
Shared exact L2 above, §9 and §§4/8: existing admin sessions+CSRF/Bearer, authenticated request-bound admin->CP principal, every-object tenant authorization.
### Frozen DAG reference
Shared exact DAG above, Wave 0 API001 row; RT001 + ENV001 + CHK001 -> API001; API001 -> API002.
### Dependencies
RT001, ENV001 and CHK001 accepted/checkpointed/integrated contracts with exact completion identities at JIT time. No duplicated runtime/environment/checkpoint schema or implementation dependency on API002/UI.
### Contract
Versioned request/response DTOs for authorized build/context and runtime-revision selection/status/private evidence, Environment list/detail/create, bounded explicit argv/env/workdir execution and history/log/result, Save, Save-then-Release, current-checkpoint Resume, logical Delete and operation polling/checkpoint summary. Families correspond to L2 /api/v1/builds, /runtime-revisions, /environments and environment execution/operation/checkpoint summary; exact syntax is an API contract output within these frozen families, not a new capability.
Expose Workspace Root/exclusions, exact revision/runtime/owner diagnostic identity, compute allocation fact, checkpoint/currentness summary, durable op ID/phase/terminal outcome and truthful purge pending. POST acceptance never equals completed lifecycle success. Resume distinguishes absent reference from corrupt/missing/wrong checkpoint; failed Save/non-READY restore and ambiguous Release remain truthful.
Principal port uses authenticated user/token identity, role and tenant. Viewer reads only visible tenant objects and never mutates; operator mutates within tenant; admin deliberate audited cross-tenant targeting; machine credentials inherit same role+tenant. Non-admin tenant is derived from verified principal, never body/query/header. Per-object authorization covers guessed IDs, logs/history, source/build/private revision/checkpoint/evidence and signed artifact access.
Internal admin->CP assertion/channel binds method/path/body hash, tenant/role, issuance/expiry, nonce/op key; verifier is required before domain entry. Arbitrary X-Tenant/X-Role/global service token alone is insufficient. Agent authentication and exact owner/op fence are separate ports. Unconfigured verifier fails closed for new routes. Existing legacy API semantics preserved.
Represent safe invalid/unauthenticated/forbidden/not-visible/conflict/unsupported/unavailable/ambiguous/operation failure outcomes without leaking foreign-object existence, credentials or signed URLs. Idempotency is same-key+immutable input under domain authority; polling/retry cannot authorize recapture or command replay.
### Tests
Positive DTO round trips and UI/machine equivalent outcomes, allowed role/action matrix, async accepted->poll->truthful result, authorized transient evidence access.
Negative full viewer mutation matrix; operator/machine guessed-ID/cross-tenant private reads/mutations/logs/checkpoints/revisions/build evidence; forged tenant/role/method/path/body/expiry/nonce assertions; missing verifier, unsafe errors/URLs/credentials.
Failure oracle: same-key/different-input conflict, Save running/overlap rejection, Save failure no RELEASED, Release committed-checkpoint + uncertain effect remains nonterminal, absent/corrupt checkpoint Resume no READY, tombstone prevents future actions. Pure contract fixtures do not prove deployed transport/auth/CSRF.
### Failure handling
Common routing. Resolve safe error shape without optimistic success or scope widening; mismatch fails closed. Domain errors preserve authoritative op/ownership facts. No new IAM or local API state authority.
### Implementation boundary
Pure DTOs/schemas, Principal/assertion/verification ports, role/action/error/outcome matrix and request/response tests. No route registration, middleware/token signing or checking transport code, HTTP server/UI, CP service, CSRF/session/Bearer implementation.
### Acceptance evidence
API family and DTO inventory traceable to frozen P0, complete role/action+every-object matrix, async/idempotency/conflict and safe-error fixtures, trusted principal boundary signatures, exact upstream contract identities and common later checkpoint/tests/independent review. Real admin->CP/auth/UI proof belongs API002/INT001/VAL001.
### Allowed write set
API001-owned versioned application DTO/principal/assertion contract modules/pure validators/tests under packages/contracts; focused API001 L3/docs/evidence. Shared exports/version registry only API001 serialized slot after CHK001.
### Forbidden scope
Common forbidden scope; API002 routes/auth transport, new IAM/Environment database, public Management CLI, UI implementation, rollback/historical restore/fork endpoint, optimistic lifecycle truth, unauthenticated legacy-route exposure, trust in caller tenant/role or persisted signed URLs.

TASK_PACK_REVISION=W0-R1
READINESS=REVIEW_CHECKPOINT_PENDING
IMPLEMENTATION_AUTHORIZATION=NO
