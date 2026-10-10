# U03 REPORT — atomic Revision→Job+binding+reference SQLite owner feasibility E2

```ini
ISSUE=kaicreator-mm/runx#253
ROLE=LOCAL_INDEPENDENT_SQLITE_JOB_BINDING_ARCHITECTURE_SPIKE
L2_CONTROLLER=#244
HYPOTHESIS=H-U03
H-U03=PASS
RESULT=PASS
EVIDENCE_STRENGTH=E2_REAL_SQLITE_STORE_JOB_REVISION_COMPONENTS
BASE=version/v0.5.1@eecb1d7229d7be6308ca165f1468ec8adebbb48c
SOURCE_MAIN_AT_DISPATCH=d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6
RESEARCH_BRANCH=research/v0.5.1-atomic-job-revision-claim
RESEARCH_PR=NONE (merge forbidden)
MAIN_VERSION_PR245=UNTOUCHED (read-only respected)
WRITE_SET=packages/control-plane/src/store/sqlite.ts + src/jobs.ts (SPIKE_ONLY_NOT_PRODUCTION) + research fixture + this evidence dir
R2_PR=#245
R2_HEAD_AT_DISPATCH=76c3d1ecfe18e71e24cd45de1a3c61ffcbdb0e61
R2_BLOB_AT_DISPATCH=c8150106dfb725a5c166d45e10b4feb0b527b26d
R2_HEAD_LIVE_AT_EXECUTION=53d509f73ab6ee6362ea4c0c4679ec5e277393a5 (blob da1027ffe848a5da3b9e97d55b31f801cb5d131b; drift recorded, executed against pinned §3.2/§7-F251-02/03 design)
PINNED_ADS=ADS v4.0.0 revision 88aa35a6ac6ceec859c7c1d9114828873842c0c5 (.dev-standard/VERSION pin; PROJECT_OVERRIDES applied)
PREDECESSOR_E2=#246 H-U01=FAIL (composition-A falsified; B-candidate under test here)
RUNTIME=node v24.21.0 (fnm default), pnpm 10.15.1, vitest 5.0.1, node:sqlite DatabaseSync, Windows 10.0.26300 x64
TEST_COUNT=29/29 fixture passed + 590 passed / 32 skipped full control-plane regression (0 failed)
SPIKE_FILES=src/store/sqlite.ts, src/jobs.ts, test/research-u03-atomic-job-binding.test.ts — ALL LABELED SPIKE_ONLY_NOT_PRODUCTION
```

**One-line verdict.** On the real `RuntimeRevisionService`, real `SqliteStore`
(`node:sqlite` handle with actual `BEGIN IMMEDIATE` transactions and real row
operations) and real `JobService` construction/lifecycle semantics, a minimal
additive owner primitive (`claimJobWithReference` + a durable
`job_revision_bindings` authority row + fenced `safeReleaseJobReference`)
satisfies every clause of H-U03: READY/verified re-read inside the transaction,
Job runtime derived solely from immutable stored publication, Job + exactly one
matching consumer reference committed atomically with store-authoritative
fingerprint equality, idempotent same-intent replay, typed conflicts with zero
side effects, rollback leaving neither Job nor reference under both injected
failure windows, conservative purge eligibility preserved, and a bounded
evidence-based safe release that refuses everything it cannot prove. No
frozen schema was rewritten; the full control-plane regression suite
(590 passed / 32 skipped) is green, so existing `JobService.submit` and legacy
`POST /v1/jobs` behavior is unchanged for frozen callers.

---

## 1. Execution record

- **Worktree**: `C:\xDev\kAiCreator\runx\i253-u03-spike`, branch
  `research/v0.5.1-atomic-job-revision-claim`, created from
  `version/v0.5.1@eecb1d7229d7be6308ca165f1468ec8adebbb48c` via the workspace
  task tooling; `main` (`d0e4dc6`), `version/v0.5.1` and PR #245 never written.
  No research PR opened; branch pushed for review only.
