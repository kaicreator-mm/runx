# F289-03 CORRECTION — r1 manifest digest for `raw/fail-first-test.out.txt` (#265 R4, review #289)

## What the independent review found (correct)

The r1 fail-first evidence manifest recorded a SHA256 that does not match the
bytes actually committed for `verify/v0.5.1-u02-view/r1-20261010/raw/fail-first-test.out.txt`.

## The facts (re-verified at R4 on HEAD fec22b41f04a45a25ac117f33c644e28594096cd)

```ini
FILE=verify/v0.5.1-u02-view/r1-20261010/raw/fail-first-test.out.txt
MANIFEST_RECORDED=d6cbd47b32ba19e9b9cc36cf5c8f7c7fa27e7fac7ee26d87b289f8fa14548418  (WRONG)
ACTUAL_CONTENT_SHA256=06234a22c331c0c18b03475fee3d042d0850de6b9132aba122fef205fdeac581  (CORRECT)
GIT_BLOB_SHA1=65b20be3881081891f9afc3dc9ddada4813fb579
FIRST_COMMITTED_IN=9ff5966 (feat(admin): U02 truthful Resource/Overview/Reuse read projections #265)
R1_MANIFEST_INTRODUCED_IN=9ff5966
```

The wrong digest is not derivable from any committed byte range of the file,
and `d6cbd47b…` is not a valid object name anywhere in this repository
(`git cat-file -t d6cbd47b32ba19e9b9cc36cf5c8f7c7fa27e7fac7ee26d87b289f8fa14548418`
→ `fatal: Not a valid object name`). It is a stale/phantom value.

## Honest account of the error

The r1 `SHA256SUMS` was generated against an earlier draft of the red log and
the manifest line was not recomputed from the final bytes before the r1
commit (the r1 run log carries a header line naming the source HEAD that was
finalized after the digest was taken). The other four r1 manifest lines were
computed from the final bytes and are correct. This was a manifest-generation
process error — the underlying red-log EVIDENCE bytes themselves are intact
and were never altered after their introducing commit.

## How to verify (reproduce independently)

From any clone of `task/v0.5.1-u02-265` (no worktree checkout needed, immune
to `core.autocrlf`):

```bash
git cat-file blob HEAD:verify/v0.5.1-u02-view/r1-20261010/raw/fail-first-test.out.txt | sha256sum
# → 06234a22c331c0c18b03475fee3d042d0850de6b9132aba122fef205fdeac581

git rev-parse HEAD:verify/v0.5.1-u02-view/r1-20261010/raw/fail-first-test.out.txt
# → 65b20be3881081891f9afc3dc9ddada4813fb579
```

Because `verify/v0.5.1-u02-view/.gitattributes` declares `* -text`, a fresh
checkout preserves the LF bytes and `sha256sum` over the worktree file gives
the same digest.

## Disposition

- History is NOT rewritten: the r1 commit, its raw log bytes and its manifest
  stay exactly as committed (append-only discipline, no force-push). This file
  plus `COMMITTED-BYTES-VERIFICATION.md` in the r4 evidence run are the
  authoritative correction record.
- r2: 5/5 manifest entries match committed bytes (including the F284-03
  corrected `raw/fail-first-red.out.txt` line from R3) — preserved as-is.
- r3: 5/5 manifest entries match committed bytes — preserved as-is.
- r4: manifest generated LAST from the final bytes of every file in this run
  (excluding itself), re-verified against the committed blobs post-commit and
  post-push (results published in the issue #265 R4 terminal comment).
