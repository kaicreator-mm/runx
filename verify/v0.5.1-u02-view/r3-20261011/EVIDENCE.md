# U02 EVIDENCE — v0.5.1-u02-view r3-20261011 (#265 R3 rescue on PR #267)

## Identity

```ini
TASK_ID=U02
ISSUE=265
PR=267 (same branch, append-only commits; no force-push, no new PR)
BRANCH=task/v0.5.1-u02-265
BASE=version/v0.5.1
JIT_VERSION_BASE=version/v0.5.1@ac25a9e42e530f953806841b195e12a071fcfd0f
FIX_BEFORE_HEAD=83007ed29165625e49aa34ab064f11b83a631371
FIX_BEFORE_TREE=33125330ec5c0951d7fbeb4932c93b15dd6c50ea (independently re-derived at R3 start: `git rev-parse 83007ed^{tree}` == reviewer-recorded tree)
WORKTREE=C:\xDev\kAiCreator\runx\runx-i265-r3
R3_CLAIM=issuecomment-6100405236 (session zcode-r3-u02-20261011, exclusive)
SOURCE_REVIEW=#284 (formal PR review 5479908770): CHANGES_REQUIRED P1=3 P2=1
CONTROLLER_ADMISSION=issuecomment-6100050783 (CONTROLLER JIT R3 RESCUE ADMISSION)
MERGE=NOT_PERFORMED (CONTROLLER_ONLY_AFTER_FRESH_EXACT_HEAD_REVIEW)
```

A commit cannot embed its own hash: the exact final branch HEAD sha and tree
sha are published in the issue #265 R3 terminal comment (verifiable with
`git rev-parse HEAD` / `git rev-parse HEAD^{tree}` on `task/v0.5.1-u02-265`).
Source/test blob SHAs of the final committed bytes are listed below (staged
index SHAs, which equal the committed blobs).

## Changed paths (exactly the exclusive write set)

```text
M packages/admin/src/ui/console-observations.ts
M packages/admin/test/console-observations.test.ts
M verify/v0.5.1-u02-view/r2-20261010/SHA256SUMS   (F284-03 manifest correction, one digest line)
A verify/v0.5.1-u02-view/.gitattributes           (`* -text`, see manifest discipline below)
A verify/v0.5.1-u02-view/r3-20261011/EVIDENCE.md
A verify/v0.5.1-u02-view/r3-20261011/RUN-LOG.md
A verify/v0.5.1-u02-view/r3-20261011/SHA256SUMS
A verify/v0.5.1-u02-view/r3-20261011/raw/fail-first-red.out.txt
A verify/v0.5.1-u02-view/r3-20261011/raw/test-green.out.txt
A verify/v0.5.1-u02-view/r3-20261011/raw/typecheck.out.txt
```

No `server.ts`, no `pages.ts`/nav, no `ui/environment-pages.ts`, no
control-plane source, no CP resource APIs, no frozen S0/Product/L2 files, no
`pnpm-lock.yaml` (verified unchanged after `pnpm install --frozen-lockfile`),
no W01 integration code, no `main`, no other worktree. r1 evidence untouched;
r2 evidence untouched EXCEPT the single F284-03 manifest digest line (raw log
bytes unchanged).

## Git blob SHAs of touched source/test files (final committed bytes)

```text
f70674ae181cbf76fdd1a02bf0e49b751890bfba  packages/admin/src/ui/console-observations.ts
ae3843f9a4f588a5b544a6bb723aad85089ac209  packages/admin/test/console-observations.test.ts
```

(Computed with `git hash-object --path=<path> <file>` under the new
`* -text` attribute — LF bytes hash identically in worktree, index and
commit; cross-checked against the staged index SHAs before commit, see
RUN-LOG §9.)

## Review findings → fix mapping (review 5479908770 / issue #284)

### F284-01 (P1) — open-ended `ERR_*` taxonomy and cross-field strings still leaked canaries
Review oracles (all reproduced RED pre-fix, all GREEN post-fix):
1. `transport_error.message = "failure ERR_U02_CANARY…"` minted a taxonomy
   code via the `ERR_[A-Z0-9_]{3,30}` wildcard arm and echoed it in
   `projectReadOutcome().detail`.
2. `source="control-plane:Bearer U02_CANARY…"` survived the source scrubber
   (no bare-Bearer pattern existed without an "Authorization:" prefix).
