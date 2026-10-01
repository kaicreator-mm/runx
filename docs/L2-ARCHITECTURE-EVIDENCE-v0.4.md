# runx v0.4 — L2 Architecture Evidence

Status: **L2 CANDIDATE / CONTROLLER ADOPTION PENDING**  
Authority work item: #106  
Integration target: `version/v0.4.0`  
Author: `codex:runx-l2-106`, session `runx-106-20261002-l2-evidence`  
Date: 2026-10-02

This is architecture evidence and a concrete proposed architecture, not production implementation, a Task DAG, an independent L2 review, or Release PASS. The Product Controller must explicitly adopt/freeze this checkpoint before Task DAG creation. The author previously reviewed the Product; it does not independently review its own architecture.

## 1. Immutable authorities and evidence

| Authority | Exact identity |
|---|---|
| Frozen Product | `docs/PRD-v0.4-DRAFT.md` at `935a57334ec3781323537b7ad16432fb50d64a5a`; tree `580bfb9d587d9889848fbf3c7067648875a91043`; blob `9daa112560c7d93c8c8610a3823ce3bfa001c92c` |
| Product Freeze | `docs/implementation/v0.4/PRODUCT-FREEZE-v0.4.md` at `dcfc61b41d4c36f98926cf589b6fa0e47d9ad127` |
| Completed baseline | annotated `v0.3.0` → `52428a2fdfac78abd11ed4f70525b49b9f71a49e`; controller verdict #46 comment 5933267447 |
| Product review history | #104 comment 5935821956 CHANGES_REQUIRED → #105 comment 5936401982 PASS_FOR_FREEZE |
| ADS | v4.0.0 `88aa35a6ac6ceec859c7c1d9114828873842c0c5` |
| Research | #107; isolated `codex/research-v04-l2-boundaries`; tested `b2ad5ea2113dc97494550f92451ae5c132462325`; report/evidence head `b237103ec8993dfb0aa41b0296cb0027c66f8dc3`; [report](https://github.com/kaicreator-mm/runx/blob/b237103ec8993dfb0aa41b0296cb0027c66f8dc3/research/v0.4/l2-boundaries/README.md) |

Read source at the Freeze baseline, not the original checkout's older CHORE53 branch. Source references below mean `dcfc61b41d4c36f98926cf589b6fa0e47d9ad127` unless a different identity is explicit. CodeGraph was consulted first in the indexed original checkout; its stale/sliced output was not substituted for the exact baseline reads.

Key authorities: baseline `README.md`, `docs/ARCHITECTURE.md`, `docs/PRD-v0.3-SCOPE-AUTHORITY.md`, `docs/implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md`, frozen N001/E001 contracts and `CONTRACT-FREEZE-2026-09-30.md`. Historical candidate headers in contract files are subordinate to their exact Freeze record. Baseline release non-claims (including production deployment, distribution and unexecuted Tencent/AC9 successor tuples) remain non-claims.

Historical research was re-evaluated against this Frozen Product, not adopted by resemblance:

