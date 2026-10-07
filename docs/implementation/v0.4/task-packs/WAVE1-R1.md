# v0.4 Wave 1 Task Packs — W1-R1

Controller/operator: claude-code:runx-v04-task-pack-controller; session: runx-v04-task-pack-w123-20261002; transport: github:kaicreator-mm.
Planning authority only. Eight core/adapter concerns, eight future PRs: RT002, RT003, ALLOC001, NET001, ENV002, ENV003, CHK002, CHK003. No Builder execution, task branch, Execution Pack, code PR, merge, cloud effect, Candidate Freeze or Validation execution is authorized by this artifact.

## Exact shared frozen inputs (normative in every pack)

- Frozen PRD: docs/PRD-v0.4-DRAFT.md at commit 935a57334ec3781323537b7ad16432fb50d64a5a, tree 580bfb9d587d9889848fbf3c7067648875a91043, blob 9daa112560c7d93c8c8610a3823ce3bfa001c92c.
- Product Freeze: docs/implementation/v0.4/PRODUCT-FREEZE-v0.4.md at dcfc61b41d4c36f98926cf589b6fa0e47d9ad127, blob cb475f978110a0229879e13457d03face89a84d8.
- Frozen L2: docs/L2-ARCHITECTURE-EVIDENCE-v0.4.md at b099c8515af0b41c0dd4efc9d0efdf487865a017, blob d1d55d5aa5b06a1ff6226fa962ceab182af5d0b2; adoption #106 comment 5939950570.
- Frozen DAG: #108, DAG-v0.4-R1, Issue ID 5668768106, exact body UTF-8 SHA256 2b973c116a3fad674b8738ad64cccaeaf2377898054c7642177a832826ed2a3e; freeze #108 comment 5940698815; review #109 comment 5940168987 PASS_FOR_TASK_DAG_FREEZE. Repository checkpoint docs/TASK-DAG-v0.4.md at 615dadd01895a325be2246f99c9f037e4dd8ed33, blob 31b2b97f969f8071b6b075804e63ba413f1800c1 (exactly equals the frozen body).
- Upstream contract Task Packs: W0-R1 docs/implementation/v0.4/task-packs/WAVE0-R1.md at f23fdc95e3ce3887a10a1bc67c03beb832f1013f, blob 5d780015be4026684fd1315d759fc90caf21d82e (RT001 #112, ENV001 #113, CHK001 #114, API001 #115). Wave 1 packs consume those contracts by Task Pack identity; concrete exported names/versions bind only from merged completion identities at JIT time.
- ADS v4.0.0: kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5 (EXECUTION_PACK_STANDARD §§2–9, MODEL_USAGE_POLICY §3a); runx project overrides apply within frozen authority.
- Integration/merge target: version/v0.4.0. v0.3 baseline 52428a2fdfac78abd11ed4f70525b49b9f71a49e.

## Common execution and acceptance rules

These are durable Task Packs, not exact-base Execution Packs. Allowed write sets are concern ownership domains at package/module granularity taken from frozen DAG "Write-set boundaries"; actual file maps, material paths and line-level seams are produced only by the JIT Execution Pack on the then-current exact integration base. No base-relative patch, line map, task branch or Execution Pack is produced now.

Lifecycle per ADS §6: Task Pack frozen -> WAITING_DEPENDENCY -> every normative prerequisite merged with completion identity `<task-id>@<40-hex merge SHA>` -> recompute ready set -> read live exact version/v0.4.0 SHA -> create task branch `task/v0.4-<ID>-<slug>` and bind Execution Pack JIT -> Controller emits Builder dispatch on the task Issue. A dependency Issue merely existing or being "in review" is not completion.

Semantic kernels: each pack carries a base-independent "Semantic kernel" (MODEL_USAGE_POLICY §3a, EXECUTION_PACK_STANDARD §9): numbered predicates (`<ID>-K<n>`) and test oracle IDs (`<ID>-P<n>` positive, `<ID>-N<n>` negative, `<ID>-F<n>` failure/restart). They are verifiable contracts, not implementation seeds. The JIT Execution Pack copies them into TEST_MATRIX.yaml / FAILURE_MATRIX.yaml mapped onto exact files; a Builder names each test with its oracle ID. The Execution Pack may add oracles (narrowing) but may not delete or weaken one.

Risk/review: RISK=high and REVIEW_POLICY=required (fresh independent concern review on the exact candidate SHA) for every Wave 1 task. L3_REQUIRED=YES (docs/implementation/v0.4/l3/<ID>_<slug>.md: interface inventory, kernel predicates mapped to code, oracles, owner attribution) before code. AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION: public semantics, invariants, security and oracles fixed; module internals may vary inside the write set. Executor routing is stated per pack; lower-cost LOCAL_BUILDER execution is permitted only against a bound Execution Pack whose L3/kernels are complete, and never relaxes required Strong-capable independent review.

Completion requires one concern PR to version/v0.4.0, kernel-named positive/negative/failure tests, clean `pnpm install --frozen-lockfile`, affected package typecheck/tests, `pnpm typecheck`, `pnpm test` at ≥ baseline counts, required real-host tuple where the pack demands one, independent exact-SHA review PASS, Controller acceptance and separately authorized integration. Evidence under `verify/v0.4-<id>/<run-id>/` as raw `.txt` + `SHA256SUMS` over committed blob bytes (root `.gitignore` ignores `*.log`): head/tree, base, host/OS/toolchain identity, commands/exits, counts, real tuple identity, sanitised results, explicit non-claims. Never commit the known EOL-only rewrite of packages/network/test/__snapshots__/gateway-config.test.ts.snap on autocrlf hosts.

Ownership/gates: concern Builder supplies test evidence; independent Reviewer owns required concern review; Controller accepts completion. INT001 owns assembled CJ/reuse; VAL001 independent version Validation; C001 Release Qualification. A unit/fake/probe PASS never proves real build/registry/storage/provider/network/UI/cloud behavior; real-tuple claims are made only on the exact tuple actually run.

Shared-file serialization (write serialization, not added DAG completion edges; the JIT pack names the exact files and the slot holder, recorded on #110):
- S0 packages/contracts public contracts and export index: closed after Wave 0. Wave 1+ tasks consume, never edit, frozen contracts. A needed contract change is TASK_PACK_DEFECT routed to Controller (contract amendment), never a local edit.
- S1 control-plane Store schema/migration registration and shared Store index: one holder at a time in merge order among RT003, ALLOC001, ENV002, CHK002. Concern-owned table/helper modules may be drafted concurrently; registration edits are serialized; the later holder rebinds JIT.
- S2 control-plane agent-gateway/server typed command/result entry and handler registry: ENV003 introduces the Environment typed handler registry; CHK002, RES001, RES002 add their handlers through it in merge order. Legacy Job handlers unchanged.
- S3 node-agent runner/entry dispatch: NET001 adds the OCI runtime adapter module; ENV003 adds the Environment owner runner; CHK002 capture and CHK003 restore install register through ENV003's node-side registry in merge order.
- S4 admin server route/router registration: API002 -> UX001 -> UX002 (Wave 2).
- S5 root package.json/pnpm-workspace.yaml/pnpm-lock.yaml/tsconfig.base/vitest root config/CLI composition root: WIR001 only. A pre-WIR001 task needing a new package or dependency requires an explicit Controller serialized-slot record in its JIT pack; otherwise forbidden. Pre-convergence tests inject ports; no incomplete production registration.

Failures: invalid input -> typed safe rejection; implementation defect -> FAIL; required real environment unavailable -> BLOCKED with command/exit/log if started (unit/fake evidence is still required and is not a PASS of the real tuple); missing dependency -> WAITING_DEPENDENCY, no dispatch. TASK_PACK_DEFECT / ARCHITECTURE_CONTRADICTION / EXECUTION_PACK_INVALID route to the owning Controller on #110 (copy on the task Issue); no silent redesign, weaker oracle, scope widening or freedom self-promotion. Independent work continues. Preserve all frozen inputs and original evidence.

Global forbidden scope: Product/L2/DAG/W0 contract edits; new scheduler/lease authority/IAM; Docker parser/build engine/DSL; Service/PaaS/Compose/ingress; microVM/hostile sandbox claim; generic PV/distributed FS/full rootfs/memory snapshot/fork/live migration; HA/multi-active/exactly-once; transparent process reattachment or automatic side-effect replay; public management CLI parity; P1 promotion (autosave, retention, history browse/rollback, GC automation, cache UX); ungated/bridge/host/ProcessRuntime fallback for gated execution; credentials, signed URLs or private Hidden data in GitHub/evidence. No merge or Validation-stage entry in this generation phase.

Frozen pack changes require a new explicit revision and affected readiness decision. Task Issues reference exact pack identity and carry routing/current metadata only.

## RT002 — Dockerfile Build Adapter

RISK=high; REVIEW=required (security-relevant); L3=YES; FREEDOM=F1; EXECUTOR=lower-cost LOCAL_BUILDER eligible after JIT pack (adapter concern, MODEL_USAGE_POLICY §3) on a host with real BuildKit+registry; Strong-capable independent review required. Branch slug `dockerfile-build-adapter`.

### Context
Implement RT001's BuildBackend port over an operator-configured trusted BuildKit backend (buildx; a direct buildctl client is an allowed L2 §11 escape hatch that must not change revision authority). The adapter turns an authorized immutable build-context snapshot plus normalized public inputs into a backend result: published immutable manifest digest or typed failure/ambiguity. It does not decide READY, persist records (RT003), schedule builders or parse Dockerfiles.
### Frozen PRD reference
P1, P6, §§3.3, 4.1, 6 (journeys 1–3), 9 (no DSL/parser/engine), 10 (arbitrary-code build only for authorized context; secrets never in images/logs/evidence).
### Frozen L2 reference
§3 (`runtime-build` package only if adopted; trusted builder service; CP keeps credentials), §5 steps 1–4 and 6, §5 "Secret handling", §10 U1/U9 (#107 H1 limits: missing in-run BuildKit identity), §11 Dockerfile-materialization alternative and Build/Registry delegation rows.
### Frozen DAG reference
Wave 1 RT002 row; RT001 -> RT002 -> RT003; Build/revision lane; write-set "RT002: cohesive packages/runtime-build adapter (if the selected package is introduced), source-context transport helpers and tests; no CP environment lifecycle".
### Dependencies
RT001 completion identity (merged RuntimeRevision contract: BuildSource/BuildRequest/BuildBackend result, capability descriptor, fingerprint). No other prerequisite. RT003 consumes RT002's merged adapter.
### Contract
Input: RT001 BuildRequest (tenant, server-generated build_id/op token, immutable context object reference + hash, safe relative Dockerfile path, normalized target/public args/platform, secret references) and an operator-configured backend capability descriptor (builder identity/driver, supported platforms, secret-reference support, tenant-private registry namespace, credential source by reference).
Context ingestion: obtain the context object by reference, verify its hash before use, extract into a fresh private per-operation staging directory. Reject absolute or parent-traversal members, duplicate members, members written through a symlink ancestor, device/FIFO/socket members, size/count over configured quota, and a Dockerfile path that does not resolve to a regular file inside staging without following links out. Never execute archive hooks. `.dockerignore` stays in the context for the backend to honor; runx does not parse it.
Invocation: safe argv array (no shell string) built from an allow-list: Dockerfile path, target, public build args, platform, secret mounts by configured reference id, image output to the op-scoped tenant-private repository name with push, metadata file, provenance per operator config. Builder selection, cache export, network mode and security entitlements are operator configuration, never request fields. Caller-controllable privileged/insecure entitlements, host network, host socket/bind mounts, local/tar outputs and builder override are unrepresentable.
Result: read backend metadata for the pushed image's manifest descriptor digest (never the config image ID) and repository; verify the manifest for the selected platform is retrievable by digest from the registry; capture backend/frontend identity in-run (client version, builder name/driver, backend image identity where obtainable). Return RT001 BuildBackend result: SUCCEEDED_PUBLISHED{repository, manifest digest, platform, backend identity, provenance ref, sanitized log ref} | FAILED{safe error class, sanitized log ref} | PUBLICATION_AMBIGUOUS{what was observed}. Push reported but not retrievable, or timeout after the backend started publishing, is PUBLICATION_AMBIGUOUS, never success and never silently retried as a fresh build.
Secrets: a request carrying secret references when the capability lacks secret-reference support is rejected before invocation. Secret values never appear in argv, process env visible to logs, logs, results, provenance or fixtures; registry credentials come from operator configuration by reference. Known credential values/URLs are redacted from captured logs with the existing sanitizer.
Cleanup: remove staging on every outcome. Pushed-but-unregistered images remain orphan candidates; the adapter never deletes registry objects.
### Semantic kernel
RT002-K1 argv is a pure function of (request, capability config) and contains only allow-listed flags; no request field maps to an entitlement, network, mount, builder or output-type flag.
RT002-K2 SUCCEEDED_PUBLISHED ⇒ manifest digest (sha256, 64 hex) ≠ config ID, retrieved by digest for the requested platform after push.
RT002-K3 Staging containment: every extracted path p satisfies realpath(p) ⊂ staging root and no write traverses a symlink; Dockerfile resolves to a regular file inside staging.
RT002-K4 Secret non-disclosure: for every secret value v supplied by configuration, v ∉ argv ∪ result ∪ provenance ∪ persisted log.
RT002-K5 Ambiguity is sticky: any publication outcome not positively verified is PUBLICATION_AMBIGUOUS or FAILED; the adapter never returns READY semantics.
### Tests
Unit (pure, required everywhere): RT002-P1 argv builder for target/args/platform/secret-ref; RT002-N1 forbidden fields (privileged/host-network/socket/builder/output override) unrepresentable or rejected; RT002-P2 metadata parser extracts manifest digest; RT002-N2 config-ID-only/tag-only/short digest metadata rejected; RT002-N3 staging validator rejects traversal, absolute, duplicate, link-ancestor, special members, quota overflow, Dockerfile outside/symlinked out; RT002-N4 secret ref with unsupported capability rejected pre-invoke; RT002-N5 sanitized log contains no configured secret/credential value.
Real tuple (configured BuildKit + private registry, Linux/amd64): RT002-P3 build with non-default target + public ARG + `.dockerignore` excluding a sentinel; the pushed image shows target/ARG effect and lacks the sentinel; RT002-P4 independent retrieval by repository@digest from a runtime with no builder image store; RT002-N6 missing COPY source -> FAILED with sanitized error; RT002-N7 changed context yields a distinct build input and result record; RT002-F1 registry push failure/unreachable -> FAILED or PUBLICATION_AMBIGUOUS, never success; RT002-F2 backend unreachable -> FAILED with capability error; RT002-F3 staging removed on all outcomes.
### Failure handling
Common routing. Real BuildKit/registry host unavailable -> real-tuple tests BLOCKED (unit tests still required, not a PASS). Backend version lacking a needed capability -> typed unsupported rejection, not a workaround flag. Any need for Dockerfile parsing or a runx-side layer step is ARCHITECTURE_CONTRADICTION.
### Implementation boundary
Adapter implementation of the RT001 port, context staging/validation helpers, metadata parsing, digest verification client usage and tests. No RuntimeRevision persistence/READY transition, Store, scheduler, API route, CLI/config composition (WIR001), registry GC, git-source integration or build cache UX.
### Acceptance evidence
L3; unit oracle results; exact-SHA real tuple record: builder/BuildKit identity captured in-run, registry identity, command argv (sanitized), metadata, digest, independent retrieval output, sentinel/ARG/target proof, negative outcomes; explicit non-claims (no production registry/TLS/region tuple unless actually run; no hostile-Dockerfile containment).
### Allowed write set
One cohesive build-adapter module/package (packages/runtime-build only if the JIT pack records the Controller's package-introduction decision and its S5 slot; otherwise a cohesive adapter module inside an existing package chosen at JIT), its tests and small trusted fixture contexts without secrets, focused RT002 L3, verify/v0.4-rt002/.
### Forbidden scope
Common forbidden scope; RT003 persistence/READY; Store/migrations; Environment/allocation/runner/API/UI; dynamic builder provisioning or scheduler; caller entitlements/host socket/privileged; registry deletion; Dockerfile parsing or ignore re-implementation; editing W0 contracts.
### JIT Execution Pack inputs
RT001@<merge SHA>; package placement decision (+S5 slot if new package); configured real BuildKit/registry host identity for the tuple; material domains: contracts runtime-revision module, adapter module/package, storage object interface used for context fetch, root manifests.

## RT003 — OCI Digest / Provenance Binding

RISK=high; REVIEW=required; L3=YES (currentness); FREEDOM=F1; EXECUTOR=Strong-capable prepares JIT kernels mapping; lower-cost LOCAL_BUILDER may implement against them; Strong-capable independent review. Branch slug `revision-binding`.

### Context
Control-plane build/revision persistence service: durable BuildSource, BuildOperation, RuntimeRevisionRecord and ConsumerReference; build operation lifecycle around RT002; independent publish verification before READY; authenticated tenant-scoped revision lookup and legacy projection so Generic Job and Environment consume the same immutable `repository@manifest_digest`.
### Frozen PRD reference
P2, P6, §§3.3, 4.1, 4.9 (shared revision retention), 6 (journeys 1–3, 16, 18), 7, 11.
### Frozen L2 reference
§2 (runtime registry is an injected lookup, not durable), §4 table and constraints, §5 steps 3–6, §8 Delete protocol reference retention, §11 migration (additive; never auto-promote mutable tags/config seed/NodeImage to READY built revisions) and GC row.
### Frozen DAG reference
Wave 1 RT003 row; RT002 -> RT003; RT003 feeds ENV002, CHK003, RES001, RES002, API002, WIR001; S1 Store slot shared with ALLOC001/ENV002/CHK002.
### Dependencies
RT002 completion identity (and transitively RT001). Merged RT002 adapter consumed through the RT001 port; tests may inject a fake port.
### Contract
Build operation: REQUESTED -> BUILDING(op token, immutable input hash persisted before dispatch) -> VERIFYING -> READY | FAILED | PUBLICATION_AMBIGUOUS. External I/O (backend call, registry verification) runs outside transactions. READY is written by one short transaction that re-checks op token, input hash and tenant, inserts the READY RuntimeRevisionRecord and finishes the op together.
Independent verification: before READY the service itself retrieves the manifest by digest for the record's platform; adapter success alone is insufficient. Ambiguous/failed publication never yields READY; re-verification of an ambiguous op may later move it to READY only if token/input/tenant are still current.
Idempotency: same request key + same input -> same op; same key + different input -> conflict. Stale token completion -> rejected without mutation.
Immutability: no service path updates digest/repository/platform/source identity of a READY record.
Prebuilt registration: tenant-authorized prebuilt immutable reference with explicit platform/index resolution -> source_kind=prebuilt record; tag-only or config-ID input rejected; existing config seed/NodeImage rows are not auto-promoted.
Lookup: tenant-scoped get/list via a Principal-derived tenant (no caller-supplied tenant); not-visible indistinguishable from absent for non-admin. Legacy projection resolves to the existing runtime reference shape; the existing injected runtime-registry lookup semantics for old prebuilt Jobs keep working without a revision ID; new revision consumption by Job or Environment yields the identical repository@digest.
Reference retention: add/remove ConsumerReference(tenant, revision, consumer kind+id); purge eligibility is false while any reference exists or is uncertain; P0 never deletes registry objects and reports physical purge as deferred.
Persistence: additive tables/indexes in the S1 slot migration; existing jobs/assignments/NodeImage/enforcement schemas untouched; restart reconstructs non-terminal ops without auto re-dispatching a new build.
### Semantic kernel
RT003-K1 READY(r) ⇒ build op terminal SUCCEEDED ∧ verified-by-digest(platform) ∧ token/input/tenant current at commit, all in one transaction.
RT003-K2 READY records are append-only in identity fields.
RT003-K3 key→input is a function; key reuse with a different input hash is a conflict.
RT003-K4 visible(principal, r) ⇔ r.tenant = principal.tenant ∨ principal is admin (deliberate); private evidence follows the same rule.
RT003-K5 projection_job(r) = projection_env(r) = (repository, manifest digest).
RT003-K6 purgeable(r) ⇒ no retained or uncertain ConsumerReference.
### Tests
RT003-P1 build→VERIFYING→READY trace with record/provenance; RT003-P2 prebuilt registration; RT003-P3 same revision projects identical ref for Job and Environment consumers; RT003-P4 old prebuilt Job runtime ref (no revision ID) still resolves; RT003-N1 adapter success + verification failure stays non-READY; RT003-N2 stale token completion rejected; RT003-N3 wrong-tenant lookup returns not-visible; RT003-N4 tag-only/config-ID/platform-mismatch rejected; RT003-N5 same key different input conflict; RT003-N6 attempt to mutate READY identity rejected; RT003-F1 crash between verification and commit -> reopen shows non-READY op, no orphan READY; RT003-F2 DB restart preserves READY/ambiguous facts; RT003-F3 retained reference blocks purge eligibility; RT003-F4 migration on a v0.3 DB preserves old rows and serialized refs.
Real tuple: RT003-P5 independent cold digest retrieval of an RT002-built revision from a host without the builder store, recorded as build→record trace.
### Failure handling
Common routing. Registry unavailable during verification -> op stays VERIFYING/AMBIGUOUS, never READY. Store schema conflict with another S1 holder -> stop and request slot rebind.
### Implementation boundary
CP build/revision service, its Store tables/helpers/migration fragment, tests. No allocator, Environment state machine, API routes (API002), production composition/config (WIR001), registry deletion.
### Acceptance evidence
L3; exact-SHA service/schema test results; migration-on-v0.3-DB evidence; real build→record→cold retrieval trace; same-revision consumer projection proof. Full assembled Job+Environment reuse is INT001-owned.
### Allowed write set
CP build/revision service module(s), its Store table/helper/migration fragment (S1 slot), tests/fixtures, focused RT003 L3, verify/v0.4-rt003/.
### Forbidden scope
Common forbidden scope; allocator/lease; Environment lifecycle; gateway/runner; API/UI; mutable-tag execution; auto-promotion of seeds; registry GC.
### JIT Execution Pack inputs
RT001@, RT002@ merge SHAs; S1 slot holder; registry for real retrieval; material domains: contracts runtime-revision, control-plane store/schema/migration, existing runtime registry lookup seam, RT002 adapter module.

## ALLOC001 — Shared Allocation Adaptation

RISK=high; REVIEW=required; L3=YES (concurrency/ownership); FREEDOM=F1; EXECUTOR=Strong-capable recommended (shared lifecycle authority); Strong-capable independent review. Branch slug `shared-allocation`.

### Context
Factor the compute acquisition/reservation concern of the existing Scheduler/LeaseManager/PoolManager into one allocation entry consumed by either a Generic Job or an Environment (ENV001 typed allocation consumer), preserving all v0.3 placement order, provider write-ahead/effect identity and ownership-guarded release. An Environment holds its reservation while idle; no fake forever-Job.
### Frozen PRD reference
P6, §§4.2 (zero/one owner; release compute), 4.6, 4.9 (Delete releases runtime), 9 (no scheduler redesign), 11 (Provider/Lease/Worker ownership and cleanup truth).
### Frozen L2 reference
§2 scheduler/leases/handleTerminal rows, §6 paragraph 1, §8 Release/Resume/Delete exact owned release, §11 migration ("pool reservations restored from durable allocations after CP restart without double-counting historical Job usage") and Provider delegation row.
### Frozen DAG reference
Wave 1 ALLOC001 row; RT001 + ENV001 -> ALLOC001; ALLOC001 -> ENV002, WIR001; Existing-allocation lane; S1 slot.
### Dependencies
RT001 (platform/capability requirements from the revision projection) and ENV001 (typed consumer, owner/generation/lease identities) completion identities.
### Contract
acquire(consumer{kind: job|environment, id, generation}, requirements, effect key) -> Allocation{allocation_id, fixed-pool reservation | lease_id+epoch, node identity, placement evidence}. Order is the existing capability/isolation/home-region -> fixed-pool-first -> Spot -> on-demand with unchanged placement evidence.
Elastic path keeps write-ahead intent with deterministic provider effect identity before provider acquire; a retry with the same effect key converges on the same allocation; no double reservation.
Fixed pool: durable Environment reservation identity through the existing PoolManager; CP restart restores reservations from durable allocation rows without double counting historical Job usage.
release(allocation, expected consumer/owner/epoch, effect key) is exact-ownership-guarded and idempotent; outcomes RELEASED | ALREADY_RELEASED | REJECTED_NOT_OWNER | AMBIGUOUS (transport/provider uncertainty). AMBIGUOUS is never reported as released; callers retain their transitional state.
Unsupported capacity/capability/platform -> typed rejection before any provider effect.
Generic Job behavior is unchanged: Job terminal still frees Job capacity via its existing path. Environment allocations are never freed by Job terminal handling (gateway-side Environment terminal semantics are ENV003's).
### Semantic kernel
ALLOC001-K1 at most one live allocation per (consumer kind, id, generation); acquire is idempotent per effect key.
ALLOC001-K2 provider effect intent is durable before the provider call (write-ahead), with a deterministic effect identity.
ALLOC001-K3 release succeeds only for the exact recorded owner/epoch; AMBIGUOUS ⇏ released.
ALLOC001-K4 restart reconciliation: restored reservations = durable live allocations; Σ capacity accounting unchanged across restart.
ALLOC001-K5 Job-path observable behavior (placement order, evidence, terminal release) is regression-identical.
### Tests
ALLOC001-P1 fixed-pool-first Environment reservation; ALLOC001-P2 elastic acquire with intent row before provider call; ALLOC001-P3 Environment reservation survives a simulated command terminal; ALLOC001-P4 exact release; ALLOC001-N1 duplicate acquire same effect key -> same allocation; ALLOC001-N2 release with wrong owner/epoch rejected; ALLOC001-N3 unsupported capacity rejected with zero provider calls; ALLOC001-N4 Job and Environment cannot share one reservation; ALLOC001-F1 crash after intent before provider response -> restart reconciles same effect identity, no second instance; ALLOC001-F2 restart restores pool reservations without double count; ALLOC001-F3 provider release timeout -> AMBIGUOUS; ALLOC001-F4 full existing scheduler/lease/pool regression suites unchanged.
Real provider tuple only if a provider behavior claim is made by this concern; otherwise existing provider fakes with explicit non-claim (VAL001 owns real effects).
### Failure handling
Common routing. Any need for a second scheduler, new provider lifecycle or changed placement order is ARCHITECTURE_CONTRADICTION.
### Implementation boundary
Scheduler/LeaseManager/PoolManager allocation seam, its durable allocation/reservation Store fragment (S1), tests. No gateway handlers, Environment state machine, release/resume orchestration, provider SDK changes, HA or advanced placement.
### Acceptance evidence
L3 ownership/effect matrix; exact-SHA allocator/lease/pool tests incl. restart; unchanged legacy suite counts; provider non-claims or real tuple record if claimed.
### Allowed write set
Existing control-plane scheduler/leases/pool allocation modules and their tests, allocation Store fragment (S1 slot), focused ALLOC001 L3, verify/v0.4-alloc001/.
### Forbidden scope
Common forbidden scope; gateway terminal edits; Environment lifecycle; provider lifecycle redesign; Spot autosave; HA/advanced placement.
### JIT Execution Pack inputs
RT001@, ENV001@ merge SHAs; S1 slot holder; material domains: control-plane scheduler/leases/pool/store, provider interfaces, contracts environment+runtime-revision modules.

## NET001 — Gated OCI Runtime Adapter

RISK=high; REVIEW=required (network security); L3=YES; FREEDOM=F1; EXECUTOR=Strong-capable recommended for L3/kernel mapping; real-host execution on a supported Linux worker; Strong-capable independent review. Branch slug `gated-oci-runtime`.

### Context
Node-agent bounded OCI command runtime that executes exact `repository@manifest_digest` inside a network namespace owned by a trusted inert gate-holder container, with the complete existing N001/N002 enforcement installed on that namespace through a new namespace-target seam in the network package. Closes the L2 §6 critical gap (gated runner refuses Docker; ProcessRuntime does not materialize OCI) without bridge/host/ProcessRuntime fallback.
### Frozen PRD reference
§§4.3 (exact bound runtime), 6 (journeys 2, 14), 10 (hard gate stays in force), 11.
### Frozen L2 reference
§2 runner/runtime/job-gate/gate-runtime/gate-watchdog rows, §3 node-agent/network responsibilities, §5 step 6 (pull by digest; pull credentials absent from workload env), §6 paragraphs 2–6 in full, §10 U3/U10 (#107 H4 is primitive only), §11 OCI hard-gate join row.
### Frozen DAG reference
Wave 1 NET001 row; RT001 + ENV001 -> NET001; NET001 -> ENV003, WIR001; Gated-runtime lane; S3 slot.
### Dependencies
RT001 (revision projection) and ENV001 (owner/execution/envelope identities) completion identities.
### Contract
Ports: materialize(projection) -> local image verified by manifest digest (scoped pull credentials never in workload env); createHolder(workload identity) -> holder container id + namespace inode; install(target namespace, NetworkSpec) through the existing compiler/readback/proxy/budget/watchdog hooks; verify full-ruleset readback equals intended policy and holder inode/owner equals the recorded identity; launch(argv, env, workdir default /workspace, bind of exactly the owner-local workspace root at /workspace, network joined to the exact holder, no NET_ADMIN/privileged/host socket/host mounts) -> handle; collect stdout/stderr/exit with bounds; teardown(handle) stops/reaps the workload container and all descendants by exact owned IDs (no broad label scans), cuts/removes the gate and holder, confirms absence.
Typed workload identity: Environment/execution/owner/generation binding added beside the legacy Job binding; legacy Job identity/hash/gate behavior byte-for-byte unchanged.
Fail-closed: install/readback/inode/owner mismatch, missing holder, unsupported hard-cost policy or watchdog unavailability -> refuse before any workload process exists. No fallback path exists in code.
Per-execution NetworkSpec budgets keep per-execution semantics; a policy change is serialized with execution admission and never leaves an ungated active command.
### Semantic kernel
NET001-K1 launch ⇒ readback(ns) = intended(policy) ∧ inode(ns) = inode(holder recorded) ∧ owner match, checked after install and before process creation.
NET001-K2 the workload container's network mode is exactly the recorded holder; no bridge/host/none-without-gate/ProcessRuntime path.
NET001-K3 teardown complete ⇒ no owned container/process remains ∧ gate removed ∧ holder removed (verified).
NET001-K4 legacy Job gate identity/hash/policy outputs unchanged for identical inputs.
NET001-K5 workload env/mounts contain no CP/agent token, registry credential or container-runtime socket.
### Tests
Unit: NET001-P1 launch argv/options builder; NET001-N1 privileged/host network/socket/extra mounts unrepresentable; NET001-N2 legacy Job identity/hash regression; NET001-N3 env scrubbing of credentials.
Real supported Linux worker (complete N001 oracle on the adapted target): NET001-P2 policy install + readback + inode match then launch; NET001-N4 metadata endpoint deny; NET001-N5 direct-IP deny; NET001-N6 DNS controls; NET001-N7 class/proxy enforcement; NET001-N8 byte budget action; NET001-N9 ruleset tamper detected and acted on; NET001-N10 watchdog heartbeat loss acts; NET001-N11 unsupported hard-cost policy refuses before launch; NET001-N12 missing/mismatched holder refuses launch; NET001-F1 background grandchild reaped at teardown; NET001-F2 teardown leaves no owned container/gate/holder; NET001-F3 agent crash mid-execution leaves resources discoverable by exact owned identity for cleanup.
### Failure handling
Common routing. No supported Linux worker/Docker/nft host -> real tests BLOCKED. The #107 H4 primitive cannot substitute for these tests. A kernel/runtime limitation forcing weaker enforcement is ARCHITECTURE_CONTRADICTION (reopen L2 disposition), never a degraded mode.
### Implementation boundary
Node-agent OCI runtime adapter module, network namespace-target seam, typed workload identity, tests. No Environment owner runner/admission (ENV003), Store, API, scheduler, policy-compiler semantic changes, legacy Job runner behavior changes.
### Acceptance evidence
L3; unit results; exact-SHA complete real OCI + N001 tuple record (host/kernel/runtime/nft identities, policy, readback, inode, each negative outcome, teardown proof); legacy regression; explicit non-claims (no cloud/Aliyun tuple unless run).
### Allowed write set
Node-agent OCI runtime adapter module(s) (S3 slot for entry registration), network namespace-target modules, their tests/fixtures, focused NET001 L3, verify/v0.4-net001/.
### Forbidden scope
Common forbidden scope; ungated/bridge/host fallback; edits that change legacy Job gate behavior; Environment lifecycle/runner; Store/API/scheduler.
### JIT Execution Pack inputs
RT001@, ENV001@ merge SHAs; S3 slot holder; supported Linux worker tuple identity; material domains: node-agent runner/runtime, network job-gate/gate-runtime/gate-watchdog/compiler, contracts network/agent/environment modules.

## ENV002 — Environment Lifecycle

RISK=high; REVIEW=required; L3=YES (currentness/concurrency); FREEDOM=F1; EXECUTOR=Strong-capable prepares JIT kernel mapping; lower-cost LOCAL_BUILDER may implement; Strong-capable independent review. Branch slug `environment-lifecycle`.

### Context
Control-plane durable Environment domain service and additive Store for Environment, RuntimeOwner, EnvironmentOperation and Execution records: create, operation admission/exclusion, idempotent operation journal, restart reconstruction, logical Delete with tombstone and reference retention. It provides the transactional claim/CAS helpers that CHK002/RES001/RES002 compose; it does not run node commands, capture/restore, or orchestrate Release/Resume.
### Frozen PRD reference
§§3.3, 4.2, 4.3 (history retained), 4.5 items 1–3, 4.9, 6 (journeys 14, 16, 18).
### Frozen L2 reference
§4 table and constraints, §8 transition model, Delete protocol and failure/restart table, §11 migration/rollback (old binary refuses incompatible schema; no destructive down-migration).
### Frozen DAG reference
Wave 1 ENV002 row; ENV001 + CHK001 + RT003 + ALLOC001 -> ENV002; ENV002 -> ENV003; Environment lane; S1 slot.
### Dependencies
ENV001, CHK001, RT003, ALLOC001 completion identities.
### Contract
Store: Environment/RuntimeOwner/EnvironmentOperation/Execution tables per ENV001 records with constraints (one live owner, one active op, same-tenant membership, monotonic next checkpoint revision, unique idempotency key→input hash) in the S1 migration slot; schema version gate makes an older binary refuse.
create(principal, revision_id, workspace contract, compute/network defaults, request key): revision must be READY and visible to the principal (RT003); Environment CREATING + CREATE op + ConsumerReference(environment); requests allocation through ALLOC001 for owner generation 1; partial failure is tracked and its owned allocation recorded for cleanup. READY is committed only by commitReady(op token, verified owner/digest/root/enforcer facts) supplied by ENV003, under CAS.
claimOperation(env, kind, request key, input hash, expected state_version) in one transaction: tenant authorized, state admits kind (ENV001 admission matrix), no active op, live owner rules; same key+same input returns the existing op; same key+different input conflicts. completeOperation/advancePhase(op token, expected generation/owner/state_version, phase/result) is CAS-only.
Execution records: admit one execution at a time for READY idle; record fenced terminal/ambiguous facts delivered by ENV003; bounded history query.
Delete: claim DELETE (conflict with live op), fence admission, require an ownership-closure fact (exact allocation released via ALLOC001 or confirmed absence) before tombstoning; tombstone, live-reference removal and environment ConsumerReference removal are atomic; tombstoned Environments are hidden from normal listing and reject all claims/callbacks; physical purge state is PENDING/DEFERRED and reported truthfully.
Restart: reconstruct non-terminal ops as requiring owner/effect verification; no new writer authority until ENV003 reports the old writer fenced/quiescent; no automatic replay.
### Semantic kernel
ENV002-K1 |live owners(env)| ≤ 1 ∧ |active ops(env)| ≤ 1 at every commit.
ENV002-K2 admission(kind, state, active op) follows the ENV001 matrix exactly; transitional states reject Execute/Save/Release/Resume/Delete except as the matrix allows.
ENV002-K3 every phase/terminal write is CAS on (env, op token, generation, owner, state_version).
ENV002-K4 tombstoned(env) ⇒ every subsequent claim/callback/list (non-admin normal listing) rejects or hides.
ENV002-K5 READY commit requires all four verified facts (owner, actual digest = revision digest, root materialized, enforcer ready).
ENV002-K6 deleting an Environment never removes a revision still referenced by another consumer.
### Tests
ENV002-P1 create -> CREATING tracked with allocation; ENV002-P2 commitReady with full facts; ENV002-P3 same key same input returns same op; ENV002-P4 Delete idle READY with closure fact -> tombstone, purge PENDING; ENV002-P5 history listing; ENV002-N1 second concurrent op rejected; ENV002-N2 key reuse with different input conflicts; ENV002-N3 Execute during transition rejected; ENV002-N4 callback/claim after tombstone rejected; ENV002-N5 Delete with live op rejected; ENV002-N6 stale state_version CAS rejected; ENV002-N7 non-visible revision create rejected; ENV002-F1 crash/reopen at each op phase reconstructs without new writer; ENV002-F2 failed partial create keeps owned allocation tracked; ENV002-F3 old-binary schema refusal; ENV002-F4 v0.3 DB migration keeps Job/ref compatibility; ENV002-F5 revision referenced by another consumer retained after Delete.
### Failure handling
Common routing. Needing a codec, node command, provider call or release/resume sequencing here is a boundary violation -> stop.
### Implementation boundary
CP Environment domain service, Store tables/migration fragment, claim/CAS helpers, tests. No gateway/node handlers, Save codec/publication, Release/Resume orchestration, API routes, allocator internals, build engine.
### Acceptance evidence
L3 transition/admission/CAS matrix; exact-SHA Store/domain tests incl. crash/reopen and migration/rollback-refusal; compatibility with old serialized Job/ref rows.
### Allowed write set
CP Environment domain module(s), Environment Store tables/helpers/migration fragment (S1 slot), tests, focused ENV002 L3, verify/v0.4-env002/.
### Forbidden scope
Common forbidden scope; second scheduler; fake Job rows; codec; Release/Resume orchestration; gateway/runner; API/UI.
### JIT Execution Pack inputs
ENV001@, CHK001@, RT003@, ALLOC001@ merge SHAs; S1 slot holder; material domains: control-plane store/schema/migrations, RT003 service, ALLOC001 seam, contracts environment/checkpoint modules.

## ENV003 — Runtime Ownership / Fencing

RISK=high; REVIEW=required; L3=YES (fencing/concurrency); FREEDOM=F1; EXECUTOR=Strong-capable recommended; real Linux worker for quiescence tuple; Strong-capable independent review. Branch slug `runtime-ownership-fencing`.

### Context
Typed Environment agent command/result handling in the control-plane gateway and the node-agent Environment owner/command runner: capability negotiation, full-envelope fencing, one bounded execution at a time on the NET001 gated OCI adapter, logs/history, true quiescence, Environment allocation retained at command terminal, and initial Workspace Root seeding. It reports verified facts to ENV002; it does not own Save/Restore/Release/Resume.
### Frozen PRD reference
§§4.2, 4.3, 4.4 (Workspace Root exposure), 6 (journeys 6, 14), 11 (dedupe/fencing, side-effect/no-replay).
### Frozen L2 reference
§2 handleTerminal/runner rows, §4 envelope fields, §5 source-to-initial-workspace, §6 paragraphs 2–3 and 5, §8 failure/restart table (node/agent incarnation lost, old owner completion, CP restart), §11 capability negotiation ("never send unknown typed commands to an old agent").
### Frozen DAG reference
Wave 1 ENV003 row; ENV002 + NET001 -> ENV003; ENV003 -> CHK002, RES001, RES002, API002, WIR001, UX002; S2 and S3 slots (introduces both registries).
### Dependencies
ENV002 and NET001 completion identities (transitively ENV001, CHK001, RT001, RT003, ALLOC001).
### Contract
CP: typed Environment commands (prepare/materialize for an owner generation, execute) and results through a typed handler registry that CHK002/RES001/RES002 later extend; every result carries (env_id, generation, owner_id, agent_incarnation_id, op_id/execution_id, lease_id/epoch) and is admitted only if all match current ENV002 authority; mismatches are rejected and retained as evidence without mutation. Environment commands are sent only to agents advertising the Environment-ops capability, checkpoint contract version and gated-OCI tuple; legacy Job dispatch is unaffected.
Environment command terminal releases execution resources and gate (NET001 teardown) and never runs Job terminal allocation cleanup.
Node: an owner-local Workspace Root per owner, outside disposable Job scratch and never removed by Job finally-cleanup; node-local exclusion lock; one execution at a time; execution = NET001 launch with the root bound at /workspace and explicit argv/env/workdir; bounded private stdout/stderr refs; idle reported only after workload container + descendants reaped and gate teardown verified.
Create verification: owner, actual materialized digest, Workspace Root materialized (seeded from the validated source snapshot using CHK001 safe layout rules, or empty for prebuilt-only unless an authorized seed exists; never runs hooks/ENTRYPOINT) and enforcer capability ready, reported to ENV002 commitReady.
Agent restart/reconnect: a new incarnation revokes old execution authority; in-flight execution becomes interrupted/ambiguous; no process reattachment and no automatic replay of side-effect commands. Redelivered command for the same execution is deduplicated under v0.3 semantics.
### Semantic kernel
ENV003-K1 admit(result) ⇔ envelope = current(env).(generation, owner, incarnation, op/execution, lease epoch).
ENV003-K2 send(Environment command, agent) ⇒ agent capabilities ⊇ required Environment capabilities.
ENV003-K3 idle(env) ⇒ no owned workload process/container ∧ gate torn down ∧ execution terminal recorded.
ENV003-K4 Environment execution terminal ⇒ allocation unchanged.
ENV003-K5 incarnation change ⇒ prior execution authority revoked; outcome ∈ {interrupted, ambiguous}; never replayed.
ENV003-K6 seeding writes only within /workspace under CHK001 layout validation and executes nothing.
### Tests
ENV003-P1 execute in READY with stdout/stderr/exit/history; ENV003-P2 allocation retained after terminal; ENV003-P3 create seeds root from validated source; ENV003-P4 prebuilt-only create gives empty root; ENV003-N1 old generation/owner/token result after replacement rejected; ENV003-N2 redelivered command deduplicated; ENV003-N3 legacy/incompatible agent never receives Environment command; ENV003-N4 second concurrent execution rejected; ENV003-N5 mismatched lease epoch rejected; ENV003-N6 unsafe seed member rejected; ENV003-F1 agent restart mid-execution -> ambiguous, no replay; ENV003-F2 background child reaped and gate torn down before idle; ENV003-F3 operator/node loss reported unavailable, not RELEASED; ENV003-F4 legacy Job dispatch/terminal regression unchanged.
Real tuple: ENV003-P5 bounded OCI execution + quiescence on the supported Linux worker (NET001 tuple).
### Failure handling
Common routing. Any need to change generic Job runner semantics or allocator internals -> stop and route.
### Implementation boundary
CP Environment gateway handler module(s) + typed registry (S2), node-agent Environment owner/runner module(s) + node registry (S3), tests. No allocator/policy internals, Save/Restore codecs, Release/Resume orchestration, API/UI, Store schema beyond ENV002 helpers.
### Acceptance evidence
L3 envelope/fencing/capability matrix; exact-SHA protocol/runner/domain tests; real bounded OCI quiescence record; legacy regression; truthful-loss outcome evidence.
### Allowed write set
CP Environment-specific gateway handler/registry modules (S2), node-agent Environment owner/runner modules (S3), tests/fixtures, focused ENV003 L3, verify/v0.4-env003/.
### Forbidden scope
Common forbidden scope; broad generic Job runner rewrite; Job terminal semantics change; process reattachment; automatic replay; allocator/policy compiler internals.
### JIT Execution Pack inputs
ENV002@, NET001@ merge SHAs (+ transitive identities); S2/S3 slot holder; Linux worker tuple; material domains: control-plane agent-gateway/server, node-agent runner/runtime/agent loop, contracts agent/environment modules, NET001 adapter.

## CHK002 — Workspace Save

RISK=high; REVIEW=required; L3=YES (currentness/durability); FREEDOM=F1; EXECUTOR=Strong-capable recommended for publication kernel; lower-cost may implement codec mechanics; real Linux + storage tuple; Strong-capable independent review. Branch slug `workspace-save`.

### Context
Workspace capture codec (bounded PAX + canonical manifest per CHK001) on the node, immutable op-scoped object transport on the existing storage backends, and the CP Save service that composes ENV002 claim/CAS, ENV003 quiescence and a fenced atomic checkpoint/current publication. Save never releases compute.
### Frozen PRD reference
P4, P6, §§4.4, 4.5, 6 (journeys 4–9).
### Frozen L2 reference
§2 storage rows (FsBackend omits symlinks; development backend, no power-loss claim), §7 paragraphs 1–3, §8 Save protocol steps 1–4 and failure/restart rows, §10 U4/U5 (#107 H2/H3 limits), §11 Storage/SQLite delegation.
### Frozen DAG reference
Wave 1 CHK002 row; CHK001 + ENV003 -> CHK002; CHK002 -> RES001, API002, WIR001; Workspace lane; S1/S2/S3 slots.
### Dependencies
CHK001 and ENV003 completion identities (transitively ENV002 etc.).
### Contract
Tx1 (ENV002 claim): authorized tenant, READY idle, current owner, no other op; reserve next monotonic checkpoint revision (gaps allowed) and op token; SAVING.
Node: verify owner/incarnation/lease fence; close execution admission; prove quiescence (ENV003-K3); capture /workspace into private staging: walk without following symlinks and without crossing mount boundaries (foreign mounts excluded, not traversed); directories, regular files and symlinks (opaque target) recorded with relative path, type, ordinary POSIX mode, size/hash; socket/FIFO/device -> whole Save fails UNSUPPORTED_ENTRY with sanitized relative paths; quota overflow fails whole; excluded metadata (UID/GID, ACL/xattr, timestamps, hard-link identity) not recorded. Produce canonical manifest + PAX archive and hashes; upload to a unique op-scoped tenant key; completion = completed durable put verified by size+hash readback/commit boundary of the backing.
Tx2 on authenticated completion: verify descriptor/integrity, CAS (env, generation, owner, active op, state_version); insert immutable Checkpoint and move current pointer and finish op atomically. CAS failure publishes nothing; the uploaded object is a non-authoritative orphan.
Failure: prior current pointer and allocation retained; zero release calls; same request key returns the same op/result; no implicit recapture.
Storage: Fs backend for development tests with explicit non-claim; OSS backend with short-lived scoped credentials where a production durability claim is made.
### Semantic kernel
CHK002-K1 current(env) changes only in Tx2 together with checkpoint insert, after verified complete backing.
CHK002-K2 revision(new current) > revision(previous current); stale completion cannot regress.
CHK002-K3 Save failure ⇒ current unchanged ∧ allocation unchanged ∧ release calls = 0.
CHK002-K4 capture success ⇒ every entry ∈ {dir, regular, symlink}; any special entry ⇒ whole failure.
CHK002-K5 capture never follows a symlink or crosses a mount boundary.
CHK002-K6 object presence never implies currentness.
### Tests
Real Linux codec: CHK002-P1 nested dirs, text and binary files, executable bit, relative/absolute/dangling symlink representations; CHK002-P2 manifest canonical and hash-stable for identical trees; CHK002-N1 FIFO/socket/device -> UNSUPPORTED_ENTRY whole failure; CHK002-N2 outside-root sentinel and foreign mount not captured; CHK002-N3 quota overflow fails whole. Publication: CHK002-P3 C1 then C2 monotonic; CHK002-N4 overlapping Save rejected; CHK002-N5 Save while execution RUNNING rejected; CHK002-N6 stale CAS (generation bumped) publishes nothing; CHK002-F1 upload failure keeps C1 + allocation, release calls 0; CHK002-F2 kill between upload and Tx2 -> reopen: C1 current, orphan only; CHK002-F3 response loss -> same key returns same op; CHK002-F4 late completion after a newer current cannot regress.
Storage tuple: Fs dev backend required; OSS tuple when a production-transport claim is made (otherwise explicit non-claim).
### Failure handling
Common routing. Storage backing unavailable -> BLOCKED for that tuple, never a durability PASS. Process-death tests do not claim power-loss durability.
### Implementation boundary
Node capture codec module (S3 registration), storage op-scoped immutable transport extensions, CP Save service + Checkpoint table/publication transaction (S1) + handler registration (S2), tests. No restore, release/provider effects, autosave, dirty tracking, PV/snapshot.
### Acceptance evidence
L3 publication kernel mapping; exact-SHA codec/Store/storage tests; real Linux fidelity record; negative state/effect counters (release calls, pointer values); storage tuple identity and non-claims.
### Allowed write set
Node-agent capture module(s), storage transport adapter extensions, CP Save service + Checkpoint Store fragment, handler registration lines in S1/S2/S3 slots, tests/fixtures, focused CHK002 L3, verify/v0.4-chk002/.
### Forbidden scope
Common forbidden scope; restore/install; compute release; historical restore/rollback; GC automation; following foreign mounts.
### JIT Execution Pack inputs
CHK001@, ENV003@ merge SHAs; S1/S2/S3 slot holders; Linux + storage tuple; material domains: storage backends, node-agent Environment runner, control-plane store/gateway, contracts checkpoint module.

## CHK003 — Checkpoint Restore

RISK=high; REVIEW=required (archive safety); L3=YES; FREEDOM=F1; EXECUTOR=lower-cost LOCAL_BUILDER eligible after JIT pack with kernels (validator/extractor mechanics); real Linux tuple; Strong-capable independent review. Branch slug `checkpoint-restore`.

### Context
Verified private staging extraction and same-filesystem install of a pinned current checkpoint into a replacement owner's Workspace Root. Validation-first, never READY authority. RES002 composes it.
### Frozen PRD reference
P4, §§4.4, 4.6 (Resume rules; absent vs invalid checkpoint), 6 (journeys 4, 12, 13).
### Frozen L2 reference
§7 paragraph 4, §8 Resume protocol and "Restore partially extracted" failure row, §10 U4 (#107 H2 limits), §14 tar safety references.
### Frozen DAG reference
Wave 1 CHK003 row; CHK001 + RT003 -> CHK003; CHK003 -> RES002, API002, WIR001; Workspace lane ("Restore can proceed earlier"); S3 slot.
### Dependencies
CHK001 and RT003 completion identities. No dependency on CHK002.
### Contract
Input: pinned checkpoint descriptor, expected tenant/Environment/workspace contract version/revision platform (from RT003 record), target owner root location on the same filesystem.
Order: membership/version/platform compatibility check -> fetch archive+manifest into fresh private staging -> verify size+hashes before extraction -> validate every member (relative only, no `..`, no absolute, no duplicate, allowed types dir/regular/symlink only, no write through a symlink ancestor, quotas) -> extract directories and regular files, then symlinks -> apply modes -> re-verify the extracted tree against the manifest -> atomic same-filesystem install into the owner root -> remove staging.
Typed outcomes: INSTALLED{verified facts} | CHECKPOINT_MISSING | CHECKPOINT_CORRUPT | CHECKPOINT_WRONG_MEMBERSHIP | CHECKPOINT_INCOMPATIBLE | UNSAFE_MEMBER | QUOTA_EXCEEDED | STAGING_INTERRUPTED. "No current reference" is detected by the caller (RES002) and is distinct.
Never sets READY, never deletes or mutates the checkpoint, never leaves a partially installed root; cleanup is idempotent.
### Semantic kernel
CHK003-K1 extract only after hash/size verification and full member validation pass.
CHK003-K2 install ⇒ extracted tree ≡ manifest (paths, types, modes, sizes/hashes, link targets).
CHK003-K3 no filesystem write outside staging/target root; no write traverses a symlink.
CHK003-K4 any failure ⇒ target root unchanged ∧ staging removed ∧ checkpoint untouched.
CHK003-K5 failure classes are distinct and sanitized.
### Tests
Real Linux: CHK003-P1 restore of a CHK001 fixture tree with binary/exec/symlinks verified byte/mode/link exact; CHK003-P2 outside-root sentinel untouched; CHK003-N1 missing object; CHK003-N2 corrupt archive/manifest hash; CHK003-N3 wrong tenant/Environment membership; CHK003-N4 incompatible workspace version/platform; CHK003-N5 absolute/traversal/duplicate members; CHK003-N6 link-ancestor write attempt; CHK003-N7 special member; CHK003-N8 quota overflow; CHK003-F1 interrupted extraction leaves target unchanged and staging cleaned; CHK003-F2 repeated cleanup idempotent.
### Failure handling
Common routing. Storage unavailable -> BLOCKED tuple. Never "repair" a corrupt checkpoint or fall back to an older one (historical restore is out of scope).
### Implementation boundary
Restore validation/staging/install modules (node side, S3 registration), storage fetch usage, tests. No READY transition, allocation, Resume orchestration, rollback/fork, checkpoint deletion.
### Acceptance evidence
L3; exact-SHA Linux restore tuple; each invalid-input negative; staging cleanup evidence; non-claims (no power-loss/OSS claim unless run).
### Allowed write set
Node-agent restore modules (S3 registration), tests/malicious-archive fixtures (generated, public-safe), focused CHK003 L3, verify/v0.4-chk003/.
### Forbidden scope
Common forbidden scope; historical/rollback restore; generic storage platform; lifecycle READY; Save codec changes beyond CHK001-defined shared helpers.
### JIT Execution Pack inputs
CHK001@, RT003@ merge SHAs; S3 slot holder; Linux tuple; material domains: contracts checkpoint module, storage backends, node-agent Environment runner, RT003 record lookup.

TASK_PACK_REVISION=W1-R1
READINESS=REVIEW_CHECKPOINT_PENDING
IMPLEMENTATION_AUTHORIZATION=NO
