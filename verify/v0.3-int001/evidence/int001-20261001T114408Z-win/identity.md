# INT001 — LOCAL BUILD identity + gate record (run int001-20261001T114408Z-win)

Honest scope: LOCAL builder gates only. This bundle is NOT Release/VAL001
evidence, does not run real netns/sysctl/nft, and claims no cloud behavior.
Task-level PASS ≠ version Release PASS.

## Exact identities at gate time

- dispatch: INT001 production convergence JIT (Version Controller,
  operator-authorized subagent builder, 2026-10-01). LOCAL BUILDER role:
  no push, no merge, no self-review.
- repository/worktree: `C:/Dev/xCode/runx-int001-wt`, branch
  `task/v0.3-INT001-convergence`.
- pack base (product): `0048712fb4772408a81038bc28fbb21590025846`
  (branch started at pack commit `df8976e`, which sits directly on 0048712).
- PRODUCT HEAD at gate time: `ec303cb8302b9c67abd347bed29f5c0b41b1cbec`
  (= 0048712 + pack docs df8976e + 4 build commits below). This bundle is
  committed AFTER the gates in a separate evidence-only commit; the gate
  commands ran at ec303cb with a clean tree except this evidence directory.
- build commits (in order):
  - `8224a4c` feat(node-agent): INT001 E3-2 host network provisioning at the
    authoritative agent seam
  - `aac9f13` feat(node-agent): compose the deployment DNS readiness probe
    into the gate runtime
  - `2efa39d` test(cli): INT001 Critical Journey fixtures
  - `ec303cb` docs(v0.3): INT001 BUILD-RECORD + integration config path
- toolchain: node v26.8.1, pnpm 10.15.1 (matches `packageManager` pin),
  Windows win32 10.0.26200 x64, Git Bash.

## Write set (vs EXECUTION_CONTRACT — no deviations outside it)

- `packages/node-agent/src/host-provision.ts` (NEW) — E3-2 provisioning +
  ProvisionedGateBoundary
- `packages/node-agent/src/main.ts` (startup wiring: provisioning fatal
  before loop start; dnsProbe composition)
- `packages/node-agent/src/config.ts` (+2 env keys, `dnsProbeFromConfig`)
- `packages/node-agent/src/index.ts` (exports)
- `packages/node-agent/test/host-provision.test.ts` (NEW), `config.test.ts`
- `packages/cli/test/critical-journeys.test.ts` (NEW),
  `packages/cli/test/fixtures/gate-fake-kernel.ts` (NEW, vendored copy of
  packages/network/test/helpers/fake-kernel.ts, imports re-pointed)
- pack upkeep: BUILD-RECORD.md, INTEGRATION-CONFIG-PATH.md (this pack dir)
- `scripts/inject-alpine-local.sh` and all I001/`packages/network`/
  `packages/control-plane`/`packages/admin` sources UNTOUCHED.

## Gate results (raw logs in raw/, exit codes in commands.tsv)

| gate | exit | result |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | ok (raw/01) |
| `pnpm typecheck` (all packages) | 0 | ok (raw/02) |
| focused: node-agent + cli projects | 0 | 19 files / 176 tests passed (raw/03) |
| full `pnpm test` | 0 | 81 files / 1015 tests passed (raw/04) |

Focused Critical Journeys (within raw/03): J1 gated end-to-end + restart
cycle (INT-U3/U4/X4), J2 CP-restart with active assignment (INT-X3), J3 admin
bootstrap fail-closed (INT-X5); provisioning INT-U1/U2/X1/X2 in raw/03
(host-provision.test.ts) and full-suite raw/04. Configuration/migration
consistency checks are the INT-U4 test set (AGENT_ENV_MAP uniqueness, D002
seed-once/active-pin restart, single-active refusal) — executed inside
raw/03+raw/04; no separate runner exists by design.

## INT-E3R disposition

UNCHANGED — deferred to VAL001. Gate-path blobs identical at base 0048712 and
product HEAD ec303cb (git rev-parse verified, see commands.tsv):

- packages/network/src/job-gate.ts      4dcf9f30f15bfe4478162e752a6bfba995683dfc
- packages/network/src/gate-runtime.ts  686930a0d03e26447a5c244d13e9dd7d72c8b7f9
- packages/network/src/gate-watchdog.ts 105e8c8f507ddcb9b0798228e35bd9b2d6daa897
- packages/network/src/policy.ts        d826d0be09cc5ac391e686ba37bacf4e4b1f9dc3
- packages/contracts/src/network.ts     6363c9cf319663c7c5293a53ee5b71801af18e66

Only host-provisioning wiring (outside the gate core), agent env config,
tests/fixtures and pack docs changed. The E3-2 provisioner and the DNS probe
composition are REAL-ENVIRONMENT items for VAL001 on an R001-class host.

## Honesty notes

- Fakes used and their limits: scripted fake host (sysctl/nft model), vendored
  fake kernel (ip/nft model), `ip netns exec` prefix stripped to model kernel
  confinement, pre-converged host for per-prepare detection. Real-kernel
  truth stays F1-I1/E3/VAL001-class (same pattern as the accepted F1 pack).
- No secrets: no tokens/keys/passwords in this bundle (journey secrets are
  throwaway in-test constants like `int001-bootstrap-secret-9c2f`).
- The *.log raw files are force-added past the repo `*.log` ignore so the
  P2-class missing-raw-logs defect from PR #99 cannot recur here.
- SHA256SUMS covers every file in this directory except itself. Committed
  bytes may be LF-normalized by git (core.autocrlf on Windows; same checkout
  artifact disclosed in the N002 E3 bundle).
