# ENV003 Implementation Map — P2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@4a8ae6f0c9bbc4617b9d9baee72a8e4b09945ab2`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Analysis base: `4a8ae6f0c9bbc4617b9d9baee72a8e4b09945ab2` / tree `faaa95f1d68b69b3b9c6d0a27d6b61a3b997b6c6`.

## Q1–Q7 decisions

| Q | Recommended decision | Merged evidence / ownership |
|---|---|---|
| Q1 | Use merged `EnvironmentService` plus its existing Store transactions as the only ENV002 authority. `EnvironmentAgentRegistry` may preflight currentness, but terminal execution mutation must go through `recordExecutionOutcome` / `recordEnvironmentExecutionOutcome`. A result arriving during a transition is retained as evidence and rejected; it is never auto-replayed. | `packages/control-plane/src/environments.ts:300-950`; `packages/control-plane/src/store/sqlite.ts:520-760,2950-3660`, especially terminal outcome guard around `3330-3395`. |
| Q2 | The typed caller introduced by ENV003 is internal `EnvironmentAgentRegistry`, composed directly in `server.ts`. Do not wire public API002/WIR001. Future integration may call the same registry/service seam. | `packages/control-plane/src/server.ts` already owns `AgentGateway` and API composition; Task Pack limits ENV003 to S2/S3 and forbids later integration. |
| Q3 | Add a dedicated agent-only Environment long-poll/result channel registered by `EnvironmentAgentRegistry`; do not extend the Job heartbeat response. Node uses an Environment-local poll/result client in `environment-runner.ts`. Reuse `AgentGateway.authenticate()` only as an auth callback from `server.ts`; do not edit `agent-gateway.ts`, `api.ts`, `client.ts`, or `agent.ts`. | `packages/control-plane/src/agent-gateway.ts` exposes authentication while existing Job transport remains there; `packages/control-plane/src/server.ts` owns route composition; `packages/node-agent/src/client.ts` and `agent.ts` are legacy outbound Job heartbeat paths. |
| Q4 | Put the exact frozen `AllocationRef` in every Environment command/result. Fixed-pool fence is `kind+allocation_id`; lease fence is `kind+lease_id+epoch`. Never invent a fixed-pool epoch. | `packages/contracts/src/environment.ts` `AllocationRefSchema`; merged Store allocation validation in `packages/control-plane/src/store/sqlite.ts:2950-3330`. |
| Q5 | For dockerfile-backed revisions, resolve RT003's recorded immutable source identity (`context_ref` + `context_hash`) through the existing revision/build authority, verify hash, then validate/materialize via CHK001 `WorkspaceSeedSchema`/`WorkspaceManifestSchema`. Prebuilt-only gets an empty workspace. If no existing read seam can resolve the object without new cross-task schema/API, Builder stops instead of guessing a path. | `packages/contracts/src/runtime-revision.ts` `BuildSourceSchema` / runtime revision build identity; `packages/contracts/src/checkpoint.ts` `WorkspaceSeedSchema`, `WorkspaceManifestSchema`, `/workspace` contract. |
| Q6 | Add a separate Environment `OciGatedRuntime`/runner instance from `main.ts`; do not refactor or extract the existing JobRunner merely for sharing. | `packages/node-agent/src/main.ts` currently constructs `JobRunner` with `OciGatedRuntime`; `packages/node-agent/src/runner.ts` remains Job-owned. |
| Q7 | `packages/contracts/src/index.ts` needs the new Environment command contract export. `packages/control-plane/src/index.ts` and `packages/node-agent/src/index.ts` are not required for this bounded task and remain unchanged. | All three index files re-read at the merged base; only contracts requires a public schema export for cross-package compile-time use. |

## P3-OBS-1 binding

ENV002 R1 established that `recordEnvironmentExecutionOutcome` refuses to record outcomes unless the Environment is `READY`. ENV003 therefore owns explicit transition-race handling at the registry boundary:

1. preflight is diagnostic only;
2. submit current-looking terminal outcome through `EnvironmentService.recordExecutionOutcome`;
3. if the Store rejects because transition/currentness changed, classify and retain bounded evidence;
4. do not mutate the execution, release the Environment reservation, retry, replay, or adopt the old command.