3. ok payload `{description:"Authorization: Bearer U02_CANARY…"}` passed
   `walkSecrets` unchanged (only keys were checked, not string values).
Fix (all in `console-observations.ts`):
- `TRANSPORT_ERROR_CODE_PATTERN` is now a strictly FINITE fixed allow-list —
  the `ERR_[A-Z0-9_]{3,30}` wildcard arm is deleted; unknown error names
  (including any unknown `ERR_*` shape) fall back to the generic
  `transport_error` code. No attacker-controlled text can mint a taxonomy code.
- `redactCredentialMaterial` hardened: bare Bearer challenges
  (`bearer <token-shaped>`), credential keywords followed by token-shaped
  values without separators (`token abc123…`, `apikey sk-…`), and
  containment-based key=value pairs (env-style keys like `DB_PASSWORD=` that
  the r2 exact-keyword form missed). Token-shaped-value guards (8+ chars incl.
  a digit) prevent mangling ordinary prose and uppercase diagnostic codes.
- Single output boundary: `observation()` now scrubs EVERY user-controllable
  string field of the finished projection — object_id, owner_domain, detail,
  provenance source/tenant/observed_at, and every string leaf inside value
  (`walkSecrets` scrubs string leaves with the same scrubber). The provider
  UNKNOWN-with-configuration-facts path now also flows through `observation()`
  (new `keepValue` option) instead of building the object manually.
- Negative canary tests cover Bearer, API key, token, arbitrary
  credential-shaped input (URL userinfo, env-style secret) across detail,
  source, tenant, object_id, and nested value strings — including unknown
  error names. Red line enforced: `U02_CANARY` appears in NO serialized
  output field (asserted over full `JSON.stringify` of the projection).
- Non-secret information preserved (asserted): clean source labels, job rows,
  endpoint URLs without credentials survive unchanged.

### F284-02 (P1) — malformed/future timestamps could be promoted to KNOWN
Review oracles (all RED pre-fix, GREEN post-fix):
- `projectNetworkProbe({…, observedAt:"invalid-at", now, maxAgeSeconds:60})`
  returned KNOWN (old `isObservedAtStale` returned `false` on `NaN`).
- A probe/verification timestamp one day in the future returned KNOWN
  (`now - at < 0` was treated as "not stale").
- `projectProviderStatus({live_verified:true, verified_at:"invalid-at", …})`
  returned KNOWN, with or without a declared freshness window.
Fix:
- New three-way `timestampTrust()` ("fresh" | "stale" | "untrusted") replaces
  `isObservedAtStale()` everywhere. `untrusted` covers malformed/unparseable
  stamps, non-finite comparison values, invalid windows (negative or
  non-finite `maxAgeSeconds`) and future stamps; the frozen spec declares no
  clock-skew allowance, so anything after `now` is future. `untrusted` fails
  closed to UNKNOWN on every path: network probe, provider verification, and
  the generic `projectReadOutcome`/`projectJobSummary` read paths.
- A timestamp that ITSELF backs a live/verification claim must parse even
  without a declared window (`isParseableTimestamp` at the probe and provider
  KNOWN-promotion sites).
- Boundary semantics preserved: age exactly == maxAge is still fresh (KNOWN),
  1ms past is STALE (r2 F273-02 boundary tests unchanged and passing).
- Positive controls retained and extended: parseable, current timestamps
  still project KNOWN on all three paths.

### F284-03 (P1) — r2 fail-first raw manifest digest did not match committed bytes
- Independent re-derivation at R3 start:
  `git cat-file blob HEAD:verify/v0.5.1-u02-view/r2-20261010/raw/fail-first-red.out.txt | sha256sum`
  = `e8b6c6cbab3f682089e570877912fcd160bb54bf0dbbd38c1a5d25cdcbee9083`
  (matches the reviewer's GitHub-raw/base64 value; the r2 manifest line said
  `7b086e6e4fb5e9fcb3f9964fae95ef9e2c952bf83109650e2aee90a072a8dd15`).
- Correction: the ONE digest line in `r2-20261010/SHA256SUMS` was recomputed
  from the exact committed blob bytes and fixed. The r2 raw log bytes are
  NOT modified (blob `e8b6c6cb…` is still the fail-first RED log; the RED
  claim itself was never in doubt — only its manifest line).
