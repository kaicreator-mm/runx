# CHK002 B1 blocker — CHK003 archive-validator symlink policy vs frozen CHK002 symlink opacity oracle

Classification: TASK_PACK_DEFECT (authority conflict, Q1 class) — routed to #110, copy on #124.

## Where it surfaced

Required real Linux + Fs tuple (WSL root, private ext4 TMPDIR, all four gates),
`packages/node-agent/test/checkpoint-capture.test.ts`, on code commit
C = 10454916c0c01a893cceabba93aef53ce7edae3b:

```
cd /home/cc/runx-chk002-b1
RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1 \
  TMPDIR=/home/cc/chk002-real-tmp-b1 timeout 540 node ./node_modules/vitest/vitest.mjs \
  run --project @ecf/node-agent test/checkpoint-capture.test.ts
EXIT=1  (19 passed / 4 failed)
```

Empirical diagnosis (07-postrun-cleanliness.txt, diag test on the same C):

```
DIAG[absolute]     IO_FAILURE path=null detail="unsafe symlink target"
DIAG[escape-rel]   IO_FAILURE path=null detail="symlink target escapes workspace"
DIAG[dangling-safe] CAPTURED entries=2
```

Throwing site: `validateSymlinkTarget` in `packages/node-agent/src/checkpoint-restore.ts:474-489`
(CHK003, merged, read-only for CHK002), reached through the capture self-check
`validateCheckpointArchive(archive, manifest, limits)` mandated by the bound pack.

## The conflict, authority by authority

Frozen authorities REQUIRE capture to represent install-unsafe link text opaquely:

- L2 §7 (line 148): "Symlink targets are opaque link representations: outside-target
  bytes are not followed or promised."
- Task Pack WAVE1-R1 §CHK002 Contract: "symlinks (opaque target) recorded with relative
  path, type, ordinary POSIX mode, size/hash"; Tests: "CHK002-P1 nested dirs, text and
  binary files, executable bit, relative/absolute/dangling symlink representations".
- Execution Contract §1.4 (same pack): "Symlink text is opaque (relative, absolute and
  dangling are all representable without dereference)."
- FAILURE_MATRIX CHK002-SYMLINK: trigger "symlink target leaves root or is dangling";
  expected "record opaque link text; never dereference".

The same pack ALSO mandates the self-check mechanism:

- Execution Contract §1.5: "The generated archive is validated through the existing CHK003
  archive/manifest validator rather than creating a second tar-safety interpretation."
- IMPLEMENTATION_MAP §1: "CHK002's PAX writer should self-check the generated archive
  through this existing validator; do not fork archive membership/path rules."
- REVIEW_CHECKLIST D: "Generated PAX is revalidated using existing CHK003 archive
  validator, not a forked parser."

But the existing CHK003 validator enforces restore-INSTALL safety during archive
parsing: `validateSymlinkTarget` throws `UNSAFE_MEMBER` for any absolute link text
("unsafe symlink target") and for any relative text that resolves outside the workspace
root ("symlink target escapes workspace"), before any archive↔manifest comparison runs.
Therefore a workspace containing an absolute or root-escaping symlink — which every
authority above says CHK002 must capture successfully — can never pass the mandated
self-check. §1.4 and §1.5 are unsatisfiable together; no encoding preserves the opaque
target text and passes the validator.

This was invisible on Windows (symlink fidelity suites are Linux-only, so the five
Windows gates are all green, including the full suite) and surfaced exactly where the
real tuple is designed to surface it.

## Why this is routed, not fixed locally

- Weakening, wrapping or partially applying the CHK003 validator would be exactly the
  "forked tar-safety interpretation" the pack forbids; skipping the self-check for
  unsafe-link trees is a silent local redesign of a mandated quality gate.
- Failing capture on such trees would violate the frozen L2/Task Pack oracle (P1) and
  the CHK002-SYMLINK failure row.
- Precedent: Q1 (READY vs SAVING) was resolved by CONTROLLER_ADJUDICATION 5968866987;
  this is the same class (a CHK00x-era detail contradicting frozen CHK002 authority).

## Adjudication options (builder's analysis, not a decision)

- A (recommended): the capture self-check uses the existing CHK003 validator for full
  structural archive↔manifest agreement on trees whose links are install-safe, and the
  validator's install-safety verdict on symlink targets is scoped to CHK003 restore/
  install only (capture keeps representing opaque text; a checkpoint containing an
  install-unsafe link is capturable/publishable and refused at restore-install time —
  the already-merged CHK003 posture). Requires a binding decision because the literal
  §1.5 sentence cannot hold simultaneously with §1.4; whichever way the Controller
  words it, no CHK003 code change is required and no forked parser is introduced.
- B (not recommended): capture rejects install-unsafe link trees as UNSUPPORTED_ENTRY.
  Contradicts frozen L2/Task Pack/FAILURE_MATRIX wording quoted above; a workspace with
  an absolute symlink (routine on Linux) would become unsaveable.

## Everything else on C (for the adjudication's context)

- Five Windows gates: all EXIT=0 (gate1–gate5 files; 1454 tests passed on gate5).
- WSL real tuple on C: control-plane checkpoint-save 26/26 PASS; storage checkpoints
  9/9 PASS on ext4 FsBackend; node-agent codec suite 19/23 (the 3 authority-conflict
  failures above + 1 fixture defect in this task's own test file: the foreign-device
  fixture used a same-filesystem bind mount, which shares st_dev and is therefore not a
  foreign device; the fix is a tmpfs mount in that describe, to be applied in the repair
  round together with the adjudicated self-check wording).
- AC1 anchors, AC2 Q1 edit, AC3 implementation, AC4 §3c direct-construction coverage
  and the L3 coverage table are complete on C.
