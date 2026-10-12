# D01 (#276) — LOCAL evidence (r1-20261011)

- SESSION: zcode-d01-20261011-mainpar (sole LOCAL_CLAIMANT; LOCAL_CLAIM issuecomment-6105412993)
- WORKTREE: runx-i276-d01
- BRANCH: task/v0.5.1-d01-276
- BASE: version/v0.5.1@d96f40438f3ff18f3f1a5715020942a806405a34 (LIVE at claim; T01 PR #266 merged at 9530253)
- ADMISSION: CONTROLLER W1 ADMISSION on #276 (LOCAL_READY_UNCLAIMED -> claimed)
- MERGE: NOT_PERFORMED (CONTROLLER_ONLY; NO self-merge)

## Write set (one concern: private CP deployment-profile qualification)

- NEW packages/cli/src/private-cp-profile.ts — leaf-only PURE validator/profile module (zod-typed
  declaration in, typed verdict out; no IO, no network, no process probes, no secret values).
- NEW packages/cli/test/private-cp-profile.test.ts — dedicated fail-first package tests (30 tests).
- NEW verify/v0.5.1-cp-ingress/** — this evidence.

Read-only imports: `type CliConfig` from packages/cli/src/config.ts (T01-owned, unmodified).
NOT touched: compose.ts, commands/admin.ts, any packages/control-plane/src/*.ts, any admin file.

## Verdict model

QUALIFIED / NOT_QUALIFIED / BLOCKED over an operator-authored deployment profile declaration:
- QUALIFIED requires ALL of: listen fact with provenance measured|operator-declared (a CLI-config
  DEFAULT bind is never evidence); no public-internet exposure; no exposure/bind contradiction; no
  unclassifiable hostname bind; an explicit external-deny ingress fact (firewall with
  deniesExternalInbound=true covering the CP port | container published-port on loopback/private
  hostIp | known+authenticating upstream proxy) whenever the bind is reachable beyond loopback;
  adminToken declared present WITH source; trusted Admin/worker callers declared (carried on the
  verdict as the positive oracle Q01 must reproduce on the real host); exactly one active CP and one
  verifier process with the in-memory nonce store.
- NOT_QUALIFIED (disqualifiers): missing ingress facts, firewall explicitly NOT denying external
  inbound, firewall not covering the CP port, container port published on a public IP,
  LISTEN_PROVENANCE_UNMEASURED (default-loopback counter-assumption), hostname bind,
  ADMIN_TOKEN_ABSENT / source undeclared, TRUSTED_CALLERS_UNDECLARED, NONCE_SCOPE_UNSUPPORTED
  ("shared-durable" not provided by this CP build — the nonce single-use store is an in-process Map).
- BLOCKED (blockers, never waived): EXPOSURE_PUBLIC (unsafe public profile), exposure/bind
  contradiction (e.g. 0.0.0.0 claimed loopback-only), UNKNOWN_UPSTREAM_PROXY, UNKNOWN_SERVICE_TOKEN,
  SINGLE_INSTANCE_REQUIRED (>1 active CP/verifier process defeats per-process in-memory nonce
  anti-replay), PROFILE_MALFORMED (fail closed on malformed input; paths only, values never echoed).

Anti-assumptions encoded per the task pack: external anonymous direct CP GET/POST is NEVER assumed
denied merely because an optional adminToken exists or because the CLI defaults to loopback; the
CP's optional bearer guard is never treated as an ingress control; single-process constraint is
mandatory because the anti-replay nonce store is per-process.

Probe safety: the module is pure by construction (passive); summarizeVerdict emits only the status,
severity counts, finding codes, and module-owned fixed guidance text — operator free-text fields
(firewall scope, proxy id, service-token id) are never echoed, so pasted secret material cannot
leak into diagnostics (asserted by test with a canary marker).

No external download / registry push / cloud cost / restart / prune. Real external-host proof is
Q01 scope and deliberately NOT implemented.

## Fail-first sequence (raw logs in raw/)

1. raw/fail-first-test.log — tests written and run BEFORE the implementation module existed:
   `pnpm --filter @ecf/cli test` -> FAIL test/private-cp-profile.test.ts (Cannot find module
   '../src/private-cp-profile.ts'), Test Files 1 failed | 10 passed, EXIT_CODE=1.
2. Implemented packages/cli/src/private-cp-profile.ts (module import resolves; verdict logic).
3. raw/green-test.log — final code: Test Files 11 passed, Tests 106 passed | 1 skipped (107),
   EXIT_CODE=0 (the 1 skipped is a pre-existing POSIX-only skip in tenant-config.test.ts).
4. raw/typecheck.log — `pnpm --filter @ecf/cli typecheck` then `pnpm -r typecheck`: all packages
   Done, REPO_TYPECHECK_EXIT=0. (One intermediate tsc failure — MESSAGES index returning
   string|undefined under noUncheckedIndexedAccess — was fixed with the msg() helper before the
   captured green typecheck; the failing run is not asserted as evidence.)

## Regression scope

Focused package run `vitest run --project @ecf/cli` covers the whole CLI package (11 files,
107 tests) including the pre-existing suites (cli, compose, critical-journeys, e2e, local-nodes,
log-ingestion, market-poller, ssh-access-durable, ssh-keys, tenant-config) — all green on the
final code. Repo-wide `pnpm -r typecheck` green. Lockfile untouched (pnpm install --frozen-lockfile).

## Review note for the Controller

This is a W1 local declaration-level validator. A QUALIFIED verdict is a statement about the
DECLARED topology, plus the positive oracle for Q01; it is NOT a real-host security PASS
(ST-SEC01/E3 out of scope for W1).
