# K01 R2 rescue evidence — F280-01/02/03 repair (#280 review 5479301584)

Rescue session: `zcode-r2-k01-20261011-000439` (worktree `runx-i274-r2`, branch `task/v0.5.1-k01-274`).

## HEAD / tree

| | SHA |
|---|---|
| Base (pre-fix, reviewed HEAD) | `47dc9df14686bc688ea44c30a630cff47ae2a12d` |
| Post-fix HEAD (this evidence) | `b1696435bf73fe43902c5045bbd34326d6bfc388` |
| Post-fix tree | `721bc0bbe35c85fe95523ba521fbfa36613b7189` |
| Version base | `version/v0.5.1` @ `ac25a9e42e530f953806841b195e12a071fcfd0f` |

Changed paths (exclusive write set respected):

- `packages/control-plane/src/store/sqlite.ts`
- `packages/control-plane/test/jobs-revision-binding.test.ts`
- `verify/v0.5.1-k01/r2-20261010/**` (this directory)

`jobs.ts` and `store/schema.ts` needed no changes. `pnpm-lock.yaml` untouched. The
2-line `test/fixtures/single-active-child.ts` exception accepted by #280 kept as-is.

## Commands and exit codes

| Command | Exit | Raw output |
|---|---|---|
| `npx vitest run --project @ecf/control-plane test/jobs-revision-binding.test.ts` (fail-first, pre-fix at 47dc9df) | 1 | `red-fail-first.txt` |
| `npx vitest run --project @ecf/control-plane test/jobs-revision-binding.test.ts` (post-fix) | 0 | `green-k01-suite.txt` |
| `pnpm test` (control-plane full, post-fix) | 0 | `green-cp-full.txt` |
| `pnpm test` (contracts read-only regression, post-fix) | 0 | `contracts-regression.txt` |
| `pnpm -r typecheck` | 0 | `typecheck.txt` |
| `npx biome check` on both changed files | 0 | clean (no output) |

## Fail-first RED (raw, pre-fix at 47dc9df)

New S8 oracle tests, run BEFORE the implementation change: **4 failed | 27 passed | 1 expected fail (T26)**.

- `K01-T27` (F280-01 runtime image/digest mutation via real `store.updateJob`) — FAIL: replay returned instead of typed `unknown_state`.
- `K01-T28` (F280-01 spec job tenant/source mutation via real `store.updateJob`) — FAIL: `expected 'replay' to be 'conflict'`.
- `K01-T29` (F280-01 durable job row tenant / binding key drift by raw SQL) — FAIL: twin admission attempt hit `UNIQUE constraint failed: job_revision_bindings.tenant, job_revision_bindings.idempotency_key` (no typed denial existed).
- `K01-T30` (F280-02 `record_json.revision_id` drift from SQL PK, READY intact) — FAIL: `expected 'created' to be 'conflict'` — the forged identity was admitted and bound.
- `K01-T31` (F280-03 network-only delta) and `K01-T32` (lifecycle-only positive guard) PASS at pre-fix HEAD by design: the fingerprint has always covered `network` (review finding was the missing executable test, not a behavioral gap), and lifecycle-only updates never touch the verified fields.

## GREEN (post-fix)

- K01 suite `jobs-revision-binding.test.ts`: **31 passed | 1 expected fail (T26 P2-C01-01 gate, unchanged)** — `green-k01-suite.txt`.
- Control-plane full: **592 passed | 1 expected fail (T26) | 32 skipped** (r1 baseline 586 passed + 6 new S8 tests; zero regressions) — `green-cp-full.txt`.
- Contracts: **287 passed** (read-only regression) — `contracts-regression.txt`.
- Typecheck: `pnpm -r typecheck` exit 0 — `typecheck.txt`.

## F280 behavior comparison (pre-fix → post-fix)

| Oracle | Pre-fix (47dc9df) | Post-fix (b169643) |
|---|---|---|
| F280-01: same-key retry after `updateJob` runtime image/digest mutation | silent `created=false` replay of a Job pointing at attacker runtime | typed `unknown_state`, zero new Job/binding/ref rows (T27) |
| F280-01: spec job tenant/source mutation | silent replay | typed `unknown_state`; restoring spec restores honest replay (T28) |
| F280-01: job row tenant / binding key SQL drift | twin admission attempt (UNIQUE throw or replay) | typed `unknown_state`, never rebound, never twinned (T29) |
| F280-02: `record_json.revision_id` ≠ SQL PK (READY intact) | admission binds forged identity (`created`) | typed `invalid_revision`, zero rows/refs (T30) |
| F280-03: same key, network-only delta | (untested) | typed fingerprint `conflict`, counts unchanged (T31) |
| Positive: lifecycle-only patch/transition then same-key retry | replay | still clean `created=false` replay (T32) |

## Implementation notes

- Replay resolution now goes through the durable `UNIQUE(tenant, idempotency_key)`
  binding authority first; a job row alone never triggers admission. A bound job
  whose binding identity drifted from the job is `unknown_state`; a truly unbound
  legacy job keeps `unbound_existing` (T14/T24 still green).
- All F280-01 checks (job row columns, binding row columns, persisted spec runtime
  vs current verified READY Revision `repository`/`manifest_digest` columns, spec
  job identity, fingerprint recompute from persisted bytes, protective reference
  presence) execute inside the same single `BEGIN IMMEDIATE`.
- F280-02 adds the SQL `revision_id` column to the authoritative re-read and
  requires row PK = requested id = `record_json.revision_id` before any
  admission work.
- `K01-T26` `it.fails` gate untouched; `packages/contracts/**` untouched.

## NOT_RUN

ST-SEC01 (host E3), CJ02 real E3, hidden validation, Release — as before.
T26 stays an expected fail until C01 PR #278 merges and K01 is rebased.

All outputs sanitized (no tokens/keys). SHA256SUMS in this directory covers the
five raw `.txt` files and this EVIDENCE.md; verified with `sha256sum -c`.
