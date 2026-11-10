<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: LOCAL_BUILDER_FINAL_RECEIPT
actor_role: builder
operator_kind: other
operator_id: zcode-local:runx-v063-i847-final-close-r2
repository: kaicreator-mm/runx
task: "#847"
claim_generation: 2
version_head: 70571977fdc0c4ba99c62de38cd43627f6502798
merged_prs: "#848(13b4843c) #849(f9a99a7a) #850(126644ec) #851(33da0596) #852(70571977)"
reviews: "5/5 independent exact-SHA; #850 and #851 REJECT→repair→APPROVE; #852 APPROVE"
final_ci: "Woodpecker #393 SUCCESS (version/v0.6.3@70571977)"
p1a_official_runtime: PROVEN
p1b_guest_heartbeat: PROVEN
p1c_inprocess_runner: PROVEN
ab_official_resume: PROVEN
e3_image: "m-t4n3oygkkbyrx5603kn3 (out.qcow2 sha256 de6132a3b7711e50cd798cac49e730eaf775049ce65b60c7ad71389361e999db)"
budget: "≈¥16-20 of ≈¥21 (USD 3) shared cap, derived (billing API NotAuthorized); 65GiB superseded storage deleted"
e4_residue: ZERO
main_merge: NOT_PERFORMED_FORBIDDEN
release: NONE
```

## All three #847 blockers closed with REAL cloud proof (live workers, ap-southeast-1)

**P1-A — official ZCode runtime (glibc + publisher DEB).** Local proof first (Docker ubuntu:24.04, zero cloud): DEB 3.16.3 collected not guessed (sha256 `128132b1…ab8b6`), headless CLI `node /opt/ZCode/resources/glm/zcode.cjs` → `0.17.0`, real DeepSeek run, `--resume` recall. WSL image built per the frozen recipe (in-image gates: node v24.21.0, zcode 0.17.0, provider symlink, systemd entry; hygiene; compress) → imported at the 5GiB floor. Live workers report **`zcode_cli: yes`** via the SAME bounded probe the readiness gate uses.

**P1-B — guest-owned heartbeat.** Real IMDS capture (document 317B + PKCS#7 859B DER): sha256+rsaEncryption, ATTACHED, no signedAttrs, **no embedded certs** (official `-certfile` pin model), audience folded as the **last JSON field**. Verifier repaired to this REAL shape (PR #852 f23c35de) and proven offline `{"ok":true}` + wrong-audience rejection, then LIVE: both workers show **`gateway_heartbeat: yes`** (challenge → IMDSv2 → attest → epoch-fenced token tmpfs 0600 → real gateway heartbeat; lease Active via the agent's own beats). No plaintext token ever on NFS/image/GitHub/logs.

**P1-C — one CP-owned runner in the serving process.** `ecf serve --mcp-port` mounts the shared MCP facade in-process (initialize OK, 13 tools). `agent_task_create` → journal → in-process runner → authenticated dispatch (task-next/task-result under the identity token, live-lease + epoch fence) → guest zcode execution → **atomic typed publication** (task-8d9981f1… ok:true `{"session":"sess_aa01f6e7…","response":"51"}`, digest-matched bytes on the Cell NFS). **The MCP facade never stopped** — the #637 stop-MCP-to-publish dance is structurally dead.

**A→B official `--resume` (the last #637 gap).** Worker A released; secret-free session snapshot (sha256 `7ea4c1bf949f0c64…`) → fresh worker B (gateway_heartbeat yes on FIRST boot) → snapshot restored, provider staged via OSS-presigned+SSH-stdin → task B ran the **official CLI** `zcode --resume sess_aa01f6e7-0037-427a-99a4-8712f74b06c2` → `{"session":"sess_aa01f6e7-…","response":"17*3=51","turns":1}` — SAME session id, cross-worker context recall.

## Seven E3-discovered product repairs (PR #852, all live-proven)
port_open nc|curl fallback · definition order · identity transport via the Cell proxy (star topology, explicit node:http) · REAL PKCS#7 model (folding + certfile-pin) · long-running systemd unit · guest task proxy egress · NODE_USE_ENV_PROXY for the CLI's model calls.

## Gates & CI
Every PR: workspace typecheck EXIT=0 + full package suites on Node v24.21.0 (final: control-plane 1127 passed; cli 277 passed; selftest PASS). Final exact-version regression: **Woodpecker #393 SUCCESS** at 70571977.

## Billing & cleanup
- Billing readback ATTEMPTED before paid work: BSS APIs **400 NotAuthorized** for this RAM key (captured evidence); spend derived from census+lifetimes: new ≈**¥3–4** (Cell ≈1.8h, 2 spot workers ≈1.7h, import 5GiB), campaign cumulative ≈**¥16–20 of ≈¥21** — inside the shared USD 3 cap; 65GiB superseded storage deleted first (bleed stopped; r6 evidence + Woodpecker images retained).
- E4: both leases released; **zero worker residue**; Cell restored to Stopped; OSS `i847-e3/*` fully deleted **including the secret**; Cell-side staging secrets shredded; DeepSeek key path = OSS-presigned → Cell 0600 → SSH stdin → worker 0600, never NFS/journal/GitHub/logs/command lines.

## Boundaries kept
No main merge, no tag, no Release, no production deploy. #637 remains the Product acceptance authority: with these legs (official CLI runtime, guest autonomous heartbeat, in-process runner, cross-worker `--resume`), the previously-missing E3 assertions now have real evidence; a fresh independent Product Exact-SHA review of the full E0–E4 record remains the gate before any #631 Release consideration.

Handoff: writer runx-v063-i847-final-close-r2 ends here; repairer identity = same until explicit handoff.
