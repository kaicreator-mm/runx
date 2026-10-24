# runx v0.6.2 — Architecture Decisions and Task Concern Map

Status: FROZEN PLANNING — dispatchable only through native GitHub Issue dependencies and an exact-base execution handoff. No execution, Review, Validation or Release PASS is claimed by this document.
Baseline: `main@9b4328d76751d56bf54dc964034b34f816bd61a8`. Integration: `version/v0.6.2`.
Product authority: [SCOPE.md](SCOPE.md) (sole scope; this document only decides how the scoped work is shaped, never what is in scope).

## 1. Evidence basis of this document

This architecture record is based on **static/source evidence sufficient for planning**: reading the current sources and tests on the baseline tree, the v0.6.1 review findings that SCOPE Section 2 adopts, and the historical PRs referenced below as reusable inputs. Per the v0.6.2 scope decision, **no Research Demo is required** for this version: every change is a correction, hardening or bounded structural refactor of already-frozen v0.6 behavior, and each Task Pack carries its own acceptance and targeted gates. This document makes no behavioral claim that any test, gate or environment tuple has executed.

Reusable prior work is **content input only**: review PRs #535–#539 (Service lifecycle and SSH partials) may be re-read, re-derived and re-validated on new branches from the v0.6.2 baseline. Old PR SHAs, their review states and their CI results are **never merged, cherry-picked as evidence, or promoted to new-SHA PASS** (SCOPE Section 3: no reuse of old-SHA evidence as new-SHA PASS).

## 2. Preserved composition (unchanged shape)

- `packages/cli` remains the **composition root**. Feature packages must not import unrelated implementation packages to bypass contracts; T08/T11 internal extractions keep wiring composition-root-owned.
- Ports/adapters stay: providers (`provider-tencent`, `provider-aliyun`) implement adapter interfaces; storage backends (`fs`, `oss`, `mem`) sit behind `StorageBackend`; the network gate stays behind `GateRuntimeLike` (`packages/node-agent/src/gate.ts`); Woodpecker stays behind its HTTP client port (`packages/woodpecker/src/client.ts`). New monitoring/watchdog/supervisor surfaces are introduced as injected ports, not singletons.
- Package responsibilities and the pnpm workspace layout are unchanged. **No new package is created** in v0.6.2; all extractions are bounded internal modules inside the owning package. The prohibition on a catch-all `common/utils` package stands (SCOPE Section 3).

## 3. Architecture decisions for v0.6.2

### AD-1 — One public ExecutionSupervisor (T08, consumed by T11 boundaries)

`packages/node-agent/src/runner.ts` (job lane) and `packages/node-agent/src/environment-runner.ts` (environment lane) currently own two parallel lifecycle copies (prepare → launch → monitor → teardown → collect → report; the environment lane repeats its own teardown/idle accounting). v0.6.2 introduces **one shared ExecutionSupervisor** inside `packages/node-agent` that owns prepare, launch, monitor/heartbeat, abort/drain, verified teardown, collection and terminal reporting for both lanes; the job runner and environment runner become thin lane adapters supplying lane-specific ports (workload target, gate install, checkpoint hooks).

- The independent gate watchdog **runs as an independent OS process / independent system service — no same-process alternative**: the supervisor composes and supervises that service (start/stop/health), but the watchdog never shares the agent process, so killing the agent process (up to SIGKILL) leaves the watchdog alive to perform a verified cut once the heartbeat goes stale (verified cut = confirmed teardown of the gated workload, not a fire-and-forget signal). This is why the T08 pack touches `node-agent/src/main.ts` (composition) and the gate/supervisor port interfaces, and why its acceptance requires a real process-kill test.
- Descendant-process handling, environment stop/release/deadman drain and restart cleanup scoped to exact owned leftovers become supervisor policies, taking effect identically on both lanes.
- No behavior fork: lanes may differ only through port implementations, never through divergent lifecycle logic.

### AD-2 — Acquire recovery keeps the write-ahead lease as the single authority (T03)

The generic acquire/recovery correction stays anchored on the existing `Requested → Acquiring → Bound` write-ahead lease (`packages/control-plane/src/leases.ts`: `acquire()` and `resumeAcquire()` entry points). The recovery design is: a `LeaseManager`-level coordinator (the "AcquireCoordinator" role) that owns recovery/GC semantics for the recoverable lease states, transient-unknown outcome classification, ownership/currentness reconciliation and deadman installation **before** success; adapters (Tencent `clientToken` recovery in `packages/provider-tencent/src/lifecycle.ts`, Aliyun) must remain unable to represent resource-ID-less success at the adapter boundary. The sweeper (`packages/control-plane/src/sweeper.ts`) gains explicit recovery/GC coverage of previously abandoned states, and the scheduler/allocation/jobs admission path integrates the recovery reruns so a resumed `Acquiring` lease converges through normal admission instead of a side channel. No second idempotency mechanism, no new durable state machine. T05 applies the same stop-on-indeterminate/same-key rule to the CP Woodpecker elastic candidate loop (F-C08), so an unconfirmed first effect never authorizes a next candidate.

