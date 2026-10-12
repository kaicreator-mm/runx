# R5 EVIDENCE MANIFEST CORRECTION — r1 SHA256SUMS git-blob reproducibility (#265, review #296 F296-manifest / ex-F289-03 residue P2-1)

Append-only correction record. No raw evidence bytes were modified; no
history was rewritten. The only content edit is the ONE stale digest line
inside the historical r1 `SHA256SUMS` manifest, listed below.

## What was corrected (complete list — exactly one entry)

| manifest | entry | old digest (WRONG) | new digest (= committed Git blob) |
|---|---|---|---|
| `verify/v0.5.1-u02-view/r1-20261010/SHA256SUMS` | `raw/fail-first-test.out.txt` | `d6cbd47b32ba19e9b9cc36cf5c8f7c7fa27e7fac7ee26d87b289f8fa14548418` | `06234a22c331c0c18b03475fee3d042d0850de6b9132aba122fef205fdeac581` |

The new digest is exactly the value the Controller pinned in the R5
admission (#265, 2026-10-11T05:48:37Z).

## Why (honest root cause, empirically established)

- The r1 manifest line was a stale/phantom value from an earlier draft of
  the red log, never recomputed before the r1 commit. This confirms the
  account already committed in `r4-20261011/F289-03-CORRECTION.md`;
  `d6cbd47b…` is not a valid object name anywhere in this repository and is
  not derivable from any committed byte range of the file.
- The Controller's working hypothesis "Windows text-transform made the
  worktree hash differ from the blob" was tested and DOES NOT hold for these
  evidence files: `verify/v0.5.1-u02-view/.gitattributes` declares `* -text`
  (all line-ending conversion disabled), and the R5 verification shows
  `worktree==blob` for EVERY committed evidence entry in r1–r4 (see
  `r5-20261011/raw/manifest-git-blob-precorrection.out.txt`). The single
  mismatch was a wrong recorded value, not a platform transform.

## How every digest is computed (git blob bytes, never a worktree rendering)

```bash
# digest of the exact committed bytes (used for every r1..r5 entry):
git cat-file blob "$(git rev-parse <rev>:<repo-path>)" | sha256sum

# the corrected entry, reproducible from any clone (immune to autocrlf):
git cat-file blob "HEAD:verify/v0.5.1-u02-view/r1-20261010/raw/fail-first-test.out.txt" | sha256sum
# → 06234a22c331c0c18b03475fee3d042d0850de6b9132aba122fef205fdeac581
git rev-parse "HEAD:verify/v0.5.1-u02-view/r1-20261010/raw/fail-first-test.out.txt"
# → 65b20be3881081891f9afc3dc9ddada4813fb579 (identical at adding commit 9ff5966 and at HEAD)
```

Reproducible in bulk with the committed read-only verifier:

```bash
node verify/v0.5.1-u02-view/r5-20261011/verify-manifests.mjs --rev HEAD
```

## Verification scope and results (R5)

- ALL manifest entries of r1 (5), r2 (5), r3 (5), r4 (7) were recomputed from
  `git cat-file blob` at the R5 pre-correction HEAD
  `c3fa9a2ed10adf6a32abb17ed681493b1e4fa468`: 21/22 matched, with exactly ONE
  git-blob-sourced failure — the r1 line corrected above. This matches the
  independent #296 reviewer count ("r1 4/5, r2 5/5, r3 5/5, r4 7/7"); the
  Controller admission's phrasing "r1 SHA256SUMS 4/5 FAIL" is read as that
  same 4-of-5-verify result, not four failing lines — no fourth failing
  entry exists (raw evidence: `r5-20261011/raw/manifest-git-blob-precorrection.out.txt`).
- Blob stability: every raw evidence file's blob at its ADDING commit is
  byte-identical to its blob at HEAD (append-only discipline held; r1 raw
  fail-first blob `65b20be3…` identical at `9ff5966` and `HEAD`). The r2
  manifest itself legitimately differs from its adding commit `83007ed`
  because R3 already corrected one r2 line in place (F284-03); the r2
  manifest at HEAD verifies 5/5.
- r5 entries are generated from final bytes and re-verified against the
  committed blobs at the final R5 HEAD after commit (results published in
  the #265 R5 terminal comment; a committed file cannot embed the hash of
  its own final commit, and `SHA256SUMS` excludes itself for the same
  self-reference reason as r4).

## Disposition

- r1 raw evidence bytes: UNTOUCHED (blob `65b20be3…` unchanged since
  `9ff5966`).
- The corrected r1 `SHA256SUMS` makes every manifest entry in every round
  resolve to the real committed Git blob at the final R5 HEAD.
- This file is the authoritative R5 correction record; r4's
  `F289-03-CORRECTION.md` and `COMMITTED-BYTES-VERIFICATION.md` remain the
  historical record of the earlier disposition.
