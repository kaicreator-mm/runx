# E0–E4 sanitized raw evidence bundle — manifest

- **Branch**: `evidence/i637-e0e4-raw-r1` (single evidence commit on top of `version/v0.6.3@dc87813c3576c29f2ecc390da9517d53b91322e9`, the PR #854 merge verified by Woodpecker #395 SUCCESS)
- **Collated**: 2026-11-11 (UTC) by `zcode-local:runx-v063-i637-ssh-hostkey-r2` (claim `runx-v063-i637-ssh-hostkey-web-r1` gen 2)
- **Scope**: sanitized raw receipts of the previous E0–E4 campaign legs (V02 / #637 incremental E3 / #847 final close), collated per #637@6780525893 handoff order 2 and reviewer P1-05. No re-run of any leg; every artifact below is an original capture, not a re-derivation.
- **Sanitization**: one secret redacted — DeepSeek API key `sk-bbe3…0099` (matches env `DEEPSEEK_API_KEY`) appeared in a wget command echo in `i637-e3/events.ndjson` (2×, steps `b1_task1_deepseek` @ 2026-11-10T10:23:26Z/10:39:03Z) and in local logs `e3-final7.log`/`e3-final8.log` (1× each). Replaced everywhere by `sk-REDACTED-DEEPSEEK(2c819e645a9e)`. Whole-bundle secret scan (private keys / `LTAI` / bearer tokens / signature material) CLEAN after redaction.
- **Exclusions** (present locally, deliberately not published): live config with tokens (`ecf847.config.json`), SSH private key, presigned-URL JSONs, binaries (ZCode DEB 173MB, node tarball, out.qcow2 989MB, source tarballs), scraped HTML, and ~140 ephemeral single-purpose debug scripts from the i637-e3 working dir (the drivers that produced the evidence are included). Their identity/digests are recorded in the receipts where relevant.

## Lane → artifact map (all SHA256 over the sanitized published bytes)

### V02 lane (#664 — real authenticated standard MCP on the configured private Cell)
| artifact | sha256 | notes |
|---|---|---|
| `v02/v02-transcript.json` | `9e143c673427b60f14efadbc30b392928a031da42d4fc84a095a1b817e7e8414` | full JSON-RPC transcript (initialize → tools/list → calls), 64 207 B; byte-identical to the NFS original at `/export/cell/v02-transcript.json` (digest verified on the Cell before pull) |

### #637 incremental E3 lane (#637@6767983166 — MCP facade, NFS plumbing, DeepSeek, sweeper, census)
| artifact | sha256 | notes |
|---|---|---|
| `i637-e3/events.ndjson` | `7b75f17b5357f0dbad9014dec899381905f3fc883bd8f96cf2f7b4bd1af1e2d3` | 239-step UTC journal 2026-11-10T05:49:53Z→12:43:43Z incl. E4 final census (Cell Stopped, zero residue). SANITIZED (see above). NFS original digest: `b2bb6713c3a00dd584004879740878cbbf738bdda1cda552f6d8089b6fbda866` (40 974 B) |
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
- 2026-11-10T22:05:06Z — builder handoff #637@6780525893; 2026-11-11 evidence collation (this branch)

## Verification of this bundle
`SHA256SUMS` covers all 111 files (`sha256sum -c SHA256SUMS` from this directory). The evidence commit's parent is the exact reviewed-and-CI-verified source head; the branch adds ONLY this `evidence/e0e4-raw/` tree.
