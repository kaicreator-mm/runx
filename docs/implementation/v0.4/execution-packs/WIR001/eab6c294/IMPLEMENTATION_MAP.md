# WIR001 IMPLEMENTATION MAP — PREPARATION DRAFT (base 35cbb997)

Status: DRAFT_NOT_BOUND. All anchors verified at `version/v0.4.0@35cbb9970627f1bd2edda450aa9bd823b5241144` (tree `f8072d8df5a3e0847088ada2ce9b3b3dbc377e85`). **Symbol-level identity is the anchor of record; line numbers are navigation aids** (RES001 BINDING precedent). At bind the Controller re-verifies every anchor against the live tree; symbol mismatch => STOP TASK_PACK_DEFECT. API002 surfaces are PENDING (Q5).

Legend: **[E]** exists at base (wired in production) · **[X]** exists at base but NOT wired in production · **[W]** WIR001 adds (composition only) · **[P]** PENDING on API002 merge.

---

## 1. CLI composition root — `packages/cli` (S5)

| Anchor | Status | Fact at 35cbb997 | WIR001 delta |
|---|---|---|---|
| `packages/cli/src/compose.ts:231-295` `buildSystem()` | [E] | builds registry → engines → storage → `createControlPlane(cpRaw, { offerEngine, leaseEngine, providers, storage, storageCredentialsFactory })` at **:269-275** | **[W]** construct RT003/ENV002/ALLOC001/CHK002/RES001/RES002 (+ API002 gateway [P]) and pass `environmentService`, `runtimeRegistry`, gateway deps; expose services for tests; warnings for disabled capabilities |
| `compose.ts:198-225` `controlPlaneConfig()` | [E] | maps a fixed CLI-config key set (deployment/homeRegion/agentSecret/dbPath/adminToken/storage/nodeImages/network/tuning) | **[W]** additive mapping of the new Q3 config groups (environments/build/principalChannel) |
| `compose.ts:268` `deepMerge(controlPlaneConfig(config), opts.controlPlane)` | [E] | test-injection override path | unchanged; production groups come from parsed config |
| `compose.ts:119-156` `buildStorage()` | [E] | fs/mem/oss backends | **[W]** durability classification feeding N1-3 (mem = non-durable) |
| `packages/cli/src/config.ts:136-155` `CliConfigSchema` | [E] | deployment/homeRegion/agentSecret/dbPath/adminToken/listen/providers/storage/allowOnDemandFallback/nodeImages/activeNodeImageRevision/woodpecker/network/verify/tuning/ssh | **[W]** additive keys: build (backend/staging/registry ref), environments capability flags, principalChannel (secret/key-id refs) — Q3 Option A |
| `packages/cli/src/commands/serve.ts:41-48` | [E] | `buildSystem` → `cp.api.listen` → `cp.start()` | **[W]** additive config pass-through only; lifecycle unchanged |
| `packages/cli/src/commands/admin.ts:87,132,152` | [E] | `buildSystem` for embedded dev CP; `createAdminServer` | **[W]** additive env/flag mapping for the assertion-channel secret (API002 Q3-A accepted deferral) |
| `packages/cli/src/commands/agent.ts` | [E] | delegates to `@ecf/node-agent` `main()` (env-driven) | **[W]** only if a new agent env var is introduced; `ECF_GATED_OCI_HOLDER_IMAGE` precedent already flows through env |
| `packages/cli/src/main.ts:14-15,34-35` | [E] | command registry (no new commands allowed) | unchanged |

**Gap summary (analyst Q2 of API002, confirmed here):** `createControlPlane` receives no `environmentService` (optional dep, `server.ts:53-54` "ENV003 internal lifecycle authority; API002/WIR001 may supply it later") ⇒ `cp.environmentAgents` is `null` in production (`server.ts:214-221`); `runtimeRegistry` never supplied ⇒ gateway revision lookup always `null` (`agent-gateway.ts:490`); `ReleaseOrchestrationService`/`CheckpointSaveService`/`ResumeOrchestrationService`/`EnvironmentService`/`AllocationManager`/`RuntimeRevisionService` are constructed **only in test files** (repo-wide grep at base).

## 2. Control plane — `packages/control-plane`

### 2.1 Composition root

