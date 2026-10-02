# RT003 review checklist — OCI Digest / Provenance Binding

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@2189c48459ec954fcc11a1aea701fa0d8b20445d`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Use only after the Controller replaces every `<BIND_AT_RT002_MERGE>` placeholder and records the bound exact base/tree + RT002 completion identity. A reviewer encountering an unbound DRAFT must return PACK_INVALID/BLOCKED, not review it as executable work.

## Authority / currentness

- [ ] Candidate PR targets `version/v0.4.0` and exact reviewed HEAD/tree are recorded.
- [ ] Task Pack is exactly W1-R1 §RT003 at `b418ca97edda627557426fefdc7db75162f69424`, blob `75326dcf0122d5b562929100955a2c6c5771b6af`.
- [ ] Dependency completion includes `RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4` and the actual merged `RT002@<40-hex>`.
- [ ] Pinned ADS revision is `88aa35a6ac6ceec859c7c1d9114828873842c0c5` and claim-time material-path drift was classified under ADS §7.
- [ ] S1 holder was explicitly confirmed at binding; `store/schema.ts` and `store/sqlite.ts` were rebound if they changed.

## Semantic kernels — no weakening

- [ ] **RT003-K1** READY implies terminal successful build + independent verified-by-digest(selected platform) + token/input/tenant current in one short transaction; external I/O is outside that transaction.
- [ ] **RT003-K2** READY repository/digest/platform/source identity cannot mutate.
- [ ] **RT003-K3** request key maps to one immutable input; different input is conflict, including concurrent claims.
- [ ] **RT003-K4** tenant visibility is principal-derived; non-admin cross-tenant is not-visible/absent; private evidence follows the same rule; deliberate admin path is explicit.
- [ ] **RT003-K5** Job and Environment projections of one revision are identical `(repository, manifest digest)`.
- [ ] **RT003-K6** any retained or uncertain ConsumerReference blocks purge eligibility; no registry deletion occurs.

## Store / S1 correctness

- [ ] Schema additions are additive only; existing jobs/assignments/NodeImage/enforcement schemas and semantics are untouched.
- [ ] `schema.ts` adds only RT003 concern tables/indexes and updates `TABLES`; `sqlite.ts` adds only RT003 records/mappers/methods/transactions.
- [ ] Request-key claim/replay is atomic and DB-enforced enough to survive concurrent callers.
- [ ] READY commit re-reads and validates token/input/tenant and inserts READY revision + marks operation terminal atomically.
- [ ] Stale completion performs zero mutation.
- [ ] Restart reconstructs non-terminal/ambiguous facts without automatically re-dispatching a backend build.
- [ ] Migration test on a v0.3 DB proves old rows and serialized runtime refs are preserved; no seed/NodeImage auto-promotion.

## Adapter / verification / prebuilt

- [ ] Merged RT002 adapter is consumed only through the frozen RT001 port; RT002 source is not modified.
- [ ] Adapter success alone never yields READY; independent registry verification is performed by RT003 before the READY transaction.
- [ ] Prebuilt registration requires immutable manifest digest + explicit platform/index resolution + independent verification.
- [ ] Mutable tags, config image IDs and platform mismatch are rejected before READY persistence.
- [ ] Registry unavailable/unverifiable produces non-READY state, never fabricated success.

## Compatibility seams

- [ ] `packages/control-plane/src/server.ts` remains unchanged for RT003 and still forwards optional `ControlPlaneDeps.runtimeRegistry` to AgentGateway.
- [ ] `packages/control-plane/src/agent-gateway.ts` remains unchanged for RT003 and `buildAssignment()` still resolves old `job.spec.runtime` through the injected callback.
- [ ] RT003-P4 proves an old prebuilt Job without revision ID still resolves/delivers through that seam.
- [ ] New durable revision projection uses RT001 consumer-neutral projection; no Job-only or Environment-only identity fork.
- [ ] `packages/control-plane/src/index.ts`, API routes and production CLI/config composition are unchanged (WIR001/API002 boundaries).

## Oracle coverage

- [ ] Tests are named/mapped to all unchanged IDs: RT003-P1..P5, N1..N6, F1..F4.
- [ ] P1 demonstrates full build→VERIFYING→READY trace and atomic commit.
- [ ] P2 covers prebuilt registration.
- [ ] P3 covers identical Job/Environment projection.
- [ ] P4 covers legacy prebuilt Job runtime callback regression.
- [ ] N1/N2 prove verification/currentness failure cannot create READY.
- [ ] N3 proves not-visible tenant semantics including private evidence.
- [ ] N4 proves tag/config-ID/platform mismatch rejection.
- [ ] N5 proves same-key/different-input conflict and concurrent replay safety.
- [ ] N6 proves READY identity immutability.
- [ ] F1 simulates crash between verification and commit; no orphan READY.
- [ ] F2 proves READY/ambiguous persistence across DB restart without new backend effect.
- [ ] F3 proves retained/uncertain references block purge eligibility.
- [ ] F4 proves additive v0.3 DB migration and old serialized ref preservation.
- [ ] P5 is separate exact-SHA real-tuple evidence from a host/runtime with no builder image store; it is not inferred from fakes or RT002 evidence.

## L3 / gates / evidence

- [ ] Focused L3 exists before code and maps every kernel/oracle to exact code/Store transaction ownership.
- [ ] Exact tested code SHA C and tree are recorded; if evidence commit E exists, E changes only `verify/v0.4-rt003/**`.
- [ ] `pnpm install --frozen-lockfile` PASS on the tested SHA.
- [ ] `pnpm --filter @ecf/control-plane typecheck` PASS.
- [ ] `pnpm exec vitest run --project @ecf/control-plane` PASS with counts >= binding baseline.
- [ ] `pnpm typecheck` PASS.
- [ ] `pnpm test` PASS with counts >= binding baseline.
- [ ] Evidence is raw `.txt` + `SHA256SUMS`, sanitized, exact-SHA-bound, and contains explicit non-claims.
- [ ] RT003-P5 evidence names exact registry/host/runtime/build/revision/digest/platform identities and cold retrieval output.

## Scope / review independence

- [ ] Diff is within MANIFEST allowed write set; no S0/API/WIR001/allocator/Environment/runner/scheduler/registry-GC scope leak.
- [ ] One concern, one PR.
- [ ] Fresh Strong-capable reviewer is independent of Builder/validator and reviews the final exact candidate SHA.
- [ ] Any code change after review or P5 invalidates those results and requires successor validation/review.
- [ ] Concern PASS is not INT001, VAL001, Version Closure or Release PASS.
