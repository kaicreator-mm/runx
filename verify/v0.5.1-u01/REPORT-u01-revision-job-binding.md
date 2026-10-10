# U01 REPORT — RuntimeRevision→Job admission and reference safety executable falsification

```ini
ISSUE=kaicreator-mm/runx#246
L2_CONTROLLER=#244
HYPOTHESIS=H-U01
H-U01=FAIL
RESULT=FAIL
EVIDENCE_STRENGTH=E2_REAL_COMPONENTS_ISOLATED_FIXTURE
BASE_CHECKPOINT=version/v0.5.1@9c5208f86fbd5ebc3eec80daa7377253c0c3295b
RESEARCH_BRANCH=research/v0.5.1-revision-job-binding
RESEARCH_PR=NONE (merge forbidden; branch pushed for review only)
MAIN_AND_VERSION_BRANCH=UNTOUCHED (read-only respected)
PRODUCTION_IMPLEMENTATION=NONE
L2_FREEZE_RECOMMENDATION=BLOCKED_UNTIL_BINDING_SEAM_DECIDED (B-candidate)
RELEASE_BLOCKERS_UNCHANGED=CJ02 real-host terminal proof (#239/#244), #242 two-tenant production security negatives
RUNTIME=node v24.21.0 (fnm), pnpm 10.15.1, vitest 5.0.3, node:sqlite (DatabaseSync), Windows 10.0.26300 x64
TEST_COUNT=18/18 passed (fixture) + 579 passed / 32 skipped (full control-plane package, no regression)
```

**One-line verdict.** On real `RuntimeRevisionService` + `SqliteStore` + `JobService.submit`, the
positive binding chain works exactly as hoped (H1), every non-READY/foreign/wrong-kind fact is
rejected with zero job side effects (H2 positives), replay/ambiguity recovery is idempotent and
reference certainty is conservative (H3 positives, H5) — **but** the hypothesis's universal claim
fails on three deterministic counterexamples: same-key changed-spec replay is undetected (H3),
the legacy raw JobSpec path admits any user-supplied digest with no revision read (H4), and
JobService has no tenant↔runtime binding (H5). Alternative **A** (composing the existing
components) therefore cannot be declared safe; a narrow CP-owned binding seam (**B**, candidate)
is required and its minimal shape is stated below.

---

## 1. Execution record

- **Baseline**: branch `research/v0.5.1-revision-job-binding`, created from the recorded freeze
  checkpoint `9c5208f86fbd5ebc3eec80daa7377253c0c3295b` (`version/v0.5.1`), no other commits.
  `main` and `version/v0.5.1` were never written.
- **Fixture under test**: `packages/control-plane/test/research-u01-revision-job-binding.test.ts`
  (this branch). Real components: `RuntimeRevisionService` (admission, verifier handshake,
  READY commit), `SqliteStore` on Node's built-in `node:sqlite` (`jobs`, `runtime_build_operations`,
  `runtime_revisions` CHECK, `runtime_consumer_references`, IMMEDIATE transactions), `JobService`.
  Permitted deterministic fakes only: build backend transport, registry verifier, clock,
  id/token generators. Revision records and store semantics were never faked.
- **Commands** (run in `packages/control-plane`):
  - `pnpm exec tsc --noEmit -p tsconfig.json` → exit 0
  - `pnpm exec vitest run test/research-u01-revision-job-binding.test.ts --reporter=verbose`
    → 18/18 passed, ~1.9 s (raw transcript: `raw/vitest-u01-fixture-verbose.txt`)
  - `pnpm exec vitest run --project @ecf/control-plane` → 39 files: 579 passed / 32 skipped,
    ~21 s (regression guard; existing `runtime-revisions.test.ts` untouched and green)
- **Dependencies**: installed from the committed `pnpm-lock.yaml` (`pnpm import && pnpm install`),
  no lockfile change; research commit adds test + evidence files only.
