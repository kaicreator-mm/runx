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

## Current v0.6.3 planning (not frozen)

- Integration: `version/v0.6.3` from main@`b9e0c953d9bfd5834315012426fd8e10c21bdd7c`; version tracker #631, scoped #632–#637. Source-level planning draft PR #638 is not frozen or dispatchable; no code Task claims exist.
- Proposed upgrade of ADS pin from 4.14.0 to 4.18.0 is a separately reviewed adoption PR; before its merge, the repository's current pin remains 4.14.0.
- Keep A1 manual protocol, GitHub native Issue dependencies, JIT exact-base Claims and independent review/CI/E3 gates; no automatic production scaler/cloud/model permission. Woodpecker only, not GitHub Actions.

## Historical v0.6.1 engineering-hardening integration

Integration: `version/v0.6.1`. Version controller: [#559](https://github.com/kaicreator-mm/runx/issues/559). Frozen source Task Packs/DAG: `docs/implementation/v0.6.1/` at `08d23d732db490fb3e9dd5682059803237be20ca`; actual execution truth is the live native Issue dependency/readback, issue status and exact branch SHA. `.agent/execution/<TASK>/` JIT packs are branch/HEAD-bound and can become stale. Follow latest controller admission; planned Issue is not a READY dispatch. **CQ00 #560 is completed on the version branch; all other leaf qualification stays independent.** Do not infer version release qualification before CQ11 #576.

`main` remains the stable baseline; task PRs target the version branch and cannot be promoted to main by a local builder. Provider/remote side effects require explicit real-environment authority.

## v0.4 execution (historical; not the active v0.6.1 dispatch)

Integration branch: `version/v0.4.0`. Version tracker: Issue #110.

Frozen authorities (never edit): `docs/PRD-v0.4-DRAFT.md`, `docs/L2-ARCHITECTURE-EVIDENCE-v0.4.md`, `docs/TASK-DAG-v0.4.md` (#108), Task Packs under `docs/implementation/v0.4/task-packs/`. Exact identities are recorded in each Task Pack and Task Issue.

Agents executing v0.4 work:

1. Act only on a READY dispatch posted on a Task Issue and assigned to your operator id; follow `docs/implementation/v0.4/DISPATCH-PROTOCOL-v0.4.md` (discovery by polling, claim, execution, result publication, stop rules).
2. Read, in order: the Task Issue, its dispatch, the bound Execution Pack under `docs/implementation/v0.4/execution-packs/<TASK>/<base8>/` (start with `MANIFEST.yaml` and `LOCAL_AGENT_PROMPT.md`), then the referenced Task Pack section.
3. Stay inside the Execution Pack allowed write set and granted agent freedom. Contradictions or missing authority route to #110 (copy on the Task Issue); never redesign locally.
4. Never merge, self-review, create/supersede dispatches, rebind `base_sha` or edit Issue bodies; those are Controller actions.

## v0.3 planning (historical)

Planning/integration branch: `version/v0.3.0`.

Current planning artifacts:

- `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`
- `docs/TASK-DAG-v0.3.md`

The repository baseline did not contain the user-referenced `docs/TASK-BREAKDOWN-PROMPT-v0.3.md` or the README-referenced frozen PRD file. Do not invent their content; follow the governance/Research Issues referenced by the current L2/DAG.
