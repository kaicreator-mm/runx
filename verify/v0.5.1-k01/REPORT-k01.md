# K01 (#274) — CP atomic Job/Revision binding and disabled reference release

```ini
TASK_ID=K01
ISSUE=274
BASE=version/v0.5.1@ac25a9e42e530f953806841b195e12a071fcfd0f (LIVE head at claim; PR #268 merged @b8064fd)
BRANCH=task/v0.5.1-k01-274
WORKTREE=C:\xDev\kAiCreator\runx\runx-i274-glm
WRITE_SET_TOUCHED=store/sqlite.ts, store/schema.ts, jobs.ts, new CP tests, verify/v0.5.1-k01/**, test/fixtures/single-active-child.ts (out-of-set fixture fix — see below)
MERGE_GATE=P2-C01-01 BLOCKED (source-backed) — see the P2_C01_01=BLOCKED_SOURCE_BACKED report on issue #274
LOCAL_VERDICT=IMPLEMENTATION_PASS / MERGE_BLOCKED_BY_C01_CORRECTIVE_PR
NOT_RUN=real host E3 security (ST-SEC01), CJ02, hidden suite, Release pass
```

## What was built (one concern)

Single-owner successor admission in the CP SqliteStore (L2 §8 A03):

- `packages/control-plane/src/store/schema.ts` — additive `job_revision_bindings`
  table: unique `(tenant,job_id)` PK + unique `(tenant,idempotency_key)`, FKs to
  `jobs`/`runtime_revisions`, revision index; `TABLES` entry. No migration bump
  (idempotent `SCHEMA_SQL` post-helper, additive `IF NOT EXISTS` only).
- `packages/control-plane/src/store/sqlite.ts` — `Store.claimJobWithReference`:
  ONE `BEGIN IMMEDIATE` re-reads the tenant-scoped Revision from columns AND
  `record_json` (READY + complete verified publication + identity agreement +
  `archFromPlatform` platform gate; foreign/guessed → existence-hiding
  `not_visible`), resolves idempotency under the write lock (replay never
  redispatches; changed canonical intent → typed `conflict`; same-key legacy
  Job → `unbound_existing`; corrupt durable state → `unknown_state`), then
  commits Queued Job + binding + one `retained` consumer reference atomically.
  The fingerprint is RECOMPUTED inside the transaction from the persisted
  `spec_json` + revision id through the frozen C01 canonical projection — a
  caller-supplied fingerprint is never authority. Post-insert read-back
  re-verifies the fingerprint; any disagreement throws inside the transaction
  so rollback leaves none of the three records.
  `removeConsumerReference` now refuses bound successor references with typed
  `reference_release_not_qualified` (L2 §9 D-REF-01: release DISABLED — no
  caller-supplied proof, lease absence, terminal state, wall time or UI
  assertion qualifies; zero deletion, zero purge-eligibility change; legacy
  unbound job-kind references keep pre-K01 behavior; sticky `uncertain`
  semantics untouched).
- `packages/control-plane/src/jobs.ts` — `JobService.submitForRevision` thin
  delegation: existence precheck (existence-hiding `not_found`), store claim,
  typed EcfError mapping (`not_found` / `idempotency_conflict` / `conflict` /
  `internal`, each carrying the store conflict code).

No scheduler/release authority was added; no public/CLI/Admin route was
touched; frozen contract S0 and `packages/contracts/**` are untouched.

## Evidence (this directory)

| file | content |
|---|---|
| `raw/vitest-k01.txt` | K01 suite: 25 passed + 1 expected fail (the P2-C01-01 BLOCKED gate) |
| `raw/vitest-control-plane-full.txt` | full control-plane regression: 586 passed, 1 expected fail, 32 skipped, 0 failed |
| `raw/vitest-contracts-full.txt` | contracts regression: 287 passed |
| `raw/typecheck-all.txt` | `pnpm -r typecheck` all packages Done |
| `raw/p2-c01-01-proto-probe.ts` | the exact probe script executed against the LIVE base contract blob |
| `raw/p2-c01-01-proto-probe.txt` | probe output: proto-variant env key is silently dropped (fingerprint == empty env) |

## P2-C01-01 — executable BLOCKED gate (merge blocker)

Measured at base (probe in `raw/`): an own JSON `execution.env.__proto__` key
survives neither the zod parse nor `omitNullish`'s plain `{}`; the proto-variant
request fingerprints IDENTICALLY to the empty-env request, so under one
idempotency key it would replay a Job whose bound JobSpec never contained the
requested value. Typed rejection / fingerprint conflict is NOT met →
source-backed BLOCKED, reported on the issue. Failure locus is C01-owned
`packages/contracts/src/job-from-revision.ts@55b2a3a2` (READ_ONLY for K01; the
Store cannot distinguish post-parse).

Encoded as `K01-T26` (`it.fails`, S7 in
`packages/control-plane/test/jobs-revision-binding.test.ts`): RED the moment C01
behavior changes, forcing gate re-evaluation; turns green+removable only by a
C01 corrective PR (suggested direction in the issue report).

## Out-of-set file (for Controller adjudication)

`packages/control-plane/test/fixtures/single-active-child.ts` (+2 lines, both
keep-alive timers): `setInterval(() => undefined, ...)` left the opened
`SqliteStore` unreachable after its block, so a GC finalizer closed the
node:sqlite handle and silently DROPPED the EXCLUSIVE lock mid-test — D003
T02/T08 became intermittent (parent-side contention wins) once K01's larger
module graph shifted child-process GC timing. Reproduced outside vitest
(baseline src 5/5 fenced vs K01-tree 2/5; forced `--expose-gc` loop drops the
lock 3/3 within one tick; closure-capturing fix 5/5 fenced). The fix captures
`store` in the keep-alive closures — zero semantic change to what D003 tests.
Reported here because the file sits outside the K01 write set; a Controller may
prefer it split into a tiny D003 fixture PR if one-concern is read strictly.

## Local check layer (Windows, advisory; Woodpecker main/tag remains authoritative)

- K01 suite: 25 passed + 1 expected fail (T26 gate), file-backed durability
  cases included (T18/T19 close+reopen).
- Full control-plane: 586 passed / 1 expected fail / 32 skipped / 0 failed —
  includes legacy `jobs.test.ts` AC8, RT003, ENV002, CHK002/RES001/RES002 and
  D003 single-active suites.
- contracts: 287 passed.
- `pnpm -r typecheck`: all packages Done.
- NOT RUN: real host CJ02, ST-SEC01 security, hidden suite, Release pass —
  not claimable from W1 tests (per issue).

## Exact head

- Branch `task/v0.5.1-k01-274`, one commit on top of
  `version/v0.5.1@ac25a9e42e530f953806841b195e12a071fcfd0f`. PR base
  `version/v0.5.1`, no self-merge; SHA256SUMS over this directory in `SHA256SUMS`.
