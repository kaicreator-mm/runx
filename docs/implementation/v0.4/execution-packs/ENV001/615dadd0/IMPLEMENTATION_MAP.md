# ENV001 exact-base implementation map

**Base** `version/v0.4.0@615dadd01895a325be2246f99c9f037e4dd8ed33`, tree `e9529633e5705c554e225b5a5230881951e3009f`. Branch `task/v0.4-ENV001-environment-contract` is the only Builder authorization for ENV001.

## Actual seams at this base

- `packages/contracts/src/index.ts`: 14 `export * from "./<module>.ts"` lines. ENV001 adds its line only in Phase B, directly after RT001's slot-1 line.
- `packages/contracts/src/common.ts`: `IdSchema`, `TimestampSchema`, `stableStringify`, `sha256Hex` (use for immutable input hash), `ErrorCodeSchema` (do not extend). Import only.
- `packages/contracts/src/lease.ts`: `ComputeLeaseSchema` — `lease_id`, `epoch` (fencing token bumped on re-bind, §17.3), `resource_id`; `LeaseStateSchema`/`LEASE_TRANSITIONS`. Reference identities; do not redefine transitions.
- `packages/contracts/src/pool.ts`: `FixedPoolNodeSchema.node_id/agent_id/capabilities`. The existing `capabilities: string[]` is a node-placement field, not the Environment agent capability descriptor; do not overload it.
- `packages/contracts/src/agent.ts`: legacy outbound agent protocol — `HeartbeatRequestSchema` (no capability field), `JobAssignmentSchema` (lease_id/epoch, N002 gate intent), `isStaleEpoch` (`message < current`), HMAC agent token `{agent_id, lease_id, epoch}`. ENV001 envelopes are new schemas alongside it; agent.ts is read-only. Note `isStaleEpoch` is epoch-only and therefore insufficient for Environment fencing (L2 §4).
- `packages/contracts/src/job.ts`: `ExecutionSpecSchema` (argv `command[]`, `timeout_seconds`, `side_effects none|idempotent|external`, `env`, `workdir`), `SideEffectsSchema`, `canAutoRetry`. Environment executions may reuse `SideEffectsSchema` by import; name the Environment execution schema distinctly.
- `packages/contracts/src/network.ts` / `compute.ts`: `NetworkSpecSchema`, `ComputeRequirementSchema` for Environment compute/network defaults. Import only.
- Downstream reference only (do not edit): control-plane `scheduler.ts`/`leases.ts` (Job-coupled placement; ALLOC001), `agent-gateway.ts:handleTerminal` (Job terminal releases lease/pool capacity — the exact behavior ENV001-F01 must contractually separate for Environments), node-agent `runner.ts` (scratch removed in `finally`; ENV003/NET001).
- Tests: existing `packages/contracts/test/contracts.test.ts` (23) untouched; new `test/environment*.test.ts` picked up by the `@ecf/contracts` Vitest project automatically.

## Minimal Builder order

Phase A (base 615dadd, no `index.ts` edit):
1. Claim-time verification per MANIFEST; baseline gates once.
2. Draft L3 matrices from Task Pack §ENV001 Contract + L2 §4 rows (Environment, RuntimeOwner, EnvironmentOperation, Execution) and L2 §8 transition/failure tables.
3. Implement `environment.ts`: version literal, records, opaque revision id, typed allocation consumer, envelopes + all-field fencing predicate, capability descriptor + negotiation, idempotency predicate, admission predicates, execution-vs-allocation terminal predicates, service/allocation port interfaces, local outcome enum.
4. Tests by `TEST_MATRIX.yaml` id importing `../src/environment.ts` directly.

Phase B (after RT001 merge + Controller rebind record on #113):
5. Integrate the rebound base into the task branch (merge, no force-push of reviewed history), add one export line after RT001's, run all gates, fix collisions inside ENV001 only.
6. Finalize L3 and evidence under `verify/v0.4-env001/`; open/ready the PR; request required fresh independent exact-SHA review. No merge/self-review.

## Hard exclusions

CP Store/migrations, gateway/runner, provider/lease implementation, network gate, release/resume orchestration, CHK publication schemas, ProcessRuntime/ungated fallback, transparent recovery/reattachment, multi-active owner, root manifests/lockfile/dotfiles, any non-contracts package.
