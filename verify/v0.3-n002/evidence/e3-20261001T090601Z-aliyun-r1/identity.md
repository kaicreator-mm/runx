# N002 E3 — REAL-Aliyun validation identity (run 1 of 2, honest disclosure)

Run id: `e3-20261001T090601Z-r1` (seq 7). Companion independent run:
`../e3-20261001T090601Z-aliyun-r2/` (fresh instance, fresh boot, seq 8).
Branch: `e3-20261001T090601Z` (evidence-only; nothing else touched, not pushed).

## Exact identities at gate time

- dispatch: N002 E3 per #43 comment 5928051533 / #94 item 7; validator subagent
  under EXPLICIT OPERATOR INSTRUCTION (2026-10-01). VALIDATOR role: no
  production source was repaired or modified; findings recorded below.
- worktree: `C:/Dev/xCode/runx-n002e3-wt`, detached at
  **1d21cc5fef551b8b08b4211eacef5f5faeea96a2** (= product checkpoint 4920521 +
  registry docs). `git status` clean throughout (only evidence files added).
- gate code blobs at HEAD (canonical LF):
  - `packages/network/src/job-gate.ts` 2777da3312daed8562c8dce7764478caa7096a0ecff7feb6f090a06eb33f32f0
  - `packages/network/src/gate-runtime.ts` 18c7c6d7741cdad6e91af07470a75f408ca3f8ac3d93b60ebbbc6800fc9847e1
  - `packages/network/src/gate-watchdog.ts` 5bb1138d26d53a2c64963365c6715f9ca8454e3493ec0ecb0eaa1343b6131a89
  - `packages/network/src/policy.ts` 0a7d8306d1635cfb77d88bf498280e3d0f450cedff15f107baa87f510cbb4f79
  - `packages/contracts/src/network.ts` c267f83c883b2a3c5f97b3ad8ba60c603d09f796d3bcb6c673dc7af6a4bb0706
- delivered bytes: the sources were shipped to the instance from the git-clean
  working tree (Windows CRLF checkout — checkout artifact, see F1 evidence
  precedent); EOL-stripped bytes verified IDENTICAL to the HEAD blobs
  (job-gate.ts, gate-runtime.ts re-verified). Bundle tarball (harness +
  sources + zod) sha256
  `9870f4017369b51ce411bb4ac1fc0e5d7494a69ba17778927e33380d31a12cb6`;
  harness `e3-smoke.mjs` sha256
  `de1f06a925777d7b1015f08cde31943220d972923e42fa2c7f2e70fd3b15f2f6`
  (identical bytes used by run 2 final execution — SHA-equal in both bundles).

## Provenance chain used (I001 retention verified live before provisioning)

- image `m-t4ng42o9z10bduq9pptx` (ap-southeast-1): **Available**,
  CreationTime `2026-09-30T14:14:37Z` — matches the I001 R2 provider record
  exactly (raw/01; re-checked after the runs, raw/47).
- OSS object `spotpick-ecf-img/ecf-i001/055689cd91a9c3fb8c8ace215e70583bf0d9ebab/ecf-alpine-local.qcow2`:
  V1-signed ranged GET `bytes=0-0` → HTTP 206, Content-Range total
  **413611008 bytes = the I001 R2 oss-digest record** (raw/02). Body bytes
  discarded, never recorded; full re-hash NOT re-performed (the I001 R2
  GET-verified digest ff01f2a1… stands; liveness + size verified here).

## Instance lifecycle (run 1)

| fact | value | primary record |
|---|---|---|
| instanceId | `i-t4n1t8qmkvgc6ip8joad` | raw/05, raw/07 |
| CreationTime | `2026-10-01T09:15:51Z` | raw/07 (DescribeInstanceAttribute) |
| zone / type / charge | ap-southeast-1c / ecs.e-c1m2.large / PostPaid | raw/07 |
| image | m-t4ng42o9z10bduq9pptx | raw/07 |
| vpc / vswitch | vpc-t4nvz420u7y07ydewkw7w / vsw-t4n0wo1z0aak5mn176h5r (I001 retained) | raw/07 |
| public / private IP | 43.106.25.52 / 172.30.3.61 | raw/07 |
| security group | sg-t4niylld5mqvn8z6f3sp (created 2026-10-01T09:15:42Z) | raw/04, raw/08 |
| guest boot | Alpine 3.21.0, kernel 6.12.3-0-virt, node v24.21.0 (image-pinned), user-data executed (pubkey injected, root pubkey-only SSH OK) | raw/10 |
| RELEASED | 2026-10-01T09:26:xxZ (DeleteInstance force; RELEASED confirmed) | raw/31 |
| SG deleted | after instance release | raw/44 (in r2 bundle) |