| Anchor | Status | Fact at 35cbb997 | WIR001 delta |
|---|---|---|---|
| `src/server.ts:103-279` `createControlPlane(rawConfig, deps)` | [E] | store → nodeImages → jobs/pool/evidence/leases/gateway/scheduler/woodpecker/sweeper/catalog → `createApi` (:213) → `environmentAgents` only if `deps.environmentService` (:214-221) → `registerRoutes(api, gateway.authenticate)` (:222) | **[W]** additive deps fields + composition-helper invocation; every existing construction path unchanged; zero deleted lines outside touched blocks |
| `server.ts:39-57` `ControlPlaneDeps` | [E] | offerEngine, leaseEngine, providers?, storage?, clock?, storageCredentialsFactory?, `runtimeRegistry?` (:52), `environmentService?` (:53-54), catalogRefresher? | **[W]** additive optional fields (checkpointSave, release, resume, revisions, api002 gateway [P]) — strict-deps admission per owner precedents |
| `src/config.ts:120-163` `ControlPlaneConfigSchema` | [E] | incl. `gate: GateConfigSchema.nullish()` (:152), `storage` (:150) | **[W]** additive groups: build/environments/principalChannel (Q3); fail-closed admission reads the parsed config |
| `src/api.ts:116-290` `createApi` routes | [E] | health/jobs/leases/pool/node-images/catalog/woodpecker/agent routes — **no Environment operator routes** | unchanged (API002 owns its route module [P]) |
| `src/agent-gateway.ts:86,117,128,490` | [E] | legacy Job authority; optional `runtimeRegistry` lookup `this.runtimeRegistry ? (this.runtimeRegistry(job.spec.runtime) ?? null) : null` (:490) | unchanged code; **[W]** production now supplies the RT003 projection (legacy lookup semantics preserved) |

### 2.2 Owner services to compose (all [X] — constructed in tests only)

| Owner | Module / construction anchor | Deps (exact, at base) |
|---|---|---|
| RT003 RuntimeRevisionService | `src/runtime-revisions.ts:225` class; deps `:115-124` | `{ store, backend: BuildBackendResultPort, capability: BuildBackendCapability, verifier: RuntimeManifestVerifier, now?, operationId?, operationToken?, revisionId? }` — backend/verifier have no production instances (Q4); `createBuildAdapter` = RT002 port impl (`src/build-adapter/index.ts:40`, header :4 "Implements the merged RT001 BuildBackendResultPort") |
| ALLOC001 AllocationManager | `src/allocation.ts:212` class; deps `:56-64` | `{ store, leases, pool, offerEngine?, config?(homeRegion/allowOnDemandFallback/costSettings), clock? }` — leases/pool/offerEngine already exist in createControlPlane |
| ENV002 EnvironmentService | `src/environments.ts:168` class; deps `:72-87` | `{ store, revisions: RuntimeRevisionService, allocations: AllocationManager, now?, environmentId?, operationId?, operationToken?, ownerId?, executionId? }` |
| ENV003 EnvironmentAgentRegistry | `src/environment-agent-registry.ts:175` class; deps `:62-68`; constructed at `server.ts:214-221` only when environmentService supplied; `registerRoutes` call `server.ts:222` | `{ store, environments, gate?, now?, evidenceLimit? }`; capability satisfaction at `:271,:286` |
| CHK002 CheckpointSaveService | `src/checkpoint-save.ts:168` class; deps `:128-133` (strict keys `:127` `["store","registry","now","limits"]`) | `{ store, registry: EnvironmentAgentRegistry, now?, limits? }` |
| RES001 ReleaseOrchestrationService | `src/release-orchestration.ts:185` class; deps `:113-121` (strict keys, constructor `:193-215` validates) | `{ store, registry, environments, allocator: EnvironmentReleaseComputePort (exactly releaseEnvironment), now?, limits? }` |
| RES002 ResumeOrchestrationService | `src/resume-orchestration.ts` class (deps `:180-188`); `ResumeRequest.worker = {agent_incarnation_id}` `:186-193` "Composition-resolved identity of the NEW (replacement) worker (Q6/WIR001)" | `{ store, registry, environments, allocator: EnvironmentResumeComputePort, now?, limits? }`; **[W]** worker-identity resolver = Q6 |

### 2.3 Migration registry

