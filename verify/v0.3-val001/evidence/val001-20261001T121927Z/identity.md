# VAL001 — exact-SHA release-candidate validation identity (honest disclosure)

Run id: `val001-20261001T121927Z`. Independent real-Aliyun runs: `-r1` (seq 11)
and `-r2` (seq 12, fresh instance, fresh boot). Core-matrix companion
executions: `-r1-core`, `-r2-core` (see DEVIATIONS — disclosed out-of-band
provisioning after defect attribution).

## Exact identities at gate time

- dispatch: VAL001 (#45) under Issue #94/#45 governance, EXPLICIT OPERATOR
  INSTRUCTION (2026-10-01) authorizing subagents for isolated roles. VALIDATOR
  role: NO production source was repaired or modified; the defect found on the
  real host is RECORDED and routed (VALIDATION-REPORT.md), never patched.
- worktree: `C:/Dev/xCode/runx-val001-wt`, detached at
  **794e6e1d5f144d30a2e0a4df1ec4159304015c49**, tree
  **f77493374e62fcabe3be640ebba918bd5a5cbb7d** (= the v0.3 converged candidate).
  `git status` clean at start; the only tracked-tree touch during validation was
  the known Windows vitest EOL-churn artifact on
  `packages/network/test/__snapshots__/gateway-config.test.ts.snap`
  (content-identical, restored immediately; same artifact as disclosed in the
  accepted w-env identity).
- gate-code blobs at HEAD (canonical LF; full list in `gate-code-blobs.tsv`):
  - `packages/network/src/job-gate.ts` 4dcf9f30f15bfe4478162e752a6bfba995683dfc
  - `packages/network/src/gate-runtime.ts` 686930a0d03e26447a5c244d13e9dd7d72c8b7f9
  - `packages/network/src/gate-watchdog.ts` 105e8c8f507ddcb9b0798228e35bd9b2d6daa897
  - `packages/contracts/src/network.ts` 6363c9cf319663c7c5293a53ee5b71801af18e66
  - `packages/node-agent/src/host-provision.ts` c2670fdb1c6e9546fa42b666208df926e5e4f169 (DEFECT CARRIER — see VAL001-1)
  - `packages/node-agent/src/gate.ts` d92f69512f089ad145b9f83e76f4c7b5a1551f38
  - `packages/node-agent/src/main.ts` e4f0637c93923c9a70be1db373dbafece429862f
- delivered bytes: ALL product sources in the on-instance bundle were extracted
  from GIT BLOBS of the candidate (`git cat-file blob HEAD:<path>` — canonical
  LF by construction); the bundle sha256 manifest is recorded
  (`raw/bundle-manifest.sha256`) and was verified ON the instance:
  `sha256sum -c` → **MANIFEST_ALL_OK, 0 non-OK** on BOTH instances
  (raw/13-bundle-setup-r1.log, raw/13-bundle-preflight-r2.log). Bundle tarball
  sha256 `d8211fa0569e5937508826b9a0a3c2076dc8857e4b9d2cfa64435c98a1b663e1`.
  Harness: `val001-smoke.mjs` / `val001-core-smoke.mjs` (core = full harness
  minus Section P, cut AFTER the r1 defect attribution; zod 4.6.5 from the
  candidate's own frozen pnpm store is the only external runtime dependency).

## Environment identity (controller host)

- OS: Windows 11 Pro, Build 10.0.26200, host NILAR; Git Bash
  (MINGW64_NT-10.0-26200, MSYS kernel 3.6.10-710e5275.x86_64)
- node v26.8.1, pnpm 10.15.1, vitest 5.0.1
- validation egress IP: 45.192.138.169 (SSH ingress /32-restricted to this)

## Provenance chain (I001 retention verified live BEFORE provisioning)

- image `m-t4ng42o9z10bduq9pptx` (ap-southeast-1): **Available**,
  CreationTime `2026-09-30T14:14:37Z` — matches the I001 R2 provider record
  exactly (raw/01; re-checked after the runs, raw/47).
- OSS object `spotpick-ecf-img/ecf-i001/055689cd91a9c3fb8c8ace215e70583bf0d9ebab/ecf-alpine-local.qcow2`:
  V1-signed ranged GET `bytes=0-0` → HTTP 206, Content-Range total
  **413611008 bytes = the I001 R2 oss-digest record** (raw/02). Body bytes
  discarded, never recorded.

## Instance lifecycle

| fact | r1 | r2 |
|---|---|---|
| instanceId | `i-t4n8o4didqjoow4mfbtp` | `i-t4n9jssq48gs3w0tv503` |
| security group | `sg-t4n2zb8c25983y79o1pi` | `sg-t4n12y3r4os0vfzh4tf4` |
| CreationTime | `2026-10-01T12:29:27Z` | `2026-10-01T12:36:28Z` |
| zone / type / charge | ap-southeast-1c / ecs.e-c1m2.large / PostPaid | same |
| image | m-t4ng42o9z10bduq9pptx | same |
| vpc / vswitch | vpc-t4nvz420u7y07ydewkw7w / vsw-t4n0wo1z0aak5mn176h5r (I001 retained) | same |
| public / private IP | 43.106.10.219 / 172.30.3.57 | 43.98.80.89 / 172.30.3.58 |
| guest boot | Alpine 3.21.0, kernel 6.12.3-0-virt, node v24.21.0 (image-pinned), user-data pubkey injected, root pubkey-only SSH | same |
| toolchain (apk, in-guest, disclosed) | nftables 1.1.1, iproute2 6.11.0, bind-tools (dig — required by the production readiness probe) | same |
| RELEASED | 2026-10-01T12:39Z (DeleteInstance force → RELEASED) | same |
| SG deleted | DELETED (raw/42) | DELETED (raw/43) |

Security group shape (both runs, provider-verified via DescribeSecurityGroupAttribute,
raw/08-*): ingress tcp/22 from validation egress /32 ONLY; egress tcp/80, tcp/443,
udp/53, tcp/53 to 0.0.0.0/0. Metadata endpoints were NOT probed from the host.

## Guest environment provisioning (disclosed)

The I001 worker image is NOT a gate-runtime image; `apk add --no-cache nftables
iproute2 bind-tools` was installed in-guest from the image's own configured
repositories (same mirror-transport disclosure as E3/I001). Everything else the
gate touches was exercised through PRODUCT CODE (GateRuntime,
HostNetworkProvisioner, ProvisionedGateBoundary) shipped from git blobs.

## FINDINGS

**VAL001-1 (production defect — INT001 host-network provisioning add-step fails on the real worker; RELEASE BLOCKING for the v0.3 candidate).**
`HostNetworkProvisioner.ensureProvisioned()` (packages/node-agent/src/host-provision.ts,
blob c2670fdb1c6e9546fa42b666208df926e5e4f169, step "MASQUERADE") builds the nft
argv with the comment token UNQUOTED:

    nft add rule ip ecf_nat postrouting ip saddr 10.221.0.0/16 oifname != lo masquerade comment ecf:job-nat

nftables **1.1.1** (the exact toolchain of the I001 proven worker image +
disclosed apk install) rejects the colon in the unquoted token:

    Error: syntax error, unexpected colon, expecting end of file or newline or semicolon

Reproduced on BOTH independent instances by the product code path itself
(raw/30-smoke-r1.log, raw/30-smoke-r2.log — P3/P4 FAIL, then Section C aborts
with the fail-closed EcfError) AND by the exact standalone argv
(raw/31-nft-comment-defect-attribution-r1.log, raw/32-r2-attribution-and-provision.log —
RC_UNQUOTED=1 with the caret under the colon). Consequences observed:

- On a fresh real worker the product can NEVER converge the host: ip_forward
  reaches 1 (step 1 succeeds and persists), the `ip ecf_nat` table+chain are
  created, but the MASQUERADE rule add ALWAYS fails → `verify()` stays
  not-provisioned → main.ts startup is FATAL and ProvisionedGateBoundary
  refuses EVERY gate prepare — **no gated job can ever be admitted on a fresh
  real worker** (fail-closed, so no insecure admission was ever observed —
  P1/P2 PASS on both runs; refusal happens BEFORE the inner boundary with zero
  resources created).
- The half-provisioned state after the product attempt is recorded (raw/31:
  ip_forward=1, sysctl persisted, table+chain present, rule missing).
- Attribution: with the rule present in the exact detector-expected stored form
  (`"comment": "ecf:job-nat"` in `nft -j` readback — produced out-of-band with
  an embedded-double-quote token, see DEVIATIONS), the product's OWN
  `verify()` → `{"ok":true,...}` and idempotent `ensureProvisioned()` →
  `already-forwarding`/`already-present` (raw/32-*) — i.e. detection,
  verification and idempotency are CORRECT; the single broken step is the
  add-argv quoting. Suggested repair direction (NOT applied — validator
  mandate): pass the comment token as the nft string literal `"ecf:job-nat"`
  (embedded double quotes in the argv element); nft then stores exactly
  `ecf:job-nat`, which the existing exact-equality detector accepts.
- Unit evidence gap: the INT001 accepted evidence is LOCAL-only
  (verify/v0.3-int001/.../identity.md: "does not run real netns/sysctl/nft");
  the host-provision tests use executor seams, so this was never exercised
  against a real nft until this run. This is precisely the unit-test claim gap
  the AGENTS.md validation discipline exists for.

## Matrix results

- FULL harness (fresh bare host) — r1: 8 PASS / 3 FAIL (P3, P4, + Section C
  abort); r2: IDENTICAL 8 PASS / 3 FAIL. Deterministic defect reproduction.
- CORE harness (provisioning state present, disclosed) — r1: **25 PASS / 0
  FAIL**; r2: **25 PASS / 0 FAIL** (raw/33-smoke-r1-core.log,
  raw/33-smoke-r2-core.log). Details in VALIDATION-REPORT.md.

## Deviations from the dispatch (each disclosed)

1. **Out-of-band provisioning for the core runs** — after attributing VAL001-1,
   the MASQUERADE rule was added on r1/r2 with an embedded-double-quote comment
   token (nft string literal) so the state matches EXACTLY what the product
   detector expects; the product's own verify()/ensureProvisioned() then report
   provisioned. This is environment provisioning in the E3 raw/28 precedent —
   NOT a production repair (no repo file touched) and it is also the evidence
   that isolates the defect to the single add-argv step.
2. **Core harness = full harness minus Section P** — Section P asserts bare-host
   state that no longer exists once provisioning is present; the core run keeps
   Sections C + N unchanged.
3. **Scoped egress proxy stand-in** — same minimal in-process node:http forward
   proxy as E3 (deviation #1 there); status-only logging; refuses
   metadata/private targets at the application layer.
4. **Heartbeat budget 10000ms** — same harness/deployment parameter as E3
   (E3-3); on the provisioned host the synchronous window measured well under
   it (prepare wall time in raw/33 logs).
5. **C7 probe-consumption proof by counterfactual** — an ADMITTED preparation
   carries no checks ledger (only refusals do), so "readiness passed THROUGH
   the truthful probe" is proven by the N1/N2/N3 refusals through the same
   composition (wrong expectA / unresolvable name / no probe →
   REFUSED_VERIFY_FAILED with FAIL ledger, no netns left behind).
6. **max_external_cost refusal** exercised at prepare + evaluateAdmission +
   installPrecondition (superset, as E3).
7. **Throwaway validation pubkey** — the userdata injects the validator host's
   ed25519 PUBLIC key (annotated `val001-throwaway-20261001`); private key
   never committed.

## Sanitization

No credentials, tokens, private keys or response bodies appear in any file.
OSS/image checks are ranged status/size probes (bodies discarded). Hostile
targets (100.100.100.200, 169.254.169.254) probed ONLY from inside the job
netns, status/error-only by construction. Cloud ids, IPs and example.com A
records are validation facts.

## Scope

This packet is VAL001 evidence at the exact candidate 794e6e1/tree f7749337.
Task-level VAL001 decision = FAIL (VAL001-1) — see VALIDATION-REPORT.md.
This is NOT a Release PASS and not a Release FAIL by itself; the defect routes
to the Version Controller. Production code unmodified.