- **Timeout**: vitest default (5 s/test); longest test 14 ms. No timing-sensitive assertions; the
  injected-failure windows are synchronous control-flow injections, not sleeps.

## 2. Case matrix — expected vs actual

| # | Case (issue H#) | Expected | Actual on real components |
| --- | --- | --- | --- |
| H1-P | READY+verified owned revision → projection `{image: repository, digest: manifest_digest}`; one Job admitted with that runtime; reference retained | exact bind | **CONFIRMED** — projection equals the verified publication facts; persisted `spec.runtime` equals projection; 1 job, 1 `retained` reference |
| H2-N1 | backend FAILED → no revision record, no projection, zero jobs | reject pre-job | **CONFIRMED** — operation terminal `FAILED`; `runtime_revisions` empty; `projectForJob` undefined; 0 jobs |
| H2-N2 | backend PUBLICATION_AMBIGUOUS → same | reject pre-job | **CONFIRMED** — same as N1 |
| H2-N3 | verifier unavailable at VERIFYING → ambiguous, no revision | reject pre-job | **CONFIRMED** — `verifyAndCommitReady` → `not-ready`/`PUBLICATION_AMBIGUOUS`; no revision row; 0 jobs |
| H2-N4 | foreign tenant principal | undefined + no mutation | **CONFIRMED** — projection `undefined` (no existence disclosure); `addConsumerReference` throws; 0 jobs |
| H2-N5 | wrong manifest kind (config media type) | registration rejected | **CONFIRMED** — `registerPrebuilt` rejects the media type; no revision row |
| H2-N6 | `publication.complete=false`/`platform_verified=false` record | store rejects | **CONFIRMED** — `insertPrebuiltReady` requires `isPublicationReady`; insert throws; no row |
| H2-X1 | **COUNTEREXAMPLE**: READY-only CHECK vs `record_json` | CHECK holds | **FALSIFIED as written** — `replaceRevision` (identity check covers repository/digest/platform only) writes **record_json only**; the `CHECK (state='READY')` column is never updated; `getRevision` then returns a `BUILDING` record and `projectForJob` projects it without any READY/publication guard. Reachable via a public Store-interface method; **no current production caller** of `replaceRevision` (source-verified). |
| H2-X2 | pure projection guards non-READY records | guard exists | **GAP (documented)** — `projectRuntimeRevision` checks tenancy + digest presence only; a constructed non-READY record projects unchanged. Today the store write path masks this; the guard should not be assumed to live in the projection. |
| H3-P1 | same key + same spec replay | same job, `created=false`, 1 job | **CONFIRMED** |
| H3-P2 | ambiguous client ACK (lost success response) → replay | same job returned, no duplicate | **CONFIRMED** — exactly-once admission at (tenant, idempotency_key) |
| H3-P3 | `uncertain` reference replay then `retained` | uncertainty sticky, purge blocked | **CONFIRMED** — upsert keeps `uncertain`; `getPurgeEligibility` false |
| H3-X1 | **COUNTEREXAMPLE**: same key, changed desired revision | mismatch detected / no wrong effect | **FALSIFIED** — replay returns the old job (`created=false`), persisted runtime stays digest A, nothing records the change; the caller can then attach revision B's reference to the same job and the reference layer accepts it: one job referenced by two revisions while running only A. Real-component reproduction of the observer's SQL-level counterexample (issue comment 2026-10-10T04:01Z), now with the actual service classes. |
| H3-X2 | window A: job committed, reference not yet → purge safe | protected | **FALSIFIED** — between `insertJob` and `addConsumerReference` the revision is purge-eligible (`references == []`). Conservative `uncertain` write repairs it after the fact; nothing prevents the window. |
| H3-X3 | window B: reference committed, job insert fails → no leak | no leak | **FALSIFIED** — injected one-shot `insertJob` failure (real store, real reference row) leaves a `retained` reference to a nonexistent job; purge blocked until a manual `removeConsumerReference` repair. |
| H4-N1 | unknown/stale revision id | no projection, no job | **CONFIRMED** — `projectForJob` undefined; composition refuses to construct a spec; 0 jobs |
| H4-X1 | **COUNTEREXAMPLE**: user-supplied digest via legacy raw JobSpec | no admission without authentic revision read | **FALSIFIED** — `JobService.submit` admits `{image: attacker, digest: sha256:e…}` with zero revision reads; no reference can exist (no revision), so nothing protects or binds this job. The raw JobSpec surface is not CJ02-safe by construction. |
| H5-N1 | cross-tenant see/list/project/reference | denied, no disclosure | **CONFIRMED** — tenant B gets `undefined` everywhere (existence-hidden), reference add throws, tenant A unaffected; admin principal sees all (by design) |
| H5-X1 | **COUNTEREXAMPLE**: tenant↔runtime binding at job admission | tenant B cannot name tenant A's runtime | **FALSIFIED** — tenant B submits a raw JobSpec naming tenant A's exact published repository+digest; job admitted; zero cross-tenant checks in the job path (asymmetric with the reference path, which does check). |

