# ENV002 independent review checklist

Reviewer is a fresh Strong-capable ChatGPT Web context that did not build ENV002. Review the exact candidate SHA/tree and the complete diff against its bound base; do not infer PASS from Builder/Validator summaries.

## Identity / authority

- [ ] Candidate HEAD/tree, bound base SHA/tree, task branch and PR base are exact and current.
- [ ] Manifest has no binding placeholders and validates against the pinned ADS manifest schema.
- [ ] Completion identities are exactly ENV001, CHK001, RT003 and ALLOC001 as merged on the bound base.
- [ ] S1 history is serialized RT003 -> ALLOC001 -> ENV002; ENV002 did not pre-implement CHK002.
- [ ] Frozen W1-R1 Task Pack, PRD, L2 and DAG identities match; no lower artifact redefined public semantics.
- [ ] Diff is inside the allowed write set; `packages/contracts/**`, gateway/runner/API/UI/root composition are untouched.

## Semantic kernel

- [ ] **ENV002-K1:** database/service races prove at most one live owner and one active operation at every commit.
- [ ] **ENV002-K2:** admission delegates to the exact ENV001 matrix; no second hand-written transition matrix drift.
- [ ] **ENV002-K3:** every phase/terminal/READY/callback mutation checks env + op token/id + generation + owner where required + state_version.
- [ ] **ENV002-K4:** tombstoned rows reject claims/callbacks and are hidden from normal listing, including after reopen.
- [ ] **ENV002-K5:** READY is impossible unless owner, digest equality, root materialization and enforcer readiness are all positive and current.
- [ ] **ENV002-K6:** Delete removes only this Environment's RuntimeConsumerReference and cannot purge a still-referenced revision.

## Positive / negative oracles

- [ ] ENV002-P1 create -> CREATING tracked with allocation.
- [ ] ENV002-P2 commitReady with full facts.
- [ ] ENV002-P3 same key same input returns same op.
- [ ] ENV002-P4 Delete idle READY with closure fact -> tombstone, purge PENDING.
- [ ] ENV002-P5 history listing.
- [ ] ENV002-N1 second concurrent op rejected.
- [ ] ENV002-N2 key reuse with different input conflicts.
- [ ] ENV002-N3 Execute during transition rejected.
- [ ] ENV002-N4 callback/claim after tombstone rejected.
- [ ] ENV002-N5 Delete with live op rejected.
- [ ] ENV002-N6 stale state_version CAS rejected.
- [ ] ENV002-N7 non-visible revision create rejected.

## Failure / migration oracles

- [ ] ENV002-F1 crash/reopen at each op phase reconstructs without new writer.
- [ ] ENV002-F2 failed partial create keeps owned allocation tracked.
- [ ] ENV002-F3 old-binary schema refusal.
- [ ] ENV002-F4 v0.3 DB migration keeps Job/ref compatibility.
- [ ] ENV002-F5 revision referenced by another consumer retained after Delete.
- [ ] File-backed tests actually close/reopen a DB; `:memory:` is not substituted for restart/migration evidence.
- [ ] Schema compatibility gate rejects newer schema and preserves single-active startup/error behavior; migration is additive only.

## Cross-concern boundaries

- [ ] RT003 READY/visibility and ConsumerReference authority is reused, not duplicated.
- [ ] ALLOC001 exact ownership/effect truth is reused, not duplicated; Environment lifecycle never creates a fake forever-Job row.
- [ ] External allocation actions occur outside SQLite transactions and are never automatically replayed after restart.
- [ ] Delete accepts a typed ownership-closure fact but does not implement Release orchestration.
- [ ] No node command, agent transport, network gate, checkpoint codec/publication, restore, provider or registry-GC behavior is smuggled into ENV002.

## Evidence / gates

- [ ] L3 maps exact merged interfaces, DDL, CAS predicates and every oracle.
- [ ] Validator evidence binds code SHA C/tree and evidence-only E delta, if present.
- [ ] `pnpm install --frozen-lockfile`, control-plane typecheck/tests, root typecheck and root tests all exit 0 at >= binding-time baseline counts.
- [ ] Host evidence identifies the routed WSL Linux tuple; no cloud/real-provider claim is inferred.
- [ ] Test names carry oracle IDs and failure evidence is sanitized.

## Verdict discipline

Any violated frozen kernel/oracle, stale identity, out-of-write-set change, missing migration/currentness proof, S1 collision, or evidence mismatch is a finding with P0-P3 severity and the exact violated ENV002 ID. Reviewer does not repair, merge, approve via GitHub review UI, or broaden scope.
