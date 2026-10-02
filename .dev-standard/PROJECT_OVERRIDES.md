# runx Project Overrides

This file records project-local execution facts under the pinned AI Development Standard.

## Repository / integration

- Repository: `kaicreator-mm/runx`
- Default stable branch: `main`
- v0.3 planning/integration branch: `version/v0.3.0`
- Package layout: pnpm TypeScript monorepo; preserve package ownership boundaries and keep `packages/cli` as the composition root.

## Local deterministic validation

- Install: `pnpm install --frozen-lockfile`
- Typecheck: `pnpm typecheck`
- Unit/integration suite: `pnpm test`
- Cloud/provider, image/bootstrap, network-enforcement and production Woodpecker claims require their declared real-environment Validation Tuple; local tests do not substitute for those gates.

## Architecture / release constraints

- Current v0.3 planning baseline is `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`.
- The repository currently does not contain the README-referenced frozen PRD file nor the user-referenced `docs/TASK-BREAKDOWN-PROMPT-v0.3.md`. Missing scope authority must remain explicit and must not be reconstructed by guesswork.
- Existing real-environment evidence may be reused only for the exact behavior and environment it actually proves.
- Worker/cloud credentials and production secrets must never enter Git history, Issue bodies, logs, or validation evidence.
- CI PASS is not a substitute for cloud Critical Journeys / real-provider Validation.

The v0.3 entries above are historical facts of that version and remain valid as history.

## v0.4 execution overrides (current)

- v0.4 integration/merge target: `version/v0.4.0`; version tracker Issue #110; v0.3 baseline tag `v0.3.0` → `52428a2fdfac78abd11ed4f70525b49b9f71a49e`.
- Task DAG #108 (repository copy `docs/TASK-DAG-v0.4.md`); Task Packs `docs/implementation/v0.4/task-packs/WAVE{0,1,2,3}-R1.md`; JIT Execution Packs `docs/implementation/v0.4/execution-packs/<TASK>/<base8>/` (repository-retained, `package_excluded: true`; this project keeps them under `docs/` instead of `.agent/execution/`).
- Dispatch transport and claim admission: `docs/implementation/v0.4/DISPATCH-PROTOCOL-v0.4.md`. Claim admission model is `SINGLE_WRITER_ADMISSION` with the Controller as the only writer that creates, assigns and supersedes dispatches; a dispatch names exactly one eligible operator.
- Evidence: `verify/v0.4-<task>/<run-id>/` raw `.txt` + `SHA256SUMS` over committed blob bytes (root `.gitignore` ignores `*.log`).
- Known Windows autocrlf side effect: `pnpm test` rewrites `packages/network/test/__snapshots__/gateway-config.test.ts.snap` EOL-only; restore before commit, never commit it.
- Merge to `version/v0.4.0` requires review per Task Pack policy plus an explicit merge authorization recorded on #110; no worker merges.