**Counts**: 18 executed (11 confirmations, 5 counterexamples/gaps, 2 of which — H3-P2/H3-P3 — also
cover the ambiguity/retention sub-cases). 0 flaky, 0 skipped inside the fixture.

## 3. What was proven / NOT proven

**Proven (E2, real components, deterministic):**

1. The authorized positive chain Revision→projection→JobSpec→Job→reference works and binds the
   exact verified `repository+manifest_digest` with no user-injected digest (H1).
2. Build failure, ambiguous publication, failed verification, foreign tenancy and wrong media
   kind are all rejected before any job/reference side effect (H2 positives).
3. Replay idempotency and ambiguous-ACK recovery hold **for identical input**; `uncertain`
   certainty is sticky and blocks purge (H3 positives).
4. Same-key **changed-spec** replay silently returns the old job; the reference layer cannot
   detect or record the mismatch (H3-X1).
5. Job admission and reference creation are two uncoordinated store operations; both orderings
   of a mid-composition failure leave either an unprotected job or a leaked reference (H3-X2/X3).
6. The legacy raw JobSpec surface authorizes any caller-supplied image+digest with no revision
   participation, and job admission performs no tenant↔runtime authorization (H4-X1, H5-X1).
7. The `runtime_revisions` READY guarantee is enforced by column CHECK only; the authoritative
   `record_json` column has no such constraint and `replaceRevision` writes only that column
   (H2-X1) — the projection layer has no compensating guard (H2-X2).

**NOT proven (out of scope, stays with release blockers):**

- Real Dockerfile→buildx→registry push→verify (CJ02 real-host terminal proof) — unchanged.
- Real worker OCI pull, placement, logs, multi-region scale.
- The CP HTTP layer (`POST /v1/jobs` auth/principal construction) — service/store level here;
  API behavior cited from source only.
- Real cross-process crash windows (injected one-shot failures approximate them).
- Any real-world trigger for `replaceRevision` (it has **no production caller** today; H2-X1
  proves interface reachability, not an active exploit path).
