# evidence/i863-r9-raw-r1 — RUNX_V063_R9_FINAL_WINDOWS_AND_INCREMENTAL_MCP_E3 (raw builder evidence)

Builder lane: single Local Builder+Repairer (zcode-local), per #858 R9 admission spec.
EXACT_VERSION_SHA = `95bf409c39557a2817c78ebad518359c81c55b07` (tree `25ad61afacd2547b8915d7443ebea50536798edc`)
Lineage: bc315d2e (#859 merge, Woodpecker #401 SUCCESS) → c6644555 (#861) → 73cbcdc7 (#862) → a88b989e (#863) → 41e0f030 (#864) → 45f0aba6 (#865) → **95bf409c (#866)**; CI #402/#403/#404/#405 SUCCESS at intermediate SHAs, #406 SUCCESS at 45f0aba6, #409 SUCCESS at 95bf409c (407 = clone network transient exit 128, API-rerun; 408 = wall-clock killed with both steps exit 0, API-rerun). Windows full profile ALL_GREEN at every merged SHA incl. 95bf409c (Node 24.21.0, `pnpm -r typecheck` + `pnpm run test:windows`; one load-sensitive node-agent watchdog flake isolated-rerun green then official full rerun ALL_GREEN).

## Files

| file | provenance |
|---|---|
| `i863-r9-evidence.tar.gz` | raw Cell-side bundle (tar of `/export/cell/i863-r9-evidence`), created AFTER secret shred; sha256 `427971ec594cb741a57671d32ae0811c079c5680409e4bce067290407831ec67` (Cell-reported == local pull) |
| `events-driver.ndjson` | driver-side incremental event journal (append-only, one line per step; tokens/secrets never logged) |
| `r5-receipt.json` | final census + cost + end-state receipt |
| `drivers/*.mjs` | the actual executed driver scripts (credentials ONLY from `ALIBABA_CLOUD_ACCESS_KEY_*` env; `serve2.env` staging embeds env-var references, never values) |

## Cell-side bundle contents (inside the tar)

- `live-poll.log` — NFS live telemetry during builder boots: manifests, lease_state transitions, guest ACKs (public material only)
- `build-status-poll.log`, `image-build-final.json`, `image-build-status-final.mcp.json` — MCP `image_build_status` journal readbacks (PENDING→RUNNING→OUTCOME_UNKNOWN→restart-recovery→SUCCEEDED)
- `worker-ssh-info.json` — AVAILABLE response: CP-trusted host public key + rendered strict client profile (public keys only; `no_private_key_returned` verified)
- `worker-inspect.out` — clean-image inspection ON the new-image worker: secret scan (only the worker's own freshly generated `/etc/ssh/ssh_host_*_key`), persistence (only `ecf-agent-entry.service` + OS defaults), listeners (53/22/111 only), host-key regeneration evidence (ed25519 key born at boot time 07:15:34Z, fingerprint `SHA256:0E/VMQj…`), agent state
- `hk863.out` / `hk863-neg.err` — strict-login positive (`CP_TRUSTED_EQUALS_ACTUAL` equality proof) and tamper negative (`Host key verification failed`)
- `serve-journal-tail.log` — last 100 serve journal lines

## Sanitization

Secret scan over the whole extracted bundle + drivers: CLEAN (the one grep-pattern text hit inside `r4g-oneshot.mjs` is the inspection recipe itself, not a secret). MCP token / CP token / agent secret / cloud AK never entered logs or evidence; one-time request keys are published as identity facts only.

## Physical chain (builder-reported, PENDING INDEPENDENT REVIEW)

1. Real MCP (official SDK `@modelcontextprotocol/sdk` client, `initialize`→`tools/list`→`tools/call`) against the SAME serving CP (`ecf serve --mcp-port 8899` in-process facade, one Store).
2. `image_build_create {build_kind:"qualified_build", request_key:<one-time>, image_name:"runx863-qualified-r1", base_revision_id:null}` — op `rop-36d97d85…` — fixed-recipe builder VM (spot, private, purpose `mcp-image-builder`) passed authenticated agent readiness; `CreateImage` issued AFTER write-ahead journal recording.
3. Builder deletion provider-confirmed BEFORE candidate boot; candidate VM (purpose `mcp-image-qualification`, spot, private) booted FROM the new image `m-t4ndh2y00hy5rmrmp2wr`, authenticated ACK + heartbeat; `SUCCEEDED` + atomic READY publication of revision `mcp-3bc138a860134bc11016b861` (INACTIVE, never promoted).
4. One visibility-window restart-recovery exercised for real (OUTCOME_UNKNOWN → serve restart → runner re-polled the SAME recorded image identity, no second CreateImage).
5. `worker_create` with `image_build_request_key` pinned the NEW revision (NOT the active default); readiness; `worker_ssh_info` AVAILABLE; ONE real strict SSH (`StrictHostKeyChecking=yes`) with `CP_TRUSTED_EQUALS_ACTUAL`; tamper negative `Host key verification failed`; clean-image inspection (above); `worker_release` → provider ABSENT.
6. Final census: zero non-Cell instances, zero EIPs, SG ingress 0 rules, all leases Released, orphan image from a wiped-journal incident deleted with reconciliation record; Cell → Stopped (prior state).
7. Derived incremental cost ≈ **CNY 1.53** of the CNY 20 cap (BSS billing API NotAuthorized; instance-hours × published unit prices). Newly built image retained (~¥0.02/day) pending reviewer adjudication.

## Defects found & repaired during this E3 (all merged version-only, each with CI + Windows gates green at its own merged SHA)

| PR | finding | zero-paid? |
|---|---|---|
| #861 | composed provider classes lacked `imageDetails` delegation → baking probe fail-closed | yes (pre-effect) |
| #862 | real SDK platform field not classified → base-image proof fail-closed | yes (pre-effect) |
| #863 | boot-wait budgets too tight for real spot latency | yes (VM released, no CreateImage) |
| #864 | guest clock skew vs cross-clock freshness checks | yes (VM released, no CreateImage) |
| #865 | observe `public_ip:""` for private instances broke the private guard | yes (VM released, no CreateImage) |
| #866 | worker-ssh identity compared raw env key w/ comment vs bridge canonical form | n/a (post-READY consumer leg) |

Operator-process incidents (no product defect): one full redeploy (`rm -rf`) wiped the journal mid-campaign — orphan provider image deleted WITH reconciliation record, chain rebuilt cleanly; one driver-side stale-closure bug (r2b) reminted key mismatch — caught pre-effect.

**GATE STATUS: BUILDER-EXECUTED, NOT SIGNED.** Independent Source-First Product Review required before any #858 closure / #632 acceptance / #857 release verdict.