### AD-3 — SqliteStore splits into aggregate repositories behind one facade with one Unit of Work (T10)

`packages/control-plane/src/store/sqlite.ts` (`SqliteStore`) splits by aggregate (jobs/leases/agents/environments/runtime revisions/woodpecker/registry/audit) into repository modules behind the existing `SqliteStore` compatibility facade, with **one database handle and one Unit of Work/transaction authority**. Cross-aggregate atomic operations (CAS, single-active enforcement, tenant guards) move as whole units; they are never split across connections. This continues the v0.6.1 CQ03A/B extraction direction (records/row-codecs/errors already separated) without changing the schema head or the single-active store invariant (`test/store-single-active.test.ts`).

### AD-4 — createAdminServer splits by responsibility behind the facade (T09)

`packages/admin/src/server.ts` (`createAdminServer`) splits into composition, authentication/policy, domain routes and view modules while preserving the existing public facade (`app`, `store`, `config`, `readContext`) and all current routes/verbs/status codes. This formalizes the CQ05A/B/C registrar direction (`routes/read-context.ts`, `read-overview.ts`, `read-workloads.ts`, `read-operations.ts` already extracted); T09 completes composition/auth/mutation/views. Auth, CSRF, session and role policy remain owner-held in one auth module, not re-implemented per route. The admin correction chain is DAG-serialized **T01 → T06 (function-signature wiring only) → T09 (structural split)**; T06 never relocates logic and T09 starts from the merged T01+T06 HEAD.

### AD-5 — Shared wire schema for the Admin→CP application protocol (T02)

The invoke envelope gains **one shared canonical schema** in `packages/contracts` (extending the existing assertion codec home, `packages/contracts/src/application-assertion-codec.ts`), including a bounded canonical query representation. Query is authenticated inside the same assertion as method/path/body/tenant/role/operation under **domain-separated canonical signing** — no unsigned query side channel, and the existing no-query assertion vectors stay byte-identical. Assertion validity has a bounded maximum window with a bounded nonce retention; a caller-selected far-future expiry cannot extend retention (today the gateway derives retention from the caller-supplied expiry plus its own TTL — the fix caps both ends independently of the caller). Admin signer (`packages/admin/src/application-api.ts`) and CP verifier (`packages/control-plane/src/application-gateway.ts`) consume the same contracts module; verification authority stays CP-owned. The agent-facing runtime-revision read authority lives in the environment agent registry (`packages/control-plane/src/environment-agent-registry.ts`), which must enforce lease/tenant/visibility/READY instead of direct unrestricted Store reads.

### AD-6 — Neutral types/ports break runtime import cycles (T11)

`EnvironmentAgentRegistry` (`packages/control-plane/src/environment-agent-registry.ts`) reduces to coherent command/presence/bridge responsibilities; `ReuseObjectStore` (`packages/storage/src/reuse-store.ts`) and `GateRuntime` (`packages/network/src/gate-runtime.ts`) receive bounded internal extraction only where lifecycle ownership improves. **Both known runtime import cycles** (the registry/service-lifecycle cluster and the reuse-catalog/store cluster) are eliminated by depending on **neutral types/ports**: plain interfaces/types moved to the contracts package or dedicated neutral leaf modules, including minimal leaf-type movements out of `reuse-catalog.ts`, the necessary `store/` files, and `v06-service-lifecycle.ts`/`v06-service-start.ts` (import/type movement only). T10 owns store semantics; T11's store-adjacent edits are strictly neutral type/module movement. Never by adding a new shared implementation package and never by deep cross-package imports.

### AD-7 — Deep imports are replaced and guarded (T12)

Cross-package `../../contracts/src/...` deep imports (present across multiple `packages/*/src` trees: the control-plane `v06-*` cluster, `packages/cli/src/v06-ssh-session-fencing.ts`, and any further occurrences the guard sweep finds) are replaced with the public `@ecf/contracts` entrypoint, and a test-level import guard over all `packages/*/src` prevents recurrence. Because the affected files overlap the write sets of T03/T04/T07/T08, this mechanical replacement is **central wiring owned by T12** (after all source tasks merge), per the central-wiring pattern; sibling tasks must not introduce new deep imports.

### AD-8 — Prohibited shapes (standing)

