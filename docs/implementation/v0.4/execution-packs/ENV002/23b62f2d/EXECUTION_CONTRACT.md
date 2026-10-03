# ENV002 — Environment Lifecycle Execution Contract

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

## Refresh R2

This refresh is bound for analysis to `version/v0.4.0@2ac9aa9ad593df35fea8a735ccd5fc8acf1547c9` (tree `c80f9ada8de9ec594cc156a0c78f3bef5822b38a`). It supersedes the assumptions in `prep/v0.4-ENV002` only as described below; the frozen W1-R1 kernels/oracles are unchanged.

| P1 assumption | R2 disposition | Live evidence |
|---|---|---|
| ALLOC001 was an unmerged predecessor whose final names had to be bound later. | **Changed.** ALLOC001 is merged as `9696f8353dc21ee6a93fa17ffcb9838e78893358`; ENV002 consumes the live `AllocationManager` / `EnvironmentAcquire*` / `EnvironmentRelease*` seam and existing `allocations` truth. | `packages/control-plane/src/allocation.ts:1-100`; `packages/control-plane/src/store/schema.ts:130-160`; `packages/control-plane/src/store/sqlite.ts:259-271` at `2ac9aa9...`. |
| S1 ordering was `RT003 -> ALLOC001 -> ENV002 -> CHK002`. | **Changed.** ALLOC001 is already in the analysis base; remaining serialized ownership is `RT003 -> ENV002 -> CHK002`. | `store/schema.ts:130-160` contains ALLOC001 before RT003 merge; Issue #122 P2 dispatch fixes the remaining order. |
| P1 could describe Store placement against a pre-ALLOC shared file. | **Changed materially.** The live `Store` already exposes allocation intent/read/update methods. ENV002 must append to that final ALLOC001 shape, not recreate allocation ownership. | `packages/control-plane/src/store/sqlite.ts:259-271`. |
| One Web Builder could safely edit all implementation files. | **Changed by project protocol.** Large shared S1 files are line-local local-builder writes; Web writes only new files/safe whole-file files. | `docs/implementation/v0.4/DISPATCH-PROTOCOL-v0.4.md:72-74` (§3b transport rule). |
| Kernel prose plus ordinary oracle tests were sufficient. | **Strengthened.** Every invariant/must-not must be enforced at an exported schema/type/constructor or inside the authoritative Store transaction, with direct-construction adversarial negatives. | `docs/implementation/v0.4/DISPATCH-PROTOCOL-v0.4.md:76-84` (§3c). |
| RT003 identifiers were available only from its earlier draft plan. | **Changed.** PR #148 source shape is now concrete. Dispatch-pinned `f9379de...` and observed current `737d31d...` differ only in RT003 tests/fixtures/evidence, so source identifiers are usable for this draft but remain `23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`-checked. | PR #148: `packages/control-plane/src/runtime-revisions.ts` (`RuntimeRevisionService.getRevision/addConsumerReference/removeConsumerReference/getPurgeEligibility`); `store/sqlite.ts` RT003 Store methods; `store/schema.ts` runtime_* tables. |
| Schema compatibility might be supplied by a predecessor. | **Still open, now narrowed.** Neither live ALLOC001 nor observed RT003 source adds a compatibility version gate; ENV002 must extend the single SQLite startup path using one mechanism, not create parallel migration authority. | Live/observed constructors still acquire the file lock and execute `SCHEMA_SQL` directly. |

Non-stale authority: ENV001/CHK001 contracts, ENV002 K1–K6, P1–P5, N1–N7, F1–F5, and the concern boundary remain exactly W1-R1.

## 1. Authority and outcome

Implement one control-plane Environment lifecycle concern under frozen W1-R1 authority. Provide durable Environment, RuntimeOwner, EnvironmentOperation and EnvironmentExecution state plus transactional admission/CAS helpers. Consume merged ENV001, CHK001, RT003 and ALLOC001 authority; do not redefine them.

The exact execution identity, RT003 completion SHA, bound base SHA/tree and S1 ownership are Controller-bound values in `MANIFEST.yaml`. Any unbound placeholder, changed RT003 source identity, material target drift or S1 collision at claim time is `PACK_STALE_MATERIAL` / `EXECUTION_PACK_INVALID`; an executor must stop rather than redesign locally.

## 2. Frozen semantic kernel

The following predicates are copied unchanged from W1-R1 and are normative:

- **ENV002-K1** `|live owners(env)| ≤ 1 ∧ |active ops(env)| ≤ 1 at every commit.`
- **ENV002-K2** `admission(kind, state, active op) follows the ENV001 matrix exactly; transitional states reject Execute/Save/Release/Resume/Delete except as the matrix allows.`
- **ENV002-K3** `every phase/terminal write is CAS on (env, op token, generation, owner, state_version).`
- **ENV002-K4** `tombstoned(env) ⇒ every subsequent claim/callback/list (non-admin normal listing) rejects or hides.`
- **ENV002-K5** `READY commit requires all four verified facts (owner, actual digest = revision digest, root materialized, enforcer ready).`
- **ENV002-K6** `deleting an Environment never removes a revision still referenced by another consumer.`

§3c enforcement rule: K1/K3/K4/K5/K6 are enforced inside exported Store transaction methods (and public schemas where shape constraints apply); K2 delegates to the frozen `admitEnvironmentOperation(...)` predicate and the Store transaction rechecks current durable state. A caller cannot bypass an invariant by skipping a helper.

## 3. Service boundary

Web-owned new module: `packages/control-plane/src/environments.ts` (or cohesive new files under `environments/**`). It uses injected `Store`, merged `RuntimeRevisionService`, merged `AllocationManager`, clock and deterministic id/token factories.

HTTP authentication/parsing, agent transport, node commands, checkpoint capture/restore, Release/Resume orchestration, scheduler replacement, provider calls and production CLI composition are outside ENV002.

### 3.1 Create

`create(principal, revisionId, workspaceContract, compute, network, requestKey)`:

1. ask merged RT003 `getRevision` for a visible READY revision; absence/not-visible rejects before durable Environment/effect creation;
2. derive deterministic immutable request hash and Environment/op/effect identities;
3. `Store.claimEnvironmentCreate(...)` performs, in one `BEGIN IMMEDIATE` transaction, idempotency check plus CREATING Environment + CREATE operation + exact environment `RuntimeConsumerReference` insertion; same key/same input replays, same key/different input conflicts;
4. outside the SQLite transaction call ALLOC001 `AllocationManager.acquireEnvironment(...)` once with the deterministic effect key;
5. persist the observed allocation/effect via full-fence `recordEnvironmentAllocation(...)`; a partial/ambiguous result remains durable truth;
6. never synthesize a Job row and never replay an allocation automatically after restart.

### 3.2 Operation admission and progression

`claimOperation(env, kind, requestKey, inputHash, expectedStateVersion)` performs tenant/tombstone/current-state/active-op checks in one Store transaction. Service obtains the ENV001 `admitEnvironmentOperation(...)` verdict; Store re-reads the current Environment and refuses if durable state no longer matches that admitted tuple. Same key+same input returns the existing operation; same key+different input conflicts.

`advancePhase` / `completeOperation` are Store CAS methods. Every mutation matches environment id, operation id/token, generation, owner when required, and `state_version`. A test must independently vary each fence dimension and prove zero mutation.

### 3.3 READY commit

`commitReady(...)` accepts a typed verification object only. One Store transaction proves current non-tombstoned CREATE operation, current owner/allocation identity, RT003 revision currentness, actual manifest digest equality, root-materialized=true and enforcer-ready=true. Missing/false/unknown facts are rejected at the exported input schema/constructor before or inside the transaction. The transaction creates/activates exactly one live RuntimeOwner, updates Environment READY/current owner/state version, and completes CREATE atomically.

### 3.4 Execution records

For READY idle non-tombstoned Environment, admit at most one live execution (`ACCEPTED|STARTED`) in a Store transaction and persist exact `(env_id, execution_id, op_id, owner_id, generation, agent_incarnation_id)` plus immutable spec/private output refs. ENV003 later supplies terminal/ambiguous facts; callback recording uses the full K3 fence and cannot release Environment allocation. History is tenant-authorized and hard-bounded.

### 3.5 Delete/tombstone

Delete claim uses ENV001 admission and active-op exclusion. ENV002 does **not** release allocation. Finalization accepts only a typed ownership-closure fact derived from ALLOC001: exact allocation RELEASED or positively confirmed absence when no allocation was ever attached.

One Store transaction then rechecks full DELETE fence, tombstones the Environment, ends live owner as applicable, removes exactly this Environment's RT003 consumer-reference row, finishes DELETE and records physical purge truth as `PENDING|DEFERRED`. It never deletes a RuntimeRevision or other consumer reference. Normal listing hides tombstones; every later claim/callback mutates zero rows.

### 3.6 Restart/reconstruction

