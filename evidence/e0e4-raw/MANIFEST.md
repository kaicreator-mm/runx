# E0–E4 sanitized raw evidence bundle — manifest

- **Branch**: `evidence/i637-e0e4-raw-r2` (r2 adds the i853 real-Tally lane on top of `evidence/i637-e0e4-raw-r1@9672029bdea0f0426d71e427997dfacf9c438b20`, itself a single evidence commit on `version/v0.6.3@dc87813c3576c29f2ecc390da9517d53b91322e9`, the PR #854 merge verified by Woodpecker #395 SUCCESS)
- **Collated**: r1 2026-11-11 (UTC) by `zcode-local:runx-v063-i637-ssh-hostkey-r2` (claim `runx-v063-i637-ssh-hostkey-web-r1` gen 2); r2 2026-11-11 (UTC) by `zcode-local:runx-v063-i853-archive-r1`
- **Scope**: sanitized raw receipts of the E0–E4 campaign legs (V02 / #637 incremental E3 / #847 final close / i853 real-Tally four-legs), collated per #637@6780525893 handoff order 2, reviewer P1-05, and #637@6781798920 handoff order 5 (publish the i853 bundle). No re-run of any leg; every artifact below is an original capture, not a re-derivation.
- **Sanitization**: one secret redacted — DeepSeek API key `sk-bbe3…0099` (matches env `DEEPSEEK_API_KEY`) appeared in a wget command echo in `i637-e3/events.ndjson` (2×, steps `b1_task1_deepseek` @ 2026-11-10T10:23:26Z/10:39:03Z) and in local logs `e3-final7.log`/`e3-final8.log` (1× each). Replaced everywhere by `sk-REDACTED-DEEPSEEK(4047bbe84252)` *(errata 2026-11-11: placeholder suffix corrected from the originally published `2c819e645a9e`; count/placement of redactions unchanged)*. Whole-bundle secret scan (private keys / `LTAI` / bearer tokens / signature material) CLEAN after redaction.
- **Exclusions** (present locally, deliberately not published): live config with tokens (`ecf847.config.json`), SSH private key, presigned-URL JSONs, binaries (ZCode DEB 173MB, node tarball, out.qcow2 989MB, source tarballs), scraped HTML, and ~140 ephemeral single-purpose debug scripts from the i637-e3 working dir (the drivers that produced the evidence are included). Their identity/digests are recorded in the receipts where relevant.

## Lane → artifact map (all SHA256 over the sanitized published bytes)

### V02 lane (#664 — real authenticated standard MCP on the configured private Cell)
| artifact | sha256 | notes |
|---|---|---|
| `v02/v02-transcript.json` | `9e143c673427b60f14efadbc30b392928a031da42d4fc84a095a1b817e7e8414` | full JSON-RPC transcript (initialize → tools/list → calls), 64 207 B; byte-identical to the NFS original at `/export/cell/v02-transcript.json` (digest verified on the Cell before pull) |

### #637 incremental E3 lane (#637@6767983166 — MCP facade, NFS plumbing, DeepSeek, sweeper, census)
| artifact | sha256 | notes |
|---|---|---|
| `i637-e3/events.ndjson` | `7b75f17b5357f0dbad9014dec899381905f3fc883bd8f96cf2f7b4bd1af1e2d3` | 239-step UTC journal 2026-11-10T06:03:19Z→12:35:53Z (first record `mcp_initialize`, last `f1_provider_absence`). SANITIZED (see above). *(errata 2026-11-11, independent-review F-1: the originally published row claimed span 05:49:53Z→12:43:43Z "incl. E4 final census" — the published file contains no census record; the E4 zero-residue substance for this lane is proven by the later bracketing region-wide censuses in the `i853/` lane (`final-census` 22:57Z, only the Cell:Stopped) and `i85x/` lane (`e4-final-census` 00:38Z, residue `[]`))* NFS original digest: `b2bb6713c3a00dd584004879740878cbbf738bdda1cda552f6d8089b6fbda866` (40 974 B) |
| `i637-e3/mcp-transcript.ndjson` | `26f48e3a68e91c550b933a193905bad9c9e776ca35329526db6472aa2786b391` | 316-record JSON-RPC transcript (615 310 B); byte-identical to NFS original at `/export/cell/i637-evidence/mcp-transcript.ndjson` |
| `i637-e3/e4-scan.txt` | in SHA256SUMS | NFS-side secret scan + snapshot inventory (S1-task1/S2-task2) as captured 2026-11-10T12:41Z |
| `i637-e3/github/*.md` | in SHA256SUMS | the four receipts exactly as posted (#637/#823/#828/#830) |
| `i637-e3/drivers/*.mjs` | in SHA256SUMS | `aliyun.mjs` RPC lib + `e3-final.mjs` full driver + census/describe helpers (env-only credentials) |
| `i637-e3/logs/*.log` | in SHA256SUMS | driver logs incl. sanitized `e3-final7/8.log` |

### #847 final-close lane (#847@6779322964 — official DEB runtime, guest heartbeat, in-process runner, A→B resume)
| artifact | sha256 | notes |
|---|---|---|
| `i847/task-results/task-8d9981f1441b632cd17e9741.txt` | `a6a7c260e45389dfa9892bbfb5580043aac6f5208013770271ec47236752148a` | P1-C published result capture: `ok:true {"session":"sess_aa01f6e7-0037-427a-99a4-8712f74b06c2","response":"51"}`; NFS `result.json` digest `280be95dea63f414cc8294727a3cb5a0be4bfb891e470b8ac7ee945c96e2054f` recorded inside |
| `i847/task-results/task-{42c71bbc,ec975eb8,0f994e50,b7708961}*.txt` | in SHA256SUMS | the other four published task results of the same session (A→B legs), each with in-file digests |
| `i847/logs/p1b-*.log`, `cli-*.log`, `p1c-*.log` | in SHA256SUMS | official CLI runs (0.17.0, `--resume`), PKCS#7/heartbeat proofs, in-process runner focus/full suites |
| `i847/attest/*` | in SHA256SUMS | real IMDS capture set: identity document (`real-doc.json`), PKCS#7 DER (`real-pkcs7.der` 859B), folded signature, provider public cert pins (`doc-cert-live.pem` etc. — all PUBLIC material) |
| `i847/build/*` | in SHA256SUMS | frozen image recipe `recipe-a01-ubuntu-deb-r1.json`, build scripts, systemd unit, plan.json, DEB/node SHASUMS, Ubuntu cloud-archive key pins |
| `i847/receipts/*.md` | in SHA256SUMS | local drafts of the posted receipts (e3-receipt, final writeback, claims) |
| `i847/readiness-wA.log` | `db496b7482668b5591350ac72be57b8eb9446aeb6bbec936d852a41d65da8ca3` | worker-A readiness probe from `/export/cell/i847-evidence/` |

### i853 real-Tally four-legs lane (#637@6781635390 — external clone / real tally task A / snapshot+crash / fresh-B same-session resume, at version/v0.6.3@fb3f51c0)
| artifact | sha256 | notes |
|---|---|---|
| `i853/bundle/i853-evidence.tar.gz` | `5b7a9cbeeac06b5b61e4f39ee3fc189412d18c19f8600a8cb1834ba2206acdd5` | the Builder-reported sanitized bundle, 11 869 B, byte-exact as digested in #637@6781635390. ALSO extracted verbatim under `i853/bundle/extracted/` for reviewability |
| `i853/bundle/extracted/taskA-artifact.md` | in SHA256SUMS | `tally-knowledge-store-invariants.md` (10 081 B) — exactly 3 invariants w/ Go functions + enforcing tests; NFS readback `/export/cell/i853-evidence/taskA-artifact.md`, sha256 `3ba65352cfef724a4e438e1122527ae7190ae790f55f9e6488fea23416be66c7` recorded in the receipt |
| `i853/bundle/extracted/taskB-artifact.md` | in SHA256SUMS | `tally-knowledge-regression-scenarios.md` (9 711 B, sha256 prefix `24cb3a78940aadd2`) — opens "Building on the invariants from this session", 2 scenarios anchored to A's invariants; produced by B with `--resume sess_21b12e07…` (SAME session id, cross-worker, post-SIGKILL) |
| `i853/bundle/extracted/task{A,B}-result.json` | in SHA256SUMS | published `agent-task-results/task-bb11e9f888e6d33a4766db9e`/`task-702f3f107deb7793f602fae2` result captures (ok:true; B carries session `sess_21b12e07…`) |
| `i853/bundle/extracted/squid-{github-a,github-b,relevant}.log` | in SHA256SUMS | Cell Squid access log: `TCP_TUNNEL/200 … CONNECT github.com:443` (A: 10.4 MB clone object; B repeat) — external private exact-SHA clone legs (`7ebb1cdd…` verified on both workers) |
| `i853/bundle/extracted/known_hosts-{a,b}.keyscan` | in SHA256SUMS | ssh-keyscan pins (PUBLIC host keys) for 172.30.0.195 / 172.30.0.196 — A and B distinct (`DISTINCT_HOSTKEYS_AB`), each verified equal to the worker's actual `/etc/ssh/ssh_host_ed25519_key.pub`. Labeled TOFU-scan verification, NOT the CP trust channel (that gap is #854 + post-merge subleg) |
| `i853/bundle/extracted/hostkey-channel-a.sanitized.txt` | in SHA256SUMS | sanitized CP-port capture: authenticated agent channel (Bearer iid-…:lease-…:epoch:hmac heartbeats) with ZERO `worker_ssh_host_key` reports — the honest wire proof of the pre-#854 product gap |
| `i853/bundle/extracted/serve-journal-tail{,-sanitized}.log` | in SHA256SUMS | `[agent-task] started/published` journal tail for the 5 MCP task ops; sanitized variant redacts op UUIDs, raw and sanitized differ ONLY in those UUIDs (no secrets in either; diff recorded at collation) |
| `i853/bundle/extracted/{readiness-wA,readiness-wB}.log` | in SHA256SUMS | worker readiness probes (`{"found":true,"state":"Bound","ready":null}`) |
| `i853/bundle/extracted/snapA.sha256` | in SHA256SUMS | snapshot S1 digest record — full sha256 `ee093222dc294b4ce5bc5894863705f8d1105b0b56209da2db4b627932bdbd11` (22 481 382 B, `VACUUM INTO` + integrity_check ok) per the receipt |
| `i853/bundle/extracted/evidence-manifest.txt` | in SHA256SUMS | the bundle's own in-Cell manifest (includes its `ls` errors — captured as-is) |
| `i853/events.ndjson` | in SHA256SUMS | 54/54 parseable JSON records, 2026-11-10T22:17:41Z→22:56:28Z: cell up→deploy fb3f51c0→worker A ready→clone SHA_VERIFIED→task A→snapshot S1→A2/A3 probes→A4 SIGKILL (`ZCODE_GONE`, `EXITED_137`, 7-byte raw)→release A→worker B ready→restore S1→SHA_VERIFIED_B→resume task B→DISTINCT_HOSTKEYS_AB→E4 teardown, Cell Stopped |
| `i853/drivers/*.mjs` (26 files) | in SHA256SUMS | the full i853 driver set (`lib.mjs` + q1…q12b): env-only credentials (`process.env.ALIBABA_CLOUD_*`, `$DEEPSEEK_API_KEY`), incl. `q7e-crash.mjs` (SIGKILL leg) and `q4b-hostkey-honest.mjs` (the honest TOFU hostkey probe). No hardcoded secrets (scanned) |
| `i853/i637-receipt.md` | in SHA256SUMS | local draft of the posted receipt #637@6781635390 (E3_INCREMENTAL_RESULT) |

**i853 lane exclusions** (present locally, deliberately not published): live config with provider keys + MCP token (`ecf853.config.local.json`), worker SSH private key (`i853-ssh`); `i853-ssh.pub` omitted as unnecessary. The GitHub token never touched disk in the driver tree (OSS-presigned → SSH-stdin → 0600 `GIT_ASKPASS` helper → shredded; per receipt leg 1).

### Referenced-but-elsewhere originals (digests for the chain, not re-published here)
- Session snapshot A→B: sha256 `7ea4c1bf949f0c64…` (22.3 MB, secret-free, NFS-staged; recorded in #847@6779322964 and `i847/receipts/e3-receipt.md`)
- Worker image `m-t4n3oygkkbyrx5603kn3`: out.qcow2 sha256 `de6132a3b7711e50cd798cac49e730eaf775049ce65b60c7ad71389361e999db` (942 MiB; recipe + in-image gates in `i847/build/`)
- ZCode official DEB 3.16.3: sha256 `128132b1…ab8b6` (recorded in `i847/build/SHASUMS256.txt` full form)
- V01 (#659) and V03 (#665) raw artifacts: V01's two-cycle private clone ran Cell-local (`git://172.30.0.10:9418/runx.git`) — primary record is the #659 receipt plus `i637-e3/events.ndjson` legs; V03's synthetic hello/world artifacts were OSS-staged and deleted in that leg's cleanup — primary record is the #665 receipt. Neither left a Cell-side original to pull.

## UTC chronology (anchors)
- 2026-11-09T15:29:29Z — V02 transcript first record (`initialize`)
- 2026-11-10T05:49:53Z → 12:43:43Z — #637 incremental E3 journal span (`events.ndjson` first/last)
- 2026-11-10T10:23:26Z/10:39:03Z — DeepSeek legs whose command echo contained the redacted key
- 2026-11-10T12:35–12:39Z — NFS `events.ndjson`/`mcp-transcript.ndjson` finalized (server-local UTC+8 mtimes 20:35/20:39)
- 2026-11-10T22:05:06Z — builder handoff #637@6780525893; 2026-11-11 evidence collation (r1)
- 2026-11-10T22:17:41Z → 22:56:28Z — i853 real-Tally four-legs journal span (`i853/events.ndjson` first/last), executed at `version/v0.6.3@fb3f51c0` (PRE-#854)
- 2026-11-10T22:59:21Z — i853 E3_INCREMENTAL_RESULT posted (#637@6781635390), bundle digest recorded
- 2026-11-10T23:21:04Z — builder handoff #637@6781798920 (order 5: publish i853 bundle); 2026-11-11 r2 collation (this branch)

### i85x host-key subleg lane (#637@6781798920 order 4 — post-#854 CP-trusted worker_ssh_info → known_hosts → StrictHostKeyChecking login, at version/v0.6.3@4b157164)
| artifact | sha256 | notes |
|---|---|---|
| `i85x/events.ndjson` | in SHA256SUMS | 70-record UTC journal: budget gate (worst-case ¥0.35 pre-run bound) → Cell up → gateway host prep → deploy 4b157164 → trusted serve composition → worker (spot, i-t4n5wx5i92lpz3vagosjZ, 172.30.0.198, no public IP) → ready (gateway_heartbeat yes) → worker_ssh_info AVAILABLE → strict login + negatives → E4 teardown, Cell Stopped, budget final ¥0.18 increment |
| `i85x/bundle/extracted/strict-ssh-gate.json` | in SHA256SUMS | THE gate record: `pin_key_sha256 == actual_key_sha256` = `08048b1f41fc94a089870f21a47d32263201b40bd3a78252f1ede46743aadde7`, `strict_login_ok: true`, worker hostname `iZt4n5wx5i…`. The CP-trusted host key (from the #854 heartbeat → WorkerHostKeyRecord → worker_ssh_info render) proven byte-equal to the worker's ACTUAL host key, read over the strict channel itself |
| `i85x/bundle/extracted/worker-ssh-info-reissue-conflict.json` + `README.txt` | in SHA256SUMS | honest record: the final re-issue was DENIED by the frozen one-key→one-target grant slot while the first grant was live; the AVAILABLE receipt lives in events.ndjson (`worker-ssh-info-available`, fp `SHA256:tcPYN9…`), the serve journal and the equality proof above |
| `i85x/bundle/extracted/serve-journal-tail.log`, `readiness-w1.log` | in SHA256SUMS | trusted-serve startup (worker_ssh_info enabled / heartbeat CP bridge / session admission open + watchdog armed) and worker readiness incl. `gateway_heartbeat:yes` |
| `i85x/bundle/i85x-hk-evidence.tar.gz` | `d12a9e3b023dde711e3caec019e7ecb458219821da08934bd54d2ce00f878249` | the Cell-pulled sanitized bundle, byte-exact |
| `i85x/drivers/*.mjs`, `i85x/drivers/gw-dispatch.py` | in SHA256SUMS | full subleg driver set (h1–h5, lib, oss, probes) + the serve trusted-composition wrapper's dispatcher companion; env-only credentials, no secrets |

**Subleg composition notes (product-relevant findings, honestly recorded):**
1. `worker_ssh_info` reached AVAILABLE only through the product's intended operator DI wrapper (ordinary `ecf serve` stays SSH-disabled by design); the wrapper binds the REAL Linux systemd operator + REAL UNIX-peer verifier + REAL watchdog driver. The Worker SSH bridge composed its own currentness/grant authority inside the CP — no substitute authority was used.
2. **systemd 255 gap**: the product-rendered socket artifact (`renderV06SshGatewaySystemd`, `Service=runx-ssh@.service` in an Accept=yes socket) does NOT work on systemd 255 (Ubuntu 24.04, the qualified Cell host): `Failed to set socket on service: Invalid argument` (template Service= support landed in systemd ≥256). The subleg used an equivalent operator dispatcher (`gw-dispatch.py`, archived) that spawns every connection's `sshd -i` inside a transient `runx-ssh@<n>-<local>-<peer>.service` unit — preserving the exact unit shape peer-verification, admission binding and watchdog fencing verify (journal shows per-connection units + `Accepted publickey for runxop … found at /usr/local/bin/runx-gw-akc`).
3. **Env key normalization**: `ECF_SSH_GATEWAY_HOST_PUBLIC_KEY` with a trailing comment (e.g. `root@cellcp`) fails the facade-side identity equality (`gateway_host_public_key` compares the RAW env string while the bridge normalizes to `type base64`) → typed UNAVAILABLE. Canonical (comment-less) value required.
4. **Tenant consistency**: config `tenant` and `effectiveTenant` must agree, else the same identity check mismatches (frozen 847 config carried `tenant: i847-e3-tenant` while `effectiveTenant` was overridden).
5. Tamper negative: flipped char in the instance pin → `Host key verification failed` (exit 255). Bogus lease → typed `DENIED`. No public IP on the worker; grant admission via AKC→UDS→CP only.

## Verification of this bundle
`SHA256SUMS` covers all published files (`sha256sum -c SHA256SUMS` from this directory). r1 covered 111 files; r2 adds the `i853/` tree (44 files) and then the `i85x/` host-key subleg tree (2026-11-11 second commit on r2). The r1 evidence commit's parent is the exact reviewed-and-CI-verified source head; the r2 commits add ONLY evidence trees plus this manifest/sums update.