This closes the P1 ambiguity without adding a second state machine.

## Builder write map

### Create

| Path | Purpose |
|---|---|
| `packages/contracts/src/environment-command.ts` | Typed Environment poll/command/result schemas using frozen Environment/AllocationRef identities. |
| `packages/control-plane/src/environment-agent-registry.ts` | Capability-gated command registry, long-poll/result route registrar, preflight diagnostics, terminal service handoff, transition-race evidence. |
| `packages/node-agent/src/environment-runner.ts` | Owner-local workspace + dedicated Environment poll/result client + one-at-a-time OCI execution + true-idle cleanup. |
| `packages/control-plane/test/environment-agent-registry.test.ts` | K1/K2/K5, transition-race, dedupe, direct-construction oracles. |
| `packages/node-agent/test/environment-runner.test.ts` | K3/K4/K6, true-idle, workspace, gated OCI and real-fixture oracles. |

### Modify — verified at merged ENV002 base

| Path | Verified anchor | Bounded edit |
|---|---|---|
| `packages/contracts/src/index.ts` | Existing `environment.ts` export is present. | Add adjacent export for `environment-command.ts` only. |
| `packages/control-plane/src/server.ts` | Existing `AgentGateway` construction and `createApi(...)` composition are present. | Construct `EnvironmentAgentRegistry`; register its dedicated routes after normal API creation, passing auth callback/current services. Do not change Job API semantics. |
| `packages/node-agent/src/main.ts` | Existing `OciGatedRuntime` import and `JobRunner` construction are present. | Construct/start Environment runner additively using the same bounded OCI configuration inputs; leave Job runner behavior unchanged. |

### Re-verified shared anchors — explicitly no edit

| Path | Merged-base anchor/result | Decision |
|---|---|---|
| `packages/control-plane/src/agent-gateway.ts` | `AgentGatewayDeps`, Store/Job dependencies, constructor and public authentication surface remain present. | OMIT. Reuse authentication from server; do not put Environment commands into Job gateway behavior. |
| `packages/control-plane/src/api.ts` | Existing `/v1/agent/*` Job heartbeat/status/log/artifact/network routes remain present. | OMIT. Dedicated Environment routes are registered separately. |
| `packages/control-plane/src/index.ts` | Current public exports re-verified. | OMIT; no new public CP package API required by ENV003. |
| `packages/node-agent/src/client.ts` | `ControlPlaneClient` remains outbound client for existing heartbeat/status/log/artifact/network paths. | OMIT; do not change legacy Job wire. |
| `packages/node-agent/src/agent.ts` | Agent loop still consumes heartbeat Job assignment. | OMIT. |
| `packages/node-agent/src/runner.ts` | `JobExecutor`/`JobRunnerOptions` remain Job-owned. | OMIT; Environment runner is separate. |
| `packages/node-agent/src/index.ts` | Current public exports re-verified. | OMIT; `main.ts` may import local Environment runner directly. |

## Binding details

### Control-plane command selection

The registry selects commands only from current Environment authority and only for an authenticated agent whose current incarnation and Environment capability/checkpoint/OCI tuple match. A poll returns at most one command. Command identity includes `env_id`, `generation`, `owner_id`, `agent_incarnation_id`, `op_id`, execution/command identity, and exact `AllocationRef`.

### Result admission

A result never directly updates Store. Registry schema/auth/currentness checks precede a call to the existing Environment service. Any durable conflict after preflight wins over the preflight result.

### Workspace source

No raw local source path is authoritative. Dockerfile-backed prepare resolves the immutable RT003 source object and verifies its digest before CHK001-safe extraction/materialization. Prebuilt-only prepare starts with an empty `/workspace`. If the existing source object cannot be resolved/decoded inside current dependencies, stop and surface the narrow blocker rather than inventing storage behavior.

### Node composition

Keep JobRunner exactly on its existing path. Environment runner has its own command poll, owner-local workspace root and OCI instance/gate. Terminal result is withheld until owned process/container/gate state proves true idle.

## Scope guard

ENV003 must not wire RES001, RES002, API002, WIR001 or CHK002; must not alter allocator/NET001 policy; and must not introduce a generic agent transport rewrite. Any implementation pressure toward those changes is a stop signal for Controller re-planning.
