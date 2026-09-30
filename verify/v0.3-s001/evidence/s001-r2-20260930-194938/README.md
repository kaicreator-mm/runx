# S001 R2 repair evidence — #69 Fresh Independent R1 P2 dispositions

run id: s001-r2-20260930-194938
code SHA under test (all logs below): ae118647008d38328796ece5ed5577eb80269c5b
  (final branch HEAD additionally contains only this evidence directory)
previous reviewed HEAD (binding only the OLD #69 R1 review): 4dcb21d91c046bd9f25155400bbe862dc38feaf5

## currentness
- merged origin/version/v0.3.0 = cf00bdbcbf3a2181a61854f30da781cf7b0546c0
  (integration of D002/E002/D001) via merge commit 2c241eb6674b39b76487dc7c9db216a3c6f40fd5;
  merge was conflict-free; `pnpm install --frozen-lockfile` picked up D001's new deps;
  full suite re-run green right after the merge (72 files / 870 tests) before any repair edit.

## files
- identity.txt          — OS / node / pnpm versions and the exact SHA at capture time
- admin-focused.log.txt     — `pnpm --filter @ecf/admin exec vitest run test/admin.test.ts` (exit 0, 40/40)
- cli-focused.log.txt       — `pnpm --filter @ecf/cli exec vitest run test/cli.test.ts` (exit 0, 22/22)
- cli-stability-10x.log.txt — 10 consecutive full CLI file reruns, 10x exit 0, 22/22 each
- typecheck.log.txt         — `pnpm typecheck` (exit 0)
- full-test.log.txt         — `pnpm test` (exit 0, 72 files / 870 tests)
- clean-checkout/       — same command set re-run from a fresh `git clone` of this
                          repository checked out at ae11864… into an isolated temp dir
                          (%TEMP%\s001-clean), `pnpm install --frozen-lockfile`, all green
                          (admin 40/40, cli 22/22, typecheck exit 0, full 72/870)
- SHA256SUMS            — checksums of every raw log above

## sanitization
Logs contain only obviously-fake test placeholder secrets used inside
secret-negative assertions (e.g. `test-bootstrap-secret-7f3a`,
`S001-leak-probe-9f2c4b7a-never-echo`, `concurrent-bootstrap-probe-5d1f`).
A credential-pattern scan (ghp_/sk-/cloud keys) over this directory found no hits.

## P2 dispositions (#69 comment 5908910859)
- P2-1 (complete child output): packages/cli/test/cli.test.ts — shutdown now awaits
  the child `close` event AND end-of-stream on both stdio pipes before the merged
  complete-output secret-negative; positive persisted-admin assertions retained.
- P2-2 (genuinely concurrent ensureBootstrapAdmin): packages/admin/test/admin.test.ts —
  two real OS child processes, each with an independent connection to the same fresh
  DB, held at a READY/GO barrier immediately before the read/insert window; asserts
  exactly one winner, fail-closed loser (created:false or UNIQUE/SQLITE_BUSY),
  exactly one privileged row, no fallback identity, no plaintext leak. Production
  code unchanged (no real defect demonstrated; both-racers-BUSY leaves the DB with
  zero users and loud errors — fail-closed, resolved by restart).
- P2-3 (durable raw evidence): this directory.

## SHA256SUMS regeneration (2026-09-30, #83 P2-2 repair)

The original manifest hashed pre-commit working-tree bytes; two entries
(identity.txt, clean-checkout/identity.txt) carried CRLF that Git normalized
to LF in the committed blobs, so the manifest could not authenticate the
committed files. The manifest has been regenerated from the committed Git
blobs; no log content was altered. Current bound evidence for S001 lives in
the post-D003 R3 run directory.
