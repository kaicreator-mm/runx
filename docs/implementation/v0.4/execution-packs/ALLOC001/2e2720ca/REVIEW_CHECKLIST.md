# ALLOC001 — Review Checklist

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

This checklist is for the future fresh independent exact-SHA review after Controller binding, Builder implementation and evidence publication. It is not a review result.

## A. Binding/currentness

- [ ] `MANIFEST.yaml` has no `<BIND_AT_ENV001_MERGE>` placeholder.
- [ ] `base_sha` and `base_tree` are exact live post-ENV001 integration identities.
- [ ] `dependency_completion` contains exact `RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4` and the actual merged ENV001 completion SHA.
- [ ] Final manifest validates against `schemas/execution-pack-manifest.schema.json` at ADS `88aa35a6ac6ceec859c7c1d9114828873842c0c5`.
- [ ] Task Pack reference is still `WAVE1-R1` blob `75326dcf0122d5b562929100955a2c6c5771b6af`.
- [ ] Controller confirmed ALLOC001 is current S1 holder and rebound/regenerated mappings after any prior S1 material change.
- [ ] Builder dispatch exact base/branch/pack matches the bound manifest.
- [ ] No material drift occurred between dispatch claim and implementation/review head without Controller authorization.

## B. Scope / provenance

- [ ] Product-code diff stays inside the bound allowed write set.
- [ ] `packages/contracts/**` unchanged by ALLOC001.
- [ ] `packages/control-plane/src/agent-gateway.ts` unchanged.
- [ ] `packages/control-plane/src/server.ts` unchanged.
- [ ] Existing sentinel tests are unchanged: `scheduler.test.ts`, `leases.test.ts`, `pool.test.ts`, `gateway.test.ts`.
- [ ] No provider SDK/lifecycle redesign, Environment lifecycle implementation, Spot autosave, HA or advanced placement entered scope.
- [ ] No fake forever-Job row was introduced for Environment ownership.
- [ ] L3 exists and was committed before product-code implementation began.

## C. Kernel review

### ALLOC001-K1
- [ ] Durable uniqueness or equivalent atomic authority proves at most one live allocation per `(consumer kind,id,generation)`.
- [ ] Same effect key + same immutable request converges on the same allocation.
- [ ] Same key + conflicting immutable input fails closed.

### ALLOC001-K2
- [ ] Durable allocation/provider effect intent exists before `LeaseEngine.acquire` is invoked.
- [ ] The existing LeaseManager write-ahead semantics remain intact.
- [ ] Restart reuses/reconciles an existing live lease identity/epoch when the provider effect may already have started.
- [ ] No second provider lifecycle state machine was introduced.

### ALLOC001-K3
- [ ] Release checks exact durable consumer/owner/generation/epoch facts.
- [ ] Wrong/stale owner produces `REJECTED_NOT_OWNER` with zero release effects.
- [ ] Provider uncertainty produces allocation-level `AMBIGUOUS`; durable state is not `RELEASED`.
- [ ] Repeating a proven release is idempotent and causes no second provider/capacity effect.

### ALLOC001-K4
- [ ] File-backed restart test proves fixed-pool Environment reservations survive.
- [ ] Aggregate pool CPU/memory accounting is identical before/after restart.
- [ ] Historical/released Job usage is not double-counted.
- [ ] Restart does not create a second provider resource for the same live effect.

### ALLOC001-K5
- [ ] Fixed pool remains first eligible placement stage.
- [ ] Spot and on-demand fallback semantics are unchanged.
- [ ] Existing Job placement evidence remains compatible.
- [ ] Existing Job terminal pool release and elastic lease release are unchanged.
- [ ] All read-only Job regression sentinels pass on final exact C.

## D. Oracle completeness

- [ ] P1 fixed-pool-first Environment reservation PASS.
- [ ] P2 elastic intent durable before provider call PASS.
- [ ] P3 Environment reservation survives simulated command terminal PASS.
- [ ] P4 exact release PASS.
- [ ] N1 duplicate acquire same effect key converges PASS.
- [ ] N2 wrong owner/epoch rejected with zero effect PASS.
- [ ] N3 unsupported capacity/capability/platform rejected before provider call PASS.
- [ ] N4 Job and Environment cannot share a reservation PASS.
- [ ] F1 crash/reopen same effect/no second instance PASS.
- [ ] F2 restart pool accounting no double count PASS.
- [ ] F3 provider release timeout maps to AMBIGUOUS PASS.
- [ ] F4 full existing scheduler/lease/pool (and mapped gateway terminal) regression suites pass unchanged.

## E. Store / S1 review

- [ ] Allocation state uses the existing Store/SQLite authority, not a new DB/file/cache authority.
- [ ] Shared DDL/index registration is additive and idempotent for existing databases.
- [ ] Live-allocation uniqueness/effect replay can be enforced atomically under the current single-active Store model.
- [ ] Allocation DAO and indexes support restart scan and exact effect/owner lookup.
- [ ] No blind recovery replay increments fixed-pool counters twice.
- [ ] S1 shared edits do not absorb ENV002/CHK002/RT003 concerns.

## F. Exact existing seam review

- [ ] Scheduler still owns Job queue/lifecycle and placement stage order.
- [ ] PoolManager remains sole fixed-pool capacity mutation authority.
- [ ] LeaseManager remains sole provider lease lifecycle authority.
- [ ] `leaseAcquireToken(lease_id, epoch)` semantics are unchanged.
- [ ] Existing `Store.findLiveLeaseByIdempotencyKey()` or an equivalent bounded helper is used to avoid fresh lease/effect creation after restart where a live intent exists.
- [ ] `AgentGateway.handleTerminal()` was not edited and Job terminal behavior passes its existing tests.

## G. Validation/evidence

- [ ] Bound-base baseline test counts were recorded before implementation.
- [ ] `pnpm install --frozen-lockfile` exit 0.
- [ ] `pnpm --filter @ecf/control-plane typecheck` exit 0.
- [ ] `pnpm --filter @ecf/control-plane test` exit 0.
- [ ] `pnpm typecheck` exit 0.
- [ ] `pnpm test` exit 0 with final counts `>=` bound-base baseline.
- [ ] Known `packages/network/test/__snapshots__/gateway-config.test.ts.snap` EOL-only rewrite is absent from committed diff.
- [ ] Raw outputs are committed under `verify/v0.4-alloc001/<run-id>/` with `SHA256SUMS` over committed blob bytes.
- [ ] Tested code commit C is identified; evidence commit E differs from C only under the ALLOC001 evidence directory.
- [ ] Fake provider evidence is explicitly labeled non-real-provider.

## H. Review result constraints

- [ ] Fresh Reviewer is independent from Builder/Controller and reviews the exact requested HEAD/tree.
- [ ] Reviewer does not infer real-provider/cloud PASS from unit/fake tests.
- [ ] Reviewer distinguishes Task PASS from v0.4 Version Closure/Release PASS.
- [ ] Any unmet frozen kernel/oracle is blocking; it is not waived by passing workspace tests.
