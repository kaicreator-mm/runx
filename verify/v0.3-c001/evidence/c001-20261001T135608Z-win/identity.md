# C001 — LOCAL BUILD identity + gate record (run c001-20261001T135608Z-win)

Honest scope: LOCAL builder gates for the C001 docs-closure worktree. This bundle
covers ONLY local deterministic gates (`pnpm install --frozen-lockfile`,
`pnpm typecheck`, `pnpm test`). It is NOT Release evidence and does NOT replace
the VAL002 real-instance tuple; it proves the docs-only C001 change kept the
candidate's gate counts. Task PASS ≠ Release PASS; the final Release verdict
belongs to the Version Controller (#46).

## Exact identities at gate time

- dispatch: C001 LOCAL BUILDER (Version Controller, operator-authorized subagent,
  2026-10-01). LOCAL BUILDER role: no push, no merge, no GitHub writes, no
  self-authored Release verdict.
- repository/worktree: `C:/Dev/xCode/runx-c001-wt`, branch `task/v0.3-C001-closure`.
- gate HEAD: `d80e9f8750df98bbb345daa4f29477564a3274e5` (docs reconciliation
  commit); this evidence is committed AFTER the gates in a separate evidence-only
  commit. Untracked at gate time: `docs/implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md`
  (docs-only) — no effect on any gate.
- release candidate (validated object): `bd4237ffe68d4059b8aed3b0c2bb4a3702e653dc`
  / tree `f0edcdb5e52ec6d764ce88a9d1b20a640e15b9ab`.
- product-bytes equivalence: `git diff --name-only bd4237f d80e9f8` lists ONLY
  docs/registry files (raw/03); `git diff bd4237f d80e9f8 -- packages/` is EMPTY
  (0 lines) — every packages/** byte is identical to the candidate. After-candidate
  commits are docs/routing only, per the #94 currentness rule.
- toolchain: node v26.8.1, pnpm 10.15.1 (matches the `packageManager` pin),
  Windows win32 10.0.26200 x64, Git Bash.

## Gate results (raw logs in raw/, rc lines appended to each log)

| gate | exit | result |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | ok (raw/00; first install in this fresh worktree) |
| `pnpm typecheck` (workspace -r) | 0 | ok (raw/01). Disclosure: a FIRST attempt ran BEFORE install and failed rc=1 (`node_modules missing`); its log was overwritten (output redirect truncation) by the post-install re-run, so only the successful run's log is retained — the rc=1 attempt is recorded here and in commands.tsv, not in a raw file |
| `pnpm test` (full) | 0 | **81 files / 1018 tests PASS** (raw/02) — identical to the candidate counts (VAL002 local: 81/1018; baseline at 794e6e1 was 81/1015, +3 = VAL001-1 regression tests) |

## Known Windows vitest EOL-churn artifact (disclosed, not in any write set)

The full vitest run touched
`packages/network/test/__snapshots__/gateway-config.test.ts.snap` with pure EOL
churn: `git diff --ignore-cr-at-eol --stat` on the file is EMPTY (content-identical;
CRLF normalization warning only). Restored to HEAD before the evidence commit —
same artifact as disclosed in the accepted w-env / VAL001-1-fix / VAL002 identities.

## Scope of this bundle

- Proves: docs-only C001 change does not move any gate count; gates green at the
  C001 head (RELEASE-QUALIFICATION-v0.3.md §9).
- Does NOT prove: any cloud/network/image/Woodpecker production behavior — those
  remain bound to their own real-environment tuples (N002 E3, VAL002, I001, AC9).

## Manifest verification

`SHA256SUMS` covers every artifact in this directory except itself (7 entries,
`find . -type f ! -name SHA256SUMS | sort | xargs sha256sum`). Committed bytes may
be LF-normalized by git on commit (core.autocrlf on the Windows host; no `-text`
attribute covers this dir — same disclosure as the val001-1-fix / E3 bundles); to
verify against blob bytes: `git config core.autocrlf false` or
`git cat-file blob HEAD:<path> | sha256sum`. A CRLF-converted fresh checkout
differs in line endings only — a checkout artifact, not evidence tampering.