| Anchor | Status | Fact at 35cbb997 | WIR001 delta |
|---|---|---|---|
| `src/store/schema.ts` (whole file, 488 lines, 25 `CREATE TABLE IF NOT EXISTS`) | [E] | monolithic `SCHEMA_SQL` for ALL owners | Option A: unchanged (idempotent post-helper). Option B (Q1): decomposed — needs Controller grant |
| `src/store/sqlite.ts:1568` `ENV002_SCHEMA_VERSION = 1` | [E] | single hard-coded version | **[W]** becomes registry head (name may move to migrations.ts; export kept for compat or additively re-exported) |
| `sqlite.ts:1571-1577` `IncompatibleStoreSchemaError` | [E] | newer-binary refusal | unchanged semantics (F2) |
| `sqlite.ts:1578-1594` `prepareCompatibleSchema(db)` | [E] | user_version read; >head refuse; unversioned/older ⇒ one `BEGIN IMMEDIATE` + `SCHEMA_SQL` + set version; ROLLBACK on error | **[W]** registry-driven: iterate pending entries from the new `src/store/migrations.ts`; same transaction/refusal semantics |
| `sqlite.ts:1600-1616` `SqliteStore` constructor | [E] | `PRAGMA foreign_keys` → single-active lock (file DBs) → `prepareCompatibleSchema` → idempotent `SCHEMA_SQL` | ordering unchanged |
| `src/store/migrations.ts` | — | does not exist | **[W]** NEW ordered registry (design: EXECUTION_CONTRACT §4); exactly-once self-check (DC-MN-MIG-1) |
| v0.3 fixture inputs | — | tag `v0.3.0` = `52428a2fdfac78abd11ed4f70525b49b9f71a49e`; v0.3 `store/schema.ts` blob `069489bb1ca1c0b8dc3cbc588449e08f8b4dbf56` (15 tables); v0.3 code writes no `user_version` | **[W]** test fixture (Q2) |

## 3. Node agent — `packages/node-agent` (entry composition only)

| Anchor | Status | Fact at 35cbb997 | WIR001 delta |
|---|---|---|---|
| `src/main.ts:154-281` `main()` | [E] | config → storage → runtime → client → accountant → mandatory host provisioning (fail-closed, :169-190) → gate → `JobRunner` (:207-235) → `EnvironmentRunner` only when `ECF_GATED_OCI_HOLDER_IMAGE` (:236-260) → reaper → `AgentLoop` | **[W]** wire the NET001 `revisionLane` resolver and the CHK002/CHK003/RES002 handler registrations; construction block edits only, no runner/agent logic |
| `main.ts:216-219` (comment) | [E] | "**NO revisionLane resolver is wired at this base**: no durable typed CP channel for revision-backed Jobs exists before WIR001 (W2-R2 §B owns capability-selected routing); inferring it from wire shape is forbidden by the pack, so the A1 branch stays inert in production" | **[W]** resolves this exact deferral (A1 §B; resolver port = `runner.ts:69-77` `RevisionBackedJobLane` + `ociGated` :77) |
| `src/environment-runner.ts:667` `registerCheckpointSaveCaptureHandler` | [E] | method exists; **never called from main.ts** | **[W]** register with the capture codec + op-scoped put authority (`checkpoint-capture.ts` `createCheckpointCapture`, `CheckpointPutAuthority` :108) |
| `src/environment-runner.ts:753` `registerCheckpointRestoreInstallHandler` | [E] | method exists; **never called from main.ts** | **[W]** register with the SEC1-narrowed `createCheckpointRestorer` port (`checkpoint-restore.ts`; package-internal staged-proof helpers unauthorized) |
| `src/environment-runner.ts` runOnce | [E] | capability re-verification before executing (`environmentCapabilitySatisfies`), incarnation check, duplicate-delivery cache | unchanged (K4 evidence) |
| `src/environment-runner.ts:150-171` `environmentCapabilityFromOci` | [E] | capability advertisement from the gated-OCI descriptor | unchanged; **[W]** ensures the composed runner advertises it |
| `src/oci-gated-runtime.ts` `OciGatedRuntime` | [E] | NET001 gated-OCI runtime (constructed in main.ts when holder image set) | compose only |
| `src/checkpoint-restore-command.ts` | [E] | RES002 node-local typed `checkpoint_restore_install` seam (mirror of CP schema; imports `CheckpointRestoreInstallCommandSchema` consumed at `environment-runner.ts:774`) | compose only |
| `src/index.ts` | [E] | package exports (checkpoint-capture/restore-command/environment-runner NOT re-exported) | unchanged unless composition requires an additive export (then also CLI dep edge unchanged — same package) |

## 4. Admin — `packages/admin`

