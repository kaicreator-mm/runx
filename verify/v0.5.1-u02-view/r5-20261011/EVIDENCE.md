# U02 EVIDENCE — v0.5.1-u02-view r5-20261011 (#265 R5 rework on PR #267)

## Identity

```ini
TASK_ID=U02
ISSUE=265
PR=267 (same branch, append-only commits from c3fa9a2ed10adf6a32abb17ed681493b1e4fa468; no force-push, no new PR)
BRANCH=task/v0.5.1-u02-265
BASE=version/v0.5.1
JIT_VERSION_BASE=version/v0.5.1@d96f40438f3ff18f3f1a5715020942a806405a34
LIVE_VERSION_AT_START=version/v0.5.1@3b911fbc4d669532b22e971b1bedad5316338918 (K01 merged ahead; no rebase — append-only on the same PR branch)
FIX_BEFORE_HEAD=c3fa9a2ed10adf6a32abb17ed681493b1e4fa468  (== live PR #267 head reviewed in #296)
WORKTREE=C:\xDev\kAiCreator\runx\runx-i265-r4
R5_CLAIM=issuecomment-6106081210 (session zcode-u02-r5-20261011-fixpar, exclusive)
SOURCE_REVIEW=#296 (terminal): PASS_FOR_CONTROLLER_MERGE P0=0 P1=0, bounded P2 x3; P2-1 r1 manifest residue, P2-2 half-declared-window fail-open
CONTROLLER_ADMISSION=CONTROLLER EXACT-HEAD RENEWED FIX ADMISSION on #265 (2026-10-11T05:48:37Z, R5 authorized, PR_MERGE=HOLD_FRESH_EXACT_HEAD_REVIEW_REQUIRED)
MERGE=NOT_PERFORMED (CONTROLLER_ONLY_AFTER_FRESH_EXACT_HEAD_REVIEW)
```

A commit cannot embed its own hash: the exact final branch HEAD sha and tree
sha are published in the issue #265 R5 terminal comment (verifiable with
`git rev-parse HEAD` / `git rev-parse HEAD^{tree}` on `task/v0.5.1-u02-265`).

## Changed paths (exactly the exclusive write set)

```text
M packages/admin/src/ui/console-observations.ts
M packages/admin/test/console-observations.test.ts
M verify/v0.5.1-u02-view/r1-20261010/SHA256SUMS   (Fix A: one stale digest line corrected, see ../corrections-r5.md)
A verify/v0.5.1-u02-view/corrections-r5.md        (Fix A: append-only correction record)
A verify/v0.5.1-u02-view/r5-20261011/EVIDENCE.md
A verify/v0.5.1-u02-view/r5-20261011/RUN-LOG.md
A verify/v0.5.1-u02-view/r5-20261011/verify-manifests.mjs
A verify/v0.5.1-u02-view/r5-20261011/SHA256SUMS   (excludes itself; verified against committed blobs post-commit)
A verify/v0.5.1-u02-view/r5-20261011/raw/fail-first-red.out.txt
A verify/v0.5.1-u02-view/r5-20261011/raw/manifest-git-blob-precorrection.out.txt
A verify/v0.5.1-u02-view/r5-20261011/raw/test-green.out.txt
A verify/v0.5.1-u02-view/r5-20261011/raw/test-green-full-suite.out.txt
A verify/v0.5.1-u02-view/r5-20261011/raw/typecheck.out.txt
```

No `server.ts`, no `pages.ts`/nav, no `ui/environment-pages.ts`, no
control-plane source, no CP resource APIs, no frozen S0/Product/L2 files, no
`pnpm-lock.yaml`, no W01 integration code. r2/r3/r4 evidence directories and
all raw evidence bytes (r1–r4) untouched — the r1 fix is a ONE-LINE manifest
digest correction recorded transparently in `../corrections-r5.md`, never a
history rewrite.

## Findings closed

- **F296-P2-2 (half-declared freshness window fail-open)**: the freshness
  construction previously declared a window only when BOTH `now` and
  `maxAgeSeconds` were present, so a caller supplying `maxAgeSeconds: 60`
  WITHOUT `now` silently degraded to no-window semantics and a far-past
  observation still rendered KNOWN — the caller-requested expiry was
  silently discarded. Fix (fail-closed variant, chosen over wall-clock
  derivation because the module's trust model forbids the real clock from
  conferring trust): a HALF-declared window (exactly one of the two inputs)
  is INCOMPLETE — every success path that could claim KNOWN/STALE fails
  closed to UNKNOWN with a fixed bounded detail
  (`FRESHNESS_WINDOW_INCOMPLETE … not silently discarded`), on all six
  window-capable paths (job summary incl. the empty-read path, network
  probe, compute cost, provider live verification, node images, runtime
  revision detail). Failed reads keep their preserved UNAVAILABLE/DENIED
  negatives; both-absent keeps the authorized F289-01 no-window KNOWN
  semantics; both-present keeps exact F273-02/F284-02 window semantics.
  13 new tests (10 RED→GREEN oracles + 3 green controls), see RUN-LOG §3–§4.
- **F296-manifest / ex-F289-03 residue P2-1 (r1 SHA256SUMS reproducibility)**:
  all 22 manifest entries of r1/r2/r3/r4 were recomputed from committed Git
  blob bytes at the R5 pre-correction HEAD
  `c3fa9a2e…` (`git cat-file blob "$(git rev-parse <rev>:<path>)" |
  sha256sum`): 21/22 matched, exactly ONE failure — the r1
  `raw/fail-first-test.out.txt` line (`d6cbd47b…` phantom) — corrected in
  place to the pinned committed blob digest
  `06234a22c331c0c18b03475fee3d042d0850de6b9132aba122fef205fdeac581`
  (blob `65b20be3881081891f9afc3dc9ddada4813fb579`, byte-identical at its
  adding commit `9ff5966` and at HEAD; raw bytes UNTOUCHED). Root cause
  recorded honestly in `../corrections-r5.md`: a stale phantom manifest
  value, NOT Windows text-transform (`* -text` keeps `worktree==blob`, shown
  for every entry in `raw/manifest-git-blob-precorrection.out.txt`). r5's
  own manifest is generated from final bytes and re-verified against the
  committed blobs at the final R5 HEAD (post-commit result in the #265 R5
  terminal comment; `SHA256SUMS` excludes itself — self-reference is
  impossible, same rule as r4).

## Preserved negatives (regression-checked green)

Full existing matrix stays green (234 passed / 4 skipped): 401/503 never
flatten to `[]`/0; local FS bytes stay local-path scope, partial walk →
UNKNOWN; failed probe never healthy (UNAVAILABLE/DENIED vocabulary kept);
optional reuse without live scoped owner telemetry → UNKNOWN, no invented
hits/bytes; offered price != spent cost; configured != live-verified;
NodeImage != RuntimeRevision; tenant-scope provenance required before the
sensitive join; no secret material in any projected key or value; F289-01
no-window future-stamp and no-window current-KNOWLEDGE semantics unchanged.

## Honest limits

- Task-level LOCAL evidence only: NOT a Release PASS, NOT ST-SEC01/CJ02/
  hidden/browser validation, no CI run exists on this branch head.
- The tenant/telemetry-authority reuse gate remains a WEAK caller-asserted
  leaf criterion; `REUSE_OWNER_PROVENANCE_W01_GATE` still awaits real W01
  integration (P2-3 of #296, ownership unchanged).
- The r5 `SHA256SUMS` self-hash and the final committed-HEAD re-verification
  of every r1..r5 entry are published in the #265 R5 terminal comment.
