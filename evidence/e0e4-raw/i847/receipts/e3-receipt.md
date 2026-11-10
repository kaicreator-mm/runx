# i847 final-close E3 receipt (draft for the #847 writeback)

## Scope executed (per #847 handoff receipt, claim runx-v063-i847-final-close-r2)

1. PR #848 qualification + independent exact-SHA review (APPROVE) + version-only merge (13b4843c)
2. P1-A source: PR #849 (Ubuntu minimal + official DEB glibc lane, collected pins) — review APPROVE + LOW fix — merged
3. P1-B source: PR #850 (AgentIdentityService PKCS#7 + pinned cert + manifest/identity/guest client) — review REJECT (detached transport) → repaired → APPROVE — merged
4. P1-C source: PR #851 (dispatch board + task channel + in-process runner + serve --mcp-port facade) — review REJECT (fresh-guest cwd, byte-cap) → repaired → APPROVE — merged
5. Billing readback attempted BEFORE any paid work: BSS QueryAccountBalance/QueryAccountBill/QueryInstanceBill = 400 NotAuthorized for this RAM key (evidence captured); spend therefore derived from census + lifetimes
6. Local image build (zero cloud cost): WSL qemu/libguestfs, all recipe gates passed in-image (`node --version` v24.21.0, `zcode --version` 0.17.0 REAL wrapper, provider symlink, systemd entry); out.qcow2 sha256 de6132a3b7711e50cd798cac49e730eaf775049ce65b60c7ad71389361e999db (942MiB, 3.5GiB virtual)
7. Budget restoration: deleted 6 superseded campaign images/snapshots (65GiB: r1–r5 + legacy 40GiB) BEFORE new spend; r6 evidence image + Woodpecker operational image retained
8. Real E3 (ap-southeast-1): import m-t4n3oygkkbyrx5603kn3 (5GiB floor); Cell redeployed at version head + hotfix lane; TWO workers created via MCP worker_create on the NEW image

## The three #847 blockers — REAL cloud proof

### P1-A official ZCode runtime (glibc + official DEB)
- Both workers: `zcode_cli: yes` (bounded `timeout 15 zcode --version` over the /usr/local/bin/zcode wrapper → node /opt/ZCode/resources/glm/zcode.cjs → 0.17.0)
- Real DeepSeek through the official CLI on worker A: `17*3 → 51` (sess_aa01f6e7-0037-427a-99a4-8712f74b06c2)

### P1-B guest-owned heartbeat
- Real IMDS attestation captured: document (317B) + PKCS#7 (859B DER, sha256+rsaEncryption, ATTACHED, no signedAttrs, NO embedded certs, audience folded as last JSON field)
- Verified against the LIVE docs-published certificate (sha256 09025956E389…; the earlier transcription-corrupted PEM was caught by exactly this offline capture)
- Live workers: `gateway_heartbeat: yes` (challenge → IMDS v2 → attest → epoch-fenced token tmpfs 0600 → REAL gateway heartbeat; lease state Active via the agent's own heartbeat)
- Negative: wrong-audience rejected byte-level offline; challenge single-use enforced

### P1-C in-process runner
- MCP facade served INSIDE `ecf serve` (--mcp-port 8899; initialize ecf-mcp/0.1.0, 13 tools incl. agent_task_*)
- agent_task_create → journal PENDING → in-process runner → dispatch board → guest (authenticated task-next under the identity token) → real zcode execution → **atomic typed publication**; the MCP facade NEVER stopped (single-active dance dead)
- Results: task-8d9981f1441b632cd17e9741 ok:true {"session":"sess_aa01f6e7…","response":"51"}; digest-matched bytes on NFS

### A→B official --resume (the #637 gap)
- Worker A released; secret-free session snapshot (/root/.zcode + /root/run, provider config EXCLUDED) staged to Cell NFS (sha256 7ea4c1bf949f…, 22.3MB)
- Worker B fresh boot on the same image (gateway_heartbeat yes on FIRST boot) → snapshot restored → provider config staged via OSS-presigned + SSH stdin (never NFS/logs/commands)
- task B: official `zcode --resume sess_aa01f6e7… -p 'What multiplication…'` → **`{"session":"sess_aa01f6e7-0037-427a-99a4-8712f74b06c2","response":"17*3=51","turns":1}`** — SAME session id, cross-worker context recall

## Seven E3-discovered product repairs (PR #852)
73c7b9b1 port_open nc|curl · 54c15189 definition order · 1a412b09 CP-via-proxy identity transport · f23c35de REAL PKCS#7 model · c3e27d12 systemd long-running unit · b38381f8 task-env proxy · f9f5dc59 NODE_USE_ENV_PROXY

## E4 cleanup
- worker_release both leases; workers absent from census (zero residue)
- Cell stopped (pre-session state restored); i847 serve unit removed; Cell-side staging secrets shredded
- OSS i847-e3/* deleted INCLUDING the secret ds.env (9 objects)
- Final census: 1 instance (Cell, Stopped) · images: new evidence image + r6 + i001 + alpine-local + Woodpecker (operational)

## Cost (derived; billing API NotAuthorized for this RAM key)
- New spend: Cell ≈1.8h + 2 spot workers ≈1.7h + import 5GiB snapshot ≈ **¥3–4**
- Campaign cumulative ≈ prior ¥13–16 + ¥3–4 ≈ **¥16–20 of ≈¥21 (USD 3) cap**; 65GiB superseded storage deleted (≈¥13/month bleed stopped)
- Shared cap NOT reset; no budget overrun claimed

## Discipline
- No main merge, no tag, no Release, no production deploy (Owner prohibition intact)
- Secrets: DeepSeek key only ever in OSS presigned object → Cell /root (0600, shredded) → worker /root (0600 via SSH stdin); never NFS manifests/journal/GitHub/logs/command lines
- All provider mutations census-verified; superseded-only deletions (evidence images retained)