| Anchor | Status | Fact at 35cbb997 | WIR001 delta |
|---|---|---|---|
| `src/server.ts:107-116` `AdminServerConfigSchema` | [E] | host/port/dbPath/controlPlaneUrl/controlPlaneAdminToken/reportsDir/bootstrapPassword/autoRefreshSeconds | **[P]** API002 adds assertion-channel fields (its Q3-A); **[W]** WIR001 passes them from CLI config at composition (commands/admin.ts) |
| `src/server.ts:423-455` `createAdminServer(configInput, runtime)` | [E] | parse → AdminStore → bootstrap fail-closed → CpClient(:440) → Fastify app → inline route registrations through :2528; returns `{app, store, config}` | **[P]** API002 adds `registerApplicationApiRoutes` additively (S4 first holder); WIR001 never edits admin server code — only the CLI-provided config/env |
| `src/cp-client.ts:20-103` | [E] | static `Bearer adminToken` transport (API002 Q1 evidence: NOT principal proof) | **[P]** API002 owns the signed-assertion client; WIR001 composes config only |
| `src/main.ts` (~2525-2545) | [E] | admin process entry: parse config/env → createAdminServer → listen | **[P]** API002 env mapping; WIR001 CLI-side pass-through only |

## 5. Root manifests (S5)

| File | Fact at 35cbb997 | WIR001 delta |
|---|---|---|
| `package.json` (root) | scripts `typecheck`/`test`/`test:watch`; devDeps typescript/vitest/@types/node; pnpm@10.15.1; node>=24 | unchanged unless bind finds a gap (Q8: none found) |
| `pnpm-workspace.yaml` | `packages/*` (all 11 packages registered) | unchanged unless bind finds a gap |
| `pnpm-lock.yaml` | covers every workspace dep edge (verified: cli→10 workspace deps; control-plane→contracts,network; node-agent→contracts,network; admin→contracts; network→contracts) | re-verified with `pnpm install --frozen-lockfile` at bind; edited only if an owner pack recorded a new dependency need (none at base) |
| `tsconfig.base.json` | single strict base config, NodeNext, noEmit, allowImportingTsExtensions; no project references | unchanged unless bind finds a gap |
| `vitest.config.ts` + `vitest.shared.ts` | `projects: ["packages/*"]` + shared defaults | unchanged unless bind finds a gap |

## 6. Capability negotiation map (K4/K5 anchors)

- CP dispatch gate: `environment-agent-registry.ts:271` (redelivery) and `:286` (per-agent `environmentCapabilitySatisfies(request.capability, required)` before enqueue).
- Node re-check: `environment-runner.ts` runOnce — throws on unadvertised required tuple.
- Legacy isolation: legacy agents use `/v1/agent/*` gateway routes only (`api.ts:262-290`); Environment routes are `/v1/agent/environment/*` (registry `registerRoutes`, `server.ts:222`); the legacy gateway has no Environment command path.
- Revision-backed Job lane: `runner.ts:69-77` ports (`revisionLane?`, `ociGated?`); A1 lane admission `runner.ts:103`+; lane branch `:289-295,:478-502` ("never falling back to an ungated or ProcessRuntime path (NET001-K7)").
- Advertisement source: `ECF_GATED_OCI_HOLDER_IMAGE` (main.ts:220-234, :236) → `environmentCapabilityFromOci`.

## 7. PENDING API002 surfaces (resolve at bind — Q5)

| Draft name (API002 pack placement) | Where it lands | WIR001 wiring |
|---|---|---|
| `packages/control-plane/src/application-gateway.ts` (`createApplicationGateway(deps)`) | CP principal-verification boundary implementing API001 `ApplicationAssertionVerifier` | **[W]** construct in the composition helper; register via the `registerRoutes` precedent into `createControlPlane` |
| `registerApplicationRoutes(api, ...)` | CP api registration following `environmentAgents.registerRoutes` (server.ts:222 precedent) | **[W]** invoked from the composition helper after `createApi` |
| `packages/admin/src/application-api.ts` + `registerApplicationApiRoutes(app, deps)` | admin S4 first-holder registration | **[P]** no WIR001 code; config/env pass-through from commands/admin.ts |
| assertion-channel config keys (AdminServerConfigSchema + ControlPlaneConfigSchema additions) | both processes' config | **[W]** CLI config → `controlPlaneConfig()` mapping + admin env mapping; fail-closed when absent (N1-5) |

## 8. Known hygiene item (Q6)

`packages/control-plane/src/environment-agent-registry.ts:33,42` and `packages/node-agent/src/environment-runner.ts:33,43` import `../../contracts/src/environment-command.ts` relatively, although `@ecf/contracts` re-exports the module (`packages/contracts/src/index.ts:24`). Owner-owned files; WIR001 touches them only under an explicit Q6-A grant.
