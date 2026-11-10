Building on the invariants from this session (proof gate, stale downgrade, fuzzy leads-only)

# tally knowledge regression scenarios

Scope: `internal/knowledge/store.go` and `internal/knowledge/store_test.go` at tally commit `7ebb1cd`. This document contains exactly two concrete regression scenarios, one for the write admission gate and one for the exact-lookup staleness downgrade, each grounded in the invariants documented earlier in this session.

## Scenario 1 — Admission gate regression: `Store.Store` commits a fix with no valid proof or no repro

### The hypothetical change

A well-meaning "unblock the pipeline" patch replaces the two rejection gates in `(*Store).Store` with best-effort fallbacks, so that callers with incomplete verification data still get a commit instead of an error:

```diff
 	if err := checkFingerprint(fp); err != nil {
 		return "", err
 	}
-	if proof == nil || !proof.Valid() {
-		return "", ErrInvalidProof
-	}
-	if strings.TrimSpace(fix.Repro) == "" {
-		return "", fmt.Errorf("写入知识库 %s: 缺少复现命令", fp)
-	}
+	if proof == nil || !proof.Valid() {
+		proof = bestEffortProof{} // record what we have instead of blocking
+	}
+	if strings.TrimSpace(fix.Repro) == "" {
+		fix.Repro = "# repro not available"
+	}
```

A narrower variant is equally realistic: changing the condition to `if proof != nil && !proof.Valid()` so only a typed zero-value proof is rejected, or deleting the repro gate on the grounds that `repro.sh` already receives a shebang prefix. Either variant removes a necessary condition from the admission predicate while leaving the happy path `TestStoreWritesGitCommit` green.

### Expected guarding behavior

`(*Store).Store` must reject before any write:

- A `nil` proof or a proof whose `Valid()` returns false must return exactly `ErrInvalidProof`, so `errors.Is(err, ErrInvalidProof)` holds. The returned commit reference must be `""`.
- A `fix.Repro` that is empty after `strings.TrimSpace` must return a non-nil error from the `缺少复现命令` branch. This error is deliberately not `ErrInvalidProof`; it is a plain `fmt.Errorf`, so the two failure modes stay distinguishable.
- `checkFingerprint` runs first, so an illegal fingerprint is rejected before the proof gate and never produces `ErrInvalidProof`.
- Neither rejection may reach `commitFiles`. That function is the only writer in the package: it creates `gitwriter.New(repoPath)`, reads `w.Head(ctx)` as `ExpectedBase`, and calls `w.Commit(...)`. Because both gates are evaluated and return early above the `commitFiles` call, a rejected `Store` creates no commit, leaves `HEAD` unchanged, writes no `knowledge/<fp>/` directory, and produces no `fingerprint_stat.fix_ref`. The record is built from `proof.VerifiedAt()`, `proof.VerifiedCombo()`, and `proof.GateRecord()` only after admission, so no fallback proof can ever be serialized.

### Existing tests this change breaks

- `TestStoreRejectsInvalidProof` — with the fallback variant, both calls return a commit hash and a nil error, so `errors.Is(err, ErrInvalidProof)` is false and the test reports `nil 证据应被拒` for the nil case and `零值证据应被拒` for `fakeProof{}`. With the `proof != nil &&` variant, the nil case slips past the condition and panics at `proof.VerifiedAt()` on the nil interface, failing the test as a panic rather than an assertion.
- `TestStoreRequiresRepro` — with `fix.Repro = ""` and a valid `goodProof(nil)`, `Store` now succeeds and returns a commit, so the assertion `缺复现命令不得入库` fires. This test isolates the repro gate precisely because the proof is valid.
- `TestStoreRejectsBadFingerprint` continues to pass under either variant, because the fingerprint gate is untouched. `TestStoreWritesGitCommit`, `TestStoreRepeatedIdenticalWriteReturnsHead`, and `TestStoreConcurrentWritesSerialize` also continue to pass, since none of them exercises invalid input. That is exactly why `TestStoreRejectsInvalidProof` and `TestStoreRequiresRepro` are the required tripwires: they are the only tests that pin the negative admission behavior, and a regression here is otherwise invisible to the happy-path suite.

The no-commit half of the invariant is enforced by control flow rather than by a direct assertion: `TestStoreRejectsInvalidProof` and `TestStoreRequiresRepro` check only the returned error, not that `HEAD` is unchanged. A regression that relocated the gates below `commitFiles` (for example "validate after writing so repro.sh always has content") would create the entry and commit while still returning an error, and these two tests would pass. The structural guarantee is that `commitFiles` is the sole writer and both gates precede its call; a test asserting `HEAD` equality after rejection is the missing direct check.

