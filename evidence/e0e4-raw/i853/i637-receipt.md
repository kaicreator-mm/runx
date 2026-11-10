<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: E3_INCREMENTAL_RESULT
actor_role: builder
operator_kind: zcode-local
operator_id: zcode-local:runx-v063-i853-tally-e3-r1
repository: kaicreator-mm/runx
task: "#637"
source_task: "#828"
deployed_source: version/v0.6.3@fb3f51c0a816d78d55f8c6b09ba9f642261126a3 (PR #853 merge; serve ran the exact tree via git archive)
cell: "i-t4nd1htrqu17ji83hydq @172.30.0.10 (redeployed fresh at fb3f51c0, restored Stopped)"
image: "m-t4n3oygkkbyrx5603kn3 (unchanged, no re-import)"
scope: ONLY_THE_FOUR_MISSING_LEGS + hostkey subgate probe (reuse-first; nothing else re-run)
tally_input: "kaicreator-mm/tally version/v2 @ 7ebb1cdd0a79fc82cc938e35f852a80dd8e15332 (pinned by the audit vector)"
budget_increment_cny: "≈0.23 derived (Cell 0.65h×¥0.30 + 2 spot workers 0.59h×¥0.035); cumulative ≈¥16.2–20.2 of ≈¥21 (USD 3) cap — inside even at stacked worst case"
e4_residue: ZERO
main_merge: NOT_PERFORMED_FORBIDDEN
release: NONE
```

## The four genuinely-missing #637 legs — executed and evidenced (ap-southeast-1, live workers)

### 1) External private exact-SHA Git clone via the Cell proxy (V01 gap: API-metadata ≠ clone)

Worker A (lease `lease-b58c43b0…`, i-t4nbpjy3l2i6okhwo7su, 172.30.0.195) cloned `https://github.com/kaicreator-mm/tally.git` through the worker's real Cell Squid proxy (`https_proxy=http://172.30.0.10:3128`), checked out the pinned SHA and verified `git rev-parse HEAD == 7ebb1cdd0a79fc82cc938e35f852a80dd8e15332` (`SHA_VERIFIED`; store.go 411 lines / store_test.go 509 lines — matches an independent offline GitHub readback). Squid access log: `TCP_TUNNEL/200 … CONNECT github.com:443` (10.4MB object = the real clone; plus an api.github.com tunnel from git ref negotiation). Token hygiene: GitHub token staged OSS-presigned → SSH-stdin → worker `/root/.ghtoken` 0600 → `GIT_ASKPASS` helper (never in URLs/commands/logs), shredded on the worker right after the clone. Worker B repeated the SAME external clone and SHA verification (`SHA_VERIFIED_B`).

### 2) Real `project_id=tally` domain task A (E1 gap: arithmetic smoke ≠ tally workload)

MCP `agent_task_create` (request_key `i853-tally-taskA`, note carries the tally project identity — the product schema has NO project_id argument; identity is carried by request_key/note, flagged for the reviewer) drove the official ZCode + DeepSeek on worker A to read the pinned `internal/knowledge/store.go`/`store_test.go` and write **`tally-knowledge-store-invariants.md`** — exactly THREE invariants (proof+repro admission gate via gitwriter; LookupExact combo-mismatch/STALE/RETIRED stale downgrade; LookupFuzzy leads-only), each citing the Go functions AND the enforcing tests. Published `agent-task-results/task-bb11e9f888e6d33a4766db9e/result.json` (ok:true, session `sess_21b12e07-b5de-4493-ab63-5ca08d0b2fa1`); the artifact itself read back from the Cell NFS (`/export/cell/i853-evidence/taskA-artifact.md`, sha256 `3ba65352cfef724a4e438e1122527ae7190ae790f55f9e6488fea23416be66c7`). Anchor grep: TestStoreRejectsInvalidProof / TestStoreRequiresRepro / TestLookupExactComboMismatchStale / TestLookupFuzzyLeads / ErrInvalidProof / gitwriter / comboStale all present; secret-scan clean.

### 3) Transaction-consistent snapshot + in-flight official-ZCode crash (E3 gap: normal A→B ≠ crash recovery)

Snapshot S1 taken AFTER task A: every `.zcode` SQLite db copied via **`VACUUM INTO`** (node:sqlite online-backup semantics, never a live WAL copy), `PRAGMA integrity_check = ok`, tar (secrets excluded) staged on the Cell NFS, sha256 `ee093222dc294b4ce5bc5894863705f8d1105b0b56209da2db4b627932bdbd11` (22,481,382 bytes). Then a distinct long catalog task (i853-tally-taskA4, gitwriter+store enumeration) was dispatched and the live official zcode runtime process (`zcode-cli` — note: the DEB wrapper's argv0, `pgrep zcode.cjs` does NOT match it) was **SIGKILLed mid-flight**: ps capture `4640 00:00 zcode-cli`, `kill -9` confirmed `ZCODE_GONE`, `/root/taskA4.raw` left at **7 bytes** (no completed JSON, no model answer, no session advance), published record `ok:true, output:"EXITED_137\n"` (137 = SIGKILL). Honest caveat for the reviewer: the task-level status shows SUCCEEDED because the request wrapper's trailing `echo EXITED_$?` exits 0 — the crash evidence is the SIGKILL + truncated raw + EXITED_137 publication, not the task status field. Attempts A2/A3 (same kill design) completed normally before the process-name was discovered and are NOT claimed as crash legs. Worker A then released; provider census confirmed absence.

### 4) Fresh worker B restores S1 and completes the SAME session with a dependency-on-A artifact (E2 gap)

Worker B (lease `lease-e0bddebd…`, i-t4ne9goajcolg6o8bbmw, 172.30.0.196 — distinct instance, distinct SSH host key, `DISTINCT_HOSTKEYS_AB`) restored S1 (integrity_check ok on the restored db), re-cloned tally via the proxy (SHA verified), and ran the official `zcode --resume sess_21b12e07-b5de-4493-ab63-5ca08d0b2fa1` through the in-process MCP runner. Published `agent-task-results/task-702f3f107deb7793f602fae2` with output session **`sess_21b12e07…` (SAME session id — cross-worker, post-crash continuity)**. The artifact `tally-knowledge-regression-scenarios.md` (NFS readback, sha256 prefix `24cb3a78940aadd2`, 9,711 bytes) opens with **"Building on the invariants from this session (proof gate, stale downgrade, fuzzy leads-only)"** and contains exactly the two required regression scenarios anchored to A's invariants and the real tests (Scenario 1 admission gate → TestStoreRejectsInvalidProof/TestStoreRequiresRepro; Scenario 2 stale downgrade → TestLookupExactComboMismatchStale; comboStale cited 9×). Both artifacts secret-scan clean.

## Host-key sub-gate — run, and it found a REAL product gap (not inferred)

Wire capture on the CP port (tcpdump :18791) shows the authenticated agent channel: `Authorization: Bearer iid-…:lease-…:epoch:hmac` + heartbeats fenced by lease/epoch. **BUT the deployed zcode-llm-agent handler's heartbeat carries NO `worker_ssh_host_key`** (0 occurrences on the wire; 0 references in `/export/cell/agent-boot/handlers/`): the CP-rendered handler template (`packages/control-plane/src/agent-boot.ts`) never composes the M05 host-key reader — that exists only in `packages/node-agent/src/main.ts:978` (a different lane). Consequence: the CP's `WorkerHostKeyRecord` stays empty for this lane, so `worker_ssh_info` would be typed-UNAVAILABLE even with the gateway composed. **The CP-trusted host-key route is NOT wired for the zcode-llm-agent Cell lane at fb3f51c0** — an integration gap between M05 (#805) and the #825/#847 handler lane, to be owned as a separate source task; NOT closed by this E3. Operational SSH in this run used ssh-keyscan over the Cell private network + strict pin + equality against the worker's actual `/etc/ssh/ssh_host_ed25519_key.pub` (`SCAN_KEY_EQ_ACTUAL`, A and B, distinct keys) — explicitly labeled TOFU-scan verification, NOT the CP trust channel.

## Budget (derived; BSS readback still NotAuthorized — no new billing authority)

Cell (ecs.e-c1m2.large PAYG ≈¥0.30/h, #659-measured): 22:17:41Z→22:56:28Z ≈ 0.65h ≈ ¥0.20. Workers (e-c1m2.large spot ≈¥0.028–0.035/h, campaign-measured): A ≈0.46h + B ≈0.13h ≈ ¥0.02. OSS: 6 small objects incl. an 18MB staging tarball, deleted — negligible. **Increment ≈ ¥0.23** (pre-provision worst-case bound was ¥0.65). Campaign cumulative ≈ **¥16.2–20.2 of ≈¥21 (USD 3) — inside the shared cap even at the stacked worst case**; pre-provision census matched the #847 E4 end-state (no new storage; no image re-import).

## E4 teardown

Both workers released; provider census: zero worker residue. Cell-side secrets shredded (`/root/i853-ssh`, `/root/i853.env` incl. provider keys, mcpcall, host-key pins); pcap removed after sanitized extraction; OSS `i853-e3/*` fully deleted INCLUDING all secret objects (6×204). Serve stopped; **Cell restored to Stopped** (final census: only i-t4nd1htrqu17ji83hydq:Stopped). Local shared services (woodpecker-agent-local, verdaccio, seaweedfs, postgres-18) verified healthy after the run. Sanitized evidence bundle (11,869 bytes, sha256 `5b7a9cbeeac06b5b61e4f39ee3fc189412d18c19f8600a8cb1834ba2206acdd5`): readiness logs, sanitized heartbeat channel capture, keyscan pins, both artifacts + published results, snapshot sha, squid github tunnels, serve journal tail.

## What this does NOT claim

- No E0–E4 PASS verdict — that remains the independent Product reviewer's exact-SHA decision over the full record.
- The offline parity checker stays STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED.
- The host-key CP-trust sub-gate remains OPEN-BY-PRODUCT-GAP (M05↔handler-lane integration), documented above with wire proof.
- agent_task_create has no project_id field; tally identity is carried by request_key/note (product-schema observation).
- No main merge, no tag, no release, no production deploy.