Security group (both runs, identical shape): ingress tcp/22 from validation
egress /32 ONLY; egress tcp/80, tcp/443, udp/53, tcp/53 to 0.0.0.0/0. No other
rules. Metadata endpoints were NOT needed host-side and were NOT probed from
the host (raw/10–12, raw/08).

## Environment provisioning on the instance (disclosed)

The I001 worker image is NOT a gate-runtime image; the F1 harness dependencies
were installed at validation time, in-guest, by apk from the image's own
configured repositories (mirrors.tuna.tsinghua.edu.cn v3.21 main/community;
index signatures verified in-guest by apk — same mirror-transport disclosure
as the I001 build):

- `apk add --no-cache nftables iproute2 bind-tools` (raw/11): nftables 1.1.1
  (`nft -j` JSON), iproute2 6.11.0 (`ip netns`), bind-tools (dig — REQUIRED by
  the production readiness probe, gate-runtime.ts). Kernel nf_tables modules
  load; `nft -j list ruleset` OK; `ip netns add` OK (raw/12).
- throwaway ed25519 validation pubkey injected via RunInstances user-data
  (ecf-userdata OpenRC service; pubkey is a validation fact; private key kept
  off-repo, never committed) (e3-userdata.sh).
- zod 4.6.5 shipped with the bundle (the only external dependency of
  @ecf/contracts + @ecf/network); `@ecf/contracts` resolved via a workspace
  symlink mirroring the pnpm layout.
- host network state: see FINDING E3-2 — final matrix run with
  `net.ipv4.ip_forward=1` + nft MASQUERADE for 10.221.0.0/16 (raw/28),
  provisioned manually as the production-expected host state.

## Matrix results — run 1 FINAL (raw/29): 22 PASS / 0 FAIL

`node e3-smoke.mjs` as root, E3_RUN_ID=e3-20261001T090601Z-r1, E3_SEQ=7,
E3_HB_BUDGET=10000 (default). policy_revision `ad71de93678e1713…`
(enforcer enf-e3-20261001T090601Z-r1@e3-1, heartbeatTimeoutMs 10000).

| # | check (E3 dispatch item) | result | evidence |
|---|---|---|---|
| 1 | compile deterministic | PASS (rev ad71de93678e1713…) | raw/29 |
| 2 | compiled ruleset carries frozen metadata drops 100.100.100.200 + 169.254.169.254 | PASS | raw/29 |
| 3 | unsupported max_external_cost REFUSED before resources (prepare; netns/link snapshot before==after==none) | PASS (REFUSED_UNSUPPORTED_HARD_COST) | raw/29 |
| 4 | evaluateAdmission: cost refusal precedes binding consultation | PASS | raw/29 |
| 5 | installPrecondition refuses max_external_cost without capability | PASS | raw/29 |
| 6 | host-side scoped egress proxy listening (0.0.0.0:13128 covers 10.221.7.1:13128) | PASS | raw/29 |
| 7 | install+verify+admit (REAL kernel, exact ordered readback + readiness probes); prepare() 221ms | PASS | raw/29 |
| 8 | job confined: netns has ONLY lo + ecfj7 | PASS | raw/29 |
| 9 | **Aliyun metadata 100.100.100.200 DROPPED** from job netns (fetch TimeoutError + metadataDropPackets=3) | PASS | raw/29 |
| 10 | generic metadata 169.254.169.254 DROPPED | PASS | raw/29 |
| 11 | direct external IP 93.184.215.14 DROPPED (default-deny; SG egress permits 80 — gate is the only blocker) | PASS | raw/29 |
| 12 | scoped-proxy external path ALLOWED + byte-metered (STATUS 200, externalBytes=1948) | PASS | raw/29 |
| 13 | metadata VIA scoped proxy REFUSED at proxy layer (403) — proxy-layer discipline, not packet gate | PASS | raw/29 |
| 14 | approved resolver 100.100.2.136 ANSWERS from inside netns (real A-record answer, ~2ms with host NAT) | PASS | raw/29 |
| 15 | non-approved resolver 8.8.8.8 DROPPED (ECONNREFUSED 1ms = nft output-hook drop → sendto EPERM → c-ares; see raw/30) | PASS | raw/29, raw/30 |
| 16 | tamper re-hook (hook output→forward) DETECTED by unmodified F3 verifier | PASS | raw/29 |
| 17 | restored ruleset verifies clean | PASS | raw/29 |
| 18 | stale heartbeat → watchdog VERIFIED cut (10s budget; triggered, method=deleted) | PASS | raw/29 |
| 19 | veth VERIFIED ABSENT after cut | PASS | raw/29 |
| 20 | confined job lost ONLY path after cut (ENETUNREACH) | PASS | raw/29 |
| 21 | teardown verified (netns destroyed) | PASS | raw/29 |
| 22 | netns absence verified | PASS | raw/29 |

