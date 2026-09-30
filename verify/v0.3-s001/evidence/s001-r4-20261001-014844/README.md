# S001 split-CP / shared-admin-DB adversarial race evidence (R4) - R3 P2-1 repair per review comment 5914570744

run id: s001-r4-20261001-014844
code SHA under test (all logs below): c18725de65df111cf4a89a8b5709535e8eae3f55
branch: task/v0.3-S001-admin-bootstrap (PR #51)
integration: version/v0.3.0 @ 322cc72 (post-D003 docs); D003 accepted PR #81
  merge base 43c73eeb9d6c4985367a418b3e1820b5175d55ff
previous reviewed HEAD: fa467ef9072191ff0f210ab27df2a41a966c6f93 (R3 evidence
  commit; its tested code commit was 3a17abf487c9831daaa31f0144b9f93c6f47e791)
The final branch HEAD additionally contains only this evidence directory
(evidence-only commit whose sole parent is the tested code commit c18725d).

## What this round repairs (R3 FINDING P2-1, comment 5914570744)

R3 established the reachable-but-unproven edge: `packages/cli/src/commands/admin.ts`
permits independently configured CP DB paths (`ECF_DB_PATH`) with a SHARED
`--db`/`ECF_ADMIN_DB` admin DB; `AdminStore` has no D003 admission and
`ensureBootstrapAdmin()` (packages/admin/src/users.ts:179) is a separate
`hasUsers()` empty-read then `createUser()` insert. Two live processes with
DIFFERENT CP DBs therefore pass D003 single-active admission independently and
can reach the same fresh admin DB; only the UNIQUE(username) fail-closed
database backstop stands between that composition and a duplicate admin.

R4 adds end-to-end proof of that exact composition WITHOUT touching any
production source:

- New test `S-T10` (packages/cli/test/cli.test.ts): two REAL
  `node packages/cli/src/main.ts admin` child processes, each with its own CP
  DB (`ECF_DB_PATH` = cp-a.sqlite / cp-b.sqlite) and ONE shared fresh admin DB
  (`--db` shared-admin.sqlite), fixed distinct ports (18797/18799).
- Test-only coordination via `packages/cli/test/fixtures/s001-split-db-race-preload.mjs`
  loaded with `node --import` (inert without ECF_S001_RACE_DIR). It wraps
  `node:sqlite` `DatabaseSync.prototype.prepare` for exactly two statement
  shapes — the `SELECT COUNT(*) AS n FROM users` empty-read (occurrence 2 =
  the production `ensureBootstrapAdmin()` read; occurrence 1 = the admin.ts
  fresh-DB probe, not coordinated) and the bootstrap `INSERT INTO users` —
  and coordinates AFTER both processes have genuinely observed the empty
  users table and BEFORE either inserts, the exact coordination the R3
  review prescribed. No production file is modified.

## S-T10 asserted end-to-end outcome (all in cli-focused.log.txt, 24/24)

1. REACHABLE RACE WINDOW: both children record an `empty-read-<pid>` marker
   (content `n=0 …`) at the production empty-read statement; both marker
   mtimes precede the winning `inserted.marker` (the barrier releases no
   child until every peer has observed empty).
2. EXACTLY ONE SALTED ADMIN: the shared DB ends with exactly one user
   (`admin`, role `admin`), `pass_hash` starts `scrypt:`, authenticates with
   the original secret and rejects a wrong one.
3. LOSER FAILS CLOSED: the follower is released only after the leader's
   insert has committed, so its insert deterministically throws
   `UNIQUE constraint failed: users.username`; the child exits non-zero via
   the main.ts error path, never prints the listening banner, and its
   requested port stays closed.
4. NO SECRET LEAKAGE: the bootstrap secret appears in NEITHER child's
   stdout+stderr (winner or loser).
5. INITIALIZED RESTART WITHOUT SECRET: a third real child on the same shared
   admin DB (fresh CP DB, no ECF_ADMIN_BOOTSTRAP_PASSWORD) reaches listen —
   bootstrap is not rerun (S-T03/S-T09 semantics, now on the split-DB path).
6. D003 PRESERVED: the same-CP-DB single-active refusal remains covered by
   the unchanged S-T09 (7.2s PASS in cli-focused.log.txt) and the unchanged
   D003 suite (11/11 in d003-regression.log.txt, focused twice and in both
   clean-checkout runs).

Winner selection is symmetric (first past the O_EXCL leader.lock wins);
nothing pre-assigns winner/loser. A per-child `trace-<pid>.log` in the race
dir records barrier/leader/insert events (tmp dir, not committed).

## Production behavior observations during development (disclosed, no changes)

- Two simultaneous children can collide on the `AdminStore` constructor
  SCHEMA exec (write lock) at the admin.ts fresh-DB probe and one may exit
  non-zero with `database is locked` BEFORE the bootstrap window — also
  fail-closed, but not the window under test. S-T10 pre-seeds the shared DB
  schema (zero users — still S001-fresh) to remove that environmental
  collision and keep the fixture deterministic. No production change was
  made; the composition still fails closed in that case.
- node:sqlite sets no busy timeout in this codebase; transient lock
  contention surfaces as `database is locked`. The fixture's 250ms settle
  wait after the leader's commit absorbs Windows journal-file deletion
  latency so the follower observes the UNIQUE violation rather than a
  transient SQLITE_BUSY.

## Files (command; exit status embedded at each log tail as [exit_code=N])

- identity.txt                          - OS / node / pnpm / code SHA / branch / bases
- admin-focused.log.txt                 - pnpm --filter @ecf/admin exec vitest run test/admin.test.ts (exit 0, 40/40)
- cli-focused.log.txt                   - pnpm --filter @ecf/cli exec vitest run test/cli.test.ts (exit 0, 24/24, incl. S-T09 + new S-T10)
- d003-regression.log.txt               - pnpm --filter @ecf/control-plane exec vitest run test/store-single-active.test.ts (exit 0, 11/11)
- typecheck.log.txt                     - pnpm typecheck (exit 0)
- full-test-attempt1-flake.log.txt      - preserved 1st full-suite attempt: 1
  failed test, D003 store-single-active T02 cross-process admission timing
  under full-suite parallel load (child had not yet acquired the lock when
  the second store was constructed; assertion then EPERM on Windows temp-dir
  cleanup) — UNRELATED to S001; the same D003 suite passes focused (11/11
  twice) and in the rerun below.
- full-test.log.txt                     - rerun of pnpm test (exit 0, 73 files / 883 tests; +1 vs R3 = new S-T10)
- cli-stability-10x.log.txt             - 10 consecutive CLI runs, 10x exit 0, 24/24 each
- manifest-recheck-worktree.log.txt     - FULL (non-sampled) verification: every
  entry of the R2 (12) and R3 (15) manifests recomputed from the committed
  blob bytes (`git show HEAD:<path> | sha256sum`) at code SHA c18725d —
  27/27 PASS
- manifest-recheck-cleancheckout.log.txt - independent second path: the same
  manifests verified with `sha256sum -c` inside the clean clone — 27 OK / 0
  FAILED
- clean-checkout/                       - same command set re-run from a fresh
  `git clone --no-local` of this worktree checked out at c18725d into an
  isolated temp dir, `pnpm install --frozen-lockfile`: admin 40/40, cli 24/24
  (incl. S-T10), d003 11/11, typecheck exit 0, full 73 files / 883 tests —
  all exit 0
- SHA256SUMS                            - checksums of every file above (except
  itself), generated from the STAGED Git blobs (committed byte
  representation)

## SHA binding protocol (R3 protocol, unchanged)

.gitattributes pins verify/v0.3-s001/** to eol=lf; SHA256SUMS is computed
from staged blobs (`git show :<path> | sha256sum`), so the manifest
authenticates the exact committed bytes regardless of checkout platform.
Verify with:
`git show <HEAD>:verify/v0.3-s001/evidence/s001-r4-20261001-014844/<file> | sha256sum`
R2 and R3 manifests were re-verified in full against the NEW HEAD's blobs
(see manifest-recheck-*.log.txt): evidence files are byte-identical across
R2 → R3 → R4 heads.

## Sanitization

Logs contain only obviously-fake test placeholder secrets used inside
secret-negative assertions (e.g. S001-split-race-6b19f0a3-never-echo,
S001-d003-rebind-4e91c2d8-never-echo, test-bootstrap-secret-7f3a). A
credential-pattern scan (ghp_/gho_/sk-/AKIA/xoxb-/cloud key patterns) over
this directory found 0 hits.