- Whether a privileged CP service token can impersonate an end-user principal in the deployed
  API (H5's principal-trust concern) — that boundary is constructed above this stack.

## 4. Architecture comparison (issue step 4)

**A — Admin-only composition of existing `getRevision` / `projectForJob` / `jobs.submit` /
`addConsumerReference` inside the CP Job API handler.**

Cannot be declared safe from this evidence:

- Changed-spec replay returns the old job with no conflict and no record (H3-X1); a composition
  cannot distinguish "same intent retried" from "different intent reusing a key".
- Whatever order the handler composes, one of the two windows opens: job-without-reference
  (purge-eligible runtime, H3-X2) or reference-without-job (leak blocking purge, H3-X3). No
  existing store primitive commits both atomically.
- The handler can overwrite the client-supplied runtime with the projection for **its own** new
  route, but the legacy raw JobSpec route remains admitted as-is (H4-X1), and JobService itself
  stays tenant↔runtime-blind (H5-X1). A is not a boundary; it is an aggregation.

**B — minimal CP-owned Revision→Job binding seam (candidate, recommended to #244).**

One service method owns the whole boundary; everything the hypothesis needs has a natural home:

| Concern | Safe owner under B |
| --- | --- |
| End-user principal (not substitutable by service token) | CP API authn/authz layer constructing the principal; the seam must receive the end-user principal explicitly (delegation semantics = L2 decision) |
| Revision existence, tenancy, READY/publication provenance | Seam: re-read via `getRevision` (tenant-filtered) + defensive `isPublicationReady` (covers the H2-X1/H2-X2 class rather than trusting the column CHECK) |
| Immutable runtime identity in the spec | Seam: fills `runtime` from `projectRuntimeRevision`; client input carries no image/digest fields at all |
| Job admission + reference claim atomically | New Store method (single IMMEDIATE transaction), e.g. `claimJobWithReference(job, reference, certainty)` — insert job, upsert reference, replay by `(tenant, idempotency_key)` **inside the same transaction**, comparing an input fingerprint (resolved revision_id + its immutable repository/digest + desired compute/execution); mismatch → typed conflict, not silent replay |
| Ambiguous outcome | Persist the reference as `uncertain` in the same transaction's failure path; release to `retained` only after authoritative terminal confirmation (existing sticky semantics already keep conservatism) |
| Purge safety | Existing `getPurgeEligibility` unchanged; the atomic claim closes both windows that today make eligibility transiently true or permanently false |
| Legacy raw JobSpec API | Unchanged for compatibility, explicitly documented as NOT CJ02-safe (H4-X1 evidence) |

Minimal target interface (shape only, no implementation authorized here):

```
ControlPlane.submitJobForRevision(principal, {
  revision_id, idempotency_key, compute, execution, storage?, network?,
}) -> { job, created, runtime: RuntimeRef }

Store.claimJobWithReference(job, reference, certainty, inputFingerprint)
  -> { job, created, reference }        // one IMMEDIATE transaction, fingerprint-checked replay
```

**Why not FAIL-and-stop.** The falsifications are bounded and their repair is a narrow,
additive seam (one service method + one transactional store method + one fingerprint rule).
Neither alternative requires a new public wire contract beyond the seam's own route, and no
existing contract must be broken to build it. If #244 judges the seam itself to constitute a
new public contract needing broader review, the honest terminal is `BLOCKED on seam review`;
this report's verdict on the *hypothesis* remains FAIL either way.

## 5. Recommendation to #244

1. Record `H-U01=FAIL` with the five counterexamples; do **not** L2-freeze the Revision→Job
   boundary on composition-A.
2. Adopt the B-candidate shape (or an equivalent single-owner seam) as the L2 CJ02 binding
   design; the fingerprint-checked transactional claim and the "runtime is never client-authored"
   rule are the two load-bearing decisions.
3. Fold H2-X1 into the seam: the re-read+`isPublicationReady` defense must not assume the
   `state` column reflects `record_json`; either fix `replaceRevision` semantics or remove the
   method from the Store interface (it has no production caller).
4. Keep CJ02 and #242 release blockers exactly as they are; this spike changes nothing about
   real-host evidence requirements.
5. This branch stays unmerged; the fixture is reusable as the first negative test suite for the
   future seam implementation.

— Local Agent (kaicreator-mm), 2026-10-10. Evidence: `raw/vitest-u01-fixture-verbose.txt`,
fixture `packages/control-plane/test/research-u01-revision-job-binding.test.ts` on
`research/v0.5.1-revision-job-binding`.