STATUS-ONLY discipline held: no metadata response body, no DNS answer bytes,
no page bodies were ever printed or stored; probe outputs are status/error
names and byte counts only.

## Execution history for this run id (full disclosure, oldest first)

- raw/20: first harness attempt, F1 500ms heartbeat budget → admission FAILED
  CLOSED (`REFUSED_ENFORCER_NOT_CURRENT`, age 4110ms > 500ms) — honest
  fail-closed behavior; became FINDING E3-3. raw/22: diagnostic re-run with
  readiness ledger (all checks PASS incl. enforcer-current at 20ms; window
  spent in the two DNS readiness probes). raw/21+23: latency attribution —
  dig inside ANY netns on the then-unprovisioned host: 2.02s per query;
  dig on host: 0.02s. raw/24: 20/21 (DNS real-answer check FAIL) with the
  improved DNS probe. raw/25–27: DNS path attribution + false-pass proof +
  NAT diagnostic. raw/28: host provisioning. raw/29: FINAL 22/22.

## FINDINGS (recorded, NOT repaired — validator mandate)

**E3-1 (production defect — readiness DNS probe false-pass).**
`GateRuntime.verifyReadiness` proves the approved resolver via
`sh -c "dig +short +time=2 +tries=1 @RES name | grep -q ."` (gate-runtime.ts
~line 638). dig prints `;; communications error to …#53: timed out` and
`;; no servers could be reached` **to STDOUT**; `grep -q .` matches that
chatter, so the readiness check PASSES while the resolver is in fact
unreachable from the job netns. Evidence: raw/26 (dig stdout carries 86 bytes
of error text, rc=9 standalone, pipeline rc=0), raw/22+24 ledger
(resolver-reachable=PASS ×2 while the real-answer probe FAILed). Impact: the
DNS sub-check of the readiness gate carries no signal on a misconfigured
host; admission was still correctly refused on other grounds (E3-3) and no
false ADMIT was observed. Suggested repair direction (NOT applied): require
an answer-shaped token (e.g. `grep -qE '^[0-9a-fA-F.:]+$'`) or node-Resolver
probe. Production code unmodified.

**E3-2 (deployment precondition owned by no pack).** The job prefix
10.221.0.0/16 reaches anything beyond LOCAL host delivery only with host
`ip_forward=1` + MASQUERADE; the bare I001 image has ip_forward=0 and no NAT
table (raw/27 pre-state), and no pack/code in the repo provisions it (grep
over packages/network + node-agent + L2 doc: nothing). Consequences observed:
approved-resolver DNS from the job netns times out (raw/24/25/27) while the
scoped-proxy external path still works (local delivery to the host-side
proxy; raw/24 check 12) — consistent with N001's "the proxy is the ONLY
external path". The final matrices ran with ip_forward=1 + MASQUERADE
provisioned manually as the production-expected host state (raw/28, r2
raw/40) — environment provisioning, NOT product behavior; both provisioned
and unprovisioned results are retained.

