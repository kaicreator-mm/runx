# E002 post-freeze L3 — narrow assignment delivery admission repair

Status: POST-E001-FREEZE / BOUNDED IMPLEMENTATION SEED. Frozen DAG `e9af5cef2677c3e9fff93610e790c2c91e9911c1`. JIT source base `version/v0.3.0@e66f30ce7c3bf3e07381ba97cdc517f2d7707507` (routing-only integration movement requires currentness check).

## Tests / authority first

Normative **unchanged** E001 blob `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8`; Controller freeze `docs/implementation/v0.3/CONTRACT-FREEZE-2026-09-30.md`; independent #54 comment `5906856459` PASS. R002/#25 final evidence HEAD `64940447e3a2f69b14be63c72aa9d1bd64004522` and #27 adopted classification NARROW_DELIVERY_DEDUPE. Copy/adapt exact R002 delayed-Preparing double-delivery case into regression, do not edit or reinterpret original research fixture.

## Contract / exact implementation seam

Post-freeze source `packages/node-agent/src/agent.ts`: `AgentLoop.tick()` may repeatedly dispatch the same immutable `JobAssignment` after heartbeat; epoch filter already exists. `packages/node-agent/src/runner.ts`: `JobRunner.execute()` unconditionally pushes each assignment to `queue` then pumps serially; runner single-concurrency alone DOES NOT dedupe. Prefer a synchronous same-incarnation admission ledger at the runner boundary **before queue push**, so all dispatch callers share one gate. Use `assignment_id` as key plus validated immutable fence tuple (`job_id`, `job_attempt`, `lease_id`, `epoch`) and immutable payload fields, with deterministic canonical/deep equivalence; property key ordering alone must not cause false conflicts. Same ID + conflict is fail-closed with sanitized integrity evidence and zero new status/result; do not replace original ledger entry. Same ID consistent duplicate is a pure admission no-op while queued/preparing/running/collecting/locally terminal, including no new terminal status or result attributable to post-terminal redelivery. Keep enough in-memory tracking for all identities still legitimately redeliverable within the Agent incarnation; a naive terminal-LRU eviction allowing replay is forbidden. New `assignment_id` only under an authorized successor attempt follows existing retry authority; retain stale attempt/epoch fencing and `side_effects=external` no-auto-replay. Explicitly **no durable cross-restart guarantee** and no exactly-once claim.

## Execution / failure handling

The first accepted assignment remains queued/active on duplicate; no duplicate may affect its completion promise, result or terminal payload. Conflict must not enqueue/run or fabricate terminal authority. If first admission is rejected by an existing stale-epoch gate, do not accidentally grant execution through the ledger. The ledger is per `JobRunner` instance, not provider/CP state; do not alter CP Store/sqlite (D001/D003 serialized lane), provider interfaces, Job contract or global retry policy.

## Required adversarial proof

Normal delivery 1 run; same ID queued duplicate 1 run; first Preparing blocked + duplicate 1 run/effect (exact R002); while Running and Collecting duplicate no second run; post-terminal duplicate zero queue/run/terminal result changes; same ID contradictory tuple and changed immutable content fail closed; permitted new job_attempt/new authorized assignment still executes; stale epoch and stale attempt fences regress; interrupted `side_effects=external` no auto replay; heartbeat remains live while busy. Add an explicit `NOT_PROVEN` case for Agent/runtime restart ambiguity, not fabricated PASS. `packages/node-agent/test/assignment-redelivery.research.test.ts` may live on the pinned R002 research branch; locate from authority rather than assuming integration already has it.

## Validation and gates

Run `pnpm --filter @ecf/node-agent typecheck`, `pnpm exec vitest run --project "@ecf/node-agent"`, `pnpm typecheck`, `pnpm test`; exact HEAD and counts in #42/PR. One focused PR, REQUIRED Fresh Independent Review, no Builder self-merge. No release qualification from local tests.