# EVIDENCE — C01-P2-01 / Issue #277 — run r2-20261010 (corrective)

Corrective local rescue run for the independent review of PR #278
(review id `5479218190`, CHANGES_REQUESTED, findings F-01 P1 / F-02 P1 /
F-03 P2). Appends one commit to the SAME PR branch; no force-push, no new PR.
Pre-fix behavior evidence was captured on the exact review HEAD before any
source change; the fix was then implemented and re-validated.

## Identity

- Repository: `kaicreator-mm/runx`
- Worktree: `<worktree>` (dedicated rescue worktree)
- Branch: `task/v0.5.1-c01-p2-277` (PR #278 branch, append-only)
- JIT verified starting HEAD: `15ebabebc9d1d4ac7f52cc0dffece249c173b098`
  (== EXPECTED_STARTING_PR_HEAD from the Controller RESCUE HANDOFF)
- RESCUE_CLAIM: issue comment `6099601379`, session
  `zcode-r2-c01-20261010T161848Z`
- BASE: `version/v0.5.1` @ `ac25a9e42e530f953806841b195e12a071fcfd0f`
  (tree `2b73d3f3e444ecf1e2970d83ca2a9b51f06bd17a` — live-verified, see
  `frozen-identity.txt`; the r1 EVIDENCE.md value for this tree was wrong and
  is corrected under F-03 below)
- Review HEAD (pre-fix): `15ebabebc9d1d4ac7f52cc0dffece249c173b098`
  (tree `cd35fe14cbb40b2111a55b0d7ca435a99c585b1b`)
- New HEAD/tree: recorded in the PR-terminal issue comment (self-referential
  SHAs would be stale by construction)
- Identity version unchanged: `JOB_FROM_REVISION_IDENTITY_VERSION = 1`,
  contract version `0.5.1-jfr001-r1`

## Changed paths (exclusive write set)

- `packages/contracts/src/job-from-revision.ts` — guard replaced: r1
  descriptor-only validation (`hasUnsafeOwnKey` + `superRefine`) replaced by
  an authoritative deep-frozen plain wire snapshot pipeline
  (`guardedWireSchema`) composed INSIDE both exported schemas
  (`JobFromRevisionRequestSchema`, `AcceptedJobIntentSchema`)
- `packages/contracts/test/job-from-revision.test.ts` — +9 tests in a new
  `C01-P2-01 r2 corrective` describe block (5 fail-first counterexamples that
  failed on r1, 4 regression pins)
- `verify/v0.5.1-c01-p2-01/r2-20261010/**` — this evidence run
- `verify/v0.5.1-c01-p2-01/r1-20261010/EVIDENCE.md` — F-03 correction only
- Nothing else: `packages/contracts/src/application-api.ts`,
  `packages/contracts/src/job.ts`, `packages/control-plane/**`,
  `pnpm-lock.yaml` all zero-diff vs base (see Frozen-authority section).

## F-01 (P1) — cyclic reference escape: before/after

r1 guard bug: `seen.has(input)` returned `false` for already-seen nodes, so
cycles PASSED the guard; the frozen non-strict `NetworkSpecSchema` then
STRIPPED the cyclic key (`network.loop = network`) and the request was
accepted/fingerprinted identically to a clean request ⇒ wrong same-key
replay. The pre-existing r1 cyclic `execution.env` test was
non-discriminating (zod's `z.record(z.string, z.string)` typing already
rejects object-valued entries) and could not prove guard safety.

`prefix-escape-probe.txt` (verbatim stdout, run on review HEAD 15ebabe
BEFORE any source change):

- `cyclic_network_parse_ok = true` — guard+schema ACCEPTED the cyclic wire
- `cyclic_network_fingerprint = 7e592a47db4e8413587669f41c7605ea3e2dd4c5099c66391e173063ace53747`
  `cyclic_fp_equals_clean = true` — EXACT collision with the clean request
- `cyclic_same_key_verdict = replay_existing` — hostile request bound the
  clean Job (created:false replay of the wrong JobSpec)

`postfix-behavior-probe.txt` (same probe, r2 fix applied):

- `cyclic_network_parse_ok = false` — denied BEFORE any Zod normalization
- `cyclic_adapter_denial = ok=false code=invalid_request` — typed denial
- `cyclic_fingerprint_throws = true` — canonical/fingerprint callers throw
- `cyclic_same_key_verdict = THREW` — no verdict computable; zero wrong
  replay even for callers bypassing the typed adapter

Implementation: the snapshot walk rejects EVERY cycle (DFS path set), plus
memoization keeps shared-reference (DAG) inputs O(n) and behavior-compatible.

## F-02 (P1) — Proxy descriptor/get mismatch: before/after

r1 guard bug: the guard inspected only `Reflect.ownKeys` + own descriptors,
so a Proxy with ordinary descriptors but a hostile `get` trap passed the
guard; Zod then consulted the trap — an untyped raw Error escaped
`parseJobFromRevisionRequest`/`safeParse`, and a value-substituting trap fed
Zod a different object (here: own-JSON `__proto__` payload that zod's record
normalization silently drops) that the guard never saw.

`prefix-escape-probe.txt` (run on review HEAD 15ebabe BEFORE any change):

- `throwing_proxy_RAW_THROW = trap-boom (UNTYPED ESCAPE)` — raw Error out of
  the typed adapter
- `substitution_proxy_parse_ok = true | env_reads_via_get_trap = 1` — Zod
  re-read the untrusted object through the get trap after the guard had
  inspected benign descriptors

`postfix-behavior-probe.txt` (r2 fix applied):

- `throwing_proxy_result_ok = true | raw_throw = false |
  trap_invocations = 0` — the typed pipeline is intact; the descriptor-
  attested compute block is accepted and the trap is never consulted
- `substitution_proxy_parse_ok = true | env_reads_via_get_trap = 0` — the
  accepted/fingerprinted content is EXACTLY the descriptor-attested wire;
  the trap-substituted payload is never read by the contract

Implementation (review-asked "unique authoritative immutable plain wire
snapshot"): `guardedWireSchema` evaluates the untrusted input EXACTLY ONCE
into a plain snapshot built from OWN data descriptors only (`Reflect.ownKeys`
+ `Object.getOwnPropertyDescriptor`; accessor getters are never invoked, so
the r1 "accessor getters never invoked (spy=0)" property now holds through
the whole pipeline, not just the guard). The snapshot is recursively
revalidated (reserved/symbol/accessor-free, depth <= 64) and deep-frozen;
the subsequent Zod body schemas parse ONLY the snapshot. Snapshot
construction failures — get trap exceptions cannot occur (traps are never
invoked) but vanishing/accessor descriptors, symbol keys, reserved own keys,
non-index/sparse arrays, functions, cycles and depth > 64 all throw
internally — are converted to a typed `invalid_request` issue; the pipe
short-circuits so the body schema never sees a rejected wire. Nothing ever
re-reads the untrusted original after snapshotting.

## F-03 (P2) — base-tree provenance correction

`git rev-parse ac25a9e42e530f953806841b195e12a071fcfd0f^{tree}` ⇒
`2b73d3f3e444ecf1e2970d83ca2a9b51f06bd17a` (also live-verified via
`git cat-file -p <base>^{tree}`; full battery output in
`frozen-identity.txt`). `38ef4a997ea5d0bd8223554f8f634986898f95f3` is the
tree of the source-fix commit `325ab28`, as the review stated. The r1
`EVIDENCE.md` JIT-BASE line was corrected in place (value replaced + explicit
CORRECTION note added); r1 raw logs were NOT touched (their recorded value
belongs to the `325ab28` tree line and is correct). Both evidence
directories' SHA256SUMS regenerated and verified after all edits.

## Fail-first (RED) — final test file vs pre-fix r1 source

Command: `pnpm --filter @ecf/contracts test` with the r2 test file and the
UNFIXED (review HEAD) source — exit 1:

**5 failed / 301 passed (306)** — `test-fail-first-raw.txt`. Failing exactly:

1. denies a nested cyclic network reference before the non-strict strip path (F-01)
2. denies an indirect cycle reached through a nested object (F-01)
3. a same-key cyclic-network request can never replay the clean binding (F-01)
4. never lets a throwing Proxy get trap escape or leak into the pipeline (F-02)
5. parses only the authoritative snapshot and never re-reads a Proxy get trap (F-02)

The 4 `r2 pin` tests (accessor-descriptor Proxy, symbol keys, depth, valid
fingerprint identity) pass on r1 by design — they pin invariants, not
regressions. All 297 pre-existing tests passed on r1 with the new file
(301 = 297 + 4 pins).

## Fixed behavior (GREEN) — r2 source + final test file

- `pnpm --filter @ecf/contracts test` — exit 0,
  **306/306 passed** across 9 files (66 tests in
  `job-from-revision.test.ts`; 47 skipped in the focused run) —
  `test-green-raw.txt`; zero regressions of the r1 suite (297) or the r1
  guard tests.
- Focused guard subset (`pnpm exec vitest run --project @ecf/contracts
  -t "C01-P2-01"`) — exit 0, **19 passed / 0 failed** (10 r1 + 9 r2) —
  `guard-focused-raw.txt`.
- `pnpm --filter @ecf/contracts typecheck` — exit 0 — `typecheck-raw.txt`.
- Workspace-wide `tools/task-check.sh` was NOT re-run in r2 (r1 recorded
  2103 passed / 86 skipped); the changed surface is confined to the
  contracts package, which is fully green above.

## Identity preservation (hard invariant)

- Canonical valid-request fingerprint byte-identical pre/post fix:
  `7e592a47db4e8413587669f41c7605ea3e2dd4c5099c66391e173063ace53747`
  (pre-fix probe line `valid_request_fingerprint`, post-fix probe line
  `valid_request_fingerprint` + `identity_unchanged_vs_prefix = true`;
  also pinned as a test assertion).
- `JOB_FROM_REVISION_IDENTITY_VERSION` stays `1`; contract version stays
  `0.5.1-jfr001-r1` (grep in `frozen-identity.txt`). Input-tightening did
  NOT bump identity.

## Frozen-authority verification

All exit codes verbatim in `frozen-identity.txt`:

- `git diff --exit-code ac25a9e… -- packages/contracts/src/application-api.ts`
  → exit 0 (byte-identical; blob `4f3cdd39322245a659ff95179c6ea07888501884`,
  also asserted by the in-suite tripwire)
- `git diff --exit-code ac25a9e… -- packages/contracts/src/job.ts`
  → exit 0 (blob `dda3a087e70ecf4fdb8e42e0f382031c77150685`, tripwire-passed)
- `git diff --exit-code ac25a9e… -- packages/control-plane` → exit 0 (zero diff)
- `git diff --exit-code ac25a9e… -- pnpm-lock.yaml` → exit 0

## Log sanitization

All `*.txt` artifacts: ANSI escapes stripped; machine-specific absolute paths
masked (`<worktree>`, `<tmp>`, `<user-home>`); content otherwise verbatim
including exit-code lines. The probe scripts are throwaway files outside the
repository; their verbatim stdout is the probe evidence.

## Disposition

- F-01/F-02: FIXED (fail-first proven) and locally validated.
- F-03: CORRECTED (r1 EVIDENCE.md + SHA256SUMS refresh, this run's evidence).
- INDEPENDENT_REVIEW=NOT_RUN for the NEW HEAD (a fresh, different reviewer
  must assess the new exact HEAD before any Controller merge).
- MERGE=NOT_PERFORMED (CONTROLLER_ONLY_AFTER_REVIEW); PR remains #278.
- NOT_RUN and NOT waived: ST-SEC01, CJ02 real E3, hidden validation, Release.
- K01 #274 remains merge-blocked by this PR until it merges + K01 rebase
  re-validation; no K01 worktree/claim was touched.
