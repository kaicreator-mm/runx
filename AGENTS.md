# AGENTS.md

This repository follows the AI Development Standard pinned in `.dev-standard/VERSION`.

## Required reading order

1. `.dev-standard/VERSION`
2. the pinned `kaicreator-mm/ai-development-standard` `AGENTS.md` and role/lifecycle standards required by the current task
3. `.dev-standard/PROJECT_OVERRIDES.md`
4. project authorities relevant to the task (`README.md`, `docs/ARCHITECTURE.md`, current L2/Task DAG/Issue/PR)

GitHub repository state, Issues/PRs, exact commits and Validation Evidence are execution facts; chat text is not a project state database.

## runx boundaries

- Preserve the pnpm TypeScript monorepo package responsibilities.
- `packages/cli` is the composition root; do not make feature packages import unrelated implementation packages to bypass contracts.
- Provider/cloud operations are external side effects: preserve deterministic idempotency, ownership guards and reconciliation semantics.
- Do not claim network hard-gate, cloud, image/bootstrap or Woodpecker production behavior from unit tests alone; use the required real-environment Validation Tuple.
- Do not commit cloud credentials, API tokens, SSH private keys, signed URLs or other secrets.
- Do not reinterpret a Task-level PASS as version Release PASS.

## v0.3 planning

Planning/integration branch: `version/v0.3.0`.

Current planning artifacts:

- `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`
- `docs/TASK-DAG-v0.3.md`

The repository baseline did not contain the user-referenced `docs/TASK-BREAKDOWN-PROMPT-v0.3.md` or the README-referenced frozen PRD file. Do not invent their content; follow the governance/Research Issues referenced by the current L2/DAG.
