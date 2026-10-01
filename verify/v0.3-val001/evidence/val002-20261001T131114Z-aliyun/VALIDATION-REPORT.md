# VAL001 VALIDATION REPORT — v0.3 REPAIRED release candidate (exact SHA) — VAL002 run

- Candidate: commit `bd4237ffe68d4059b8aed3b0c2bb4a3702e653dc`, tree
  `f0edcdb5e52ec6d764ce88a9d1b20a640e15b9ab`
  ("Merge pull request #101 from kaicreator-mm/task/v0.3-VAL001-1-repair" =
  794e6e1 + the VAL001-1 repair + its evidence bundle)
- Validator run: `val002-20261001T131114Z` (identity + environment:
  `identity.md`). Supersedes the FAILED `val001-20261001T121927Z` decision for
  the same Task (VAL001) at the repaired exact SHA.
- Classes: [LOCAL] deterministic at the candidate; [REAL] provider/cloud
  side-effect evidence (FULL harness P+C+N with the PRODUCT provisioner — NO
  out-of-band provisioning anywhere, unlike VAL001); [BOUND-ACCEPTED] accepted
  task-level evidence bound to the candidate by blob identity
  (`bound-evidence.tsv`) — NOT re-run here.

## DECISION: **PASS** (Task-level VAL001 PASS at the repaired candidate; NOT a version Release PASS)

The deterministic [LOCAL] layer is fully green (81 files / 1018 tests — the
exact counts the dispatch expected, +3 vs the pre-repair 1015 = the hardened
VAL001-1 regression guards), and the decisive [REAL] layer — the FULL P+C+N
harness executed with the PRODUCT `HostNetworkProvisioner` /
`ProvisionedGateBoundary` on TWO independent FRESH bare Aliyun instances built
from the proven I001 image, with the EXACT defect toolchain (nftables 1.1.1) —
passes **29/29 on BOTH instances** (raw/33-smoke-r1-full-v2.log,
raw/33-smoke-r2-full-v2.log). The single intermediate anomaly (harness v1,
26/3 on the first r1 execution) is fully attributed to validator-HARNESS
modeling defects (identity.md FINDINGS/DEVIATIONS 1), not to the product; the
v1 log is retained and the corrected harness v2 is the harness of record.
No production source was modified by the validator.

---

## Validation matrix