## Scenario 2 — Staleness downgrade regression: `LookupExact` reports a stale entry as fresh

### The hypothetical change

A "reduce false-positive staleness" patch weakens the `Stale` expression in `(*Store).LookupExact` so that a version-combo mismatch alone, or an explicit marker alone, no longer marks the hit stale. The most plausible single edit is replacing the disjunction with a conjunction that requires both signals:

```diff
 	hit := core.FixHit{
 		Fix:           core.Fix{Repro: repro, Summary: rec.Summary, Changes: rec.Changes},
 		VerifiedAt:    rec.VerifiedAt,
 		VerifiedCombo: rec.VerifiedCombo,
-		Stale:         comboStale(rec.VerifiedCombo, current) || hasStaleMarker(base) || hasRetiredMarker(base),
+		Stale:         comboStale(rec.VerifiedCombo, current) && (hasStaleMarker(base) || hasRetiredMarker(base)),
 	}
```

Two narrower variants belong to the same regression class: dropping the marker terms entirely (`Stale: comboStale(...)`), which ignores `STALE.md` and `RETIRED.md`; or weakening `comboStale` itself, for example by removing the `len(verified) == 0` conservative branch or by comparing only keys present in both maps, which makes a missing current key look fine.

### Expected guarding behavior and `comboStale` semantics

`comboStale(verified, current core.VersionCombo)` must return stale under all of the following:

- `verified` is empty: `true`. An empty verified combo cannot prove the fix is still valid, so it is conservatively stale.
- Any verified key is absent from `current`, or present with a different value: `true`. Every verified key must exist with an equal value.
- `current` is nil or empty while `verified` is non-empty: `true`, as a consequence of the missing-key rule.
- Keys present only in `current` are ignored, so a newly tracked tool does not invalidate historical fixes: this is the one legitimate `false` case, alongside a full match.

`LookupExact` must combine the three staleness causes with `||`, never `&&`: a combo mismatch is sufficient, a `STALE.md` marker is sufficient, and a `RETIRED.md` marker is sufficient, each even when the other two signals are clean. On a stale hit the function still returns `ok == true` with the record intact (`Fix`, `VerifiedAt`, `VerifiedCombo`) and `Stale == true`; the entry is not deleted or rewritten, because `MarkStale` and `Retire` only add marker files. `Stale` is the downgrade signal: the caller must treat the hit as a lead, not as an authoritative fix. Returning `Stale == false` for a mismatched or marked entry is the dangerous direction of failure, because that path serves a possibly invalid repair as an answer.

### Existing tests this change breaks

- `TestLookupExactComboMismatchStale` — stores `go=1.23.0` and looks up with `go=1.24.0`. Under the `&&` edit, `comboStale` returns true but no marker exists, so `Stale` is false and the test reports `版本组合不一致应标 stale,降级为线索`.
- `TestMarkStale` — attaches `STALE.md` and looks up with the still-matching combo. Under the `&&` edit, `comboStale` is false and short-circuits the whole expression, so `Stale` is false and the test reports `被标老化的修复命中时应 stale`, despite the marker being on disk.
- `TestMarkStaleTwice` — repeats the marker write and re-asserts the same lookup, failing with `被标老化的修复命中时应 stale` for the same reason.
- `TestComboStale` — catches edits to `comboStale` itself rather than to the wiring. Its rows require `true` for a changed value, a removed key, an empty current combo, and an empty verified combo, and require `false` for an identical combo and for extra current keys, so removing the empty-verified branch or ignoring missing keys fails with `comboStale = false, want true`.
- `TestLookupExactRoundtrip` and `TestLookupExactExtraCurrentKeyNotStale` guard the opposite direction: if the repair overcorrects, for example by marking every hit stale or by treating extra current keys as invalidation, they report `版本组合一致不应标 stale` and `当前组合仅新增键不应标 stale`.

Blast radius is narrow in a way worth stating. Under the wiring-only `&&` edit, `TestComboStale` still passes because the helper is unchanged; it is the `LookupExact`-level tests that catch the regression. `TestLookupFuzzyLeads` also passes, because `LookupFuzzy` computes its own `len(combo) > 0 && comboStale(combo, current)` expression and never calls `LookupExact`; fuzzy leads are only indirectly protected, through `comboStale` itself. The `RETIRED.md` clause is the weakest point: `hasRetiredMarker` is exercised only through `LookupExact`, and this test file contains no `Retire` test, so the `&&` edit would let a retired entry with a matching combo return `Stale == false` without any existing test failing. Closing that gap requires a test that calls `Retire` and then asserts `Stale == true`, mirroring `TestMarkStale`.