| Input | Useful evidence / runx disposition |
|---|---|
| [#13](https://github.com/kaicreator-mm/runx/issues/13) Cloudflare Computer | Logical environment identity separated from runtime incarnation and interruption/replay authority; keep that semantic separation, do not import vendor runtime/storage |
| [#19](https://github.com/kaicreator-mm/runx/issues/19) Nomad | Allocation/execution identity is relevant; keep existing runx Scheduler/Lease authority rather than adding Nomad |
| [#20](https://github.com/kaicreator-mm/runx/issues/20) E2B | Runtime isolation/replacement is useful comparison; microVM/memory snapshots remain outside trusted-project Workspace-only P0 |
| [#21](https://github.com/kaicreator-mm/runx/issues/21) DSec | Distributed storage/large-scale reuse does not establish the minimal local POSIX + object checkpoint requirement; defer that machinery |
| [#22](https://github.com/kaicreator-mm/runx/issues/22) AgentENV | Environment/task/workspace vocabulary helps boundary analysis; its ecosystem does not establish runx ownership, tenancy or durability |
| [#23](https://github.com/kaicreator-mm/runx/issues/23) execution-fabric convergence | Compare convergence mechanisms, preserve runx semantic authority; no vendor feature becomes mandatory scope |
| [#24](https://github.com/kaicreator-mm/runx/issues/24) materialization model | Keep durable logical identity, local writable state and immutable durable checkpoint as separate authorities; verify the selected codec/publication with #107 |

These Issues are research inputs, not completed runx implementation or validation facts. Their outstanding questions are addressed here only within the selected P0 boundary; broader vendor adoption is deferred.

## 2. Drivers, current seams and constraints

The architecture realizes Dockerfile → immutable reusable revision → persistent Environment → bounded commands in one Workspace Root → coherent Save → Save-then-Release → current-checkpoint Resume on replacement compute. It keeps UI/API application authority, one active owner, trusted Linux capacity, single-active local SQLite and existing placement/provider/network semantics.

Source findings that constrain the design:

| Baseline seam | Actual finding | Consequence |
|---|---|---|
| `packages/contracts/src/runtime.ts` | `RuntimeRevision` already models image/digest/arch/requirements; it is not a durable tenant/build registry | Add a durable versioned record around its compatible projection; do not pretend metadata already persists |
| `packages/control-plane/src/server.ts`, `agent-gateway.ts` | Runtime registry is an injected lookup; assignments/status handlers are Job-specific | CLI composes a durable revision service; add typed Environment commands/results rather than fake Job rows |
| `packages/control-plane/src/scheduler.ts`, `leases.ts` | Fixed-pool allocation and elastic write-ahead ownership exist; placement methods are Job-coupled | Extract the shared allocation concern inside the same CP/scheduler, preserving ordering and provider tokens; no second scheduler |
| `agent-gateway.ts:handleTerminal` | Terminal Job returns pool capacity or releases its Lease | An Environment command terminal must release its execution resources/gate, not its Environment allocation |
| `packages/node-agent/src/runner.ts` | Scratch is removed in `finally`; gate-enabled execution refuses non-ProcessRuntime | Do not reuse disposable Job scratch or claim current Docker executor is already gated |
| `packages/node-agent/src/runtime.ts` | ProcessRuntime materialization is a no-op; Docker/nerdctl CLI methods use digest refs, but Docker cleanup scans all Job-labelled containers | ProcessRuntime cannot prove OCI execution. New Environment cleanup must address exact owned IDs, not a broad legacy label scan |
| `packages/network/src/job-gate.ts`, `gate-runtime.ts`, `gate-watchdog.ts` | Actual policy/readback, scoped proxy/budgets and watchdog contract exist for job-bound Linux netns | Adapt namespace targeting with identity preservation; no bridge/host bypass or accounting-only fallback |
| `packages/storage/src/fs.ts`, `contracts/src/io.ts` | Byte-object backend exists; FsBackend omits symlinks/special files and is a development backend without a power-loss durability claim | A workspace codec sits above object storage; recursively uploading listed files is insufficient |
| `packages/control-plane/src/store/sqlite.ts` | Single-active exclusive admission and transactional patterns exist | Add tables/short transactions on that handle; do not switch to HA/WAL or hold a transaction across awaited I/O |
| `packages/admin/src/server.ts`, `users.ts` | Existing sessions/Bearer, CSRF, role and tenant resolution exist; CP has a separate service boundary | Extend authenticated Application API; tenant/role cannot be trusted from a client body or arbitrary forwarding header |

## 3. Selected component ownership

```mermaid
flowchart TD
  H[Human Web UI] --> A[Admin Application API / existing identity resolver]
  M[Machine session or API credential] --> A
  A --> C[Control Plane domain services / single-active Store]
  C --> B[BuildBackend port]
  B --> K[Configured trusted BuildKit host]
  K --> R[Private OCI registry]
  C --> S[Existing Scheduler / Pool / LeaseManager]
  S --> P[Existing providers / fixed capacity]
  C <--> N[Outbound Node Agent / Environment operation runner]
  N --> E[Exact OCI command runtime + admitted network namespace]
  N --> W[Owner-local Workspace Root]
  W --> Q[Checkpoint codec / verified restore staging]
  Q --> O[Existing storage backend / immutable tenant objects]
  C --> O
  N --> R
```

Package responsibilities:

- `contracts`: versioned BuildSource/BuildRequest/RuntimeRevisionRecord, Environment/owner/operation/execution/checkpoint descriptors, typed allocation consumer and wire envelopes; pure validation/projections.
- `control-plane`: authoritative state, Store additions, revision/build/environment services, shared scheduler allocation entry, command intents/results and lifecycle orchestration. No second provider lifecycle authority.
- `runtime-build` (new, only if adopted): cohesive BuildBackend adapter and BuildKit/buildx process/client execution. Depends on contracts/ports, not Environment or admin implementation. It invokes the established Dockerfile frontend/backend; it does not parse Dockerfile or execute its own layer engine.
- `node-agent`: owner-local workspace, operation exclusion, container process lifetime, exact OCI materialization and namespace attachment, codec capture/restore integration. Generic Job runner remains a separate compatible path.
- `storage`: immutable blob/key/credential adapters and checkpoint/source object boundary; no Environment state machine or filesystem-as-remote-live-volume authority.
- `network`: existing policy compilation/readback/proxy/budget/watchdog semantics plus a concrete namespace target seam. New typed workload identity is additive; legacy Job identity/hash behavior is retained.
- `admin`: UI and authenticated Application API, inherited roles/tenancy/CSRF, sanitized operation polling. No independent durable Environment authority.
- `cli`: composes services/adapters/configuration. It remains the composition root. No new public human Management CLI parity is required.

Builder infrastructure is an operator-configured trusted service, not a new dynamic cloud scheduler. The CP keeps cloud/control credentials; workload containers receive neither CP/agent tokens nor Docker sockets/registry control credentials. Production builder/registry transport is authenticated TLS or a comparably secured operator-managed channel. Test HTTP is confined to #107's private test infrastructure.

## 4. Authoritative data and identity

SQLite stores metadata and operation journals, never workspace file contents or OCI layers. IDs are server-generated. Object keys use encoded tenant segments and generated IDs, never client filesystem paths.

| Record | Minimum fields and authority |
|---|---|
| BuildSource | source_id, tenant, immutable context-object reference/hash, Dockerfile relative path, authenticated uploader, immutable source revision if applicable |
| BuildOperation | build_id, source_id, normalized public target/args/platform, backend/frontend identity, operation token, phase, private log/evidence refs, result descriptor or sanitized error |
| RuntimeRevisionRecord | revision_id, tenant/visibility, source_kind `dockerfile` or `prebuilt`, source/build identity, platform, immutable manifest digest and repository, compatible legacy RuntimeRevision projection, provenance ref, created_at; no mutable post-READY digest |
| Environment | env_id, tenant, revision_id, declared workspace contract/root, compute/network defaults, state, generation, state_version, current_owner_id, current_checkpoint_id, monotonic next_checkpoint_revision, active_operation_id, deleted_at |
| RuntimeOwner / allocation attachment | owner_id, env_id, generation, allocation_id, fixed-pool reservation or lease_id/epoch, node_id, agent_incarnation_id, materialization_id, actual digest, workspace instance, capability/enforcer identities, ended_at |
| EnvironmentOperation | op_id, env_id, expected generation/state_version, kind, idempotency key, immutable input hash, phase, pinned checkpoint/owner, effect identities, terminal result/error |
| Execution | execution_id, env_id, owner/generation/incarnation, op_id, immutable argv/env/workdir/side_effects, accepted/started/terminal/ambiguous status, gate identity, private stdout/stderr refs and result |
| Checkpoint | checkpoint_id, tenant, env_id, revision, workspace_contract_version, pinned RuntimeRevision/platform compatibility, archive/manifest hashes, size, immutable object refs, producing op/owner/generation, committed_at |
| ConsumerReference | tenant, revision_id, consumer_kind/id, retained reference; conservative mark-and-defer protection, not advanced GC |

Constraints: same-tenant Environment↔Checkpoint membership; per-Environment strictly increasing published revisions (gaps allowed); at most one live owner and one active operation; one idempotency key maps to one immutable input; no current pointer to an incomplete blob; deleted identities cannot receive new commands. Ordinary commands/results carry `(env_id, generation, owner_id, agent_incarnation_id, op_id/execution_id, lease_id/epoch)` where applicable. All fields must match current authority, not only lease epoch.

Legacy prebuilt Job `runtime.image/digest` and existing wire schemas remain valid. The new durable record wraps/provides a legacy projection; it does not require every old caller to supply a new revision ID. New Job revision consumption resolves the authenticated tenant's record to the same immutable runtime reference. OCI manifest/platform data is observed; libc/kernel requirements must be explicitly declared or independently measured, never guessed from a hash.

## 5. Build/source/materialization flow

Selected candidate: a configured trusted BuildKit backend invoked through buildx/BuildBackend, one supported Linux/amd64 Environment tuple initially, and an operator-managed private OCI registry for build-to-replacement-node distribution. Existing supported Generic Job paths are not removed. Unsupported Environment capability/platform combinations are rejected before allocation/READY.

1. Authenticated operator uploads/selects an immutable, tenant-authorized build-context snapshot. P0 supports an uploaded context; Git integration is not a mandatory new feature. Validate safe archive layout, Dockerfile path containment, size and authorized source reference. No traversal or following external links during ingestion.
2. Store/hash the immutable context; normalize public build arguments, target and platform. Conservatively fingerprint the full submitted snapshot (including ignore definition) rather than reimplementing Dockerignore to compute an effective context hash. This may over-distinguish builds, never silently conflate materially different input.
3. Persist BUILDING intent/token before dispatch. Backend gets a private staged context, safe argv arrays and configured builder identity. Dockerfile/multistage/ignore semantics remain backend-owned. A backend version/target/platform/provenance reference is recorded separately from a promise of reproducible identical bytes.
4. Build publishes to a tenant-private operation-specific registry location. Obtain the immutable manifest digest from result metadata and verify the published manifest/selected platform is retrievable by digest. A config image ID is not substituted for an OCI manifest digest. Image index resolution is explicit for prebuilt inputs; the build P0 tuple is single-platform.
5. Only after successful build plus complete publication/verification does one short SQLite transaction register READY revision and finish the build op, subject to the same token/input/tenant checks. A build success with push timeout is FAILED/ambiguous-publication, not READY. Unregistered blobs/tags may be retained as orphan candidates; they are not revision authority.
6. Job and Environment both materialize `repository@manifest_digest`; local cache is optional. A replacement runtime must succeed without the builder's image store. Registry garbage collection cannot remove a referenced digest. Private pull credentials are scoped to the image/data transport and absent from user command environment.

Source-to-initial-workspace is explicit: Create's immutable context can seed the new `/workspace` root using the validated source snapshot; prebuilt-only Create initializes an empty root unless an authorized seed is supplied. Image layers supply tools/runtime; files outside `/workspace` are not promised continuity. Seeding never executes source archive hooks or starts the image ENTRYPOINT. Commands execute explicit argv with `/workspace` as the default workdir. Backend image defaults may be represented as diagnostics/configuration but do not silently launch a long-running Service.

Secret handling: no credentials in source uploads/public build args/provenance. Optional build dependency secrets use configured backend secret-reference capability only, never serialized secret values, image layers or worker env. If that safe capability is unavailable, reject the secret-bearing build request. Private source/log access is tenant-scoped; diagnostics redact known credential values/URLs and exclude transport configuration. The authorized-project trust boundary does not claim containment of a malicious Dockerfile deliberately exfiltrating secrets. No `--privileged`, host socket or host-network frontend options are caller-controlled.

## 6. Allocation, execution and network architecture

Keep one scheduler and LeaseManager. Factor their common compute acquisition/reservation concerns into an allocation entry consumed by Job or Environment; preserve capability/isolation/home-region/fixed-pool-first/Spot/on-demand order and placement evidence. Add a typed consumer reference instead of a fake forever-running Job. Elastic writes intent before deterministic provider acquire; fixed pool reserves through existing PoolManager with durable Environment reservation identity. Environment owner holds reservation while idle; command completion must not run Job terminal allocation cleanup.

Environment runtime is a lease/reservation plus exact image and owner-local root, not persistent process memory. P0 uses one bounded OCI command container per execution. This gives a definite idle boundary: completion includes stopping/reaping its owned container and descendants and verified gate teardown, not merely the shell parent exiting. Host-local trusted management code is the only other root writer. One execution is admitted at a time in P0; Save/Release/Delete admission and node-local exclusion use the same durable operation authority.

**Critical baseline gap:** current `JobRunner` deliberately refuses Docker/nerdctl when its N002 gate is present, and ProcessRuntime's materialize is a no-op. Therefore no existing tuple proves the combined v0.4 OCI+gate path.

Selected adapter candidate: a trusted inert Docker gate-holder owns a dedicated namespace; a workload container joins that exact namespace using `--network container:<owned-holder-id>` and has no NET_ADMIN/host socket/mount access. No bridge/host fallback is permitted. The namespace target adapter provides installation/readback/action/cut hooks to the existing N001/N002 enforcement semantics. Namespace inode and owner identity must be read back before workload launch. A namespace mismatch or inability to install/read back the complete intended policy rejects execution before process side effects.

This is **not** adoption of #107's small test nft rules as production policy. The adapter must reuse the complete accepted metadata deny set, direct-IP/DNS controls, scoped proxy/class behavior, exact ruleset verification, byte actions/rate controls, heartbeat currentness and independent watchdog. Unsupported hard-cost policy continues to fail before READY. New Environment workload bindings carry typed Environment/execution/owner identity; they do not invent nonexistent Job rows or overwrite legacy binding identities. The enforcer target transport changes; intended policy, readback and action authority do not.

Environment READY requires verified owner, exact digest, workspace materialization/restore and a ready current enforcer capability for the selected tuple. Every actual command additionally requires its own exact execution-scoped admission before launch. Per-command inherited NetworkSpec budgets retain per-execution semantics; no new lifetime-Environment quota is inferred. A policy change is serialized and cannot create a briefly ungated active command.

#107 H4 demonstrates the real kernel namespace/OCI/nft attachment primitive. It does not demonstrate the complete adapted N002 integration or its cloud tuple. Those remain mandatory implementation validation, including the full frozen N001 oracle and repeated real supported-worker tuple. This L2 does not grandfather Docker bridge mode or infer production hard-gate PASS from the primitive probe. If implementation exposes a new material architectural limitation, reopen the affected ADR/research disposition rather than weaken N001.

## 7. Workspace and Checkpoint representation

Select one worker-local POSIX `/workspace` per active owner and a bounded PAX archive plus canonical manifest in immutable object storage. Reject unsupported special entries rather than silently omit them. Foreign mounted subtrees are excluded by the documented workspace contract and are not traversed. Source/restore path validation checks absolute/parent traversal, duplicate member names, special types and symlink-ancestor writes.

Manifest entries record relative path, type, ordinary POSIX mode, file size/hash or symlink target. Symlink targets are opaque link representations: outside-target bytes are not followed or promised. UID/GID/ACL/xattr/timestamp/hard-link identity remain excluded. The frozen required mode/executable fidelity is preserved; container privilege policy prevents a saved mode from becoming a sandbox/isolation claim.

Save requires true quiescence: CP durable operation claim plus node-local owner lock and no surviving workload process/container. Capture into a private staging path, validate complete manifest, compute digest(s), stream/store under a unique op-scoped tenant key and verify completed bytes/size/hash. Existing `FsBackend.list()` cannot implement this codec because it ignores symlinks; existing development rename does not claim production power-loss durability. Production backing uses the existing OSS storage adapter/short-lived scoped credentials; completed durable put/readback is the backing's commit boundary. Size limits reject the whole operation truthfully; there is no truncated successful checkpoint.

Restore verifies tenant/Environment membership, pinned revision/platform/workspace-contract compatibility and current reference first. Fetch current archive into staging, verify integrity before extraction, validate all member paths/types, extract regular files/directories before links into a fresh private root, apply modes and recheck the manifest. Publish the root by owner-local same-filesystem staged replacement only after success. Failed/partial staging never becomes current/READY. Missing bytes, wrong membership or digest mismatch leave a truthful Restore error. No network filesystem is introduced for active build/work I/O.

## 8. Save, Release, Resume and Delete authority

All external I/O occurs outside short SQLite transactions. Durable operation rows are the lock/currentness authority; UI disabling is only a presentation of it. Node admission checks the same token/owner generation and has a local exclusion lock. Never expire a lock and start a new writer merely because a client HTTP request timed out.

### Authoritative transition model

| Origin/action | Transient phase | Successful terminal / failure authority |
|---|---|---|
| Create | CREATING, fresh generation/allocation | READY only after source/root/image/gate checks; failed partial owner must be cleaned or explicitly tracked |
| READY / Execute | execution accepted/running/collecting; Environment allocation retained | READY/idle only after owned process reap and gate teardown; ambiguous interruption is not replay authority |
| READY idle / Save | SAVING | READY with new committed current; failure preserves old pointer and allocated owner |
| READY idle / Release | RELEASING: capture, checkpoint commit, ownership release | RELEASED only after both phases; Save failure retains owner; release uncertainty stays RELEASING |
| RELEASED / Resume | RESUMING, new generation and pinned current | READY after verified restore; failure remains non-READY with cleanup/effect reconciliation |
| Idle READY or RELEASED / Delete | DELETING, fenced admission and exact release | DELETED tombstone after ownership closure; physical purge separately pending |
| Any runtime loss/stale result | unavailable/interrupted/ambiguous operation fact | No false RELEASED, no stale mutation or implicit replay; preserve durable current checkpoint |

Transition names may be represented as state + durable operation phase, but the admission, ownership and completion predicates above are normative architecture. Error display must not discard unresolved ownership/effect state.

### Save protocol

1. In one transaction check authorized tenant, READY/idle/current owner, absence of other op; reserve a monotonically increasing checkpoint revision and opaque op token; persist SAVING intent.
2. Node checks owner/incarnation/lease fence, closes execution admission, proves quiescence, captures coherent root and durably publishes immutable op-scoped artifact/manifest.
3. On authenticated completion, verify descriptors/integrity and compare current `(env, generation, owner, active_op, state_version)` in one transaction; insert committed Checkpoint and move current pointer together. Failed CAS does not publish a current pointer.
4. Failure retains prior current pointer, reports actionable error and does not call Lease release. Stale completion may leave an orphan object but never revive authority. Retrying the same request key returns the same op/result rather than implicitly capturing changed state.

### Release protocol

Release claims one RELEASE operation; its Save is an internal phase of that same token, not a second public Save competing with Release exclusion. Reserve/capture/publish current C2 first, then persist `CHECKPOINT_COMMITTED(C2)` release phase. Invoke existing exact owned Lease/pool detach through the recorded deterministic effect identity. Only verified ownership closure and compute/reservation release permit RELEASED with owner unset and pinned current C2.

If Save fails, no release effect is called and the runtime stays allocated. If compute release fails/has ambiguous transport after C2 commit, keep RELEASING with C2, verify/retry the same recorded release effect under existing ownership guards, and never falsely report RELEASED or recapture/replace C2 as a retry shortcut. Do not allow new execution while that release phase remains unresolved. External infrastructure loss is a failure, not evidence of a successful normal Save-then-Release.

### Resume protocol

Authorized RELEASED + valid current Checkpoint → persist RESUMING op and fresh owner generation → existing allocation service → exact digest/image and new private root → verified current checkpoint restore → complete currentness/enforcer checks → atomically READY. Pin the checkpoint at operation start; reject any superseded reference/token at completion. Failed restore never reaches READY; cleanup only the newly owned partial allocation through the recorded lease/owner, preserving the durable Environment/current checkpoint.

### Delete protocol

Reject conflicting live ops; claim DELETE, fence future command admission, verify idle/reap or confirmed resource absence, and release the exact current owned allocation before completing logical deletion. Atomically set tombstone/remove live references. Tombstone rejects later callbacks/execute/save/release/resume and hides normal listing. Physical purge remains deferred/pending until policy actually removes owned objects. A conservative retained-reference scan protects any revision still used by a Job/Environment; no sweep of foreign/shared registry namespaces or forced purge on refcount uncertainty.

### Failure/restart model

| Window | Required outcome |
|---|---|
| Upload fails before artifact commit | Prior current checkpoint unchanged; runtime retained; no release |
| Artifact committed, CP transaction not committed | Unreferenced artifact; prior pointer unchanged; safe retry/new op; no inferred currentness from object presence |
| Checkpoint/current committed, response lost | Query durable op by request key; no automatic second Save or command replay |
| C2 committed, provider release uncertain | RELEASING, verify/retry same exact ownership effect; retain C2 |
| Restore partially extracted | Private staging only; non-READY; cleanup partial new owner without deleting current checkpoint |
| Old owner/token completion arrives | Fail CAS/auth/membership; retain lineage/evidence; no current mutation |
| CP restart during op | Reconstruct durable intent; verify node owner and effect state; no new authority until old writer is fenced/quiescent; ambiguous user execution is not automatically replayed |
| Node/agent incarnation lost | Revoke current execution authority, mark truthful unavailable/interrupted/ambiguous state; preserve existing durable checkpoint. Do not call this normal RELEASED or claim unsaved state survived |

At-least-once Generic Job/retry rules remain authoritative; external-side-effect commands are never automatically replayed because a response was lost. P0 does not add transparent process reattachment/recovery, Spot autosave or a new user Recover/fork action. Runtime-loss failure does not redefine the normal RELEASED→Resume guarantee.

## 9. UI, API and tenancy boundary

Extend the existing admin Application API (session+CSRF for forms, Bearer credentials for machines), not a parallel IAM database. Environment list/detail/create/work/history/save/release/resume/delete and private revision/build/checkpoint evidence use the same domain services and operation records. Mutations return durable operation identity, phase and truthful terminal result; UI polls these authoritative facts rather than assuming a POST means success.

Proposed API grouping: `/api/v1/runtime-revisions`, `/api/v1/builds`, `/api/v1/environments`, environment executions/operations/checkpoint summary. Exact DTOs are contract-lane work; no historical rollback endpoint is required. Read scopes cover logs/history, guessed IDs, signed artifact access and reusable revision references, not only list filters.

Resolve Principal `(user/token identity, role, tenant)` with existing admin identity machinery. Non-admin tenant is derived from authenticated principal; client body/query cannot widen it. Viewer cannot mutate. Operator mutates only its tenant; admin cross-tenant targets are deliberate/audited. Signed object URLs are generated only after the same authorization check and are not persisted in logs/provenance.

Where admin and CP run as separate services, pass the resolved principal through an authenticated internal service channel or signed request-bound assertion (method/path/body hash, tenant/role, issuance/expiry, nonce/op key) and verify it at CP before domain entry. Arbitrary client `X-Tenant`/`X-Role` headers or the mere presence of a global CP service token are not proof of user scope. Internal agent result endpoints separately authenticate agent token and exact owner/op fence. New Environment routes fail closed if service/identity verification is not configured. Legacy API paths retain their existing contract; new public Environment capability is not exposed by an unauthenticated legacy route.

## 10. U1–U10 disposition and evidence strength

Original disposition uses the required four-value vocabulary. `EXECUTABLE_DEMO_REQUIRED` below means the named mechanism needed a demo; its completed outcome is tracked separately so a probe PASS is not silently relabelled static proof.

| UNKNOWN | Disposition | Evidence / result / remaining implementation obligations |
|---|---|---|
| U1 build backend/topology | EXECUTABLE_DEMO_REQUIRED | #107 H1: real configured BuildKit/buildx + private registry + cold independent Docker runtime; result in report. Select backend-owned target/args/ignore, immutable publish-before-READY. Production transport/credentials/region tuple remains unvalidated |
| U2 revision identity/persistence | STATIC_EVIDENCE_SUFFICIENT | Existing runtime/ref schema and injected registry source, SQLite authority patterns, Product §7 and H1 digest distinction support versioned durable wrapper/legacy projection. Job+Environment integrated reuse must still pass implementation CJ |
| U3 lifecycle/ownership | EXECUTABLE_DEMO_REQUIRED | Existing Job terminal cleanup proves a new consumer seam is necessary; D003/E001/N001 establish inherited authority. H3 real publication/CAS and H4 real OCI/netns attachment support selected minimal primitives. Actual adapted gateway/allocator/enforcer integration is NOT proven by the demo |
| U4 workspace codec | EXECUTABLE_DEMO_REQUIRED | #107 H2 real Linux PAX/manifest, mode/symlink/content fidelity and unsafe-member/special-entry/integrity/membership negatives; adopt archive candidate, reject raw FsBackend listing/CAS complexity |
| U5 Save/current publication | EXECUTABLE_DEMO_REQUIRED | #107 H3 real Node SQLite transaction, durable local artifact, SIGKILL/reopen, stale/CAS/failure/currentness outcomes. Production Store/OSS upload/pointer integration and power-loss durability remain distinct validation |
| U6 Release/Resume orchestration | EXECUTABLE_DEMO_REQUIRED | H3 demonstrates Save-before-counted-release ordering and restart/pointer authority; H2 restore/H4 OCI namespace primitive plus existing Lease ownership evidence support orchestration. Provider effect is explicitly a fake in H3, not a cloud proof |
| U7 backing/lifecycle | STATIC_EVIDENCE_SUFFICIENT | Existing StorageBackend/OssBackend/credential/key interfaces and baseline artifact durability boundary; immutable operation namespace + pointer transaction is explicit. No unsupported multi-object atomic storage claim or P0 advanced GC |
| U8 UI/API integration | STATIC_EVIDENCE_SUFFICIENT | Existing admin `authFrom`/`requireRole`/`tenantFilter`/CSRF/Bearer source, Frozen Product §3.3/4.7/4.8, authenticated principal port and same domain authority. Real cross-tenant/end-to-end tests remain required |
| U9 source/build security | STATIC_EVIDENCE_SUFFICIENT | Frozen trusted-project posture, existing secret policy, backend-owned context handling, private source/evidence namespace, configured secret-ref capability and fail-closed unsupported requests. H1 only trusted fixture; no hostile containment inference |
| U10 migration/compatibility | STATIC_EVIDENCE_SUFFICIENT | Exact baseline schema/runner/gateway/lease/network/admin source and released contracts identify additive seams. H4 proves shared-netns mechanism only. Old Generic Job path retained; full affected regression and real hard-gate OCI tuple remain mandatory |

Research outcome: **H1/H2/H3/H4 PASS** at exact tested SHA, 35 assertions; required mechanism demos for U1/U3/U4/U5/U6 are fulfilled within the limits of the [report](https://github.com/kaicreator-mm/runx/blob/b237103ec8993dfb0aa41b0296cb0027c66f8dc3/research/v0.4/l2-boundaries/README.md). No U item is currently classified BLOCKED or ARCHITECTURE_CONTRADICTION. Complete production integration and cloud/full N001 tuples are explicit later implementation gates, not claims of this demo. Running BuildKit dependency identity was not captured before cleanup; the report distinguishes its postflight image observation from exact in-run provenance.

No Frozen Product contradiction was found. This document does not deem unfinished production seams implemented. The adoption decision must read #107's actual outcome/limits, not just this table. A FAIL/BLOCKED research hypothesis prevents freezing the affected selection; other independent architecture evidence remains usable.

## 11. Alternatives, delegation and migration

| Decision | Selected / reason | Rejected or deferred / escape hatch |
|---|---|---|
| Dockerfile materialization | Existing BuildKit frontend/backend through narrow adapter + private registry | No runx parser/DSL/engine; direct buildctl API can replace adapter without changing revision authority |
| Runtime consumption | Compatible immutable ref projection for Job and Environment | No Environment-private image model or Service framework |
| Environment authority | Single-active CP SQLite + owner generation + op journal | No second scheduler, no forever-Job emulation, no HA/Postgres migration |
| Writable workspace | Local POSIX root + immutable checkpoint bytes | No remote shared live FS, PV/snapshot orchestrator; a new codec can be versioned behind the same fidelity contract |
| Checkpoint format | PAX + bounded validated manifest | CAS/tree deltas/provider snapshots need evidence before adoption; full rootfs/memory excluded |
| OCI hard-gate join | Explicit namespace-holder target adapter, exact inode/readback admission | Default Docker bridge/host or ungated ProcessRuntime fallback forbidden; alternate OCI runtime may be chosen only with equivalent real-boundary proof |
| GC | Tombstone + conservative reference retention + truthful deferred purge | No advanced automated refcount GC requirement; retain rather than delete on uncertainty |

| Concern | Delegated mechanism | runx semantic authority |
|---|---|---|
| Build | Frontend/layers/cache/process execution | Authorized source, input identity, tenant provenance, immutable publish-before-READY |
| Registry | Immutable manifest/blob storage/distribution | Exact digest/platform and reference retention; no mutable-tag execution |
| Storage | OSS completed-object durability/transport | Complete checkpoint hash/membership/compatibility/current pointer and tenant scope |
| SQLite | Atomic local commit/rollback | State invariants, operation token/CAS, publication ordering, single-active admission |
| Provider | Existing SDK transport/provider primitives | Write-ahead effect identity, ownership-guarded release/reconciliation/TTL |
| Runtime/network | Linux container/namespace/nft/proxy mechanics | Exact owner/image/gate readback/currentness/bytes/actions/watchdog and no-fallback launch |
| Authentication | Existing admin users/sessions/Bearer | Role+tenant resolution and every object/action check at domain boundary |

Migration: back up existing single-active DB; additive schema version/table/index changes in one controlled migration; retain jobs/assignments/NodeImage/enforcement schemas and old serialized runtime refs. Do not auto-promote mutable tags or config seed into READY built revisions. New protocol capability negotiates environment operations, checkpoint contract and gated OCI tuple; legacy agents remain valid for legacy-supported Jobs but are ineligible for new Environment dispatch. Pool reservations must be restored from durable allocations after CP restart, without double-counting historical Job usage. Never send unknown typed commands to an old agent.

Rollback: disable new Environment admission on incompatible node/DB/backend versions while retaining durable records/checkpoints and legacy Job paths; no destructive down-migration after new records are written. An old binary must refuse an incompatible schema version rather than run on silently ignored new ownership state. Adapter/backend replacement cannot change pinned revision/checkpoint meaning without explicit compatible contract migration. Product-semantic changes require Product amendment; normal mechanism changes use L2 amendment and affected exact evidence.

## 12. Validation architecture and safe lane boundaries

This is not Task DAG materialization. Stable boundaries for a future DAG, after L2 adoption:

- First freeze shared versioned contracts and Store/operation invariants; scheduler/gateway/agent protocol changes depend on them.
- After stable contracts, independently owned concerns can develop build backend/revision persistence, workspace codec/storage transport, Environment domain transactions, authenticated admin UI/API and node OCI/netns adapter. No feature package imports an unrelated implementation package to bypass ports.
- Scheduler allocation + gateway terminal semantics + central CLI wiring require controlled serial convergence because they touch shared lifecycle authority. API/UI cannot assume unpublished domain transitions; network adapter cannot claim admission from a UI state.
- A separate integration/validation concern owns assembled source→build→Job+Environment→work A/C1→work B/Release C2→replacement/restore C2→continue, through UI and corroborating API on one exact candidate.

Required checks derive from Frozen PRD, not this author's preferences: workspace types/modes/excluded state; conflicting ops/true quiescence; failed Save retains prior pointer/runtime; late completion cannot regress; first Release without manual Save; failed/ambiguous build publication; corrupt/missing/wrong checkpoint; non-READY restore failure; stale owner/token/result; viewer and guessed-ID/cross-tenant machine access; logical Delete/shared revision/deferred purge; actual immutable Job+Environment reuse; v0.3 side-effect/retry/provider/network regression.

Real validation separates tuples: Linux inode/codec/process-death probes, real build+registry+replacement runtime, repeated supported-worker complete N001 OCI enforcement (metadata/direct-IP/DNS/class/proxy/budget/tamper/watchdog/teardown/unsupported-cost), provider allocation/release where claimed, and full Web UI CJ at exact integrated candidate. Desktop Linux probe PASS is not a real Aliyun/Tencent/network/bootstrap or production deployment PASS. Minimal CI stays inexpensive clean-checkout checks; it does not replace these gates. Reviews follow the pinned risk-based policy when implementation concerns are materialized; the architecture author asserts no independent review PASS.

## 13. Stage closeout and non-goals

The L2 checkpoint includes a component/identity/lifecycle model, concrete build/workspace/transaction/network candidates, explicit production seams, U1–U10 evidence dispositions, migration/delegation/validation boundaries and safe-lane hints. Research code/evidence is retained on its isolated branch and referenced by exact SHA; it is not merged into production.

Adoption state must be derived from #106/#107 and the integration checkpoint. This document alone does not authorize Task DAG or production work. No Service/Compose/ingress, hostile sandbox/microVM, generic volume/full rootfs/memory snapshot, portability/scale/HA/exactly-once, IDE, new IAM or public Management CLI scope is added.


## 14. Primary mechanism references

These references support backend/format/transaction mechanism choices; the exact runx decisions and failure semantics are authored above and exercised where required by #107.

- [Docker buildx build](https://docs.docker.com/reference/cli/docker/buildx/build/), [build context](https://docs.docker.com/build/concepts/context/) and [image/registry exporter](https://docs.docker.com/build/exporters/image-registry/) support delegated target/argument/context handling and published image outputs.
- [Docker networking](https://docs.docker.com/engine/network/) documents sharing another container's networking stack; #107 separately tests actual inode and traffic behavior.
- [SQLite transactions](https://www.sqlite.org/lang_transaction.html) and [atomic commit](https://www.sqlite.org/atomiccommit.html) support short atomic metadata publication; filesystem/provider/storage durability remains separately bounded.
- [Python tar extraction filters](https://docs.python.org/3/library/tarfile.html#extraction-filters) and [GNU tar manual](https://www.gnu.org/software/tar/manual/tar.html) inform archive safety/representation. The selected manifest/validation protocol is not a promise that an unrestricted tar extract is safe.
