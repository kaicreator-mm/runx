# tally knowledge.Store invariants

Scope: `internal/knowledge/store.go` and its tests in `internal/knowledge/store_test.go`, tally commit `7ebb1cd`. This document records exactly three invariants; each names the Go functions that implement it and the existing test functions that enforce it.

## Invariant 1 — `Store.Store` admits a write only with a valid proof and a non-empty repro, and every commit crosses the gitwriter boundary

**Rule.** `(*Store).Store(ctx context.Context, fp core.Fingerprint, fix core.Fix, proof core.VerificationProof) (string, error)` reaches the commit step only after three gates pass:

1. `checkFingerprint(fp)` accepts `reFingerprint` (`^[0-9a-f]{8,64}$`); otherwise it returns a plain `非法指纹` error.
2. `proof != nil && proof.Valid()`; otherwise it returns the sentinel `ErrInvalidProof`.
3. `strings.TrimSpace(fix.Repro) != ""`; otherwise it returns a plain `fmt.Errorf("写入知识库 %s: 缺少复现命令", fp)`.

All three gates are evaluated before the `verifiedRecord` is built and before `commitFiles(...)` is called. Every rejection therefore returns `("", err)` without creating an entry directory and without creating a git commit. Note the exact error identities: `ErrInvalidProof` covers only gate 2, the repro gate is **not** wrapped in `ErrInvalidProof` (so `errors.Is(err, ErrInvalidProof)` is false for a missing repro), and an illegal fingerprint is rejected even earlier, so it never yields `ErrInvalidProof` either. Passing the gates is necessary, not sufficient: serialization and commit errors can still fail the call.

**Single write boundary.** After the gates, `Store` derives the record exclusively from the proof (`proof.VerifiedAt().UTC()`, `proof.VerifiedCombo()`, `proof.GateRecord()`), marshals it as `verified.json`, renders `fix.md` via `renderFixMD`, writes `repro.sh`, and hands the map to `commitFiles(ctx, s.repoPath, files, msg)`. `commitFiles` is the package's only writer: it constructs a `gitwriter.New(repoPath)` writer, sorts file names for a deterministic commit, holds `knowledgeCommitMu`, reads `w.Head(ctx)` as `ExpectedBase`, and calls `w.Commit(ctx, gitwriter.CommitRequest{ExpectedBase, Message, Files, Signature})`. `Store`, `MarkStale`, and `Retire` all go through `commitFiles`; no function in this file touches the worktree or index directly. `gitwriter.ErrNoChanges` returns the current HEAD instead of creating an empty commit (keeping `fingerprint_stat.fix_ref` valid), and `gitwriter.ErrBaseRevision` is retried up to `baseAttempts = 3`; every other error propagates.

**Enforcing tests.**

- `TestStoreWritesGitCommit` — a valid proof produces a real commit hash, all three files exist under `knowledge/<fp>/`, `verified.json` carries `verified_at`, `verified_combo`, `gates`, `changes`, and the returned ref equals the repo HEAD whose message contains the fingerprint.
- `TestStoreRejectsInvalidProof` — both a nil proof and a zero-value `fakeProof{}` (whose `Valid()` returns false) are rejected with `errors.Is(err, ErrInvalidProof)`.
- `TestStoreRequiresRepro` — with a valid `goodProof(nil)` but `fix.Repro = ""`, `Store` returns an error; because the proof is valid, this isolates the repro gate.
- `TestStoreRejectsBadFingerprint` — the fingerprint `"../escape"` is rejected before any write.
- `TestStoreRepeatedIdenticalWriteReturnsHead` — a byte-identical second `Store` returns the first commit and the current HEAD with no new commit, exercising the `gitwriter.ErrNoChanges` path.
- `TestStoreConcurrentWritesSerialize` — four concurrent `Store` calls yield exactly four commits, all returned refs present in history and all four entries on disk, exercising the serialized `ExpectedBase` path.
- `TestMarkStaleTwice` — marker writes also return the current HEAD through `commitFiles`, confirming the same boundary is used outside `Store`.

## Invariant 2 — `LookupExact` marks any stale hit and forbids serving it as a fix

**Rule.** `(*Store).LookupExact(_ context.Context, fp core.Fingerprint, current core.VersionCombo) (core.FixHit, bool, error)` builds the hit with

```go
Stale: comboStale(rec.VerifiedCombo, current) || hasStaleMarker(base) || hasRetiredMarker(base)
```

so staleness is the OR of three independent causes: a mismatched verified version combo, a `STALE.md` marker, or a `RETIRED.md` marker. Any single cause forces `hit.Stale = true` even when the other two are clean; `TestMarkStale` demonstrates exactly this by marking an entry stale while the current combo still matches the verified one.

`comboStale(verified, current core.VersionCombo) bool` applies these rules:

- `len(verified) == 0` returns `true`: an empty verified combo cannot prove the fix is still valid, so it is conservatively stale.
- For every key `k` in `verified`, `current[k]` must exist and equal `verified[k]`; a missing key or a different value returns `true`.
- Keys present only in `current` are ignored, so adding a new tool to the version record does not invalidate historical fixes.
- A nil or empty `current` therefore returns `true` whenever `verified` is non-empty.

