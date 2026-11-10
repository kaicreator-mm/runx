<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: CLAIM_WRITE_SET_FREEZE
actor_role: builder
operator_kind: other
operator_id: zcode-local:runx-v063-i847-final-close-r2
repository: kaicreator-mm/runx
task: "#847"
lane: P1-C
branch: task/v0.6.3-cp-agent-task-runner-r1
stacked_on: task/v0.6.3-guest-identity-heartbeat-r1 (PR #850; retarget to version/v0.6.3 after merge)
base_sha: 616f36b5 (P1-B head)
write_set:
  - packages/control-plane/src/agent-task-dispatch.ts
  - packages/control-plane/src/api.ts
  - packages/control-plane/test/agent-task-dispatch.test.ts
  - packages/control-plane/src/agent-boot.ts
  - packages/control-plane/test/agent-boot.test.ts
  - packages/cli/src/agent-task-runner-compose.ts
  - packages/cli/src/commands/serve.ts
  - packages/cli/src/commands/mcp.ts
  - packages/cli/test/agent-task-runner-compose.test.ts
writer: zcode-local:runx-v063-i847-final-close-r2
repairer: SAME_WRITER_UNTIL_EXPLICIT_HANDOFF
cross_file_overlap: agent-boot.ts/api.ts serial AFTER PR #850 (stacked branch)
native_dag_changes: FORBIDDEN
cloud_effect: FORBIDDEN
version_merge: AFTER_GATES
main_merge: FORBIDDEN
```

## P1-C scope freeze — one CP-owned AgentTask runner inside the serving CP process

Design (smallest paths over the frozen A03 surfaces; AgentTaskOperations + AgentTaskRunner libraries UNCHANGED):

1. **`agent-task-dispatch.ts` (CP, new)**: `AgentTaskDispatchBoard` — an in-process offer board. The runner's executor `offer(leaseId, payload)` awaits a guest result (bounded, default 900s, one in-flight per lease); the AUTHENTICATED agent channel pulls: `POST /v1/agent/task-next` (Bearer agent token via the existing gateway.authenticate, lease-bound, marks the offer claimed) and `POST /v1/agent/task-result` (resolves the waiter; payload bounded 64 KiB). No second Store handle anywhere: the board is process-local state, journal writes go through AgentTaskOperations in the same process.
2. **runner composition in `serve`** (cli, new `agent-task-runner-compose.ts`): composes `AgentTaskOperations` + `AgentTaskRunner` over `system.cp.store`/WorkerOperations lease authority (config-gated: agentBoot root + effectiveTenant present). Sink = filesystem sink under the Cell NFS root (`<agentBoot.root>/agent-task-results/…`, same ref scheme as the library). Executor = board.offer (remote dispatch). Startup `recoverAll()`, then a bounded drain loop drives newly claimable rows (claim-before-execution preserved); single-flight per op; OUTCOME_UNKNOWN windows resolve from persisted bytes per the frozen runner semantics.
3. **in-process MCP facade in `serve`**: `--mcp-port` + `ECF_MCP_TOKEN` mounts the SAME tool composition as `ecf mcp` (factored into a shared helper) inside the serving process — this is the concrete fix for the E3's "runner publication needed MCP stop/start" single-active-lock dance: one process, one Store handle, MCP tool calls and runner publications never contend. The standalone `ecf mcp` command keeps working unchanged (operator-local, transient).
4. **guest execution surface (agent-boot.ts)**: the pinned `agent-identity.mjs` heartbeat pass gains task polling — with a task: run the task request (`sh -c` in /root/run, bounded stdout, bounded wall time), POST the result over the same agent token. Capability `gateway_heartbeat` semantics unchanged; no ready-gate change.
5. Negative tests: duplicate claim (two task-next for one offer), foreign lease token, oversized result, dispatch timeout (executor throws → runner FAILED path), lost-response window (result arrives after publication timeout → OUTCOME_UNKNOWN resolution on recover), guest crash (no result → bounded re-drive), MCP facade + runner coexistence in one serve process.

P1-B (#850) merges first (serial agent-boot.ts/api.ts order); this PR is stacked and retargets after.
