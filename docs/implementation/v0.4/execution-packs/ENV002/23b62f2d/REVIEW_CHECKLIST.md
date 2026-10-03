# ENV002 independent review checklist — R2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Reviewer is a fresh Strong-capable ChatGPT Web context that did not build ENV002. Review exact candidate SHA/tree against the Controller-bound base and full diff. Builder/Validator summaries are evidence pointers, never PASS authority.

## Identity / authority

- [ ] Candidate HEAD/tree, bound base SHA/tree, task branch and PR base are exact/current.
- [ ] Manifest contains no `<BIND_AT_RT003_MERGE>` placeholder and validates against the pinned ADS schema.
- [ ] Completion identities are exact ENV001, CHK001, merged RT003 and ALLOC001.
- [ ] ALLOC001 merge identity is `9696f8353dc21ee6a93fa17ffcb9838e78893358` unless Controller records a successor authority; RT003 source names were rebound to its actual merge.
- [ ] S1 remaining order is RT003 -> ENV002 -> CHK002; ENV002 did not pre-implement CHK002.
- [ ] Frozen W1-R1 Task Pack / PRD / L2 / DAG identities match; no lower artifact changed public semantics.

## Transport / write-set mechanics

- [ ] Web Builder changed only new `environments*`, tests/fixtures and L3 files; it did **not** replace `store/schema.ts` or `store/sqlite.ts`.
- [ ] Local S1 builder changed only `store/schema.ts` / `store/sqlite.ts` for S1 and used the mapped anchors.
- [ ] `git diff --numstat <local-s1-parent>..<code-C> -- packages/control-plane/src/store/schema.ts packages/control-plane/src/store/sqlite.ts` shows **0 deleted lines** attributable to ENV002 local S1 work.
- [ ] No `packages/contracts/**`, `src/index.ts`, root/package manifests, gateway, runner, API/UI files changed.
- [ ] `schema.ts` adds exactly the four ENV002 authority tables plus indexes/TABLES entries; no duplicate allocations/runtime reference table.
- [ ] `sqlite.ts` adds a single compatibility path and ENV002 Store methods; no second persistence implementation.

## §3c exported-surface enforcement

- [ ] Every K1–K6 row has a direct-construction adversarial test from `TEST_MATRIX.yaml`.
- [ ] Direct tests bypass `EnvironmentService` where possible and call the Store/public schema/constructor directly.
- [ ] **K1:** direct second active-op and second-live-owner constructions are rejected by transaction/index authority.
- [ ] **K2:** service uses exact `admitEnvironmentOperation(...)`; Store rechecks current durable state so a stale precomputed admission cannot commit.
- [ ] **K3:** op-token, generation, owner and state-version are independently falsified; each produces zero mutation.
- [ ] **K4:** direct claim/READY/execution callbacks after tombstone reject and normal list hides, including after reopen.
- [ ] **K5:** READY success input is positive-only for root/enforcer; runtime-forced omitted/false/mismatched-digest variants fail closed at exported/Store boundary.
- [ ] **K6:** direct delete with two references removes only exact Environment reference; other reference and revision remain.
- [ ] Must-not fake-Job, no replay and no external-effect-in-transaction direct cases are present and pass.

## Frozen P/N oracles

- [ ] ENV002-P1 create -> CREATING tracked with allocation.
- [ ] ENV002-P2 commitReady with full facts.
- [ ] ENV002-P3 same key/same input returns same op.
- [ ] ENV002-P4 idle READY Delete + closure -> tombstone, purge PENDING.
- [ ] ENV002-P5 bounded deterministic history.
- [ ] ENV002-N1 concurrent op rejected.
- [ ] ENV002-N2 key reuse/different input conflicts before effect.
- [ ] ENV002-N3 Execute during transition rejected through ENV001 matrix.
- [ ] ENV002-N4 tombstone callbacks/claims reject.
- [ ] ENV002-N5 Delete with live op rejects.
- [ ] ENV002-N6 stale state_version rejects.
- [ ] ENV002-N7 non-visible/non-READY revision rejects before durable effect.

## Failure / migration oracles