A stale hit is still returned with `ok == true` and with its record intact (`Fix`, `VerifiedAt`, `VerifiedCombo`); `MarkStale` and `Retire` only add marker files and never delete the record, so the entry remains discoverable for downgrade. The store's enforceable half of this invariant is the `Stale` flag: `core.FixHit` embeds `core.Fix`, so the type system does not prevent a caller from using the payload. The rule "downgrade to a lead, never serve as a fix" is therefore a caller obligation, and the tests below enforce that the flag is correct in every stale case. Absence is not a hit: a missing `verified.json` yields `(core.FixHit{}, false, nil)` via `readVerifiedRecord`, while unreadable or malformed records and repro files return wrapped errors.

**Enforcing tests.**

- `TestLookupExactRoundtrip` — identical combo gives `ok == true`, `Stale == false`, and exact round-trip of `Repro`, `Summary`, `Changes`, and `VerifiedAt`.
- `TestLookupExactComboMismatchStale` — stored `go=1.23.0` against current `go=1.24.0` gives `Stale == true`.
- `TestLookupExactExtraCurrentKeyNotStale` — current `{go:1.23.0, node:22}` against verified `{go:1.23.0}` gives `Stale == false`.
- `TestComboStale` — table test covering identical combo (`false`), extra current key (`false`), changed value (`true`), removed key (`true`), empty current (`true`), and empty verified combo (`true`).
- `TestMarkStale` — writing `STALE.md` leaves the entry hittable but forces `Stale == true` even with a matching combo.
- `TestMarkStaleTwice` — a repeated marker write succeeds through `commitFiles` and the entry still reports `Stale == true`.
- `TestMarkStaleMissingEntry` — a marker cannot be attached to a nonexistent entry, since `verified.json` is required first.
- `TestLookupExactMissing` — a fingerprint that was never stored returns `ok == false` with a nil error.

The `RETIRED.md` clause is enforced by the same expression through `hasRetiredMarker`; this test file contains no dedicated `Retire` test, so that clause is covered by code shape rather than by a named test function.

## Invariant 3 — `LookupFuzzy` returns leads only, and unverified leads are never stale

**Rule.** `(*Store).LookupFuzzy(ctx context.Context, fp core.Fingerprint, current core.VersionCombo) ([]core.Lead, error)` returns only `core.Lead` values, whose full field set is `ExactFP`, `Status`, `VerifiedCombo`, and `Stale`. The function obtains rows from `s.stats.ListFingerprintStatsByFuzzy(ctx, string(fp))`, wraps index failures as `召回模糊指纹 %s: %w` and returns no leads on error, and never reads the git knowledge directory or constructs a `core.Fix`. For each row it unmarshals `FixVerifiedCombo` into a `core.VersionCombo` (malformed JSON is an error) and sets

```go
Stale: len(combo) > 0 && comboStale(combo, current)
```

Hence an unverified row with no combo is **not** stale, because there is no verified fix that could have gone stale; a verified row whose combo still matches is not stale; and a verified row whose combo mismatches is stale through the same `comboStale` predicate as Invariant 2. This is deliberately asymmetric with `LookupExact`: an empty verified combo is stale there because every exact entry necessarily passed `Store`'s proof gate, so an empty combo means validity is unprovable; for a fuzzy row an empty combo means no verified fix exists, so there is nothing to invalidate. `TestComboStale` and `TestLookupFuzzyLeads` pin both sides of that asymmetry.

**Structural enforcement.** The leads-only contract is enforced in two places, not merely by convention. `core.Lead` has no fix field at all, and on the query side fuzzy fingerprints are never joined to `fix_ref`. The reflection test walks the entire `Store.LookupFuzzy` signature — inputs and outputs, recursing through slices, arrays, pointers, and structs via `assertNoFixField` — and fails if any field is named `fix` (case-insensitive) or has the type name `Fix`. Adding fix content to the return shape therefore breaks the test even if the behavior looks correct. The `knowledgeBaseShape` compile-time witness (`var _ knowledgeBaseShape = (*Store)(nil)`) additionally pins the method signature.

**Enforcing tests.**

- `TestLookupFuzzyLeads` — two index rows produce exactly two leads: the `fixed` row with `go=1.23.0` against current `go=1.24.0` has `Stale == true`, the `unresolved` row without a combo has `Stale == false`, and `ExactFP` and `Status` are preserved.
- `TestLookupFuzzyPropagatesError` — an index error is returned to the caller rather than swallowed.
- `TestLookupFuzzySignatureHasNoFixField` (with helper `assertNoFixField`) — the method's input and output types contain no `Fix` field and no field of type `Fix`.

A regression that marked unverified leads stale (for example `len(combo) == 0 || comboStale(...)`) fails `TestLookupFuzzyLeads`; a regression that surfaced fix content through leads fails `TestLookupFuzzySignatureHasNoFixField`.
