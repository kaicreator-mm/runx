# ENV003 L3 — Runtime Ownership / Fencing

Authority: Issue #123, Task Pack W1-R1 ENV003, bound Execution Pack `v0.4-ENV003-4a8ae6f0-E1` at `4a8ae6f0c9bbc4617b9d9baee72a8e4b09945ab2`. Builder branch starts at `78e28309529505a9395107207dad7aa63108a2a3`; Controller disposition for CHK003 drift is `PACK_STALE_NONMATERIAL`.

## Interface inventory

- `packages/contracts/src/environment-command.ts`: dedicated Environment poll/command/result protocol. It reuses frozen ENV001 `AllocationRef`, environment protocol/version, CHK001 contract identity, `ExecutionSpec`, `NetworkSpec`, and immutable OCI digest validation. It does not extend the legacy Job heartbeat/assignment wire.
- `packages/control-plane/src/environment-agent-registry.ts`: internal command queue/registry. It binds current ENV002 Environment/operation/allocation authority, requires an authenticated agent capability tuple, projects RT003 immutable revision/source facts, builds an Environment gate intent from the existing gate configuration, and submits terminal facts only through `EnvironmentService` / Store authority.
- `packages/node-agent/src/environment-runner.ts`: dedicated Environment poll/result client and runner. It creates an owner-local Workspace Root outside Job scratch, verifies and materializes immutable source snapshots, consumes NET001 gated OCI for enforcer readiness and bounded execution, persists bounded private stdout/stderr, and emits terminal only after verified true idle.

## Kernel mapping

| Kernel | Enforcement surface | Direct evidence |
|---|---|---|
| ENV003-K1 full-envelope admission | command/result schemas, registry `preflightResult`, ENV002 terminal Store transaction | `ENV003-N1..N5`, `ENV003-DC-K1-*`, transition-race tests |
| ENV003-K2 capability-gated dispatch | `EnvironmentAgentCapabilitySchema`, `environmentCapabilitySatisfies`, registry poll selection | `ENV003-N6`, `ENV003-DC-K2-*` |
| ENV003-K3 true idle | node runner NET001 prepare/launch/teardown; terminal requires workload absent + holder absent + gate verified | `ENV003-K3-CHILD`, `K3-CONTAINER`, `K3-GATE`, `DC-K3-*` |
| ENV003-K4 allocation retained | Environment runner has no allocation-release dependency; CP result path only records execution outcome/completes op | `ENV003-K4-RELEASE`, control-plane allocation-live assertions |
| ENV003-K5 incarnation change | registry revokes old command, records in-flight execute ambiguous through ENV002 when still current, never redelivers old command | `ENV003-DC-K5-old-incarnation`, stale-result tests |
| ENV003-K6 safe workspace seed | RT003 recorded `context_ref/context_hash` -> `StorageBackend.getBytes` -> SHA-256 verify -> complete ustar/pax decode -> CHK001 `validateWorkspaceSeed` -> no-follow confined materialization | `ENV003-K6-VALID`, PREBUILT, ABSOLUTE, TRAVERSAL, SYMLINK, SPECIAL, HOOK, `DC-K6-*` |

## Command lifecycle

`prepare` binds CREATE authority and the durable allocation. For dockerfile revisions the registry resolves the existing RT003 build operation and sends only its immutable source descriptor. The node verifies the source hash, validates the complete decoded layout before any member write, creates the owner workspace, then runs NET001 `prepare` followed by verified teardown **without launching a workload process**. A prepare result is terminal only when workspace, exact runtime digest and enforcer readiness are all positively observed. `commitReady` remains the only READY authority.

`execute` binds the current READY owner and creates the durable ENV002 execution before delivery. The node calls NET001 gated OCI with owner identity `{kind:"environment", envId, ownerId, generation}`, the command's gate intent, exact digest-backed revision and `/workspace` bind. Only one command is processed at a time. Teardown must prove workload absent, holder absent, gate verified and aggregate verified before a terminal result is emitted. Output is bounded and written to private storage refs.

## Fencing / race handling

Every result echoes `command_id`, `env_id`, generation, owner, agent incarnation, op, execution and exact `AllocationRef`. Read-side preflight is diagnostic only. The ENV002 Store transaction is final authority. If a transition wins after preflight, the registry records bounded `transition-race` evidence and returns conflict; it does not mutate the execution, retry/replay the command or release allocation. Duplicate terminal results are deduplicated by command identity.

No terminal disposition leaves a command replayable (ENV003-F07). Once a result for a delivered command passes the full fence and reaches any terminal disposition — accepted, ambiguous, conflict (preflight, digest mismatch, or `EnvironmentServiceError("conflict")`) or a delivery-implicating stale — the registry retires the delivery: the command id is tombstoned and the pending intent is dropped, so the command can never be bound or returned again. Results whose envelope or agent identity do not match the delivery stay bounded stale evidence and do not retire the legitimate in-flight delivery. `poll` re-checks current Environment authority (fence, operation, durable allocation) before returning an existing delivery, and a delivery whose authority moved is retired without redelivery. On the node, the completed-result cache answers only the explicit `submittedResult` idempotency query: a redelivered command whose result was already submitted is a bounded duplicate-delivery observation with no re-execution and no `transport.result` resubmission. Accepted results keep their duplicate ack (ENV003-P4).

Fixed-pool authority remains `{kind:"fixed_pool", allocation_id}`. No fixed-pool epoch is added. NET001 still requires a compatibility `JobGateIdentity`; ENV003 derives that only inside the adapter boundary and never exposes it as Environment authority.

## Workspace safety

The ENV003-local tar decoder is an implementation detail, not a new cross-task API. Only ustar/pax directory, regular-file and symlink members are accepted. Absolute paths, backslashes, parent traversal, duplicate/link-ancestor writes, escaping symlink targets, GNU longname/longlink records and special members fail closed. The complete decoded manifest must pass CHK001 validation before materialization. Directory ancestry is checked without following symlinks; files are created exclusively and symlinks are created last. Source content and image ENTRYPOINT/hooks are never executed during seed.

Prebuilt-only revisions create an empty validated owner workspace. A failed prepare removes a newly-created workspace; a successful workspace persists across bounded execute commands.

## Transport and composition

The Environment channel is additive: `POST /v1/agent/environment/poll` and `POST /v1/agent/environment/results`. Existing Job heartbeat, assignment, status and terminal cleanup stay unchanged. Step 2 performs only three line-local shared-file additions: export the contract module, compose/register the CP Environment registry, and start the Environment runner next to the legacy Job agent loop. No CP/node package-index expansion is needed beyond the contracts export.

## Validation / non-claims

Web Builder does not claim local TypeScript/tests or the mandatory real tuple. Step 3 validator must run the bound package/workspace gates and the WSL-root + Docker + nft tuple gated by `RUNX_ENV003_WSL_ROOT=1`, `RUNX_ENV003_DOCKER=1`, `RUNX_ENV003_NFT=1`, and `ECF_GATED_OCI_HOLDER_IMAGE`. Real evidence must use describe-owned/private fixtures, no host networking, no shared service restart, and a private ext4 `TMPDIR` when ext4 is asserted.

No claim is made here for Release/Resume/Save/Restore orchestration, API/UI/WIR001 integration, provider/cloud behavior, process reattachment, automatic replay, or persistent allocation release.