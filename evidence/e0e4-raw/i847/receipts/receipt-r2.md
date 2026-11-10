<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: LOCAL_BUILDER_RECEIPT
actor_role: builder
operator_kind: other
operator_id: zcode-local:runx-v063-i847-final-close-r2
repository: kaicreator-mm/runx
task: "#847"
lanes: P1-A + P1-B + P1-C
version_head: 33da0596116b62a28f50bee8081fd21a7b1b9568
merged_prs: "#848 (13b4843c), #849 P1-A (f9a99a7a), #850 P1-B (126644ec), #851 P1-C (33da0596)"
independent_reviews: "#848 APPROVE; #849 APPROVE + LOW fix; #850 REJECT→detached-PKCS#7 repair→APPROVE; #851 REJECT→cwd/byte-cap repairs→APPROVE (all exact-SHA, independent runners)"
gates: "workspace typecheck EXIT=0; control-plane 1126 passed; cli 277 passed; agent-zcode-build selftest PASS; node --check guest client 0 — Node v24.21.0"
main_merge: NOT_PERFORMED_FORBIDDEN
release: NONE
```

## Source closure state (all three #847 blockers, source side)

- **P1-A (#849)**: Ubuntu-minimal/official-DEB glibc image lane with collected pins (DEB 3.16.3 sha256 128132b1…ab8b6, Node 24.21.0 fd8e59d5…cb2d6, Ubuntu release-20261105 406630c0…d3fe0 GPG Good-signature, UEC key pinned in scripts/image/trust). Local glibc-guest proof BEFORE any cloud spend: official DEB headless CLI `--version` 0.17.0, REAL DeepSeek headless run (17*3→51, sess_03c2bf8d…), `--resume` same-session recall — **no P1 incompatibility; no source-build substitute**.
- **P1-B (#850)**: AgentIdentityService — one-time audience challenge; pure-TS PKCS#7 verify (BOTH attached and the provider's DETACHED openssl -content transport; RSA PKCS#1 v1.5 OID family) against the PINNED official cert; lease binding + account/region/zone/image allowlists; mints the same epoch-fenced HMAC gateway token. Manifest identity_endpoint; digest-pinned agent-identity.mjs guest client (IMDSv2 token, tmpfs 0600, bounded fetches); handler loop drives real gateway heartbeats; ready gates unchanged. 19 negative/positive tests (replay, expiry, foreign cert, tampered doc, wrong audience, unbound instance, allowlists, epoch re-roll, detached both directions).
- **P1-C (#851)**: AgentTaskDispatchBoard + task-next/task-result over the authenticated agent channel (live-lease + epoch fence); `ecf serve` composes the frozen A03 AgentTaskOperations+AgentTaskRunner over the SAME store (fs sink on the Cell NFS root, recoverAll + bounded drain); `serve --mcp-port` mounts the shared MCP facade in-process — **the stop-MCP-to-publish single-active dance is structurally gone**; guest client executes one bounded task per beat (byte-aware 64KiB cap, SIGKILL wall 840s). Reviewer-empirically-verified repairs: fresh-guest /root/run provisioning, capped-success never rejected.

## Step-5 preflight already done (no cloud spend)

- Billing readback ATTEMPTED: BSS QueryAccountBalance/QueryAccountBill/QueryInstanceBill = **400 NotAuthorized** for this RAM key (evidence in lane notes); bssopenapi endpoint ENOTFOUND. Actual-spend basis will be census + instance-lifetime derivation.
- Census ap-southeast-1: exactly 1 instance (Cell i-t4nd1htrqu17ji83hydq, Stopped); zero worker residue; superseded r1–r5 image snapshots + 40GiB legacy image identified as cleanup candidates to restore budget headroom (r6 evidence image + Woodpecker operational image retained).
- WSL build toolchain ready (qemu-img 10.2.1, virt-customize 1.54.0, kernel for supermin); Ubuntu base downloaded + sha256 + GPG verified; local image build running now.

## Next (Step 5/6)

Local image build gates (`timeout 15 zcode --version` inside the built image) → budget decision (derived remaining vs required; BLOCK paid legs if not bounded) → import → ONLY-missing #637 E3 legs (real IMDS attestation incl. recording the actual SignerInfo OIDs/transport, guest autonomous heartbeat, in-process runner claim→dispatch→real zcode→A→B --resume same session) → single final Woodpecker exact-version regression → writeback. No main merge, no tag, no release.
