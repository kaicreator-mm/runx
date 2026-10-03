# ENV003 Execution Contract — P2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@4a8ae6f0c9bbc4617b9d9baee72a8e4b09945ab2`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Status: **DRAFT / analysis-only**. This pack is not executable until the Controller binds and promotes it.

## 1. Authority and scope

ENV003 implements Task Pack W1-R1 Runtime Ownership / Fencing only. The analysis base is `version/v0.4.0@4a8ae6f0c9bbc4617b9d9baee72a8e4b09945ab2` (tree `faaa95f1d68b69b3b9c6d0a27d6b61a3b997b6c6`). NET001 is completed at `2ac9aa9ad593df35fea8a735ccd5fc8acf1547c9`; ENV002 is completed at the analysis base.

Do not implement RES001/RES002/API002/WIR001/CHK002 and do not change any legacy Job dispatch, heartbeat assignment, terminal cleanup, or wire semantics.

## 2. Merged ENV002 authority binding

ENV003 must consume the merged authority instead of inventing a second Environment state machine.

- `EnvironmentService` is the domain service (`packages/control-plane/src/environments.ts:300-950`). Existing entry points include `commitReady`, `admitExecution`, `recordExecutionOutcome`, and non-terminal reconstruction.
- `Store` exposes the Environment transaction surface (`packages/control-plane/src/store/sqlite.ts:520-760`). The merged ready/admission/outcome transactions are implemented in `packages/control-plane/src/store/sqlite.ts:2950-3660`.
- `recordEnvironmentExecutionOutcome` is the terminal mutation authority. It rechecks the durable fence and refuses outcome mutation when the Environment is not `READY` (`packages/control-plane/src/store/sqlite.ts:3330-3395`).
- `RuntimeOwner`/`EnvironmentExecution` carry generation, owner and agent-incarnation identity; `AllocationRef` is frozen in `packages/contracts/src/environment.ts`.

The registry may perform a read-side preflight for diagnostics, but **only the ENV002 service/store transaction is authoritative for mutation**. A read-side PASS never authorizes a later mutation by itself.

## 3. Typed command/result protocol

Create a dedicated contract module `packages/contracts/src/environment-command.ts` and export it from `packages/contracts/src/index.ts`.

Every Environment command envelope must carry:

- command identity: `command_id`, `op_id`, `env_id`;
- current owner fence: `generation`, `owner_id`, `agent_incarnation_id`;
- exact `allocation: AllocationRef`;
- command kind and kind-specific payload;
- negotiated Environment capability/checkpoint/OCI tuple required by W1-R1.

Every result envelope must echo the complete command identity/fence and include a terminal command status plus bounded evidence references. A result that cannot prove the full current identity is stale or ambiguous evidence, not authority to mutate state.

### Allocation fence

Use the existing `AllocationRef` shape verbatim:

- fixed pool: `{ kind: "fixed_pool", allocation_id }`;
- lease: `{ kind: "lease", lease_id, epoch }`.

There is **no fixed-pool epoch**. Do not synthesize one. Match the command/result allocation to the current owner allocation exactly.

## 3b. Transport split — preserve legacy Job wire

Environment commands use a separate agent-only long-poll/result channel. They do not extend or reinterpret the existing Job heartbeat assignment.

Recommended internal routes registered from `server.ts` by `EnvironmentAgentRegistry`:

- `POST /v1/agent/environment/poll` — authenticated agent advertises the Environment capability tuple and incarnation; response is no command or one bounded Environment command.
- `POST /v1/agent/environment/results` — authenticated agent submits one typed Environment command result.

`server.ts` may reuse the existing `AgentGateway.authenticate()` callback for bearer authentication, but `agent-gateway.ts`, `api.ts`, `node-agent/src/client.ts`, and `node-agent/src/agent.ts` remain unchanged. This deliberately prevents ENV003 from changing Job heartbeat/assignment semantics.

The node side owns a small Environment poll/result client inside `environment-runner.ts`; `main.ts` launches it additively next to the existing Job loop.

## 4. K1 — stale-result rejection and terminal admission

Before dispatch, bind the command from the current ENV002 owner/execution authority. At result receipt:

1. validate schema and authenticated agent identity;
2. compare `env_id`, `generation`, `owner_id`, `agent_incarnation_id`, `op_id/execution_id`, and exact `AllocationRef` to current durable authority;
3. classify any mismatch as stale/ambiguous evidence without state mutation;
4. for an apparently current terminal execution result, call `EnvironmentService.recordExecutionOutcome` (which delegates to the existing Store transaction);
5. accept success only if that transaction commits.

The Store transaction is the final fence. It protects the race where currentness changes after preflight.

### ENV002 R1 follow-up P3-OBS-1: result during transition

A command result arriving after an Environment enters a transitional state must **not** mutate `EnvironmentExecution`. `recordEnvironmentExecutionOutcome` already rejects this state. ENV003 must catch/classify that conflict as retained transition-race evidence, emit bounded diagnostics, and return a non-success result to the agent. It must not retry automatically, replay the command, resurrect the old owner, or free the Environment allocation. The owning transition/reconciliation flow decides what happens next.

## 5. K2 — capability-gated dispatch

Dispatch Environment commands only to an authenticated current agent incarnation that advertises the required Environment operations capability, checkpoint contract version, and gated OCI tuple. Capability mismatch is a pre-dispatch rejection. Existing Job eligibility is untouched.

## 6. K3/K4 — bounded execution, terminal cleanup and true idle

The node runner owns a persistent Environment workspace root outside Job scratch and permits at most one bounded Environment execution at a time. Execution uses the already-gated OCI/runtime primitives and NET001 launch path. A terminal result is emitted only after the owned execution has reached true idle: owned child processes are gone, owned containers are gone, and the Environment execution gate is released.

Terminal command cleanup must release only resources owned by that Environment command. It must never invoke Job terminal allocation cleanup and must not release the persistent Environment reservation.

## 7. K5 — agent incarnation fence

A new agent incarnation invalidates authority held by the previous incarnation. Results from the old incarnation are retained as stale/ambiguous evidence only. There is no reattach, replay, or adoption of the prior command. Redelivery of an already-observed command/result is deduplicated by command/execution identity.

## 8. K6 — workspace materialization

For a dockerfile-backed runtime revision, the control plane resolves the already-recorded RT003 immutable source identity (source/build authority, immutable `context_ref` and `context_hash`) and sends a source descriptor, never a guessed local filesystem path. The node must verify the immutable object hash before extracting/materializing it.

Materialization is then validated through CHK001 `WorkspaceSeedSchema`/`WorkspaceManifestSchema` and confined below `/workspace`; reject absolute paths, traversal, symlink escape, special-file escape, or executable hooks during seed materialization. For a prebuilt-only runtime with no source snapshot, create an empty validated workspace root. Do not execute source content while seeding.

If the merged RT003 read seam cannot resolve the immutable object without adding a new cross-task API/schema, the Builder must stop and report that fact rather than inventing a path or broadening scope.

## 9. OCI composition decision

`packages/node-agent/src/main.ts` currently composes the legacy `JobRunner` with `OciGatedRuntime`. ENV003 adds a **separate Environment runner/runtime instance** using the same gated primitives/config. Do not extract or refactor the Job runner in this task merely to share construction code.

## 10. Direct-construction contract

Tests must exercise exported schemas/constructors/transaction surfaces, not helper-only fixtures. Preserve the `ENV003-DC-*` oracle set from P1, including generation, owner, incarnation, operation, allocation, protocol, workspace and true-idle cases.

## 11. Real environment discipline

Real OCI/WSL tests are opt-in via `RUNX_ENV003_WSL_ROOT=1`, `RUNX_ENV003_DOCKER=1`, `RUNX_ENV003_NFT=1`, plus `ECF_GATED_OCI_HOLDER_IMAGE`. Every `describe` owns its fixtures. Nested daemons must not use host networking. Tests must never restart shared services. When asserting ext4, create a private ext4 temp directory, set `TMPDIR` to it, and prove the filesystem with `findmnt -T "$TMPDIR" -no FSTYPE`; `/tmp` on WSL may be tmpfs and is not acceptable evidence.