File-backed reopen returns non-terminal operations as `requires_verification`; the durable Store grants no new writer and calls no external effect. Exact allocation/effect/owner identities survive. ENV003 must later provide positive fence/quiescence facts before writer authority changes.

## 4. Store / migration contract and transport split

### Web writes

Web Builder may create only new Environment service files, new tests/fixtures and focused L3. It must not replace `store/schema.ts` or `store/sqlite.ts` and must not edit package/root indexes.

### Local S1 writes

Local builder applies only additive line-local changes specified by `IMPLEMENTATION_MAP.md` to the **post-RT003 merged** `store/schema.ts` and `store/sqlite.ts`. Builder-attributable `git diff --numstat` for both shared files must show zero deleted lines. If an exact anchor is absent or RT003 merged names differ, stop `PACK_STALE_MATERIAL`; do not guess.

Required durable tables: Environment, RuntimeOwner, EnvironmentOperation and EnvironmentExecution, with database-backed one-live-owner / one-active-op / one-live-execution / idempotency constraints. Reuse RT003 `runtime_consumer_references`; reuse ALLOC001 `allocations`.

Schema compatibility uses a single `PRAGMA user_version` authority in the existing startup path. After the existing single-active file lock is acquired and **before normal service use**, reject `persisted_version > supported_version`. For supported older/unversioned DBs, apply additive `SCHEMA_SQL` migration transactionally then advance user_version. Never lower user_version, drop unknown state or destructive-down-migrate. The existing `SCHEMA_SQL` call may remain idempotent after the compatibility helper so local editing can remain additive/zero-delete.

All claims/CAS/READY/tombstone/reference mutations are short `BEGIN IMMEDIATE` transactions. No ALLOC001/provider/node/storage effect runs inside a SQLite transaction.

## 5. Direct-construction adversarial requirement

`TEST_MATRIX.yaml` contains at least one public/direct adversarial case for every K1–K6 and every must-not boundary. Required pattern: construct/call the exported surface directly, bypass service convenience helpers where possible, then assert the Store/schema itself rejects or produces zero unauthorized mutation. Happy-path fixtures or helper-only validation do not satisfy §3c.

## 6. Real-environment gates and fixture lifecycle

Core ENV002 correctness is SQLite/domain behavior; no cloud tuple is authorized.

- File-backed persistence suites set `RUNX_ENV002_FILE_SQLITE=1`; each `describe` creates its own private temp directory/database and closes/removes it in `afterAll`. F1/F3/F4 may never use `:memory:`.
- Routed WSL local validation sets `RUNX_ENV002_WSL_ROOT=1` and records `id -u`, `uname -s`, Node and pnpm versions before gates. Root is an environment fact, not a product claim.
- Optional delegated RT003 integration smoke may run only when both `RUNX_ENV002_RT003_DOCKER=1` and `RUNX_TEST_REGISTRY_URL` are present. Each describe owns its registry/repository namespace and containers/network. Any nested daemon uses an isolated user-defined bridge network; `--network=host` / host networking is forbidden. Absence is SKIP/non-claim, not ENV002 failure because registry behavior belongs to RT003.
- No test fixture persists credentials, signed URLs or private registry data in GitHub evidence.

## 7. Required gates/evidence

Tests carry exact `ENV002-*` IDs. After combined Web + local S1 code commit C, `other:local-validator-01` runs in a clean routed WSL checkout:

1. `pnpm install --frozen-lockfile`
2. `pnpm --filter @ecf/control-plane typecheck`
3. `pnpm exec vitest run --project @ecf/control-plane`
4. `pnpm typecheck`
5. `pnpm test`

Final counts must be >= Controller-recorded binding baseline. Evidence commit E may touch only `verify/v0.4-env002/**` and binds C/tree/host/commands/exits/counts. Neither Web nor local Builder claims validator PASS. A fresh Strong-capable Web Reviewer reviews exact E (or exact C if no evidence commit).

## 8. Stop conditions / forbidden scope

Stop instead of widening scope if implementation requires: `packages/contracts/**` edits; allocator internals; provider calls; gateway/runner/agent handlers; node commands; checkpoint codec/publication; Release/Resume sequencing; API/UI; second scheduler; fake Job rows; root manifests/lockfile; build engine; registry deletion; automatic effect replay; HA/multi-active semantics.

A missing RT003 identifier, S1 collision, inability to express required atomicity in the existing Store, or need to delete/replace shared-file content outside the mapped additive anchors is `EXECUTION_PACK_INVALID` / `TASK_PACK_DEFECT` for Controller adjudication.
