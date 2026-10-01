# VAL001 VALIDATION REPORT — v0.3 release candidate (exact SHA)

- Candidate: commit `794e6e1d5f144d30a2e0a4df1ec4159304015c49`, tree `f77493374e62fcabe3be640ebba918bd5a5cbb7d`
  ("Merge pull request #100 from kaicreator-mm/task/v0.3-INT001-convergence")
- Validator run: `val001-20261001T121927Z` (identity + environment: `identity.md`)
- Classes: [LOCAL] deterministic at the candidate; [REAL] provider/cloud
  side-effect evidence; [BOUND-ACCEPTED] accepted task-level evidence bound to
  the candidate by blob identity (`bound-evidence.tsv`) — NOT re-run here.

## DECISION: **FAIL** (VAL001-1 — INT001 host-network provisioning add-step cannot converge on a real worker; route to Version Controller; no repair by validator)

The deterministic [LOCAL] layer and the N002 gate core [REAL] layer pass at the
exact candidate, but a REQUIRED [REAL] item — INT001 host network provisioning
(`HostNetworkProvisioner` ip_forward + MASQUERADE convergence) with the gate
admitting through it — FAILS on BOTH independent real Aliyun instances with an
identical, deterministic signature (raw/30-smoke-r1.log, raw/30-smoke-r2.log;
attribution raw/31, raw/32-*). Per #94 discipline this is a decision-grade FAIL
for VAL001 (Task-level), NOT a Release PASS claim in any direction.

---

## Validation matrix