- [ ] ENV002-F1 each relevant non-terminal phase survives file-backed close/reopen with no new writer/effect.
- [ ] ENV002-F2 partial Create keeps exact allocation/effect durable and reconstruction calls allocator zero times.
- [ ] ENV002-F3 newer `PRAGMA user_version` throws `IncompatibleStoreSchemaError` without lowering/dropping state.
- [ ] ENV002-F4 v0.3 fixture migrates additively; Job/ref meaning preserved; ENV002 tables start empty.
- [ ] ENV002-F5 another consumer reference retains revision after Environment Delete.
- [ ] F1/F3/F4 actually use file-backed DBs, close old handles and reopen; `:memory:` is not accepted.
- [ ] Version advance occurs only after successful additive DDL; no destructive/down migration exists.

## Transaction / cross-concern boundaries

- [ ] `claimEnvironmentCreate` inserts Environment + CREATE op + exact RT003 consumer reference atomically.
- [ ] ALLOC001 `acquireEnvironment` call occurs **outside** SQLite transaction, then exact result is CAS-recorded.
- [ ] `commitEnvironmentReady` re-reads exact RT003 revision and ALLOC001 allocation/current owner facts in the transaction.
- [ ] Execution terminal path never changes allocation state.
- [ ] `finalizeEnvironmentDelete` validates ALLOC001 closure but does not orchestrate release.
- [ ] Delete removes only exact `(tenant, revision_id, environment, env_id)` consumer row and never deletes RuntimeRevision.
- [ ] Restart/reconstruction is read/fence only: no provider/allocator/node/storage call.
- [ ] No codec, node command, gateway, Release/Resume sequencing, provider or registry-GC behavior is present.

## Schema / anchor hygiene

- [ ] ENV002 tables are inserted after merged RT003 runtime reference DDL at the Controller-bound anchor.
- [ ] Partial unique indexes enforce one live owner, one active op, one live execution at database authority.
- [ ] `EnvironmentReadyFacts` (or equivalent bound name) cannot represent successful false root/enforcer facts.
- [ ] Constructor keeps existing single-active file lock before compatibility/migration work.
- [ ] Compatibility helper rejects `persisted > supported`; for old DB it wraps `SCHEMA_SQL` + `PRAGMA user_version` in one transaction.
- [ ] Existing post-helper `this.db.exec(SCHEMA_SQL)` remains idempotent or Controller explicitly approved an equivalent zero-delete shape.
- [ ] RT003/ALLOC001 existing methods/DDL were not renamed or duplicated by ENV002.

## Real-environment / fixture discipline

- [ ] File-backed suites run under `RUNX_ENV002_FILE_SQLITE=1`; every describe owns and removes its temp fixture.
- [ ] Routed validator evidence records `RUNX_ENV002_WSL_ROOT=1`, `id -u`, `uname -s`, Node and pnpm versions.
- [ ] Optional Docker/registry smoke runs only with both declared gates; absence is a SKIP/non-claim.
- [ ] Every Docker/registry describe owns containers/network/repository namespace and tears all down.
- [ ] Nested daemons never use host networking; no `--network=host`, host socket leakage or committed credential.

## Evidence / gates

- [ ] L3 maps exact merged RT003/ALLOC001 interfaces, DDL, CAS predicates, transport owners and every K/P/N/F/DC ID.
- [ ] Builder self-review report maps every checklist + kernel/oracle to code location and test name.
- [ ] Code commit C is exact; any evidence commit E changes only `verify/v0.4-env002/**`.
- [ ] `pnpm install --frozen-lockfile`, control-plane typecheck/vitest, root typecheck and root tests all exit 0 at >= binding baseline.
- [ ] Test names contain exact ENV002 IDs; failures/evidence contain no secrets.
- [ ] No cloud/provider/registry durability claim is inferred unless the exact optional tuple was actually run and explicitly scoped.

## Verdict discipline

Any P0/P1, gate/evidence failure, frozen kernel/oracle violation, stale identity, out-of-write-set change, missing direct-construction enforcement, S1 collision, shared-file destructive overwrite or migration/currentness defect is blocking. Apply project §3d for P2/P3/follow-up handling. Reviewer never repairs, merges or broadens scope.