- **Dependencies**: installed from the committed `pnpm-lock.yaml`
  (`pnpm install --frozen-lockfile`), no lockfile change.
- **Source changes (SPIKE_ONLY_NOT_PRODUCTION, this branch only)**:
  - `packages/control-plane/src/store/sqlite.ts` — additive
    `job_revision_bindings` DDL appended after `SCHEMA_SQL` via
    `CREATE TABLE IF NOT EXISTS` (frozen `jobs` / `runtime_revisions` /
    `runtime_consumer_references` schemas untouched);
    `claimJobWithReference` (one `immediate` BEGIN IMMEDIATE transaction:
    Revision column+record_json re-read and cross-check, tenant/identity
    verification, idempotency resolution against the persisted binding with
    store-side fingerprint recompute, atomic Job+binding+reference insert);
    `safeReleaseJobReference` (fenced read-set + release in one transaction);
    additive `Store` interface methods (method-only, existing pattern).
  - `packages/control-plane/src/jobs.ts` — `submitForRevision`
    (schema-enforced input, OCI identity derived only from stored publication,
    JobRecord construction identical to legacy `submit`, EcfError typed
    conflict mapping) and `releaseRevisionReference` (owner pass-through to
    the fenced store operation). Legacy `submit`/`get`/`transition`/`cancel`
    paths byte-identical.
- **Fixture**: `packages/control-plane/test/research-u03-atomic-job-binding.test.ts`
  — 29 tests, deterministic fakes limited to build backend transport, registry
  verifier, clock and id/token generators.
- **Commands** (in `packages/control-plane` unless noted):
  - `pnpm exec tsc --noEmit -p tsconfig.json` → exit 0 (`raw/tsc-control-plane.txt`)
  - `pnpm typecheck` (workspace root) → exit 0 (`raw/tsc-workspace-root.txt`)
  - `pnpm exec vitest run test/research-u03-atomic-job-binding.test.ts --reporter=verbose`
    → 29/29 passed, ~5.3 s (`raw/vitest-u03-fixture-verbose.txt`)
  - `pnpm exec vitest run --project @ecf/control-plane`
    → 39 files: 590 passed / 32 skipped, 0 failed, ~21 s
    (`raw/vitest-cp-regression-full.txt`)
