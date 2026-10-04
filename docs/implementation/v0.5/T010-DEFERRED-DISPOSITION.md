# T-010 Deferred T-003 Findings — Disposition

Task T-010 / #178 (Execution Pack #178-comment-5983737286 §Deferred;
binding source: `T003_MERGE_RESULT` DEFERRED_TO_T010 list on #171).
BASE=398ceb13df83759e75d8808722d0f0d77cedb022, branch
`task/v0.5-t010-composition-convergence`.

Every one of the seven deferred findings lands or is explicitly dispositioned
below. `implemented-here` = production change + deterministic oracle in this
PR; `documented-bound` = documented behavior boundary with explicit reason.

| # | Finding | Disposition | Where |
|---|---------|-------------|-------|
| 1 | R1-F3-partial — bound/document concurrent undeclared-size admissions | **implemented-here** (bound + documented) | `packages/storage/src/reuse-store.ts` (`ReuseStoreBudgets.undeclaredSizeReservationBytes`, reservation loop comment); oracle `T010-DEFER-01` in `packages/storage/test/reuse-store-t010-deferred.test.ts`; surfaced through `ReuseCompositionConfigSchema.storage.budgets` |
| 2 | R1-F4 — staging GC + concurrent staging session caps | **implemented-here** | `packages/storage/src/reuse-store.ts` (`ReuseStagingLimits`, `collectStagingGarbage()`, `beginStaging` cap); oracles `T010-DEFER-02`; wired from `storage.staging` in the composition config |
| 3 | R1-F7 — evict() out-of-vocab reason bounded rejection instead of throw | **implemented-here** | `packages/storage/src/reuse-store.ts` (`ReuseEvictResult` union, `invalid_input` failure code added to the closed vocabulary); oracle `T010-DEFER-03` |
| 4 | R3-F1 — abort-vs-writeStaging interleaving guard | **implemented-here** | `packages/storage/src/reuse-store.ts` (`aborting` session state; the in-flight write owns the single discard after the put settles); oracles `T010-DEFER-04` |
| 5 | R3-F2 — degraded publish path buffer re-hash (sha512 symmetric integrity) | **implemented-here** | `packages/storage/src/reuse-store.ts` (degraded `publishStaged` branch re-hashes the fetched buffer with the identity's own algorithm before any publish write); oracles `T010-DEFER-05` |
| 6 | R3-F3 — same-key concurrent dedup double-count | **implemented-here** | `packages/storage/src/reuse-store.ts` (`runSameKeyExclusive` per-key exclusive completion + `withSameKeyReservation` in-flight reservation; post-claim dedup re-check); oracle `T010-DEFER-06` |
| 7 | R3-F4 — EVICT-04 discriminating test cases + formatting nit | **implemented-here** (cases) / **documented-bound** (nit) | Oracles `T010-DEFER-07` (same-digest different-tenant marker isolation; wrong-tenant scope_denied). Formatting nit: reviewed the touched files — the repo has no formatter/linter configuration (no biome config, no format script); no mechanical formatting deviation was identified from the merge record, so nothing was reformatted (reason: an untargeted reformat would widen the diff of a merged lane module against no verifiable reference). |

## Notes per finding

1. **R1-F3-partial.** The T-003 behavior for identities without `size_bytes`
   was: in-flight sessions reserve `stagedBytes ?? expectedSizeBytes ?? 0`, so
   a session that had neither (open, mid-stream) held zero bytes against the
   budgets. Both options offered by the finding are delivered: an explicit
   bound (`undeclaredSizeReservationBytes` — configurable per composition,
   enforced in the reservation loop), and the documented unbounded fallback
   (absent the field, each completion still verifies and counts its own exact
   byte total; documented on the interface and covered by the control oracle
   in `T010-DEFER-01`).
2. **R1-F4.** `collectStagingGarbage` scans strictly under
   `reuse/v1/staging/`, skips sessions owned by a live session, deletes only
   older-than-bound orphans, and emits a bounded `staging_discarded`
   accounting event per deletion. Fail-closed: without an age bound (neither
   option nor config) the GC refuses rather than deleting everything.
   `maxConcurrentSessions` bounds simultaneously open staging sessions.
3. **R1-F7.** `evict()` returns `ReuseEvictInputRejection` (zeroed counters +
   bounded `invalid_input` reason) for out-of-vocabulary reasons, malformed
   numeric bounds and non-object input. The happy-path result shape is
   unchanged (no `kind` field added), so every merged T-003 oracle and
   consumer keeps compiling and matching — verified by the untouched
   `T003-EVICT-*` tests. The closed failure vocabulary gained exactly one
   code, `invalid_input`, documented in the module header.
4. **R3-F1.** An `abortStaging` racing a mid-stream `writeStaging` no longer
   discards concurrently with the streaming backend put (the put could
   complete after the cleanup delete and leave orphan staging bytes). The
   abort synchronously marks the session `aborting`; the write's settle path
   performs the discard exactly once after the put settles; a racing
   `completeStaging` on an `aborting` session is refused bounded.
5. **R3-F2.** The degraded (no-stream-source) publish path previously relied
   on backend-reported sha256 meta, which is sha256-shaped only — a sha512
   identity (or a meta-less backend) published unverified if the staged read
   returned corrupted bytes. The fetched buffer is now re-hashed with the
   identity's own algorithm before anything is written to the publish key;
   a mismatch aborts with the publish key never exposed.
6. **R3-F3.** Two mechanisms: per-key exclusive completion queues (same-key
   completions serialize; the second one's dedup re-check deterministically
   observes the first's published object) and an in-flight same-key publish
   reservation visible to completions that have not entered the queue yet.
   Result: exactly one `admit` accounting event and one truthful
   `admitted_bytes_total` increment for concurrent same-key completions.
7. **R3-F4.** Two discriminating EVICT-04 cases were added: (a) an
   out-of-band `already_present` probe of a different tenant's same-digest
   copy never clears another key's evicted marker and never swallows its
   one-time refetch signal; (b) a wrong-tenant scoped lookup is
   `scope_denied` even when the digest exists physically. The formatting nit
   is dispositioned documented-bound in the table above.
