<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: E3_RESULT
actor_role: builder
operator_id: zcode-local:runx-v063-i637-minimal-e3-r1
task: "#830"
stage: CP_BOOT_PRODUCER_LIVE_VERIFICATION
deployed: "3dd70fe8 (PR #846) on the reused star Cell"
result: PRODUCER_PATH_VERIFIED_LIVE
```

## #830 CP producer path — live verification in the #637 minimal E3

- **Atomic publication**: worker_create (MCP) → Bound → CP published `/export/cell/agent-boot/<instance_id>.json` exactly once per instance (kind=zcode-llm-agent from `defaultKind`, lease/revision/epoch identity, per-lease M05 public key); delayed/replayed leases re-published idempotently; release cleaned manifest+ACK (fresh creates never saw stale manifests).
- **Pinned handler staging**: CP staged/restaged `zcode-llm-agent.sh`/`woodpecker-agent.sh`/`cell-runtime.sh` (0755, digest-verified); the staged handler probed nfs_rw/proxy CONNECT/ssh/zcode and wrote the ACK.
- **Automatic readiness via MCP**: `worker_status.readiness` returned `{ok:true, ready:true, capabilities:{nfs_rw:yes, proxy_connect:ok, ssh_endpoint:ok, zcode_cli:yes}, heartbeat live}`; negative paths observed live: no-ACK → `ok:false "no handler ACK yet"`; proxy unreachable (SG gap) → `ready:false` with capabilities — **ready ≠ provider Running held**.
- Full receipt with events: kaicreator-mm/runx#637 (comment above).

E3-found product gaps fixed in PR #846 (merged, CI #387 SUCCESS): config-layer `agentBoot` passthrough (the serving CP previously composed WITHOUT the publisher) and the manifest-borne M05 public key.

Remaining honest gaps (recorded in #637): guest-side agent token delivery on the manifest path (driver-sent heartbeats instead), runner has no cross-process surface (single-active store lock).
