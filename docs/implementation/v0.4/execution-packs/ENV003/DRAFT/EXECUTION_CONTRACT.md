# ENV003 execution contract — DRAFT analysis pack

> **DRAFT / NOT EXECUTABLE.** Analysis dispatch `v0.4-ENV003-P1` produced this pack from `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee` (tree `f4abc27603ddcd53be87fa390b9b7fc1bf87cb69`). ENV002 (#122) is not merged. The Controller MUST replace every `<BIND_AT_ENV002_MERGE>` token, bind the actual ENV002 merge SHA/tree and surfaces, drift-scan/re-review this pack, and only then may issue a Builder dispatch.

**Authority:** W1-R1 §ENV003 at `b418ca97edda627557426fefdc7db75162f69424:docs/implementation/v0.4/task-packs/WAVE1-R1.md` (blob `75326dcf0122d5b562929100955a2c6c5771b6af`). Frozen PRD/L2/DAG and the pinned ADS revision referenced there remain superior authority. Issue `#123`; RISK=high; REVIEW=required; L3=YES; FREEDOM=F1.

## 1. Required end state after Controller binding

1. Add a typed Environment command/result protocol without changing legacy Job assignment/status semantics. Commands cover only ENV003-owned owner preparation/materialization and bounded execute. Save/Restore/Release/Resume remain later-task authority.
2. The control plane sends Environment commands only after capability negotiation proves the agent advertises the Environment protocol, required workspace contract version, and required NET001 gated-OCI tuple. A legacy/incompatible agent receives zero Environment commands while legacy Job dispatch remains unchanged.
3. Every outbound command and inbound result carries a full fence envelope: `env_id`, owner `generation`, `owner_id`, `agent_incarnation_id`, operation/execution identity, and allocation fence (`lease_id`/`epoch` when lease-backed; fixed-pool identity where applicable). The control-plane exported admission surface validates the whole envelope against current ENV002 authority before any mutation.
4. The node owns one owner-local Workspace Root outside disposable Job scratch. Root identity/path is derived from Environment owner identity; no caller-controlled absolute path is accepted. Initial seeding uses only a previously validated source snapshot/layout or creates an empty root for prebuilt-only cases; it never runs hooks or image ENTRYPOINT.
5. One Environment execution at a time per live owner. Execution uses the NET001 gated OCI adapter with the owner Workspace Root bound to `/workspace`, explicit argv/env/workdir, bounded timeout/cancel handling, private bounded stdout/stderr references, and no generic Job terminal cleanup.
6. Execution terminal tears down the owned workload container/descendants and gate, records the fenced terminal result, then reports idle only after true quiescence. Environment allocation remains unchanged at command terminal.
7. Agent incarnation replacement revokes the prior execution authority. In-flight work becomes interrupted/ambiguous; there is no process reattachment and no automatic replay of side-effect commands. Same execution redelivery is deduplicated using existing v0.3 semantics.
8. Creation reports verified owner/materialized digest/root/enforcer facts to the ENV002 READY-commit seam only after they are true. Exact ENV002 method/type names are `<BIND_AT_ENV002_MERGE>` until the dependency merges.

## 2. Existing authority and reusable seams on the analysis snapshot

- `packages/contracts/src/environment.ts` already owns `Environment`, `RuntimeOwner`, `EnvironmentOperation`, `EnvironmentExecution`, `EnvironmentIdleFacts`, capability negotiation, `generation`, `agent_incarnation_id`, allocation identity, execution-terminal vs allocation-terminal separation, and true-idle predicates. ENV003 extends protocol transport/runner behavior; it must not invent a second Environment epoch model.
- `packages/node-agent/src/oci-gated-runtime.ts` already accepts `GatedWorkloadOwner` with Environment ownership labels and owns digest-pinned materialization, holder/gate/workload lifecycle and verified teardown. Reuse it; do not add bridge/host/ungated fallback.
- `packages/node-agent/src/runner.ts` already demonstrates timeout/abort/log/accounting and verified-gate-teardown sequencing for Jobs. It is a behavior reference/material path, not permission to rewrite generic Job semantics.
- `packages/node-agent/src/main.ts` is the S3 production composition point. Existing Job composition must remain behaviorally unchanged.
- `packages/control-plane/src/agent-gateway.ts` is the S2 authenticated/fenced agent gateway for legacy Jobs. ENV003 adds Environment-specific registry/handler composition without weakening its Job epoch fences.
- `packages/control-plane/src/server.ts` is the control-plane composition root. Exact ENV002 service/store dependencies are `<BIND_AT_ENV002_MERGE>`.

## 3. Semantic kernels and exported enforcement

- **ENV003-K1 — full-envelope fencing.** The exported Environment result-admission constructor/schema and the control-plane registry transaction both reject any mismatch in current `env_id/generation/owner_id/agent_incarnation_id/op_id|execution_id/allocation fence`. Rejection is retained as evidence but performs zero Environment mutation. Direct-construction tests: `ENV003-DC-K1-*` independently corrupt each field, including omitted/null/wrong lease epoch.
- **ENV003-K2 — capability-before-send.** The exported send/registry surface requires a successfully negotiated Environment capability descriptor; it is impossible to enqueue/send an Environment command through that surface without the required tuple. Direct-construction tests: `ENV003-DC-K2-legacy`, `...-protocol`, `...-workspace`, `...-tuple`.
- **ENV003-K3 — true quiescence.** Success/idle is representable only after owned workload/descendants are absent, NET001 teardown is verified, and the fenced execution terminal has been recorded. Shell-parent exit alone never satisfies the exported quiescence result. Direct-construction tests: `ENV003-DC-K3-child`, `...-container`, `...-gate`, `...-terminal`.
- **ENV003-K4 — execution terminal does not release allocation.** No ENV003 path calls allocator release or marks `RuntimeOwner.ended_at`; tests snapshot the allocation before/after terminal and assert equality. A direct fake allocator release spy is `ENV003-DC-K4-release-call`.
- **ENV003-K5 — incarnation replacement revokes old authority.** The node registry and CP admission reject prior-incarnation completion; restart maps in-flight execution to interrupted/ambiguous and never calls launch again automatically. Tests: `ENV003-DC-K5-old-incarnation`, `ENV003-F1`.
- **ENV003-K6 — seeding confinement/no execution.** The seeding exported surface accepts only validated relative CHK001-layout members beneath the derived Workspace Root; absolute/traversal/symlink escape/special member attempts reject before filesystem mutation. No hooks/ENTRYPOINT/command is accepted by the seed API. Tests: `ENV003-DC-K6-*`, `ENV003-N6`.

## 4. Scope boundaries

Owned: Environment command/result schemas/registry, S2 Environment handler composition, S3 owner/runner registry, owner-local root derivation/seeding, bounded gated-OCI execution, private output refs, quiescence, incarnation fencing/dedupe, focused L3 and tests/evidence.

Forbidden: Save/Restore codec or publication; Release/Resume orchestration; allocator internals; generic Job terminal transitions/cleanup; scheduler/policy changes; persistent schema beyond ENV002 helpers; public API/UI; process reattachment; auto replay; WIR001/RES001/RES002 composition.

Any need to change generic Job terminal/allocator semantics is a Task Pack boundary violation and must stop.

## 5. Binding gate after ENV002 merge

Before this pack can become executable, the Controller must:

1. record `ENV002@<40-hex>` and the new live `version/v0.4.0` SHA/tree as `base_sha/base_tree`;
2. replace every `<BIND_AT_ENV002_MERGE>` token and verify the actual Environment service/Store READY, execution-admission, fenced terminal/ambiguous, evidence and restart-verification seams;
3. compare `23b62f2d..ENV002-merge` plus any later integration delta against every `material_path`; re-map all changed anchors/signatures;
4. confirm S2/S3 write-slot ownership and the final web/local split;
5. confirm the real Linux tuple and exact env gates; and
6. re-review this pack for Task Pack currentness. Any material mismatch => regenerate/rebind; never silently patch around it.

## 6. Real-environment acceptance profile

Real tuple validation is separate from Web implementation claims. Required host: Linux/WSL root with Docker and nft available, using the same NET001 gated-OCI tuple.

Proposed exact gates (Controller may rename only during binding, with pack-wide replacement):

```text
RUNX_ENV003_WSL_ROOT=1
RUNX_ENV003_DOCKER=1
RUNX_ENV003_NFT=1
ECF_GATED_OCI_HOLDER_IMAGE=<repository@sha256:...>
```

Each real-test `describe` owns its temp Workspace Root, private Docker network/container identities and cleanup. Nested daemons/fixtures never use host networking and tests never restart or mutate shared services (#110 rule). A missing root/Docker/nft tuple is BLOCKED evidence, never a substituted PASS.

## 7. Required gates after binding/implementation

At minimum: package typechecks, focused contracts/control-plane/node-agent ENV003 suites, full `pnpm typecheck`, and full `pnpm test`; exact commands/count baselines are rebound by the Controller. Real `ENV003-P5` is executed by a separately dispatched local/platform validator on the exact candidate SHA. Web Builder does not claim local/real-tuple PASS.

## 8. Stop conditions

Stop and report `EXECUTION_PACK_INVALID` / `TASK_PACK_DEFECT` for remaining bind placeholders at Builder claim; ENV002 landed surface materially differing from the mapped contract; inability to enforce K1/K3/K5 at exported/transaction boundaries; any need to release Environment allocation at command terminal; any need for Save/Restore/Release/Resume, generic Job semantic change, allocator/policy change, process reattachment, or automatic replay; or unavailable required real tuple when validation is dispatched.