**E3-3 (heartbeat budget vs synchronous readiness window).** prepare() writes
the heartbeat once before verify and does not refresh it across the readiness
probes; the admission boundary then demands a fresh heartbeat. On the
unprovisioned host the window measured ~4.2–4.3s (two DNS probes timing out
at 2s each; raw/22) so admission failed closed even at the schema-default
3000ms budget (observed at 500ms: raw/20). With the host correctly
provisioned the window is ~220–240ms (raw/29, r2 raw/42) and even the F1
smoke's 500ms budget passes (r2 raw/41). Deployment guidance: the enforcer
heartbeatTimeoutMs must exceed the worst-case readiness-probe window of the
host; alternatively the runtime could refresh the heartbeat across the
verify window. Recorded only; gate code unmodified.

**E3-4 (informational attribution).** Under the compiled gate's silent
`policy drop`, an in-netns UDP send to a non-allowed resolver fails sendto
with EPERM (netfilter output hook), which c-ares surfaces as ECONNREFUSED in
~1ms (raw/30). Deterministic local-block evidence — distinct from a network
timeout and NOT a routing artifact.

## Deviations from the dispatch (each disclosed)

1. **Scoped egress proxy**: no scoped proxy exists on a bare single host; the
   dispatch allows deploying a local proxy. Deployed a ~40-line in-process
   node:http FORWARD PROXY (not squid) listening on 0.0.0.0:13128 on the
   instance host; it performs REAL external fetches (example.com over HTTP,
   status-only logging) and refuses metadata/private targets at the
   application layer (403; check 13). No package installation needed.
2. **Heartbeat budget 10000ms** (enforcer identity input, schema allows it)
   instead of the F1 smoke's 500ms — required by FINDING E3-3 history; run 2
   supplementary execution (r2 raw/41) demonstrates 500ms passes on a
   correctly provisioned host. Gate code unmodified.
3. **DNS probes via node dns.Resolver** (real-answer validation) instead of
   dig in the HARNESS: the production dig-based readiness probe was left
   unmodified and its false-pass defect recorded (E3-1). bind-tools was still
   installed because the production readiness path requires dig.
4. **Host ip_forward + MASQUERADE provisioned manually** (E3-2) — disclosed
   environment provisioning; both provisioned and unprovisioned runs retained.
5. **max_external_cost refusal** exercised at BOTH the installer
   precondition and admission boundary plus through the real
   `GateRuntime.prepare` path (checks 3–5) — superset of the dispatch's
   "pure admission check".
6. **Supplementary executions retained**: r1 raw/20–28 (fail-closed history +
   attribution) and r2 raw/41 (stale harness build, 500ms budget, 21/21 PASS)
   are part of the honest record.

## Sanitization

No credentials, tokens, private keys or response bodies appear in any file.
The throwaway private key lived only in the local driver environment
(/tmp, never committed); its PUBLIC key is committed inside
`e3-userdata.sh` (validation fact, I001 precedent). Cloud resource ids, IPs
and the dig answers for example.com (public A records, host-netns tooling
selftest raw/12/38) are validation facts. All hostile-target probes
(100.100.100.200, 169.254.169.254) are status/error-only by construction.

## Manifest verification

`SHA256SUMS` covers every artifact in this directory except itself (33
entries, `find . -type f ! -name SHA256SUMS | sort | xargs sha256sum`).
Committed bytes may be LF-normalized by git on commit (core.autocrlf on the
Windows host; no `-text` attribute covers this dir — F1 precedent kept the
root `.gitattributes` untouched); to verify against blob bytes:
`git config core.autocrlf false` or
`git cat-file blob HEAD:<path> | sha256sum`. A CRLF-converted fresh checkout
differs in line endings only — a checkout artifact, not evidence tampering.

## Scope

This packet is E3 mechanism evidence for the N002 network hard gate on a REAL
Aliyun host at 1d21cc5. It does NOT qualify Release/INT001/VAL001, does not
claim the proxy is the production gateway, and does not repair any finding.
Task-level PASS ≠ version Release PASS.
