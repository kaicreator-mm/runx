# ENV003 Local Builder Prompt — P2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@4a8ae6f0c9bbc4617b9d9baee72a8e4b09945ab2`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

> **DO NOT EXECUTE THIS PROMPT UNTIL THE CONTROLLER PROMOTES THE PACK AND BINDS AN EXECUTABLE BASE.**

You are the bounded local Builder for `kaicreator-mm/runx` task ENV003 (Runtime Ownership / Fencing). GitHub is the Source of Truth. Before editing, re-read Issue #123, the promoted ENV003 execution pack, the pinned W1-R1 Task Pack, and confirm your checkout HEAD/tree exactly match the Controller-bound executable base. If currentness differs, stop and report drift.

## Mission

Implement only ENV003 K1–K6 using the merged ENV002 authority and completed NET001 seam. Do not create a second Environment state machine and do not pull later tasks forward.

## Required design

1. Create a typed Environment command/result contract using the existing Environment identities and exact `AllocationRef`.
2. Create `EnvironmentAgentRegistry` in control-plane. It owns Environment capability gating, command selection, dedicated agent long-poll/result registration, read-side diagnostics, and handoff of terminal mutation to the existing `EnvironmentService`/Store transaction.
3. Keep Environment transport separate from legacy Job heartbeat assignment. Reuse existing bearer authentication only through a narrow callback from `server.ts`; do not edit Job wire behavior.
4. On result admission, validate full `env_id + generation + owner_id + agent_incarnation_id + op/execution identity + AllocationRef`; then use the existing ENV002 terminal transaction as final authority.
5. If a command result arrives while the Environment is transitional, or a transition wins after preflight, retain bounded evidence and return conflict/non-success. Do not terminal-mutate, retry, replay, adopt old authority, or release the persistent Environment allocation.
6. Fixed-pool `AllocationRef` uses `allocation_id` only. Lease allocation uses `lease_id + epoch`. Never invent a fixed-pool epoch.
7. Create a separate node Environment runner and OCI runtime instance additively from `main.ts`; leave `JobRunner`/Job execution semantics unchanged.
8. Dockerfile-backed prepare must resolve the recorded RT003 immutable source identity, verify its hash, then materialize only through CHK001-safe workspace validation below `/workspace`. Prebuilt-only prepare uses an empty workspace. Never execute source content during seeding.
9. Withhold terminal result until Environment-owned children, containers and execution gate prove true idle. Environment cleanup must not invoke Job terminal allocation cleanup or free the persistent Environment reservation.
10. A new agent incarnation fences the old one; old-incarnation results are stale/ambiguous evidence only and are never reattached/replayed.

## Allowed implementation write set

Create:

- `packages/contracts/src/environment-command.ts`
- `packages/control-plane/src/environment-agent-registry.ts`
- `packages/node-agent/src/environment-runner.ts`
- `packages/control-plane/test/environment-agent-registry.test.ts`
- `packages/node-agent/test/environment-runner.test.ts`

Modify only as required:

- `packages/contracts/src/index.ts`
- `packages/control-plane/src/server.ts`
- `packages/node-agent/src/main.ts`

Do not edit unless the Controller first re-plans the task:

- `packages/control-plane/src/agent-gateway.ts`
- `packages/control-plane/src/api.ts`
- `packages/control-plane/src/index.ts`
- `packages/node-agent/src/agent.ts`
- `packages/node-agent/src/client.ts`
- `packages/node-agent/src/runner.ts`
- `packages/node-agent/src/index.ts`

## Forbidden scope

Do not implement or wire RES001, RES002, API002, WIR001, or CHK002. Do not change allocator policy, NET001 policy, generic agent transport architecture, legacy Job heartbeat/assignment schemas, Job terminal cleanup semantics, or unrelated package exports.

## Required tests

Implement all positive/negative/direct-construction oracles from `TEST_MATRIX.yaml`, including the complete `ENV003-DC-*` set and both transitional-outcome race shapes. Tests must exercise exported schema/constructor/transaction surfaces rather than helper-only fixtures.

Each `describe` owns and tears down its fixtures. Do not share mutable daemons/containers/workspaces across describes. Nested daemons must not use host networking. Never restart shared Docker/nft/system services.

Real-host execution is opt-in only when the required gates are explicitly present: `RUNX_ENV003_WSL_ROOT=1`, `RUNX_ENV003_DOCKER=1`, `RUNX_ENV003_NFT=1`, and `ECF_GATED_OCI_HOLDER_IMAGE`. If ext4 is asserted, create a private ext4 temp directory, set `TMPDIR`, and prove it using `findmnt -T "$TMPDIR" -no FSTYPE`; do not use `/tmp` as ext4 evidence on WSL.

## Mandatory stop conditions

Stop without inventing a workaround if:

- checkout HEAD/tree does not match the promoted executable base;
- implementation requires a later task or an unapproved write outside the map;
- existing RT003 authority cannot resolve/decode the immutable source object without a new cross-task API/schema;
- preserving legacy Job wire semantics would require a generic transport rewrite;
- real-host prerequisites are absent (report not-run/skip, never claim PASS).

## Completion evidence

Before reporting ready for review:

- show exact implementation HEAD/tree;
- show changed-file list proving bounded write set;
- report unit/integration/direct-construction results separately from real-host results;
- explicitly report the transition-race tests and legacy Job behavior regression;
- report any skipped real-host validation truthfully;
- do not self-review, merge, or claim Version Closure/Release PASS.
