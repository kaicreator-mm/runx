# S001 post-D003 oracle rebind evidence (R3) - #83 P2 dispositions per Controller comment 5912903662

run id: s001-r3-20260930-151216
code SHA under test (all logs below): 3a17abf487c9831daaa31f0144b9f93c6f47e791
branch: task/v0.3-S001-admin-bootstrap (PR #51)
integration: D003 accepted PR #81 merge 43c73eeb9d6c4985367a418b3e1820b5175d55ff
  integrated into this task branch by merge commit ed5e486 (conflict-free)
previous reviewed HEAD (binding only the OLD #83 review): 4019328595528e766dd8fee2293ddab8facc416c
The final branch HEAD additionally contains only this evidence directory.

## Post-D003 startup-path reconstruction (source evidence)

Effective `ecf admin` composition-root order (both --dev and standalone):

1. packages/cli/src/commands/admin.ts:66 - read-only AdminStore probe of the
   admin DB; fresh DB without a non-empty ECF_ADMIN_BOOTSTRAP_PASSWORD exits 2
   (S001 fail-closed precondition, before anything binds).
2. packages/cli/src/commands/admin.ts:83 - long-lived AdminStore for the SSH
   key registry (admin DB, no exclusive admission).
3. packages/cli/src/commands/admin.ts:87 / :132 - buildSystem ->
   packages/control-plane/src/server.ts:102 `new SqliteStore(config.dbPath)` ->
   packages/control-plane/src/store/sqlite.ts:641-642 single-active admission
   (exclusive locking mode + forced exclusive transaction, held for the store
   lifetime; file-backed only; default config.dbPath = .ecf/ecf.sqlite,
   packages/cli/src/config.ts:141).
4. packages/cli/src/commands/admin.ts:152 - createAdminServer ->
   packages/admin/src/users.ts:179 ensureBootstrapAdmin() (the single
   bootstrap insert; throws fail-closed on fresh DB without a secret).
5. packages/cli/src/commands/admin.ts:164 - admin listener binds LAST.

Consequence: a second simultaneous real admin process on one deployment is
refused at step 3 (D003 Store admission) - before its listener and before its
own bootstrap insert. AdminStore itself (users.ts:108) keeps no exclusive
admission; D003 scoped single-active semantics to the control-plane store.

## S001_D003_ORACLE_REBIND=REQUIRES_NEW_INDEPENDENT_ADJUDICATION

The #83 P2-1 requested deterministic cross-process proof - two independent
real `ensureBootstrapAdmin()` calls BOTH observing empty users before either
inserts - is assessed as structurally unreachable through the shipped
composition root on one deployment, because the second process dies at D003
Store admission (step 3) before reaching step 4. The prior two-child fixture
(a) allowed a sequential outcome (#83 finding) and (b) manufactured two
simultaneously active file-backed stores - the pattern accepted D003 removed.
This repair therefore does NOT claim the old P2-1 automatically PASS; it
rebinds the oracle to what the combined source actually guarantees and submits
that adjudication for fresh independent review:

- S001 fail-closed security (unchanged, regression-covered): fresh DB requires
  an explicit non-empty secret before ANY listener (admin.test.ts S-T01/S-T08,
  cli.test.ts S-T06 --dev); exactly one scrypt-hashed admin; plaintext never
  rendered/persisted (S-T02/S-T05/S-T07, CLI S-T06); sequential restart needs
  no secret and does not re-bootstrap (S-T03).
- D003 single-active + S001 composition (new CLI S-T09): two REAL
  `node packages/cli/src/main.ts admin` children on one shared deployment -
  the second exits non-zero with SqliteSingleActiveError ("single-active /
  database busy", naming .ecf/ecf.sqlite) before listen and before its own
  bootstrap insert; its requested port stays closed; an orderly SIGTERM
  restart of the same deployment WITHOUT any secret boots (lock released,
  persisted scrypt admin reused); exactly one persisted admin at the end.
- AdminStore defense-in-depth (rebound admin BOOTSTRAP_BACKSTOP test):
  deterministically, two connections that have BOTH observed an empty users
  table, winner commits, loser's insert fails closed on UNIQUE(username) -
  no partial state, no fallback identity, re-checked bootstrap skips, no
  plaintext persisted.

Known reachable edge NOT covered by a fixture (submitted for adjudication):
two processes with DIFFERENT control-plane DB paths (or :memory:) each hold
their own single-active authority while sharing one admin DB file; the admin
DB then relies on the same UNIQUE(username) fail-closed backstop proven
above. No production source was modified to widen D003 or S001 semantics.

## Files (command; exit status embedded at each log tail as [exit_code=N])

- identity.txt                 - OS / node / pnpm / code SHA / branch / base
- admin-focused.log.txt        - pnpm --filter @ecf/admin exec vitest run test/admin.test.ts (exit 0, 40/40)
- cli-focused.log.txt          - pnpm --filter @ecf/cli exec vitest run test/cli.test.ts (exit 0, 23/23, incl. S-T09)
- d003-regression.log.txt      - pnpm --filter @ecf/control-plane exec vitest run test/store-single-active.test.ts (exit 0, 11/11 cross-process/pre-listener D003 regressions)
- typecheck.log.txt            - pnpm typecheck (exit 0, 11 packages)
- full-test.log.txt            - pnpm test (exit 0, 73 files / 882 tests)
- full-test-attempt1-flake.log.txt - preserved 1st full-suite attempt: 1
  failed timing test in @ecf/node-agent assignment-redelivery.regression
  (unrelated to S001/D003; passes focused in 748ms and in every later run)
- cli-stability-10x.log.txt    - 10 consecutive CLI reruns, 10x exit 0, 23/23 each
- clean-checkout/              - same command set re-run from a fresh
  `git clone` (no-local) of this worktree checked out at 3a17abf into an
  isolated temp dir, `pnpm install --frozen-lockfile`: admin 40/40, cli 23/23,
  d003 11/11, typecheck exit 0, full 73 files / 882 tests - all exit 0
- SHA256SUMS                   - checksums of every file above (except itself),
  generated from the STAGED Git blobs (committed byte representation)

## SHA binding protocol (#83 P2-2 repair)

The R2 manifest hashed pre-commit working-tree bytes; core.autocrlf=true
normalized CRLF to LF in the committed blobs, so two entries could not
authenticate the committed files. This run: .gitattributes pins
verify/v0.3-s001/** to eol=lf; SHA256SUMS is computed from staged blobs
(`git show :<path> | sha256sum`), so the manifest authenticates the exact
committed bytes regardless of checkout platform. Verify with:
`git show <HEAD>:verify/v0.3-s001/evidence/s001-r3-20260930-151216/<file> | sha256sum`

## Sanitization

Logs contain only obviously-fake test placeholder secrets used inside
secret-negative assertions (e.g. test-bootstrap-secret-7f3a,
S001-leak-probe-9f2c4b7a-never-echo, S001-d003-rebind-4e91c2d8-never-echo,
concurrent-bootstrap-probe-5d1f). A credential-pattern scan (ghp_/gho_/sk-/
AKIA/xoxb-/cloud key patterns) over this directory found no hits.