| # | item | class | result | binding | evidence |
|---|---|---|---|---|---|
| 1 | `pnpm install --frozen-lockfile` | LOCAL | **PASS** (exit 0; 241 pkgs) | candidate SHA/tree; NILAR win32 26200; node 26.8.1; pnpm 10.15.1 | raw/01-pnpm-install-frozen.log |
| 2 | `pnpm typecheck` (all workspace projects) | LOCAL | **PASS** (exit 0) | as above | raw/02-pnpm-typecheck.log |
| 3 | full `pnpm test` | LOCAL | **PASS** — 81 files, **1015/1015 tests** | as above | raw/03-pnpm-test-full.log |
| 4 | Critical Journeys J1-J3 (focused) | LOCAL | **PASS** — 3/3 (J1 gated assignment→completion→restart; J2 ACTIVE-assignment restart, no duplicate enforcement; J3 admin bootstrap fail-closed) | as above | raw/04-critical-journeys.log |
| 5 | Bundle identity: delivered bytes == candidate blobs | REAL | **PASS** — sources from `git cat-file blob` (canonical LF); on-instance `sha256sum -c` ALL OK on both instances | bundle sha256 d8211fa0…; manifest raw/bundle-manifest.sha256 | raw/13-bundle-setup-r1.log, raw/13-bundle-preflight-r2.log |
| 6 | I001 image liveness + provenance | REAL | **PASS** — image Available, CreationTime 2026-09-30T14:14:37Z == I001 record | image m-t4ng42o9z10bduq9pptx; ap-southeast-1 | raw/01-image-info.json, raw/47-retained-image-after.json |
| 7 | I001 OSS object liveness + size | REAL | **PASS** — signed ranged GET bytes=0-0 → 206, total 413611008 B == I001 oss-digest record (body discarded) | bucket spotpick-ecf-img | raw/02-oss-check.json |
| 8 | Bare-host detection (verify(): NOT provisioned on fresh boot) | REAL | **PASS** x2 (ip_forward=0, ecf_nat absent) | r1/r2 instances (identity.md table) | raw/30-smoke-r1.log, raw/30-smoke-r2.log (P1) |
| 9 | UNPROVISIONED host → gate boundary refuses FAIL-CLOSED before inner boundary, zero resources | REAL | **PASS** x2 (innerCalls=0, resources none) | as above | same (P2) |
| 10 | **HostNetworkProvisioner.ensureProvisioned() CONVERGES real host (ip_forward=1 + ecf_nat MASQUERADE)** | REAL | **FAIL x2 — DEFECT VAL001-1**: `nft add masquerade rule failed: syntax error, unexpected colon` (nftables 1.1.1; unquoted `ecf:job-nat` token). Half-provisioned state recorded (fwd=1, table present, rule missing) | host-provision.ts blob c2670fdb… | raw/30-smoke-*.log (P3), raw/31-nft-comment-defect-attribution-r1.log |
| 11 | Idempotent re-convergence (no mutation, no duplicate rule) | REAL | **FAIL x2** — same root cause (add-step repeats and fails) | as above | same (P4) |
| 12 | Gate ADMITS through ProvisionedGateBoundary(ProductionGateBoundary(GateRuntime)) on provisioned host, truthful DNS probe composed | REAL | **PASS x2** (r1-core, r2-core — 25/25 each) — with out-of-band detector-compatible provisioning state (DEVIATION 1, identity.md) | policy_revision 5de51ec2a5bb2bc4… (r1), b7e7ff35ecdddf00… (r2 core C1) | raw/33-smoke-r1-core.log, raw/33-smoke-r2-core.log (C7) |
| 13 | E3 core matrix on candidate: compile deterministic; frozen metadata drops in ruleset; cost refusal x3 | REAL | **PASS x2** | as above | same (C1-C5) |
| 14 | Confinement: netns only lo + job veth | REAL | **PASS x2** | as above | same (C8) |
| 15 | Aliyun metadata 100.100.100.200 DROPPED (+ drop counter > 0) | REAL | **PASS x2** (TimeoutError; metadataDropPackets=3) | as above | same (C9) |
| 16 | Generic metadata 169.254.169.254 DROPPED | REAL | **PASS x2** | as above | same (C10) |
| 17 | Direct external IP DROPPED (default-deny; SG allows 80 — gate is the only blocker) | REAL | **PASS x2** | as above | same (C11) |
| 18 | Scoped-proxy external path ALLOWED + byte-metered | REAL | **PASS x2** (STATUS 200; externalBytes 1949) | as above | same (C12) |
| 19 | Metadata VIA proxy REFUSED at proxy layer (403) | REAL | **PASS x2** | as above | same (C13) |
| 20 | Approved resolver ANSWERS inside netns (with provisioning — E3 unprovisioned-host timeout closed) | REAL | **PASS x2** (DNSOK ~1ms) | as above | same (C14) |
| 21 | Non-approved resolver (8.8.8.8) DROPPED | REAL | **PASS x2** (ECONNREFUSED ~1ms) | as above | same (C15) |
| 22 | Tamper re-hook (output→forward) DETECTED by unmodified verifier; restore verifies clean | REAL | **PASS x2** | as above | same (C16, C17) |
| 23 | Stale heartbeat → watchdog VERIFIED cut; veth absent; job path lost | REAL | **PASS x2** (10s budget, method=deleted) | as above | same (C18-C20) |
| 24 | Verified teardown; netns absence | REAL | **PASS x2** | as above | same (C21, C22) |
| 25 | DNS readiness probe TRUTHFULNESS: wrong expectA → REFUSED_VERIFY_FAILED (ledger FAIL, dig exit=0, 2 answers) | REAL | **PASS x2** — readiness passes ONLY through the truthful probe | as above | same (N1) |
| 26 | DNS readiness probe: unresolvable name → REFUSED_VERIFY_FAILED (0 answers) | REAL | **PASS x2** | as above | same (N2) |
| 27 | DNS readiness probe: NO probe configured → REFUSED_VERIFY_FAILED ("no DNS probe configured") | REAL | **PASS x2** | as above | same (N3) |
| 28 | Provider lifecycle / reconciliation (D001) | BOUND-ACCEPTED | BOUND (blob identity; NOT re-run) | bound-evidence.tsv rows D001 (4 blobs @ candidate) | bound-evidence.tsv |
| 29 | NodeImage durability (D002; T09 regression re-passes in candidate full suite) | BOUND-ACCEPTED + LOCAL supplement | BOUND | D002 rows (3 blobs); candidate suite raw/03 | bound-evidence.tsv |
| 30 | Private worker/image path + provenance (I001) | BOUND-ACCEPTED + REAL supplement | BOUND + live-rechecked this run (rows 6-7) | I001 rows (6 blobs) | bound-evidence.tsv |
| 31 | Woodpecker real path (W001 AC9 7/7 record) | BOUND-ACCEPTED | BOUND | W001 rows (3 blobs) | bound-evidence.tsv |
| 32 | Admin bootstrap (S001 #91) | BOUND-ACCEPTED + LOCAL supplement | BOUND | S001 rows (2 blobs); candidate suite raw/03 (S-T06/T09/T10 PASS) | bound-evidence.tsv |
| 33 | SQLite single-active (D003 #82) | BOUND-ACCEPTED + LOCAL supplement | BOUND | D003 rows (2 blobs); candidate suite raw/03 (11/11 PASS) | bound-evidence.tsv |
| 34 | Assignment delivery/dedupe (E002 #68) | BOUND-ACCEPTED + LOCAL supplement | BOUND | E002 rows (2 blobs); candidate suite raw/03 + J2 | bound-evidence.tsv |
| 35 | N002 REAL E3 (accepted at 1d21cc5) | BOUND-ACCEPTED + REAL re-validation at candidate | BOUND; core re-passes at candidate (row 12-27) | N002 rows (4 blobs) | bound-evidence.tsv |
| 36 | Cloud lifecycle + cleanup | REAL | **PASS** — both instances RELEASED; both SGs DELETED; final state 0 instances / 0 SGs; image Available | raw/40-43, 46, 47 | raw/46-final-cloud-state.json |

## Defect routing (VAL001-1)

- Where: `packages/node-agent/src/host-provision.ts` @ blob
  `c2670fdb1c6e9546fa42b666208df926e5e4f169` (candidate 794e6e1),
  `ensureProvisioned()` step 2 — nft argv passes the comment token unquoted;
  nftables 1.1.1 rejects `:` → convergence always fails on the real worker →
  agent startup fatal / every gate prepare refused (fail-closed; no insecure
  admission observed).
- Impact on the frozen DAG: INT001's accepted claim ("host network provisioning
  at the authoritative agent seam") is LOCAL-only evidence and does NOT hold on
  the REAL worker environment; the candidate therefore cannot admit gated work
  on a fresh real worker. D001/D002/D003/S001/E002/N002/W001 accepted evidence
  is NOT invalidated (bound and, where re-exercised, passing).
- Repair direction (for the Controller to route — NOT applied): quote the
  comment token as an nft string literal in the add argv
  (`"ecf:job-nat"` embedded double quotes); detection already accepts the exact
  stored form (raw/32-*, product verify()/ensure PASS).
- Re-validation required after repair: the FULL harness on a fresh instance
  (Sections P + C + N) — at least one clean run, ideally two.

## Verdict semantics

- This is the Task-level VAL001 decision (FAIL). It is NOT a version Release
  PASS, and per the AGENTS.md boundaries a Task-level PASS would not have been
  one either. Real-environment claims in this packet are backed ONLY by the
  [REAL] rows above (two independent instances, PostPaid, ap-southeast-1c),
  never by unit tests alone.
