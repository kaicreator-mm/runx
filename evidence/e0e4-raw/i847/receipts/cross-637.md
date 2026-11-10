<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: E3_INCREMENTAL_RESULT
actor_role: builder
operator_kind: other
operator_id: zcode-local:runx-v063-i847-final-close-r2
repository: kaicreator-mm/runx
task: "#637"
source_task: "#847"
deployed_source: version/v0.6.3@70571977 (PRs #848/#849/#850/#851/#852, all independently reviewed)
cell: "i-t4nd1htrqu17ji83hydq @172.30.0.10 (redeployed fresh, restored Stopped)"
image: "m-t4n3oygkkbyrx5603kn3 (a01-zcode-ubuntu2404-deb3163-node24210-x86_64-r1; out.qcow2 sha256 de6132a3…e999db)"
woodpecker: "#393 SUCCESS (70571977)"
previously_missing_legs: "ALL FOUR PROVEN (see #847 final receipt)"
budget: "≈¥16–20 of ≈¥21 shared cap, derived (BSS API NotAuthorized for this key); 65GiB superseded storage deleted"
residue: ZERO
main_merge: NOT_PERFORMED_FORBIDDEN
release: NONE
```

## The three #637 honest gaps from the last minimal E3 — now closed with real evidence

1. **"ZCode CLI 未在 worker 上运行"** → official DEB 3.16.3 glibc lane (Ubuntu minimal 24.04 + Node 24): both live workers report `zcode_cli: yes` over the same bounded probe the readiness gate uses; real DeepSeek runs through the official CLI (17*3→51).
2. **"心跳由 E3 驱动代发"** → both workers self-attest via real IMDS PKCS#7 (audience one-time nonce, pinned live cert) and run their own gateway heartbeats (`gateway_heartbeat: yes`, lease Active via the agent's beats).
3. **"runner 无跨进程面"** → the AgentTask runner composes INSIDE `ecf serve` over the one Store (fs sink on Cell NFS); MCP facade in-process; claim→dispatch→real zcode→atomic typed publication with the facade never stopping.
4. Plus the **official A→B `--resume`**: fresh worker 2 restored the secret-free session snapshot and the official CLI recalled `17*3=51` under the SAME session id (sess_aa01f6e7-0037-427a-99a4-8712f74b06c2).

Full evidence trail, exact SHAs, seven E3-discovered product repairs and the billing/cleanup record: #847 final receipt (comment above). All prior reused legs (E0 13-tool MCP, L1 SSH TOFU, L2b journal, L3 crash recovery, L4 private git via proxy, L5 sweeper) remain evidenced in the earlier #637 receipts — not re-run, per the reuse-first directive.

**#637 verdict remains the Product acceptance authority's to make** (fresh independent Exact-SHA review of the complete E0–E4 record); this closes the technical gaps it was blocked on. No main merge, no tag, no Release.