| # | item | class | result | binding | evidence |
|---|---|---|---|---|---|
| 1 | `pnpm install --frozen-lockfile` | LOCAL | **PASS** (exit 0) | candidate SHA/tree; NILAR win32 26200; node 26.8.1; pnpm 10.15.1 | raw/01-pnpm-install-frozen.log |
| 2 | `pnpm typecheck` (all workspace projects) | LOCAL | **PASS** (exit 0) | as above | raw/02-pnpm-typecheck.log |
| 3 | full `pnpm test` | LOCAL | **PASS** — 81 files, **1018/1018 tests** (exactly the dispatch expectation; +3 = VAL001-1 hardened guards) | as above | raw/03-pnpm-test-full.log |
| 4 | focused node-agent suite | LOCAL | **PASS** — 12 files, 127/127 | as above | raw/04-vitest-node-agent-focused.log |
| 5 | hardened host-provision tests (VAL001-1 regression guard) | LOCAL | **PASS** — 19/19, incl. byte-exact quoted add-argv, old-shape-rejected-like-real-nft, nftQuoted unit | as above | raw/04b-host-provision-verbose.log |
| 6 | Harness preflight (pure compile, exact bundle layout) | LOCAL | **PASS** — 16/16 (controller + re-run on BOTH instances) | as above | raw/05-preflight-local.log, raw/17-preflight-instance-r1.log, raw/32-bundle-setup-v2-r2.log |
| 7 | Bundle identity: delivered bytes == candidate blobs | REAL | **PASS** — sources from `git cat-file blob` (canonical LF); on-instance `sha256sum -c` → 871 ALL OK / 0 non-OK on BOTH instances | bundle sha256 98709508…; manifest raw/bundle-manifest.sha256 | raw/32-bundle-setup-v2-r1.log, raw/32-bundle-setup-v2-r2.log |
| 8 | I001 image liveness + provenance | REAL | **PASS** — Available, CreationTime 2026-09-30T14:14:37Z == I001 record (before AND after runs) | image m-t4ng42o9z10bduq9pptx; ap-southeast-1 | raw/06-image-info.json, raw/47-retained-image-after.json |
| 9 | I001 OSS object liveness + size | REAL | **PASS** — signed ranged GET bytes=0-0 → 206, total 413611008 B == I001 oss-digest record | bucket spotpick-ecf-img | raw/07-oss-check.json |
| 10 | Bare-host detection (verify(): NOT provisioned on fresh boot) | REAL | **PASS** x2 (ip_forward=0, ecf_nat absent; r2 virgin boot, r1 after disclosed de-provision reset — see identity.md DEV 2) | r1/r2 instances | raw/33-smoke-*-full-v2.log (P1) |
| 11 | UNPROVISIONABLE host → gate boundary refuses FAIL-CLOSED before inner boundary, zero resources | REAL | **PASS** x2 (validator-side broken-executor seam; innerCalls=0, msg names fail-closed provisioning unavailable) | as above | same (P2) |
| 12 | **VAL001-1 REPAIR: BARE host converged THROUGH the PRODUCT ProvisionedGateBoundary — ip_forward=1 persisted + EXACTLY ONE ecf:job-nat MASQUERADE rule live on real nft 1.1.1; inner admitted; product verify() ok** | REAL | **PASS x2** — the exact VAL001-1 fatal path now converges and admits (r1 29ms, r2 216ms) | host-provision.ts blob d3b5a855… | raw/33-smoke-*-full-v2.log (P3) |
| 13 | Idempotent re-convergence (already-forwarding/already-present, no mutation, no duplicate rule) | REAL | **PASS x2** | as above | same (P4) |
| 14 | Gate ADMITS through ProvisionedGateBoundary(ProductionGateBoundary(GateRuntime)) on the product-provisioned host, truthful DNS probe composed | REAL | **PASS x2** — ONE full harness, admission immediately follows product convergence (NO out-of-band state, unlike VAL001 core runs) | policy_revision ad10a734af0c6d71… (both) | same (C7) |
| 15 | E3 core matrix on candidate: compile deterministic; frozen metadata drops in ruleset; cost refusal x3 | REAL | **PASS x2** | as above | same (C1-C5) |
| 16 | Confinement: netns only lo + job veth | REAL | **PASS x2** | as above | same (C8) |
| 17 | Aliyun metadata 100.100.100.200 DROPPED (+ drop counter > 0) | REAL | **PASS x2** (TimeoutError; metadataDropPackets=3) | as above | same (C9) |
| 18 | Generic metadata 169.254.169.254 DROPPED | REAL | **PASS x2** | as above | same (C10) |
| 19 | Direct external IP DROPPED (default-deny; SG allows 80 — gate is the only blocker) | REAL | **PASS x2** | as above | same (C11) |
| 20 | Scoped-proxy external path ALLOWED + byte-metered | REAL | **PASS x2** (STATUS 200; externalBytes 1949) | as above | same (C12) |
| 21 | Metadata VIA proxy REFUSED at proxy layer (403) | REAL | **PASS x2** | as above | same (C13) |
| 22 | Approved resolver ANSWERS inside netns (DNS policy path WITH product provisioning) | REAL | **PASS x2** (DNSOK ~1ms, 2 answers) | as above | same (C14) |
| 23 | Non-approved resolver (8.8.8.8) DROPPED | REAL | **PASS x2** (ECONNREFUSED ~1ms) | as above | same (C15) |
| 24 | Tamper re-hook (output→forward) DETECTED by unmodified verifier; restore verifies clean | REAL | **PASS x2** | as above | same (C16, C17) |
| 25 | Stale heartbeat → watchdog VERIFIED cut; veth absent; job path lost | REAL | **PASS x2** (10s budget, method=deleted, attempts=1) | as above | same (C18-C20) |
| 26 | Verified teardown; netns absence | REAL | **PASS x2** | as above | same (C21, C22) |
| 27 | DNS readiness probe TRUTHFULNESS: wrong expectA → REFUSED_VERIFY_FAILED (ledger FAIL, dig exit=0, 2 answers) | REAL | **PASS x2** — readiness passes ONLY through the truthful probe | as above | same (N1) |
| 28 | DNS readiness probe: unresolvable name → REFUSED_VERIFY_FAILED (0 answers) | REAL | **PASS x2** | as above | same (N2) |
| 29 | DNS readiness probe: NO probe configured → REFUSED_VERIFY_FAILED ("no DNS probe configured") | REAL | **PASS x2** | as above | same (N3) |
| 30 | Provider lifecycle / reconciliation (D001) | BOUND-ACCEPTED | BOUND (blob identity at bd4237f; NOT re-run) | bound-evidence.tsv rows D001 (4 blobs @ candidate) | bound-evidence.tsv |
| 31 | NodeImage durability (D002; T09 regression re-passes in candidate full suite) | BOUND-ACCEPTED + LOCAL supplement | BOUND | D002 rows (3 blobs); candidate suite raw/03 | bound-evidence.tsv |
| 32 | Private worker/image path + provenance (I001) | BOUND-ACCEPTED + REAL supplement | BOUND + live-rechecked this run (rows 8-9) | I001 rows (6 blobs) | bound-evidence.tsv |
| 33 | Woodpecker real path (W001 AC9 7/7 record) | BOUND-ACCEPTED | BOUND | W001 rows (3 blobs) | bound-evidence.tsv |
| 34 | Admin bootstrap (S001 #91) | BOUND-ACCEPTED + LOCAL supplement | BOUND | S001 rows (2 blobs); candidate suite raw/03 | bound-evidence.tsv |
| 35 | SQLite single-active (D003 #82) | BOUND-ACCEPTED + LOCAL supplement | BOUND | D003 rows (2 blobs); candidate suite raw/03 | bound-evidence.tsv |
| 36 | Assignment delivery/dedupe (E002 #68) | BOUND-ACCEPTED + LOCAL supplement | BOUND | E002 rows (2 blobs); candidate suite raw/03 | bound-evidence.tsv |
| 37 | N002 REAL E3 (accepted at 1d21cc5) | BOUND-ACCEPTED + REAL re-validation at candidate | BOUND; core re-passes at candidate (rows 14-29) | N002 rows (4 blobs) | bound-evidence.tsv |
| 38 | Cloud lifecycle + cleanup | REAL | **PASS** — both instances RELEASED; both SGs DELETED; final state 0 val002 instances / 0 val002 SGs; I001 image Available | raw/40-43, 46, 47 | raw/46-final-cloud-state.json |

## VAL001-1 closure

- Defect (VAL001 record): `packages/node-agent/src/host-provision.ts` @ blob
  c2670fdb… built the nft MASQUERADE add argv with the comment token UNQUOTED;
  nftables 1.1.1 rejected it (`syntax error, unexpected colon`) → a fresh real
  worker could NEVER converge.
- Repair (PR #101, in this candidate): the argv element literally carries the
  double quotes (`nftQuoted("ecf:job-nat")` → `"ecf:job-nat"`); nft stores
  exactly `ecf:job-nat`, which the existing exact-equality detector matches;
  the test seam now models nft's strict parser byte-exactly (3 new guards).
- Re-validation required by the VAL001 packet ("the FULL harness on a fresh
  instance (Sections P + C + N) — at least one clean run, ideally two"):
  **delivered — TWO clean full runs (29/29 each) on two independent fresh
  instances, with the PRODUCT provisioner and NO out-of-band state** (raw/33-*).
  The repair's own LOCAL probe ran on nft 1.1.6 (WSL2); this run closes the gap
  on the EXACT I001 toolchain, nftables 1.1.1.

## Verdict semantics

- This is the Task-level VAL001 decision at the repaired candidate (PASS). It
  is NOT a version Release PASS, and per the AGENTS.md boundaries it must not
  be reinterpreted as one. Real-environment claims in this packet are backed
  ONLY by the [REAL] rows above (two independent instances, PostPaid,
  ap-southeast-1c, nftables 1.1.1), never by unit tests alone. The one
  intermediate non-passing execution (harness v1 on r1) is fully attributed to
  validator tooling and retained (raw/30-*); no product-state uncertainty
  remains from it (the v2 runs re-proved every v1-failing property from bare
  state on both hosts).
