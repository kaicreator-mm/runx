# U02 EVIDENCE — v0.5.1-u02-view r1-20261010 (#265)

## Identity

```ini
TASK_ID=U02
ISSUE=265
BRANCH=task/v0.5.1-u02-265
BASE=version/v0.5.1
INITIAL_VERSION_BASE=057aaf162389152f91f13e1a49175a979bce9025
WORKTREE=C:\xDev\kAiCreator\runx\runx-i265-u02
LOCAL_CLAIM=issuecomment-6096800931
TERMINAL_STATUS=PASS
```

A commit cannot embed its own hash, so the exact final branch HEAD sha and
tree sha are published in the PR description and the terminal issue #265
comment (verifiable with `git rev-parse HEAD` / `git rev-parse HEAD^{tree}`
on `task/v0.5.1-u02-265`). All other identities are recorded here as
committed bytes.

## Changed files (git diff --name-status 057aaf1..HEAD, path list)

```text
A  packages/admin/src/ui/console-observations.ts
A  packages/admin/test/console-observations.test.ts
A  verify/v0.5.1-u02-view/r1-20261010/EVIDENCE.md
A  verify/v0.5.1-u02-view/r1-20261010/RUN-LOG.md
A  verify/v0.5.1-u02-view/r1-20261010/SHA256SUMS
A  verify/v0.5.1-u02-view/r1-20261010/raw/fail-first-test.out.txt
A  verify/v0.5.1-u02-view/r1-20261010/raw/test-green.out.txt
A  verify/v0.5.1-u02-view/r1-20261010/raw/typecheck.out.txt
```

Nothing else changed: no `pages.ts`/nav, no `server.ts`, no
`ui/environment-pages.ts`, no control-plane source, no CP resource APIs, no
`pnpm-lock.yaml`. (Reserved common export/registration paths stay untouched
for W01.)

## Git blob SHAs of touched files

```text
63affc09425a5c3be53404729da039bf3ad0c34c  packages/admin/src/ui/console-observations.ts
8067a6c571d9e462f5f43247a251999ab177bf85  packages/admin/test/console-observations.test.ts
0a64763126458fa3ade7c51ce9419acb33633b9d  verify/v0.5.1-u02-view/r1-20261010/RUN-LOG.md
65b20be3881081891f9afc3dc9ddada4813fb579  verify/v0.5.1-u02-view/r1-20261010/raw/fail-first-test.out.txt
fd73fb8e4512c2d4dfcf0ebf1cabfb658f238bb2  verify/v0.5.1-u02-view/r1-20261010/raw/test-green.out.txt
f6e8c3b1fcf017ec8929b000a095d1a7cf7a0c92  verify/v0.5.1-u02-view/r1-20261010/raw/typecheck.out.txt
```

`EVIDENCE.md` and `SHA256SUMS` own-blob SHAs: `git ls-tree HEAD verify/v0.5.1-u02-view/r1-20261010/` (self-reference exclusion; SHA256SUMS covers this file's final bytes and excludes only itself).

## Test / typecheck statuses (all from RUN-LOG raw captures)

| Check | Command | Status |
| --- | --- | --- |
| Fail-first proof (tests authored before module exists) | `pnpm --filter @ecf/admin test` | exit 1 — `Cannot find module '../src/ui/console-observations.ts'`; legacy 126 passed (raw/fail-first-test.out.txt) |
| Full `@ecf/admin` suite (new matrix + legacy regression) | `pnpm --filter @ecf/admin test` | exit 0 — 163 passed / 4 skipped (167); new suite 37/37 (raw/test-green.out.txt) |
| Typecheck | `pnpm --filter @ecf/admin typecheck` | exit 0 — clean (raw/typecheck.out.txt) |

Root `pnpm test` intentionally NOT run (dispatch: monorepo run is slow; the
admin package suite is the legacy regression for this node).

## Contract compliance

- New module `packages/admin/src/ui/console-observations.ts` is a pure,
  leaf-style (zero-import, zero-I/O) read projector with explicit
  provenance (source / tenant / observed_at / source_reliability) and the
  six-state UI status vocabulary `known|empty|unknown|unavailable|denied|stale`.
- It is NOT a persistent schema, NOT an API DTO, NOT an alternate
  Storage/Network/Cache/Reuse runtime owner — no route, store, wire or
  owner-service changes; typed inputs are structural mirrors of existing
  service response shapes (`GET /api/v1/summary` + `cp.listJobs` JobLike,
  `GET /storage` walk, `GET /network` probe, resource-reuse telemetry
  envelope subset, `LeaseLike.offer`, provider registry).
- W01 can import it without modifying any current route.

## Explicit negative results / honest limits

- Fail-first red run captured BEFORE the module existed (missing-module
  import error) — the 37-test matrix cannot pass without the implementation.
- 401/503 flattening to `[]`/`0`: NEGATIVE proven impossible (`U02-NEG-FLATTEN`,
  `U02-D`, `U02-UA`).
- Local FS bytes as global OSS: NEGATIVE proven (`U02-NEG-LOCAL-ONLY` — scope
  is always `local_fs_path`; no global/OSS field exists in the projection).
- Partial walk / missing backend as zero: NEGATIVE proven (`U02-NEG-PARTIAL`,
  `U02-U` — UNKNOWN with null value).
- Failed/timing-only gateway probe rendered healthy: NEGATIVE proven
  (`U02-NEG-PROBE` — UNREACHABLE/UNKNOWN, never healthy).
- Reuse hits/GB savings invented without live scoped telemetry: NEGATIVE
  proven (`U02-NEG-REUSE` — UNKNOWN/NOT_CONFIGURED/NOT_SUPPORTED, `not_measured`
  never coerced).
- Offered price shown as spent cost: NEGATIVE proven (`U02-NEG-COST` — spent
  cost null + `not_measured` unless real usage exists).
- Configured provider shown live: NEGATIVE proven (`U02-NEG-PROVIDER` —
  `CONFIGURED_NOT_LIVE_VERIFIED`, never online/healthy).
- NodeImage conflated with RuntimeRevision: NEGATIVE proven (`U02-NEG-KINDS` —
  distinct owner domains; no inventory without known ID).
- Sensitive join without tenant provenance: NEGATIVE proven (`U02-NEG-TENANT`
  — DENIED, zero disclosure).
- Secret echo: NEGATIVE proven (`U02-NEG-SECRET` — key-based redaction; all
  fixture secrets are synthetic).

## Unproven E3 / NOT_RUN

- **Browser E3 = NOT_RUN → Q02** (SSR six-menu rendering, 390px, no-JS,
  keyboard/focus are Q02 browser qualification; this node ships no pages/nav
  changes).
- Real HTTP/CP integration of these projections: NOT_RUN by design (W01 owns
  route wiring); this evidence is a pure fixture matrix.
- ST-SEC01, CJ02, hidden validation, Release Qualification: NOT_RUN — this
  task PASS is NOT a release claim.
