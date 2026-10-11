# F293-02 DISCREPANCY NOTE — r1-20261011 manifest referenced absent files

## The original problem (found by the fresh independent review, issue #293)

The `SHA256SUMS` manifest committed in round 1 (e76f6a48) lists 7 entries, but
only 3 of them (`EVIDENCE.md`, `raw/diff-stat.txt`, `SHA256SUMS` itself aside)
were actual git blobs: the five `raw/*.log` entries
(fail-first-test.log, green-admin-full.log, green-cli-regression.log,
green-security-test.log, typecheck.log) were NOT in the commit. The manifest
referenced files that resolved to no blob at HEAD, so the committed evidence
was not reproducible as committed, and the #275 terminal wording over stated
the commit content.

## Root cause

The repo-root `.gitignore` line `*.log` silently excluded the five raw logs
from `git add` when the round-1 evidence was committed. The files remained on
the builder worktree disk (untracked, ignored), so `git status` was clean and
the omission was invisible to the builder. No digest was ever fabricated: the
two entries that WERE committed verified from git blob bytes at review time.

## What was done now (repair, append-only)

1. The five on-disk round-1 log files were found intact in the worktree and
   verified byte-identical to the already-committed manifest expectations
   (sha256 over worktree bytes == the manifest digests below). They are now
   actually committed as blobs (`* -text` in the directory .gitattributes
   means worktree bytes == blob bytes, so every manifest entry now resolves
   to a real git blob and verifies).
2. `verify/v0.5.1-s01/.gitignore` now negates `*.log` for this subtree so an
   evidence log can never be silently dropped by `git add` again.
3. This note (DISCREPANCY.md) is added and appended to SHA256SUMS.
4. The F293-01/F293-03 code rework was re-evidenced fresh in
   `../r2-20261011/` (fail-first red run against pre-fix source, green runs,
   typecheck) with SHA256SUMS computed and verified against git blob bytes.
