<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: CLAIM_WRITE_SET_FREEZE
actor_role: builder
operator_kind: other
operator_id: zcode-local:runx-v063-i847-final-close-r2
repository: kaicreator-mm/runx
task: "#847"
lane: P1-B
branch: task/v0.6.3-guest-identity-heartbeat-r1
base_sha: 13b4843c2728fb0b1964231d60b513b9177a0e6b
write_set:
  - packages/control-plane/src/agent-identity.ts
  - packages/control-plane/test/agent-identity.test.ts
  - packages/control-plane/src/agent-gateway.ts
  - packages/control-plane/src/api.ts
  - packages/control-plane/src/server.ts
  - packages/control-plane/src/config.ts
  - packages/control-plane/src/agent-boot.ts
  - packages/control-plane/test/agent-boot.test.ts
writer: zcode-local:runx-v063-i847-final-close-r2
repairer: SAME_WRITER_UNTIL_EXPLICIT_HANDOFF
cross_file_overlap: agent-boot.ts serial AFTER #848 (merged); #849 does not touch it
native_dag_changes: FORBIDDEN
cloud_effect: FORBIDDEN
version_merge: AFTER_GATES
main_merge: FORBIDDEN
```

## P1-B scope freeze — guest-owned heartbeat via provider-signed instance identity

Aliyun mechanism verified against the official doc (help.aliyun.com/en/ecs/user-guide/use-instance-identities):
- IMDS (hardened token): PUT `http://100.100.100.200/latest/api/token` → GET `latest/dynamic/instance-identity/document` + `latest/dynamic/instance-identity/pkcs7?audience=<nonce>`
- Signed content with audience = document text + `,"audience":"<nonce>"`; verifier checks the PKCS#7 detached signature against the pinned official Alibaba cert (published in the doc).

Design (smallest product-aligned path):

1. **CP `agent-identity.ts`** (new): one-time challenge registry (process-local, single-use, ~60s TTL) keyed by instance_id; attestation verify = pure-TS DER/PKCS#7 parse (content + signer cert + signature; both signedAttrs and direct-signature branches), signer cert MUST equal the pinned official cert (fingerprint), audience == nonce, then lease binding via the persisted lease record (resource_id ↔ instance_id, state, epoch) and optional account/region/zone/image allowlist. Success mints the SAME epoch-fenced HMAC agent token the gateway already authenticates (`signAgentToken`); epoch roll by release/sweeper is the revocation. No plaintext token on NFS/GitHub/logs; guest keeps it on tmpfs 0600.
2. **Routes** on the private CP API (no Bearer — attestation is the auth): `POST /v1/agent-identity/challenge`, `POST /v1/agent-identity/attest`. Replay/foreign/expired challenge fail closed (typed errors, single-use delete).
3. **agent-boot.ts**: manifest gains `identity` (cp base URL only — identity-only, no secrets); CP stages one pinned `agent-identity.mjs` (Node builtins only) beside the handlers (same digest+0755 verification); zcode-llm-agent handler bootstraps identity→token→real gateway heartbeat loop and reports `gateway_heartbeat` capability in its ACK.
4. Negative tests: tampered document, wrong audience, replayed nonce, expired challenge, foreign cert, non-lease-bound instance, stale epoch.

P1-C (in-process CP runner over the same authenticated agent channel) freezes separately after this lands.