- Authoritative verification recorded in RUN-LOG §4: all five r2 manifest
  entries verified OK (`sha256sum -c` EXIT=0) against exact committed blob
  bytes extracted via `git cat-file blob` (worktree checkouts on this host
  are CRLF-converted by `core.autocrlf=true`, so blob bytes are the only
  honest comparison basis; the new `.gitattributes` with `* -text` makes
  future fresh checkouts hash-match from the worktree as well).
- No RED proof was invented: the RED run evidence remains the r2 producer
  log plus this R3's own fresh fail-first RED below.

### F284-04 (P2) — caller-asserted telemetry labels are not owner-authenticity proof
- The leaf reuse KNOWN criteria (non-null caller tenant + matching
  `telemetry_tenant` stamp + `telemetry_authority:"owner_api"`) are retained
  EXACTLY as r2 built them, but are now explicitly documented as a LEAF-LEVEL
  WEAK, CALLER-ASSERTED criterion — the module no longer uses language like
  "proves scoped owner telemetry".
- Machine-checkable contract export `REUSE_OWNER_PROVENANCE_W01_GATE`
  (string constant) states the boundary: binding the caller-asserted labels
  to a trusted authenticated tenant-scoped owner source is an explicit W01
  INTEGRATION GATE. W01 code was NOT edited (per Controller admission scope).
  A contract oracle test asserts the export exists and its wording.
- Negative ownerless probes added: telemetry with NO `telemetry_authority`
  (undefined or explicit null) can never be KNOWN, with zero metric
  disclosure (no `"hits"`/`"saved_bytes"`/`999999` in any serialized field).
- Retention guard added: the weak-criterion positive control still projects
  KNOWN (r2 behavior intentionally retained, not silently strengthened).
- Capability transfer record (Controller-approved bounded transfer, stated
  in CONTROLLER JIT R3 RESCUE ADMISSION): actual owner provenance validation
  CANNOT be solved inside the pure leaf projector by design — it requires
  the W01 adapter to bind tenant/authority from authenticated owner results.
  This evidence therefore records the handoff: U02 leaf = weak criterion +
  fail-closed gates; W01 integration gate = owner authenticity. The leaf
  positive controls must NOT be counted as real owner evidence or E3 PASS.

## Fail-first RED (source untouched at run time)

```ini
RUN_AT_HEAD=83007ed29165625e49aa34ab064f11b83a631371
EXIT=1
FAILED=17 (F284-01 x6; F284-02 x10; F284-04 contract oracle x1)
PASSED=190 (= 186 baseline + 4 green-before guards: 2 ownerless probes,
          1 weak-criterion retention guard, 1 all-paths positive control)
SKIPPED=4
TOTAL=211
PRE_EXISTING_FAILURES=0 (all 17 failures are new F284 oracles; grep-verified)
RAW=raw/fail-first-red.out.txt (header records HEAD at run time)
```

Canaries are synthetic `U02_CANARY_*` fixtures only.

## GREEN after fix

```ini
EXIT=0
PASSED=207 / SKIPPED=4 (211 total)
FOCUSED=console-observations.test.ts 81/81 (37 r1 + 23 r2 + 21 new r3)
BASELINE_INTEGRITY=186 passed / 4 skipped included — no regression
RAW=raw/test-green.out.txt
```

## Typecheck

```ini
EXIT=0 (pnpm --filter @ecf/admin typecheck, tsc --noEmit)
RAW=raw/typecheck.out.txt
```

## Manifest discipline (line endings + SHA256SUMS)

- `verify/v0.5.1-u02-view/.gitattributes` added with `* -text`: all evidence
  under this directory is byte-exact (no EOL conversion) so committed blob
  bytes == fresh-checkout worktree bytes and manifests verify from either.
- All r3 raw logs were LF-normalized BEFORE any hashing (the run shells
  appended a handful of CRLF lines; normalization happened pre-hash, so the
  manifest below matches the exact committed bytes).
- `SHA256SUMS` for r3 was generated LAST from the final file bytes and does
  not include itself; `sha256sum -c` output recorded in RUN-LOG §9.
- Post-commit verification: every manifest entry re-hashed from
  `git cat-file blob HEAD:<path>`; post-push verification repeated against
  `origin/task/v0.5.1-u02-265` blobs. Results in RUN-LOG §10.

## NOT_RUN (not waived, unchanged from r2)

Browser E3 (Q02), ST-SEC01, CJ02 real E3, hidden validation, Release
Qualification. No CI PASS is claimed (combined statuses were not checked).
This is a task-level local validation, NOT a Release PASS.
