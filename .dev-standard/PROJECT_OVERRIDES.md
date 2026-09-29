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