- **Timeouts**: vitest default (5 s/test); longest test 2.96 s (single-active
  second-writer startup refusal, bounded by the store's own 2 s busy timeout).
  All injected failures are synchronous control-flow injections, not sleeps.

## 2. Real vs permitted fake

| Component | Status |
| --- | --- |
| `SqliteStore` on `node:sqlite` (`DatabaseSync`), schema/CHECK/UNIQUE/FK constraints, `BEGIN IMMEDIATE` via the store's real `immediate` helper, actual row reads/writes, file-backed reopen | **REAL under test** |
| `RuntimeRevisionService` (admission, verifier handshake, READY commit, projection, purge eligibility) | **REAL under test** |
| `JobService` (JobRecord construction semantics, lifecycle transitions, legacy submit/replay) | **REAL under test** |
| `job_revision_bindings` table + `claimJobWithReference` + `safeReleaseJobReference` + `submitForRevision` | REAL executing code, SPIKE_ONLY_NOT_PRODUCTION (the hypothesis's candidate) |
| Build backend transport (`FakeBackend`) | permitted deterministic fake |
| Registry manifest verifier (`FakeVerifier`) | permitted deterministic fake |
| Clock / operation ids / operation tokens / revision ids | permitted deterministic fakes |
| Revision records, store transaction semantics, job admission | never faked |
| CP HTTP layer, real process `kill -9`, true second OS process writer, scheduler dispatch to a worker | not exercised (see NOT proven) |

## 3. Scenario matrix — expected vs actual

| # | Scenario (issue text) | Expected | Actual on real components |
| --- | --- | --- | --- |
| S1-P | Verified READY tenant-owned dockerfile Revision; bind exact stored image/digest; Job + one reference in one IMMEDIATE transaction; JobService lifecycle still Queued/valid | exact bind, 1 Job / 1 binding / 1 retained ref | **CONFIRMED** — persisted `spec.runtime == {image: repository, digest: manifest_digest}`; `Queued` with `not_before=null`; `Queued→Placing` transition works; exactly 1 scheduler-eligible job; replay does not duplicate admission |
| S2-N1 | Unknown/guessed revision id | typed reject, 0 effects | **CONFIRMED** — `not_found`, 0 jobs/refs/bindings |
| S2-N2 | Backend FAILED / verifier unavailable → no READY revision | reject pre-job | **CONFIRMED** — no revision row; `verifyAndCommitReady` lands `PUBLICATION_AMBIGUOUS`; owner submit rejected, 0 effects |
| S2-N3 | Wrong manifest media type (config) | registration rejected | **CONFIRMED** — `ManifestMediaTypeSchema` rejects; no revision; 0 effects |
| S2-N4 | `record_json`/READY-column drift (H2-X1 reproduction via public `replaceRevision`) | reject before mutation | **CONFIRMED** — service precheck rejects AND the store transaction independently returns typed `revision_not_ready`; 0 effects |
| S2-N5 | `record_json` vs immutable-column tampering (direct SQL, simulated external drift) | typed reject | **CONFIRMED** — `record_column_drift`; 0 effects |
| S2-N6 | Forged caller identity (wrong digest/platform expectation; caller can never inject runtime through the owner path) | typed reject | **CONFIRMED** — `revision_identity_mismatch`; the owner input surface carries no image/digest/tenant-override fields |
| S2-N7 | Foreign/“guessed” tenant claim; cross-tenant private read | deny + no disclosure | **CONFIRMED** — tenant B: `getRevision`/`projectForJob` `undefined`, owner submit existence-hidden `not_found`, 0 effects; tenant A unaffected |
| S3-P1 | Same key + identical canonical spec/revision | same Job, `created=false`, no duplicates | **CONFIRMED** — same `job_id`, 1 job / 1 ref / 1 binding |
| S3-N1 | Same key + changed command / timeout / compute | typed conflict, 0 additional ref | **CONFIRMED** — `idempotency_conflict` with `code=fingerprint_mismatch`; original Job byte-unchanged; 1 ref |
| S3-N2 | Same key + different Revision (digest B) | typed conflict, no foreign attach | **CONFIRMED** — `revision_mismatch`; 0 refs on revision B |
| S3-N3 | Legacy Job holds the key with no binding | `unbound_existing`, never silently bound | **CONFIRMED** — typed `unbound_existing`; legacy job untouched; 0 new refs (F251-02 legacy-collision clause) |
| S4-W1 | Inject failure after Job insert, before binding/reference | rollback leaves neither; conservative purge | **CONFIRMED** — 0 jobs/refs/bindings after rollback; `getPurgeEligibility` `true` (no committed Job with a missing ref) |
| S4-W2 | Inject failure after binding insert, before reference | rollback leaves neither | **CONFIRMED** — same zero-effect result |
| S4-X-old | OLD composition windows (why atomicity is required): ref-without-job and job-without-ref | documented leakage | **REPRODUCED** — leaked `retained` ref to a nonexistent job blocks purge forever and the fenced release refuses it (`missing_binding` typed blocker, zero destructive effect); committed job without ref leaves the revision purge-eligible while a live job needs it |
| S5-R1 | Two callers, same key, same intent | one winner, others replay | **CONFIRMED** — exactly 1 `created=true`, same `job_id`, 1 ref |
| S5-R2 | Same key raced with different intent | typed conflict, no second row | **CONFIRMED** — `fingerprint_mismatch` |
| S5-R3 | Two file-backed SQLite writers | document single-active limit | **CONFIRMED** — second `SqliteStore` constructor fails with `SqliteSingleActiveError` (EXCLUSIVE locking_mode process-lifetime lock; true multiprocess writes are out of the supported single-active CP topology, not claimed) |
| S6-C1 | Lost success response → retry by same key | authoritative reread returns committed Job+ref, no double submission | **CONFIRMED** |
| S6-C2 | Injected throw AFTER `COMMIT` (response loss post-commit) | state committed; retry reconciles | **CONFIRMED** — rows persisted despite the injected post-commit error; same-key retry returns the committed job |
| S6-C3 | Process durability via real file-backed reopen | committed rows survive close+reopen | **CONFIRMED** — new store instance on the same file replays the same Job/ref. Real `kill -9`/OS-crash durability **NOT_PROVEN** (no destructive process kill performed) |
| S7-U1 | `uncertain` sticky reference does not clear via `retained` upsert | sticky, purge blocked | **CONFIRMED** — existing upsert keeps `uncertain`; `getPurgeEligibility` `false` |
| S7-R1 | Bounded explicit safe release guard checking actual current Job/Revision rows | release only when provable | **CONFIRMED** — fenced store operation: active job → `job_not_terminal`; terminal without retention proof → `retention_unproven`; live lease → `lease_bound`; foreign/wrong-revision → blocked; `uncertain` → `uncertain` blocker; terminal + free lease + retention proof + certain ref → `released`, idempotent repeat `already_absent`, binding row persists as authority history, purge becomes eligible |
| S8-L1 | Legacy `JobService.submit` + AC8 replay + raw JobSpec surface unchanged | identical behavior | **CONFIRMED** — legacy submit/replay byte-identical; raw caller-digest admission unchanged (scoped to legacy callers by design; successor path is additive); full CP regression 590 passed / 32 skipped |

**Counts**: 29 executed fixture tests (all S1–S8 clauses), 0 flaky, 0 skipped.
The candidate introduces a **new, separate Job construction coordination
surface** (`JobService.submitForRevision`); it does not silently change old
`POST /v1/jobs` idempotency or wire shapes (scenario 8 disclosure).

## 4. Candidate interface shape (research-only; names informative, no preapproved API)

```
Store (SPIKE_ONLY_NOT_PRODUCTION):
  claimJobWithReference(input: {
    job: JobRecord, revisionId, fingerprint,
    expected: { tenant, repository, manifestDigest, platform },
    reference: RuntimeConsumerReference,   // kind 'job', id = job_id
    createdAt,
  }): { kind:"created" | "replay"; job; fact } | { kind:"conflict"; code; message }
      codes: revision_missing | revision_not_ready | revision_not_visible
           | revision_identity_mismatch | record_column_drift
           | unbound_existing | revision_mismatch | fingerprint_mismatch | binding_corrupt

  safeReleaseJobReference(input: {
    tenant, revisionId, jobId,
    retentionProof: "artifacts_and_diagnostics_released" | null,
  }): { kind:"released" } | { kind:"already_absent" }
    | { kind:"blocked"; code: missing_binding | revision_missing | revision_mismatch
        | job_missing | job_not_terminal | lease_bound | uncertain | retention_unproven }

DDL (additive, CREATE TABLE IF NOT EXISTS; frozen tables untouched):
  job_revision_bindings(tenant, job_id PK, revision_id, idempotency_key UNIQUE(tenant,…),
                        fingerprint, created_at, FK→jobs(id), FK→runtime_revisions(revision_id))

JobService (SPIKE_ONLY_NOT_PRODUCTION):
  submitForRevision(input: { tenant, revisionId, idempotencyKey, command, timeoutSeconds,
                             sideEffects, compute, env?, workdir?, source? }): SubmitResult
  releaseRevisionReference(input): SafeReleaseJobReferenceResult
```

Key design decisions carried by the evidence:

1. **Store-authoritative fingerprint.** The canonical accepted-input
   fingerprint is `sha256Hex(stableStringify({ revision_id, spec }))` and is
   **recomputed inside the transaction from the persisted `spec_json` bytes**
   and compared against the persisted binding — the persisted binding can
   always be re-verified against what is actually on disk, so a caller- or
   service-authored fingerprint can never launder a changed intent (this is
   the direct repair of #246 H3-X1).
2. **Double READY check.** The transaction re-reads the revision row and
   verifies BOTH the `state='READY'` column AND `record_json` (`state`,
   `isPublicationReady`), their mutual agreement (columns vs JSON identity),
   tenant visibility, and the caller's projected immutable identity — closing
   #246 H2-X1/X2 at admission time without changing the frozen schema.
3. **Atomic three-row write.** Job + binding + reference insert in one
   `BEGIN IMMEDIATE`; `FK→jobs(id)` plus the transaction make "purge-eligible
   Job with a committed missing ref" and "leaked ref to a nonexistent Job"
   structurally unreachable for successor jobs (S4).
4. **`retained` at creation is sound** because the atomic commit itself is the
   proof that the reference exists exactly when the Job exists; `uncertain`
   remains the conservative state for externally ambiguous facts and stays
   sticky (S7). Release is a separate, explicitly fenced owner decision.
5. **No nesting, no legacy shortcut.** The owner method never nests
   `addConsumerReference`'s own IMMEDIATE transaction and never calls
   `JobService.submit`'s replay shortcut (R2 §3.2 required detail).

## 5. What is proven / NOT proven

**Proven (E2, real components, deterministic):**

- H-U03 clauses (a)/(b)/(c) with input-fingerprint equality and idempotent
  same-intent replay, plus every negative and injected-failure clause with
  zero unauthorized effects and conservative purge eligibility.
- The single-transaction algorithm coexists with `JobService` lifecycle
  (transitions run normally on claimed jobs) WITHOUT breaking the frozen Store
  schema — only an additive table was required, so no FAIL/BLOCKED interface
  remedy is needed.
- Bounded evidence-based safe release EXISTS with real current rows
  (F251-03's open question): terminal + unleased + retention-proven + certain
  releases; everything else blocks with a typed code while preserving the
  reference.
- Full CP regression (590 passed / 32 skipped) — frozen legacy surfaces
  unchanged; same node:sqlite transactional handle and store-row operations
  (no modelled detached in-memory reproduction).

**NOT proven (out of scope, stays with release blockers / separate tuples):**

- Real `kill -9` / OS-crash / power-loss durability (WAL/fsync behavior under
  abrupt termination) — sequential close+reopen is proven; cross-process crash
  recovery remains **NOT_PROVEN** and belongs to a separate E3 tuple.
- True multiprocess concurrent writers: the supported topology is single-active
  (EXCLUSIVE lock refuses a second writer at startup, test-proven). Multi-writer
  admission would need a separate, bounded compatibility review (R2 §7
  F251-01 nonce/topology caveat analog).
- CP HTTP/signature transport, real scheduler/worker dispatch, real registry
  or Dockerfile build (CJ02 real-host), ST-SEC01 release security.
- `replaceRevision` production exposure: the drift guard is proven at
  admission; whether the writer path itself should be tightened remains an
  owner decision (#246 H2-X1 note carried forward).

## 6. Handoff

Controller #244 may consume these proven facts to refine R2 §3.2/§7
(F251-02/F251-03 candidates are implemented and E2-tested exactly as shaped;
the R2 head moved during execution — 76c3d1e → 53d509f — and this report was
produced against the pinned dispatch blobs with the live drift recorded).
#251's refreshed independent review should re-verify on the exact R2 head; per
the issue, this research is not self-approval: no L2 Freeze, no production
implementation, no research-branch merge is authorized by this PASS.

Raw logs: `raw/vitest-u03-fixture-verbose.txt`, `raw/vitest-cp-regression-full.txt`,
`raw/tsc-control-plane.txt`, `raw/tsc-workspace-root.txt`, `raw/versions.txt`.
Exact commit/tree/blob SHAs are published in the terminal Issue comment and
`SHA256SUMS` covers the committed evidence bytes.
