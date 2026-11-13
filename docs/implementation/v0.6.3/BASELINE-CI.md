# runx v0.6.3 — Baseline Woodpecker diagnosis and P00 applicability correction

Status: **CLONE_FAILURE_IDENTIFIED / ROOT_CAUSE_UNPROVEN / V0.6.3_CI_NOT_RUN**. Frozen planning baseline `main@b9e0c953d9bfd5834315012426fd8e10c21bdd7c`; P00 JIT source is [Task #645](https://github.com/kaicreator-mm/runx/issues/645), with exact-base manual Builder admission and independently preserved history.

## Historical CI facts (read-only host diagnosis)

- [Woodpecker #121](https://ci.kaicreator.com/repos/29/pipeline/121/1) (push on `main`) and [#122](https://ci.kaicreator.com/repos/29/pipeline/122/1) (manual) both failed in the **built-in clone step**, exit code **128**. The `node24-linux-full-regression` step was **skipped** in both; neither demonstrates a source/typecheck/test failure.
- [Woodpecker #117](https://ci.kaicreator.com/repos/29/pipeline/117/1) on `version/v0.6.2` succeeded with **the same commit** `b9e0c953d9bfd5834315012426fd8e10c21bdd7c`. This is consistent with a clone-path/runner or transport problem, but does **not prove** the precise git failure.
- Bounded local CI evidence is documented in [read-only diagnostic #643](https://github.com/kaicreator-mm/runx/issues/643#issuecomment-6546630110). The available API routes returned HTML SPA fallback instead of logs; the agent container had restarted and the host-local `/tmp/runx-ci-*.log` was absent. **Exact clone error text is unavailable**. Diagnosis status stays `BLOCKED(logs-unavailable)`, not a claimed CI PASS, not proof of a specific proxy or credential root cause.
- Built-in clone occurs before all YAML step commands, so the local `git fetch` and pinned regression steps cannot fix a failing built-in clone. The original setup used default clone behavior with no verified retry strategy. If the failure recurs, collect actual agent clone stderr and check network/proxy/credentials before proposing any bounded retry/backoff change; never repeat blindly until green.

## Confirmed v0.6.3 branch applicability bug and bounded P00 patch

At the frozen `version/v0.6.3` planning baseline, `.woodpecker/v06-release-regression.yaml` had a push filter allowing only `main` and `version/v0.6.2`, while its command guard accepted only `main|version/v0.6.2`. Thus v0.6.3 pushes were silently excluded, and manually running the pipeline on v0.6.3 would still fail the guard.

This P00 source patch performs only:

1. Add `version/v0.6.3` to the Woodpecker **push event** branch filter.
2. Add `version/v0.6.3` to the independently evaluated **shell case guard**.
3. Preserve `main`, `version/v0.6.2`, `manual`, the exact commit SHA check, Linux/Node v24.21.0/pnpm 10.15.1, frozen lockfile install, `pnpm -r typecheck`, `test:linux` under nonroot, and unchanged fail-on-error semantics.

This is a source-only change. The prior failures may still recur on the built-in clone step even after the branch starts triggering. Do not weaken, skip, or silently retry failing regression tests, raise their resource allowance, or treat source review as runtime CI proof.

## Required acceptance and remaining gates

- Static acceptance: compare exact P00 Git diff against the frozen `.woodpecker/v06-release-regression.yaml` only; both v0.6.3 admission sites added exactly once and existing branches/tests unchanged.
- Actual validation remains: push/integrate the authorized P00 PR into `version/v0.6.3`, observe a real applicable Woodpecker run bound to the final exact version SHA, require both clone and nonroot regression commands to run with genuine exit 0.
- If clone fails again, capture redacted actual stderr and fix only the root issue using a separate scoped change/review; the old #121/#122 error alone cannot identify a code defect.
- Separate real NFS/OCI, cloud image/worker, DeepSeek, private-network E3, hidden and version release qualification **remain NOT_RUN** until independently performed.

This document is evidence and scope accounting, not a waiver or a substitute for accepted Task Claim, exact-HEAD PR review or current Woodpecker CI.
