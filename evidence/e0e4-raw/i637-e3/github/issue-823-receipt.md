<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: E3_RESULT
actor_role: builder
operator_id: zcode-local:runx-v063-i637-minimal-e3-r1
task: "#823"
stage: AGENT_TASK_TOOLS_LIVE_VIA_MCP
result: LIVE_LIFECYCLE_VERIFIED
```

## #823 A03 AgentTask tools — exercised live through the production `ecf mcp` endpoint (#637 minimal E3)

- tools/list on the serving endpoint: **13 tools including `agent_task_create/status/result`** (the #823 wiring live at version/v0.6.3@c7bdb62c).
- With the lease Active (real gateway heartbeat, epoch-fenced token): `agent_task_create` → `claim:"created"`, op PENDING, input fingerprint freezing lease + r6 revision; replay with different input → typed conflict (observed live).
- Real execution (DeepSeek API via Cell proxy) → real AgentTaskRunner+AgentTaskOperations publication → **`agent_task_result` read back SUCCEEDED with result_ref + result_sha256 (42 bytes)**.
- Same-request idempotency and journal truthfulness verified across replayed workers.

Known gap (recorded in #637): the runner publication required stopping the MCP process (store single-active lock) — no cross-process runner surface exists yet.
