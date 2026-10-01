# N002 E3 — REAL-Aliyun validation identity (run 2 of 2, honest disclosure)

Run id: `e3-20261001T090601Z-r2` (seq 8). Companion independent run:
`../e3-20261001T090601Z-aliyun-r1/` (full findings/findings ledger there; this
file records run-2 specifics and shares the same harness bytes).
Branch: `e3-20261001T090601Z` (evidence-only; nothing else touched, not pushed).

Independence: run 2 executed on a SECOND, freshly-launched instance (fresh
boot from the same retained I001 proven image) after run 1's instance had
been terminated. Different compiled policy_revision (different seq + enforcer
identity inputs → different digests), same gate code.

## Exact identities at gate time

- worktree 1d21cc5fef551b8b08b4211eacef5f5faeea96a2 (detached, clean); gate
  code blob SHAs and the CRLF/EOL-equivalence note: see ../e3-20261001T090601Z-aliyun-r1/identity.md.
- harness `e3-smoke.mjs` sha256
  `de1f06a925777d7b1015f08cde31943220d972923e42fa2c7f2e70fd3b15f2f6` —
  BYTE-IDENTICAL to run 1's final harness (verified equal in both bundles).
  driver + preflight SHA-identical across bundles as well.

## Instance lifecycle (run 2)

| fact | value | primary record |
|---|---|---|
| instanceId | `i-t4n9ju2hnhqv5dse0wwb` | raw/32, raw/34 |
| CreationTime | `2026-10-01T09:35:41Z` | raw/34 (DescribeInstanceAttribute) |
| zone / type / charge | ap-southeast-1c / ecs.e-c1m2.large / PostPaid | raw/34 |
| image | m-t4ng42o9z10bduq9pptx | raw/34 |
| vpc / vswitch | vpc-t4nvz420u7y07ydewkw7w / vsw-t4n0wo1z0aak5mn176h5r | raw/34 |
| public / private IP | 43.98.80.89 / 172.30.3.62 | raw/34 |
| security group | sg-t4n0or231opfr210unrc (same bounded shape as run 1) | raw/31, raw/44 in r1 bundle |
| guest boot | Alpine 3.21.0, kernel 6.12.3-0-virt, node v24.21.0, same resolvers 100.100.2.136/138 | raw/36 |
| RELEASED | 2026-10-01T09:43:xxZ (DeleteInstance force; RELEASED confirmed) | raw/43 |
| SGs deleted | sg-t4n0or231opfr210unrc + sg-t4niylld5mqvn8z6f3sp (run 1's) | raw/44, raw/45 |

## Environment provisioning (same procedure as run 1, disclosed)

- `apk add --no-cache nftables iproute2 bind-tools` from the image's configured
  signature-verified indexes (raw/37); selftests raw/38 (nft -j JSON OK,
  netns OK, host dig OK).
- bundle tarball + @ecf/contracts workspace symlink; on-instance preflight
  PASS (raw/39).
- host network provisioned to production-expected state BEFORE the matrix:
  ip_forward=1 + ecf_nat MASQUERADE 10.221.0.0/16 (raw/40) — FINDING E3-2 in
  the run-1 identity applies verbatim.

## Matrix results — run 2 FINAL (raw/42): 22 PASS / 0 FAIL

`node e3-smoke.mjs`, E3_RUN_ID=e3-20261001T090601Z-r2, E3_SEQ=8,
E3_HB_BUDGET=10000. policy_revision `910d8412af9d4a1c…`
(enforcer enf-e3-20261001T090601Z-r2@e3-1). prepare() 241ms.

| # | check | result | detail |
|---|---|---|---|
| 1 | compile deterministic | PASS | rev 910d8412af9d4a1c… |
| 2 | frozen metadata drops in compiled ruleset | PASS | 100.100.100.200 + 169.254.169.254 |
| 3 | max_external_cost REFUSED before resources | PASS | REFUSED_UNSUPPORTED_HARD_COST; resources before==after==none |
| 4 | evaluateAdmission cost refusal precedes binding | PASS | |
| 5 | installPrecondition cost refusal | PASS | |
| 6 | scoped egress proxy listening | PASS | covers 10.221.8.1:13128 |
| 7 | install+verify+admit (real kernel, exact readback + probes) | PASS | prepare 241ms |
| 8 | confinement: ONLY lo + ecfj8 | PASS | |
| 9 | Aliyun metadata 100.100.100.200 DROPPED + drop counter | PASS | metadataDropPackets=3 |
| 10 | generic metadata 169.254.169.254 DROPPED | PASS | |
| 11 | direct external IP DROPPED | PASS | 93.184.215.14, SG permits 80 |
| 12 | scoped-proxy ALLOWED + byte-metered | PASS | STATUS 200, externalBytes=1948 |
| 13 | metadata VIA proxy REFUSED (403, proxy layer) | PASS | |
| 14 | approved resolver ANSWERS (real answer, 1ms) | PASS | 100.100.2.136 |
| 15 | non-approved resolver DROPPED (1ms, EPERM→ECONNREFUSED) | PASS | 8.8.8.8 |
| 16 | tamper re-hook DETECTED (unmodified F3 verifier) | PASS | |
| 17 | restored ruleset verifies clean | PASS | |
| 18 | watchdog VERIFIED cut (10s budget) | PASS | method=deleted, attempts=1 |
| 19 | veth VERIFIED ABSENT | PASS | |
| 20 | job lost ONLY path after cut | PASS | ENETUNREACH |
| 21 | teardown verified | PASS | |
| 22 | netns absence verified | PASS | |

STATUS-ONLY discipline held (no bodies recorded) — same as run 1.

## Supplementary execution (full disclosure)

raw/41: FIRST execution on this instance used a STALE harness build (the
original bundle tarball bytes: 500ms heartbeat budget, no negative-DNS check,
no prepare timing) — result 21/21 PASS with policy_revision b396f7b7d05459dd…
(the digest differs from raw/42 exactly because the enforcer heartbeat budget
is a revision input: 500 vs 10000 ms — deterministic-compile corroboration).
raw/42 (final harness bytes) supersedes it; raw/41 is RETAINED as evidence
because it additionally demonstrates the F1 500ms budget passing on a
correctly provisioned host (context for FINDING E3-3). One stray wait-ssh
against a wrong IP during provisioning (43.106.25.238) timed out harmlessly
and was superseded by raw/35 against the real IP 43.98.80.89.

## Findings / deviations

The FINDINGS E3-1..E3-4 and all deviations recorded in
`../e3-20261001T090601Z-aliyun-r1/identity.md` apply to this run verbatim
(same gate code, same procedure). Run-2-specific deviations: the stale-harness
supplementary execution (above) and nothing else.

## Sanitization

As run 1: no credentials, private keys, or response bodies; throwaway key
public part only; status-only probe outputs.

## Manifest verification

`SHA256SUMS` covers every artifact in this directory except itself (23
entries, `find . -type f ! -name SHA256SUMS | sort | xargs sha256sum`).
Committed bytes may be LF-normalized by git on commit (core.autocrlf on the
Windows host); verify against blob bytes via `git cat-file blob`. A
CRLF-converted fresh checkout differs in line endings only — a checkout
artifact, not evidence tampering.

## Scope

E3 mechanism evidence at 1d21cc5 on a REAL Aliyun host. No
Release/INT001/VAL001 claims. Task-level PASS ≠ version Release PASS.
