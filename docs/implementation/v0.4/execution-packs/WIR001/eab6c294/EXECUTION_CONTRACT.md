# WIR001 Execution Contract — Production Composition Convergence

Status: **BOUND — pack `v0.4-WIR001-eab6c294-E1`** by zcode-kimi-ctrl-runx-v04 (#195) to `version/v0.4.0@eab6c294e638961d24fffb3c2bece0e468ab0838` (tree `409de44eaec6018e66ff5aa7c2fe39b702fd78f7`); `PACK_CURRENT` for dispatch `v0.4-WIR001-B1`. Q1–Q8 resolved (CONTROLLER_ADJUDICATION #110 comment 5991770935); `API002@eab6c294e638961d24fffb3c2bece0e468ab0838` bound. Historical draft status: DRAFT_NOT_BOUND — advisory only; superseded by this binding.

Status: **DRAFT_NOT_BOUND — advisory only; not a Builder authorization.**
Governing pack: W2-R1 §WIR001 (`docs/implementation/v0.4/task-packs/WAVE2-R1.md`, blob `2a55c8fc7c62051f5d8cf5f3348d5475950f9e42`) as amended by **AMENDMENT-A1 §B (W2-R2)** — where they differ, the amendment governs.
Analysis base: `version/v0.4.0@35cbb9970627f1bd2edda450aa9bd823b5241144` (tree `f8072d8df5a3e0847088ada2ce9b3b3dbc377e85`).

WIR001 is the **sole S5 holder** (root manifests/lockfile/tsconfig/vitest/CLI composition root, W1-R1 shared-file serialization). It is **implementation convergence only**: register owner-supplied adapters, services, typed handlers, routes and migrations in the existing composition roots; make capability/configuration explicit and fail-closed; introduce the serialized migration registry. **Business semantics stay with owner modules.**

## 1. The one rule that governs every edit

> WIR001 edits NO owner business logic. A semantic defect discovered in an owner module is routed to that owner (new authorized Builder work), never fixed silently in wiring (W2-R1 §WIR001 Failure handling).

"Owner module" = every module in `read_only_imports` (MANIFEST). WIR001 constructs, parameterizes, registers and observes them; it never rewrites their decision logic. If composition is impossible without changing an owner file, that is either an open question (Q1..Q8) or a routing note — the Builder stops with `TASK_PACK_DEFECT` instead of editing.

## 2. Composition graph WIR001 builds

Control plane (inside `createControlPlane`, via a composition helper — Q1-Q5 dependent):

```
SqliteStore (migration registry driver on open)
  └─ RuntimeRevisionService (RT003)   deps: store, backend=createBuildAdapter(...) [RT002],
  │                                        capability, verifier; replaces the injected-lookup-only
  │                                        registry as gateway runtimeRegistry (legacy lookup
  │                                        semantics preserved, agent-gateway.ts:490 projection)
  └─ AllocationManager (ALLOC001)     deps: store, leases, pool, offerEngine, placement config
  └─ EnvironmentService (ENV002)      deps: store, revisions=RT003, allocations=ALLOC001
  └─ EnvironmentAgentRegistry (ENV003) deps: store, environments=ENV002, gate=config.gate
  │                                     .registerRoutes(api, gateway.authenticate) — existing seam
  └─ CheckpointSaveService (CHK002)   deps: store, registry=ENV003 registry
  └─ ReleaseOrchestrationService (RES001) deps: store, registry, environments, allocator(release port)
  └─ ResumeOrchestrationService (RES002)  deps: store, registry, environments, allocator(resume port);
  │                                        worker.agent_incarnation_id resolver — Q6
  └─ API002 principal verifier + registerApplicationRoutes (PENDING_MERGE — Q5)
  └─ expose services on ControlPlane for API002/UX composition (additive fields)
```

Node agent (`main()`, entry composition only):

```
JobRunner (legacy, untouched) += ociGated (existing) += revisionLane resolver (NEW wiring —
  main.ts:216-219 explicitly defers it to WIR001/W2-R2 §B; resolver = RT003 projection lookup
  through the CP wire/typed channel that AMENDMENT-A1 §B capability-selected routing owns)
EnvironmentRunner (existing construction, main.ts:236-260)
  += registerCheckpointSaveCaptureHandler(...)   (method exists, environment-runner.ts:667 — never called in main.ts today)
  += registerCheckpointRestoreInstallHandler(...) (method exists, environment-runner.ts:753 — never called in main.ts today)
capability advertisement = environmentCapabilityFromOci(oci) (existing; the poll envelope carries it)
```

Admin/CLI:

```
ecf serve / ecf admin --dev (buildSystem, compose.ts:231-295): construct the new CP services,
  pass environmentService + runtimeRegistry + API002 gateway deps into createControlPlane
  (compose.ts:269-275 passes neither today — cp.environmentAgents is null in production).
ecf admin: map the assertion-channel secret env (API002 Q3-A deferral) into AdminServerConfig.
```

### Composition discipline (WIR001-K3)

The composition graph uses only owner ports. No feature module may be made to import an unrelated implementation package to bypass a port. Two known relative cross-package imports inside ENV003 owner modules (`environment-agent-registry.ts:33,42`, `environment-runner.ts:33,43` → `../../contracts/src/environment-command.ts`) are a K3 hygiene item, not a composition-graph edge — Q6 adjudicates whether WIR001 may normalize them.

## 3. Capability / configuration fail-closed matrix (WIR001-K1, WIR001-N1; L2 §11 rollback row)

Normative shape: **a missing or invalid required capability disables the NEW feature's admission with an explicit, stable, machine-readable reason — the legacy Job path keeps working.** Never a crash, never a silent fallback, never a weaker legacy downgrade of the new path.

| # | Capability | Config input (Q3) | Missing/invalid ⇒ | Legacy path kept |
|---|---|---|---|---|
| 1 | build | build backend group → `createBuildAdapter` + `RuntimeRevisionServiceDeps.backend/capability` | runtime build admission disabled, reason `build_backend_unconfigured` (typed); prebuilt registration per RT003 owner semantics unaffected | prebuilt-image Generic Job submit/execute unchanged |
| 2 | registry | registry credential ref (RT002 `resolveRegistryCredential` input) | build admission disabled, reason `registry_unconfigured` | unchanged |
| 3 | storage | existing `storage` config must be durable (fs/oss) for checkpoint-producing features; `mem` is non-durable | new Environment Save/Release admission disabled, reason `checkpoint_backing_not_durable` | Job artifacts on the same storage unchanged |
| 4 | network gate | `gate` (exists, `config.ts:152`, nullish today) — Environment commands always require gate intent | Environment execution admission disabled, reason `gate_intent_unconfigured`; no ungated Environment dispatch | legacy semantics exactly: gate absent = ungated legacy CP (config.ts:66-70); gated agents still refuse ungated assignments fail-closed |
| 5 | principal channel | assertion-channel secret/key-id both processes (API002 Q1-A) | API002 application routes fail closed (API001 `admitAdminControlPlaneAssertion` → `unavailable` when verifier null; API002-N6), reason `principal_channel_unconfigured` | legacy admin UI pages, legacy `/v1` routes, CLI unchanged |
| 6 | gated-OCI agent (A1 §B) | agent `ECF_GATED_OCI_HOLDER_IMAGE` (digest-pinned) + CP capability-selected routing | revision-backed Job to an incapable pool ⇒ typed fail-closed outcome, never dispatched (WIR001-N2b) | legacy prebuilt-Job dispatch/runtime selection byte-identical (WIR001-K6, NET001-K8) |

Every row: one negative test with the exact reason asserted (TEST_MATRIX N1-1..N1-6) and one companion positive proving the legacy path still works (F3/F4).

## 4. Migration registry design (WIR001-K2, F1, F2; L2 §11; PRD §11)

**Problem at base:** the only schema-version machinery is ENV002's single hard-coded gate — `ENV002_SCHEMA_VERSION = 1` (`sqlite.ts:1568`), `IncompatibleStoreSchemaError` (`:1571-1577`), `prepareCompatibleSchema` (`:1578-1594`): unversioned (v0.3) DBs are migrated additively in one `BEGIN IMMEDIATE` transaction by the monolithic `SCHEMA_SQL` (25 `CREATE TABLE IF NOT EXISTS` across all owners, `store/schema.ts`), then `SCHEMA_SQL` runs idempotently again in the constructor (`:1605-1616`). There is no ordered registry and no owner attribution.

**WIR001 design (Q1 Option A recommended):**

1. **One ordered registry** — new `packages/control-plane/src/store/migrations.ts`: `MIGRATIONS: readonly Migration[]` ordered strictly by `version`, each entry `{ version, owner, description, up(db) }` where `up` executes **additive** SQL only (`CREATE TABLE|INDEX IF NOT EXISTS`, additive columns via the existing patterns). No entry ever drops, rewrites or reinterprets existing state. No down-migration exists (L2 §11 line 263: "no destructive down-migration after new records are written").
2. **Exactly once, owner order** — registration is a static module-level list; a startup self-check throws `EcfError("internal")` on duplicate version or non-monotonic order (adversarial negatives DC-MN-MIG-*). Owner order = S1 merge order RT003 → ALLOC001 → ENV002 → CHK002; RES001/RES002/API002 contributed zero DDL (schema.ts diff `0fd7230a..35cbb997` empty; RES001 Q2 zero-DDL adjudication), so they appear only if a bind re-verification finds otherwise.
3. **Driver** — `prepareCompatibleSchema` consumes the registry: read `PRAGMA user_version`; `persisted > head` ⇒ `IncompatibleStoreSchemaError` (old binary refuses newer schema — unchanged semantics, WIR001-F2); `persisted < head` ⇒ apply pending entries in one transaction, set `user_version = head`; never lower `user_version`; never drop unknown state. Constructor ordering (single-active lock → gate → idempotent `SCHEMA_SQL`) unchanged.
4. **v0.3 startup (WIR001-F1)** — a v0.3 DB (tag `v0.3.0` = `52428a2`; 15 tables; `user_version=0`; v0.3 schema blob `069489bb1ca1c0b8dc3cbc588449e08f8b4dbf56`) opens, migrates additively to head in one transaction, preserves all v0.3 rows readable by the legacy paths. Fixture provenance is Q2 (constructed from the v0.3 blob recommended).
5. **Backup hint** — L2 §11: "back up existing single-active DB" before migration. The registry itself does not copy files; deployment docs/evidence record the backup step (no new CLI command — forbidden scope).

## 5. Capability negotiation wiring (WIR001-K4, K5; N2, N2b)

- CP side: `EnvironmentAgentRegistry` already satisfies capabilities at poll and dispatch (`environment-agent-registry.ts:271,286`); WIR001 composes the registry (requires `environmentService`) so it exists in production at all. A legacy agent never polls `/v1/agent/environment/*`; the legacy gateway has no Environment command path. N2 asserts the split end-to-end.
- Node side: `EnvironmentRunner.runOnce` re-verifies `environmentCapabilitySatisfies` before executing (`environment-runner.ts` runOnce); advertisement derives from the gated-OCI runtime (`environmentCapabilityFromOci`). WIR001 wires construction/registration — never edits the negotiation logic.
- Revision-backed Job lane (A1 §B): WIR001 wires the `revisionLane` resolver (`runner.ts:69-77` port, `main.ts:216-219` deliberately inert) so dispatch(revision-backed Job) happens only to gated-OCI-capable agents; with none, typed fail-closed (N2b). Executor semantics remain NET001's; lookup semantics remain RT003's.

## 6. Fixed semantics, boundaries and forbidden scope

- Kernels WIR001-K1..K6 and oracles P1..P3 / N1..N2b / F1..F4 are frozen from W2-R1 + A1 §B; the pack may narrow, never weaken.
- Forbidden: owner business-logic edits; new public CLI commands; UI pages; Product/L2/DAG/S0 contract edits; new scheduler/lease/IAM authority; P1 promotions; ungated/bridge/host/ProcessRuntime fallback; credentials/signed URLs in evidence.
- S0 packages/contracts: consumed, never edited (a needed contract change = TASK_PACK_DEFECT → Controller contract amendment).
- Root manifests: no new external dependency without a recorded owner-pack need (none recorded at base — Q8).
- P2 smoke mechanics depend on API002's merged operator routes (Q7/base evidence: `api.ts:116-290` has no Environment operator routes).

## 7. Failure routing (common rules apply)

invalid input → typed safe rejection; implementation defect → FAIL; required real environment (Linux gated tuple) unavailable → BLOCKED with command/exit/log, unit/fake evidence still required and is never a PASS of the real tuple; missing dependency (API002) → WAITING_DEPENDENCY, no dispatch; TASK_PACK_DEFECT / ARCHITECTURE_CONTRADICTION / EXECUTION_PACK_INVALID → Controller on #110 (copy on #128). Preserve frozen inputs and original evidence.
