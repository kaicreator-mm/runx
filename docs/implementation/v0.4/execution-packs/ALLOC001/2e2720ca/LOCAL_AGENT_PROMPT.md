# ALLOC001 — Local Builder Prompt

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

**Do not execute this prompt from the DRAFT directory.** It becomes usable only after the Controller replaces all binding placeholders, validates the manifest, creates/updates `task/v0.4-ALLOC001-shared-allocation`, and emits a READY Builder dispatch on Issue #118.

When bound and dispatched, you are the ALLOC001 Builder. GitHub is the execution state database. Re-read Issue #118, the latest non-superseded dispatch, the bound `MANIFEST.yaml`, this prompt, the frozen WAVE1-R1 ALLOC001 Task Pack section, `AGENTS.md`, project overrides and the v0.4 dispatch protocol before touching code.

## Mission

Implement **Shared Allocation Adaptation** only: one allocation concern over the existing Scheduler / LeaseManager / PoolManager / Store, consumable by Generic Job and Environment, while keeping Generic Job behavior regression-identical.

You are not implementing Environment lifecycle, gateway Environment commands, checkpointing, API/UI, provider SDK changes, HA or advanced placement.

## Mandatory stop checks

Stop and report to the Controller if any of these is false:

1. Your dispatch is READY and assigned to your operator id.
2. Your branch and exact base match the bound manifest/dispatch.
3. ENV001 merged completion identity in the manifest matches live GitHub state.
4. The final merged ENV001 allocation exports named by the bound Implementation Map exist.
5. ALLOC001 is the current S1 holder before any edit to `store/schema.ts` or `store/sqlite.ts`.
6. Material paths have not drifted beyond the Controller-authorized currentness classification.

Never self-rebind a stale pack.

## Frozen semantics — do not reinterpret

- `ALLOC001-K1`: at most one live allocation per consumer kind/id/generation; effect-key acquire replay converges.
- `ALLOC001-K2`: provider effect intent durable before provider call; deterministic effect identity.
- `ALLOC001-K3`: exact owner/epoch release; ambiguity is not release success.
- `ALLOC001-K4`: restart restores live reservation truth without double counting.
- `ALLOC001-K5`: Generic Job placement/evidence/terminal release behavior stays regression-identical.

Every `ALLOC001-P1..P4`, `ALLOC001-N1..N4`, `ALLOC001-F1..F4` in `TEST_MATRIX.yaml` is mandatory.

## Read-only compatibility boundary

Do not edit:

- `packages/contracts/**`
- `packages/control-plane/src/agent-gateway.ts`
- `packages/control-plane/src/server.ts`
- `packages/control-plane/test/scheduler.test.ts`
- `packages/control-plane/test/leases.test.ts`
- `packages/control-plane/test/pool.test.ts`
- `packages/control-plane/test/gateway.test.ts`
- `packages/control-plane/test/fakes.ts` unless a later Controller-bound manifest explicitly authorizes it

The existing Job terminal path in `AgentGateway.handleTerminal()` remains the behavior to preserve, not the place to add Environment semantics.

## Required implementation sequence

### 1. Establish baseline

Before product changes, run/record the bound-base package and workspace test counts required by the Execution Contract. Restore any known snapshot EOL-only rewrite immediately.

### 2. Commit L3 before product-code implementation

Create `docs/implementation/v0.4/l3/ALLOC001_shared-allocation.md` with:

- consumer/live-allocation uniqueness matrix;
- fixed vs elastic durable allocation representation;
- acquire effect-key/write-ahead/restart matrix;
- release owner/generation/epoch/effect matrix;
- restart/accounting matrix;
- exact K/P/N/F -> test -> code seam mapping;
- explanation of how Job terminal stays unchanged without leaving false durable allocation truth;
- provider/fake non-claims.

If that design requires a forbidden file, stop instead of expanding scope.

### 3. Add ALLOC001-owned tests first

Create only the new tests authorized by the manifest:

- `packages/control-plane/test/allocation.test.ts`
- `packages/control-plane/test/allocation-restart.test.ts`

Encode all positive/negative/failure oracles before or alongside the minimum implementation needed to make them pass. Do not weaken existing tests.

Use existing `TestClock`, `FakeLeaseEngine`, `FakeOfferEngine`, `FakeProvider`, `makeNode`, `makeOffer`, `makeSpec`, `makeHarness` as read-only test dependencies.

### 4. Implement the shared allocation seam

Preferred focused new module: `packages/control-plane/src/allocation.ts`.

Reuse the existing authority:

- Scheduler for Job placement order/lifecycle adaptation;
- PoolManager for fixed-pool capacity mutation;
- LeaseManager for provider lease write-ahead/acquire/release;
- Store/SqliteStore for durable allocation truth.

Do not add a second scheduler, pool counter, provider state machine or database.

For elastic restart, preserve/reuse an existing live lease identity/epoch when the provider effect may have started. The existing provider token is derived from `lease_id + epoch`; do not silently mint a new token for the same uncertain in-flight effect.

For release, translate provider uncertainty into allocation-level `AMBIGUOUS`; never mark a row released without proof.

### 5. S1 Store fragment

Only while S1 is held:

- add the focused allocation DDL/index registration to the current shared Store registration seam;
- add the cohesive DAO fragment to `Store`/`SqliteStore`;
- make live-allocation/effect-key lookup and restart scan atomic/deterministic;
- use existing single-active SQLite authority;
- do not absorb later ENV002/CHK002/RT003 tables or helpers.

### 6. Preserve Job compatibility

Run the unmodified sentinel suites and inspect behavior, not only exit code:

- fixed pool first;
- pool-full -> Spot -> optional on-demand fallback exactly as before;
- placement evidence remains compatible;
- lease write-ahead and deterministic token still work;
- pool oversubscription guard still works;
- Job Completed/Failed/Cancelled returns pool capacity or releases the Job lease exactly as before.

An Environment reservation must survive command-terminal facts and must never be freed by a Job terminal path.

### 7. Failure handling

Implement the complete `FAILURE_MATRIX.yaml`. In particular:

- replay same effect -> same allocation;
- wrong owner/epoch -> zero release effects;
- unsupported platform/capacity/capability -> zero provider calls;
- crash/reopen -> same durable effect/lease when in flight;
- pool restart -> no double count;
- provider release timeout -> `AMBIGUOUS`, not `RELEASED`.

### 8. Final gates and evidence

On final tested code commit C run exactly:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/control-plane typecheck
pnpm --filter @ecf/control-plane test
pnpm typecheck
pnpm test
```

Final counts must be `>=` the recorded bound-base baseline.

Commit raw `.txt` output and `SHA256SUMS` under `verify/v0.4-alloc001/<run-id>/`. If E is the evidence-only commit, E may differ from C only inside that evidence directory. Never commit credentials, tokens, signed URLs, or the known EOL-only snapshot rewrite.

## Completion

Follow the dispatch's fixed terminal format on Issue #118. Report exact C/E SHA/tree, gate results/counts, K/P/N/F evidence mapping, write-set diff, provider non-claim, and `next_state=review-ready`. Do not merge, self-review, bind the pack, or start later tasks.
