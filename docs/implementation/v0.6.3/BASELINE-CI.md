# runx v0.6.3 — Baseline CI Read-Only Diagnosis R0

Status: **PARTIAL STATIC FACTS / ROOT_CAUSE_UNKNOWN**. Source baseline `main@b9e0c953d9bfd5834315012426fd8e10c21bdd7c`; current pipeline statuses read back in GitHub, NOT independent log execution.

## Observed facts

- `ci/woodpecker/push/v06-release-regression` = FAILURE: [Woodpecker #121](https://ci.kaicreator.com/repos/29/pipeline/121/1).
- `ci/woodpecker/manual/v06-release-regression` = FAILURE: [Woodpecker #122](https://ci.kaicreator.com/repos/29/pipeline/122/1).
- Live pipeline URL is not accessible through available Web tools; actual error-command/output UNKNOWN. No terminal logs acquired; no retry executed. Do not attribute these failures to code or CI infra without log evidence.
- Actual file `.woodpecker/v06-release-regression.yaml` declares push branches `main` and `version/v0.6.2` only, plus `manual`. Its shell guard also accepts only `main|version/v0.6.2`. This is a **proven v0.6.3 branch CI applicability defect**, independent of the old FAILURE root cause.
- First shell command redirects all following stdout/stderr into `/tmp/runx-ci-${CI_PIPELINE_NUMBER}.log` on the Woodpecker agent host, because the local backend's log API is restricted. Therefore a generic CI failure status cannot identify the failing command; retrieve the host log through authorized host access, redact secrets, preserve exit semantics. Do not remove mandatory tests or make them allowed to fail to turn CI green.
- Pipeline pins Linux, Node `v24.21.0`, `pnpm 10.15.1`, exact checkout SHA, frozen-lockfile install, `pnpm -r typecheck` and `pnpm run test:linux` as the `node` nonroot user. It references `http://host.docker.internal:14873` registry bridge which might be environment-sensitive; this is a **hypothesis**, not observed failure root cause.

## P00 objective after lawful Claim

1. Establish exact #121/#122 log failure step and whether deterministic vs infrastructure. Do not simply re-run failing check until green.
2. Add `version/v0.6.3` to both Woodpecker push filter and the separate shell branch guard, preserving main / version/v0.6.2 compatibility and same full nonroot suite.
3. Use self-hosted Woodpecker (not GitHub Actions); validate new SHA's branch applicability and true tested SHA/exit codes. Review source changes and confirm no leaked logs/secrets.
4. Final integrated version HEAD requires its **own** successful applicable CI evidence, not historical #121/#122 or inherited PASS.

## Why source implementation has not begun

P00 is a candidate Task Pack in draft PR #638. Native Task Issue / blocked_by, accepted exact-base Claim and allowed code write authority have not yet been materialized; this document is a Stage 0/Planning observation only. Actual host log retrieval remains LOCAL/CI capability, not silently asserted by GitHub Web.