- No `BaseProvider`/`BaseRuntime` inheritance hierarchies; provider/runtime commonality is expressed through ports and composition, not class inheritance trees.
- No catch-all `common/utils` module; shared code goes to `@ecf/contracts` only when it is a contract/wire schema, or stays package-internal when it is implementation detail. T05's contracts-owned Woodpecker env grammar/reserved-key policy is an example of the former: both the woodpecker package and the CP elastic/pool bootstrap must consume it instead of duplicating validation logic.
- No split that breaks SQLite atomicity or duplicates domain state machines; no new parallel lifecycle copies.
- No test weakening or deletion of required Linux coverage; no public SSH/EIP exposure from T07's composition work.
- Admin→CP summary/read semantics may distinguish failure from empty, but no admin capability is silently widened beyond the recorded CQ07 compatibility exception (storage-wide disk summary stays deployment-admin-only).

## 4. Task concern map (authoritative boundaries)

| Task | Primary concern | Main surfaces (baseline paths) |
| --- | --- | --- |
| T01 | Admin security fail-closed | `packages/admin/src/server.ts` (login `next` redirect, `/api/v1/summary`), `packages/admin/src/users.ts` (password hashing), `packages/admin/src/routes/read-operations.ts` |
| T02 | Application protocol + agent revision tenancy | `packages/contracts/src/application-api.ts`, `application-assertion-codec.ts`, `packages/admin/src/application-api.ts`, `packages/control-plane/src/application-gateway.ts`, `packages/control-plane/src/environment-agent-registry.ts` (revision-read authority), `agent-gateway.ts` (wiring) |
| T03 | Acquire/lease/provider recovery + GC + spotpick cache | `packages/control-plane/src/{leases,sweeper,scheduler,allocation,jobs}.ts`, `packages/provider-tencent/src/lifecycle.ts`, `packages/provider-aliyun/src/gc.ts`, `packages/spotpick/src/{offer-engine,lease-engine,sweeper}.ts` |
| T04 | Service lifecycle intent-binding | `packages/control-plane/src/v06-service-{lifecycle,start,stop,running-publisher,command-owner,control}.ts`, `packages/node-agent/src/oci-gated-runtime.ts` (#538 proof-retry) |
| T05 | Woodpecker + relay policy | `packages/woodpecker/src/{http,scaler,bootstrap,client,loop}.ts`, `packages/relay-npm/src`, `packages/relay-pypi/src` |
| T06 | Storage read-side bounds | `packages/storage/src/cache.ts` (tenant-scope eviction), `packages/storage/src/oss.ts` (TTL bounds), Admin read path (`routes/read-operations.ts`, `routes/read-workloads.ts`, `cp-client.ts`, `pages.ts`; `server.ts` signature-wiring only) |
| T07 | SSH/S3 revoke-fence trusted composition | `packages/cli/src/v06-ssh-*.ts` + `compose.ts` + `commands/serve.ts`, `packages/control-plane/src/v06-ssh-{grant-service,currentness}.ts`, `packages/network/src` watchdog/sweep ports |
| T08 | Worker execution supervision | `packages/node-agent/src/{main,runner,environment-runner,reaper,runtime,oci-gated-runtime}.ts`, supervisor + gate port modules, `packages/network/src/gate-watchdog.ts` (independent supervision), artifact bounds |
| T09 | Admin structure | `packages/admin/src/server.ts` + new internal modules, existing `routes/` registrars |
| T10 | Store structure | `packages/control-plane/src/store/{sqlite,store-contract,records,row-codecs,errors,schema,migrations}.ts` + new repository/UnitOfWork modules |
| T11 | Runtime structure | `packages/storage/src/reuse-store.ts`, `packages/network/src/gate-runtime.ts`, `packages/control-plane/src/{environment-agent-registry,reuse-catalog,v06-service-lifecycle,v06-service-start}.ts` (neutral type movement), store leaf types |
| T12 | Quality/CI/docs central wiring | `.woodpecker/*`, root + package `package.json` scripts, import guard tests (all `packages/*/src` deep imports), README/docs current matrix |

Detailed allowed/forbidden write sets per task: [TASK-PACKS.md](TASK-PACKS.md). Dependency edges and parallelism: [TASK-DAG.md](TASK-DAG.md). Gates/evidence rules: [VALIDATION.md](VALIDATION.md).

## 5. What this document does not decide

- It does not widen SCOPE; any discovered work outside a pack's concern routes to the controller.
- It does not qualify any real-environment gate: real cloud, privileged systemd, public ingress, multi-host and production deployment remain separate required environment tuples and are reported NOT_RUN/BLOCKED until actually executed with authority.
- It does not authorize dispatch; tasks become dispatchable only after the controller freezes this planning set and materializes native Issues with dependencies.
