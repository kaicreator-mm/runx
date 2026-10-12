# Q03 fresh run2 (#310) — evidence ledger

Run id: `localval-q03-310-20261012-run2-zcode-win32-wsl`
Subject: `version/v0.5.1@332b5777103e25e90bd88885d808ae9fa062f67f` (tree `8b337ed03a3f8f572d91d04697ec626e91a46ac3`)
Worktree: `C:\xDev\kAiCreator\runx\runx-i310-q03r2`, branch `task/runx-i310-q03r2` (HEAD == subject, byte-verified)
Claim: issue #310 comment 6120048367 (before execution). Run1 FAIL (#377) preserved untouched.

Primary result: **PASS** — `run-20261012-run2d/` (31/31 checks, RT002 8/8, net-deny egress leg
executed at the workload stage, teardown clean). Full story and attempt ledger:
`run-20261012-run2d/SUMMARY.md`.

Directories (each committed byte-for-byte as produced, each with its own SHA256SUMS):

- `run-20261012-run2/`  attempt A — 30/31 (harness instrumentation artifact); forensics schema-drift rows recorded honestly
- `run-20261012-run2b/` attempt B — 31/31 (mid-flight sqlite snapshots honestly `database is locked`)
- `run-20261012-run2c/` attempt C — 30/31 (ECF_TENANT poison spawn flake, run1-known class; snapshots locked)
- `run-20261012-run2d/` attempt D — **31/31, PRIMARY** (byte-copy snapshots clean)

Harness sha256 (full, committed bytes under `harness/`):

```
run1 (#377, untouched)  harness/run-q03.sh            cd36cc46ad0aa82dd220fe22303a30637126526c2f3a5531cdbaa467296f75fe
run1 (#377, untouched)  harness/drivers/q03-drive.mjs 7da22a3b7b3cf0b676b117a5f8a9e3cb500cb6fa86db0743a767e8b955c5aef0
attempt A               harness/run-q03.sh            3ba94d027e866d54c41108eb096cbc73435fbf56990ac973aaabd1d0aa6937ba   <- run2 pin fix (the ONLY delta vs run1)
attempt A               harness/drivers/q03-drive.mjs 7da22a3b7b3cf0b676b117a5f8a9e3cb500cb6fa86db0743a767e8b955c5aef0   <- byte-identical to run1
attempt B..D            harness/run-q03.sh            440cf1cbd6e0fec22fb26cdddece96ead293c51ac0560be931a5cf416664f01e   <- postmortem forensics queries fixed for repaired schema
attempt B               harness/drivers/q03-drive.mjs 7d69415d5ea1a634fe10e9bff509676dc91cf9baf22139d61c5527d8a55a123c   <- n-disconnect semantics + mid-flight snapshot
attempt C               harness/drivers/q03-drive.mjs 1772b87c030ac20808b8432a7cd875edb840a9d514c2294ed32de786162c3c03   <- snapshot retry budget
attempt D (committed)   harness/run-q03.sh            440cf1cbd6e0fec22fb26cdddece96ead293c51ac0560be931a5cf416664f01e
attempt D (committed)   harness/drivers/q03-drive.mjs fa4b4ad6d8ca7183d79475cc568c453ff8146338ee155927bf7486c284e70bf5   <- byte-copy snapshot + poison window 45s
```

Host/toolchain, commands, exit codes: `run-20261012-run2d/01-preflight.txt`, `host.txt`,
`steps.tsv`, `run-result.txt`. Write scope of this validation:
`verify/v0.5.1-cj02-real/**` only; zero source changes (worktree `git diff HEAD` empty).
Launcher/negative-test helper scripts live in the workspace `_tmp` (not committed, not
evidence): `_tmp/q03-run2/{pin-test,cleanup-pre-run,launch-run2}.sh`.
