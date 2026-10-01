# VAL002 — exact-SHA re-validation identity (honest disclosure)

Run id: `val002-20261001T131114Z`. Independent real-Aliyun full-harness runs:
`-r1` (VAL002_SEQ=11) and `-r2` (VAL002_SEQ=12, virgin fresh boot). This is the
NEW VAL001 identity (VAL002 run): exact-SHA re-validation of the REPAIRED
release candidate after the VAL001 FAIL (val001-20261001T121927Z, VAL001-1).

## Exact identities at gate time

- dispatch: VAL001 re-validation (#45) under Issue #94/#45 governance, EXPLICIT
  OPERATOR INSTRUCTION (2026-10-01) authorizing subagents for isolated roles.
  VALIDATOR role: NO production source was repaired or modified in this run;
  the only defect found (a validator-HARNESS modeling defect, see DEVIATIONS 1)
  is RECORDED and was fixed in the validator's own tooling, never in product.
- worktree: `C:/Dev/xCode/runx-val002-wt`, detached at
  **bd4237ffe68d4059b8aed3b0c2bb4a3702e653dc**, tree
  **f0edcdb5e52ec6d764ce88a9d1b20a640e15b9ab** (= the repaired candidate:
  794e6e1 + PR #101 merge). `git status` clean at start; tracked-tree touches
  during validation were ONLY the known Windows vitest EOL-churn artifact on
  `packages/network/test/__snapshots__/gateway-config.test.ts.snap`
  (content-identical, restored immediately; same artifact as disclosed in the
  accepted w-env identity and in the VAL001 packet).
- gate-code blobs at HEAD (canonical LF; full list in `gate-code-blobs.tsv`):
  - `packages/network/src/job-gate.ts` 4dcf9f30f15bfe4478162e752a6bfba995683dfc
  - `packages/network/src/gate-runtime.ts` 686930a0d03e26447a5c244d13e9dd7d72c8b7f9
  - `packages/network/src/gate-watchdog.ts` 105e8c8f507ddcb9b0798228e35bd9b2d6daa897
  - `packages/contracts/src/network.ts` 6363c9cf319663c7c5293a53ee5b71801af18e66
  - `packages/node-agent/src/host-provision.ts` **d3b5a8553a06071d2abbd2c2b3c77ca42ea70dd3**
    (the REPAIRED file; the VAL001-1 defect carrier c2670fdb1c6e9546fa42b666208df926e5e4f169
    at 794e6e1 is superseded by the PR #101 merge)
  - `packages/node-agent/src/gate.ts` d92f69512f089ad145b9f83e76f4c7b5a1551f38
  - `packages/node-agent/src/main.ts` e4f0637c93923c9a70be1db373dbafece429862f
- delivered bytes: ALL product sources in the on-instance bundle were extracted
  from GIT BLOBS of the candidate (`git cat-file blob HEAD:<path>` — canonical
  LF by construction); the bundle sha256 manifest is recorded
  (`raw/bundle-manifest.sha256`, 871 files) and was verified ON both instances
  AFTER delivery: `sha256sum -c` → **ALL_OK=871, NON_OK=0** on BOTH
  (raw/32-bundle-setup-v2-r1.log, raw/32-bundle-setup-v2-r2.log). Bundle
  tarball (harness v2) sha256
  `987095080524febea117d8642b003bd3c7df6f83a214d99bfabe2d70b12d1b9c`
  (raw/00-bundle-tarball-sha256.txt; the tarball itself is not committed, per
  the VAL001 packet precedent — manifest + on-instance verification bind it).
  Harness: `val002-smoke.mjs` (v2; full P+C+N in ONE execution, NO
  out-of-band provisioning at any point) + `val002-preflight.mjs` (pure
  compile). zod 4.6.5 from the candidate's own frozen pnpm store is the only
  external runtime dependency.

## Environment identity (controller host)

- OS: Windows 11 Pro, Build 10.0.26200, host NILAR; Git Bash
  (MINGW64_NT-10.0-26200)
- node v26.8.1, pnpm 10.15.1, vitest 5.0.1 (matches the accepted builder
  toolchain and the repo `packageManager` pin)
- validation egress IP: 45.192.138.169 (SSH ingress /32-restricted to this;
  re-verified live at run start, unchanged from VAL001)

## Provenance chain (I001 retention verified live BEFORE provisioning)

- image `m-t4ng42o9z10bduq9pptx` (ap-southeast-1): **Available**,
  CreationTime `2026-09-30T14:14:37Z` — matches the I001 R2 provider record
  exactly (raw/06; re-checked after the runs, raw/47).
- OSS object `spotpick-ecf-img/ecf-i001/055689cd91a9c3fb8c8ace215e70583bf0d9ebab/ecf-alpine-local.qcow2`:
  V1-signed ranged GET `bytes=0-0` → HTTP 206, Content-Range total
  **413611008 bytes = the I001 R2 oss-digest record** (raw/07). Body bytes
  discarded, never recorded.

## Instance lifecycle

| fact | r1 | r2 |
|---|---|---|
| instanceId | `i-t4nbj267213ijt3myr98` | `i-t4nhnu094hopitwihyfs` |
| security group | `sg-t4n3h509ks43wocibj7p` | `sg-t4ng2rhyfu0qo8cjzxcy` |
| CreationTime | `2026-10-01T13:17:35Z` | `2026-10-01T13:17:20Z` |
| zone / type / charge | ap-southeast-1c / ecs.e-c1m2.large / PostPaid | same |
| image | m-t4ng42o9z10bduq9pptx | same |
| vpc / vswitch | vpc-t4nvz420u7y07ydewkw7w / vsw-t4n0wo1z0aak5mn176h5r (I001 retained) | same |
| public / private IP | 43.106.25.52 / 172.30.3.60 | 43.106.10.219 (recycled EIP from the released VAL001 r1 — disclosed, host-key warning recorded) / 172.30.3.59 |
| guest boot | Alpine 3.21.0, kernel 6.12.3-0-virt, node v24.21.0 (image-pinned), user-data pubkey injected, root pubkey-only SSH, BARE state (ip_forward=0, no ecf_nat table) | same |
| toolchain (apk, in-guest, disclosed) | nftables **1.1.1**, iproute2 6.11.0, DiG 9.18.50 (bind-tools — required by the production readiness probe) | same |
| RELEASED | 2026-10-01T13:29Z (DeleteInstance force → RELEASED, waitedS=1) | same |
| SG deleted | DELETED (raw/42) | DELETED (raw/43) |

Security group shape (both runs, provider-verified via DescribeSecurityGroupAttribute,
raw/12-*): ingress tcp/22 from validation egress /32 ONLY; egress tcp/80, tcp/443,
udp/53, tcp/53 to 0.0.0.0/0. Metadata endpoints were NOT probed from the host
outside the job netns.

## Guest environment provisioning (disclosed)

The I001 worker image is NOT a gate-runtime image; `apk add --no-cache nftables
iproute2 bind-tools` was installed in-guest from the image's own configured
repositories (same mirror-transport disclosure as E3/I001/VAL001). Everything
the gate touches was exercised through PRODUCT CODE (GateRuntime,
HostNetworkProvisioner, ProvisionedGateBoundary, ProductionGateBoundary)
shipped from git blobs. **NO out-of-band provisioning-compatible state was
created at any time on either host** (this is the decisive difference vs the
VAL001 run, which needed a disclosed out-of-band detector-compatible rule for
its core runs after the defect attribution).

## FINDINGS

**No product defect found.** The VAL001-1 repair holds on the real worker
environment: on BOTH fresh bare hosts the PRODUCT
`HostNetworkProvisioner.ensureProvisioned()` (through the PRODUCT
ProvisionedGateBoundary) converged on real nftables **1.1.1** — ip_forward=1
(persisted to /etc/sysctl.d/90-ecf-gate-forward.conf) and EXACTLY ONE
MASQUERADE rule (comment stored as `ecf:job-nat`, prefix 10.221.0.0/16) — and
the previously-fatal path (main.ts composition) admitted gated work end-to-end
(29/29 per instance).

**Validator-harness defect (recorded + routed, tooling only — VAL002-H1).**
The harness v1 Section P mis-modeled the product in two ways, producing 3
spurious FAILs on the FIRST r1 execution (raw/30-smoke-r1-full-harness-v1-3fail-attributed.log,
26 PASS / 3 FAIL):
1. v1 P2 expected ProvisionedGateBoundary.prepare to REFUSE an UNPROVISIONED
   host. The product semantic is CONVERGE-then-admit (host-provision.ts
   ProvisionedGateBoundary docstring: convergence is cheap + idempotent per
   prepare = "the honest detection point for drift"); refusal is ONLY when
   convergence FAILS. v1 P2 had "passed" in VAL001 only because the VAL001-1
   defect made every host UNPROVISIONABLE (refuse path). On the repaired
   candidate the boundary correctly converged the bare host and called the
   inner boundary (sentinel) — v1 counted this as FAIL.
2. v1 P3/P4 readback searched for the nft comment INSIDE `expr`
   (`JSON.stringify(r.expr).includes("ecf:job-nat")`), but nftables 1.1.1 (and
   1.1.6, per the repair's WSL probe) store the comment as a RULE-LEVEL
   attribute in `nft -j` output (`"rule": {..., "comment": "ecf:job-nat",
   "expr": [...]}`). On the CONVERGED r1 host the rule was LIVE in the exact
   product-intended form (raw/31-nft-state-after-v1-p2-r1.log) while v1 counted
   masqRules=0.
Attribution is airtight: the SAME harness sections C+N passed 25/25 in v1, and
the v1 FAILs vanished with harness-only corrections while the product bytes
stayed identical. Harness v2 (validator tooling): P2 exercises the fail-closed
refusal with a validator-side broken-executor seam (inner untouched, no
resources); P3 exercises bare-host convergence THROUGH the product boundary
with a readback that mirrors the product's masqueradeRulePresent semantics
(readback-only); P4 unchanged semantics. Sections C+N are byte-identical.
The v1 log is retained unmodified as evidence.

## Deviations from the dispatch (each disclosed)

1. **Harness v1→v2 mid-run correction (validator tooling)** — as FINDINGS
   above. v1 ran once on r1 (26/3); v1 raw log retained; v2 is the harness of
   record. NOT a production change; product blobs identical across v1 and v2
   executions. The v1 execution itself is additional (accidental) evidence:
   the product boundary converged the bare host mid-v1 — the repair working on
   real nft 1.1.1 was observed BEFORE the harness was corrected.
2. **r1 de-provision reset to bare** — after v1, r1 was reset to the exact
   bare-boot state with disclosed commands (`nft delete table ip ecf_nat`;
   `sysctl -w net.ipv4.ip_forward=0`; `rm /etc/sysctl.d/90-ecf-gate-forward.conf`;
   raw/31-r1-deprovision-to-bare.log) so the corrected FULL harness could run
   end-to-end from bare on BOTH instances. This is state REMOVAL back to the
   image's own boot state (the image is bare by construction — P1 verified the
   identical bare state on the virgin r2) — NOT out-of-band provisioning; no
   detector-compatible state was ever created outside product code.
3. **Bundle rebuilt after the harness correction** — v2 tarball sha
   98709508… supersedes v1 bf557cfd… (raw/00 records the v2 sha; the v1
   tarball sha appears only in the session record). Product source bytes
   identical (same git-blob extraction); manifest re-verified 871/871 ALL OK
   on both instances after the v2 delivery.
4. **Scoped egress proxy stand-in** — same minimal in-process node:http forward
   proxy as E3/VAL001 (status-only logging; refuses metadata/private targets at
   the application layer).
5. **Heartbeat budget 10000ms** — same harness/deployment parameter as E3 and
   VAL001; on the provisioned host the synchronous window measured far under
   it (prepare wall times in raw/33 logs: 29ms–360ms).
6. **C7 probe-consumption proof by counterfactual** — an ADMITTED preparation
   carries no checks ledger (only refusals do), so "readiness passed THROUGH
   the truthful probe" is proven by the N1/N2/N3 refusals through the same
   composition (wrong expectA / unresolvable name / no probe →
   REFUSED_VERIFY_FAILED with FAIL ledger, no netns left behind).
7. **max_external_cost refusal** exercised at prepare + evaluateAdmission +
   installPrecondition (superset, as E3/VAL001).
8. **Throwaway validation pubkey** — userdata injects the validator host's
   ed25519 PUBLIC key (annotated `val002-throwaway-20261001`); private key
   never committed.
9. **Cosmetic driver key names** — the final-state JSON keys still read
   `val001InstancesRemaining`/`val001SecurityGroupsRemaining` (adaptation
   residue in the validator driver's display keys); the FILTERS use the val002
   RUN_PREFIX and the recorded arrays are empty — 0 remaining instances/SGs.
10. **gh available but unused for binding** — as in VAL001, the binding of
    accepted task evidence is by BLOB IDENTITY at this candidate
    (bound-evidence.tsv); issue/comment references are recorded as accepted
    elsewhere and are not re-asserted here.

## Sanitization

No credentials, tokens, private keys or response bodies appear in any file.
OSS/image checks are ranged status/size probes (bodies discarded). Hostile
targets (100.100.100.200, 169.254.169.254) probed ONLY from inside the job
netns, status/error-only by construction. Cloud ids, IPs and example.com A
records are validation facts. The recycled public IP on r2 is a provider fact.

## Scope

This packet is VAL002 evidence at the exact candidate bd4237f/tree f0edcdb5
(= 794e6e1 + PR #101). Task-level VAL001 decision after repair = **PASS**
(see VALIDATION-REPORT.md). This is NOT a version Release PASS and claims
nothing about Woodpecker production or any path not re-exercised here;
bound accepted evidence is carried by blob identity only.
