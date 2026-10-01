# Release Qualification — runx / ECF v0.3

Status: **C001 DRAFT QUALIFICATION MATRIX — final Release verdict RESERVED to the Version Controller**
Release candidate: `bd4237ffe68d4059b8aed3b0c2bb4a3702e653dc` / tree `f0edcdb5e52ec6d764ce88a9d1b20a640e15b9ab`
Authority: Issue #46 (closure) over Issue #94 (controller handoff); frozen DAG `docs/TASK-DAG-v0.3.md`;
scope authority `docs/PRD-v0.3-SCOPE-AUTHORITY.md`; registry `docs/implementation/v0.3/TASK_PACKS.json`;
pinned standard `kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5`.
Date: 2026-10-01.

Standing rule: **Task PASS / PR PASS ≠ Release PASS.** Every claim below is bound to a cited
issue/comment/evidence path; anything not proven is stated as not proven.

## 0. Candidate identity

```text
candidate SHA  = bd4237ffe68d4059b8aed3b0c2bb4a3702e653dc (merge of PR #101, the VAL001-1 repair)
candidate tree = f0edcdb5e52ec6d764ce88a9d1b20a640e15b9ab
lineage        = 794e6e1 (INT001 merge) + cafa062 (VAL001-1 fix) + c1fa74d (repair evidence)
VAL identity   = VAL002 val002-20261001T131114Z (PASS, #45 terminal comment 5932589370)
after-candidate commits = docs/routing only (C001): d80e9f8 (docs reconciliation),
                          this file, C001 gate evidence. Product/source bytes unchanged.
```

## 1. Required reviews — full chain

All `review:required` concerns carry valid independent review evidence. WAIVED entries are
controller waivers recorded in the registry (W001: real-profile AC9 7/7 evidence; V001: no
production source changed) — permitted by the DAG's `recommended` review policy, not self-review.

| Concern | Issue / PR | Review evidence (issue / comment id) | Result |
|---|---|---|---|
| R001 network research (U-01) | #12 | Fresh Independent review #29 | FAIL adopted (`CURRENT_DEPLOYMENT_AND_MECHANISM_GAP`) — the pre-v0.3 hard-gate claim was false; drives N001/N002 |
| R002 delivery research (U-08) | #25 | Fresh Independent review #27 | FAIL adopted (`NARROW_DELIVERY_DEDUPE`) — drives E001/E002 |
| E001 execution-delivery contract | #40 | #54 comment 5906856459 (blob 566f2f9b) | PASS P0:0 P1:0 — contract FROZEN |
| N001 network contract | #41 | #55 comment 5906876032 (blob 54491ead) | PASS P0:0 P1:0 P2:1 — contract FROZEN (unsupported hard cost must fail before READY) |
| S001 admin bootstrap fail-closed | #33 / PR #51 | #91 comment 5918206292 | PASS P0:0 P1:0 P2:0 P3:3 (non-blocking) |
| D001 break-glass EIP reconciliation | #34 / PR #62 | #70 comment 5909117161 | PASS P0:0 P1:0 P2:0 P3:2 (follow-ups #76/#77 deferred) |
| D002 NodeImage registry durability | #35 / PR #50 | #61 | PASS zero findings |
| D003 single-active SQLite boundary | #36 | #82 comment 5912359611 | PASS P0:0 P1:0 P2:0 P3:0 |
| W001 Woodpecker 3.18 adapter | #37 / PR #48 | controller waiver (registry) | WAIVED — real profile AC9 7/7 on Woodpecker 3.18.1 |
| V001 validation harness | #39 / PR #47 | controller waiver (registry) | WAIVED — `production_source_changed: false` |
| I001 reproducible worker image | #38 / PR #49 | #74 chain: 5910733001 (R1 CHANGES_REQUESTED P1:2 P2:2) → 5915994544 (R2 execution record: real build → OSS → import → CP register → guest seal) → 5919369880 (R2 FINAL PASS, MERGE AUTHORIZED); rebind record 5919134056 | PASS after repair cycle |
| E002 delivery repair | #42 / PR #64 | #68 comment 5908954213 | PASS P0:0 P1:0 P2:1 |
| N002 F3 mechanism probe | #43 | #78 (REPAIR_REQUIRED P1:5 P2:5; builder 52/52 claim superseded) → #90 terminal 5916321773 (REPAIR_REQUIRED P1:4 P2:2) → F3 R3 review 5926409632 (fresh isolated reviewer; full 336-digest recompute) | PASS only after two recorded repair cycles; dual clean 130/130 + 130/130 same-HEAD runs (record 5925394914) |
| N002 F1 production admission | #43 | controller comments 5926450800 / 5926450808 (mandatory production constraints) | ADMITTED |
| N002 F1 production review | PR #98 | comment 5927988025 | PASS, merge authorized conditional (P1 manifest fixed in b120a60, 21/21 digests) |
| N002 E3 real-Aliyun | PR #99 | comment 5929507309 | PASS, qualified closure (P2 raw logs force-added in 443ea53; 73/73 digests) |
| W-ENV reserved env / pool MAX | #96 / PR #97 | PR #97 comment 5926288464 (fresh isolated read-only reviewer, WENV_R1) | PASS (#80/#86 disposition executed) |
| CHORE52 vitest package-cwd | #52 / PR #72 | #75 (superseded, moved SHA) → #88: 5914575690 (BLOCKED P2:1 evidence integrity) → 5916583956 (provenance/hash completion PASS 19/19) → 5918860488 (merge cleared) | PASS after evidence completion |
| CHORE53 remove legacy WP token | #53 / PR #71 | #84 (BLOCKED P1:1) → #89: 5914590899 (BLOCKED P1:1 sha256 provenance) → 5916538837 (PASS P0–P3:0, merge authorized) | PASS after evidence completion |
| #79 Woodpecker docs consistency | PR #95 | PR #95 comment 5918984342 (fresh isolated read-only) | PASS P0–P3:0 |
| INT001 integration convergence | #44 / PR #100 | PR #100 comment 5930924106 (gate-path blobs verified identical base 0048712 → head) | PASS P0:0 P1:0 P2:0 P3:3 |
| VAL001 exact-SHA validation | #45 | run1 defect attribution 5931824979; repair review (PR #101) 5932094993; terminal **5932589370** | run1 FAIL → repair → VAL002 **PASS** |

Superseded/blocked review attempts (#28, #30 at independence preflight; #69, #73, #75, #83, #84)
are recorded in the registry as historically completed non-PASS reviews — none was converted into
a PASS without a fresh re-review at the moved exact identity.

**Disposition: PASS.** No `review:required` concern lacks valid review evidence at its accepted
identity; every FAIL/CHANGES_REQUIRED was repaired and re-reviewed (no silent waivers of required
reviews; the two waivers are controller-recorded on `recommended`-policy concerns).

## 2. Exact-SHA validation — honest defect-found-repaired story

- **VAL001 run1** `val001-20261001T121927Z` @ `794e6e1` (branch `val001-20261001T121927Z`): **FAIL**.
  Real defect **VAL001-1**: `packages/node-agent/src/host-provision.ts` built the MASQUERADE
  `nft add rule` argv with the comment as a BARE token `ecf:job-nat`; real nftables 1.1.1 (the
  I001 worker image) rejects it (`syntax error, unexpected colon`), so a fresh worker could NEVER
  converge. Fail-closed held throughout — no insecure admission occurred. Attribution: #45
  comment 5931824979; repair-adjacent evidence
  `verify/v0.3-val001/evidence/val001-1-fix-20261001T125544Z-win/` (identity, commands, raw logs,
  SHA256SUMS, including a WSL2 real-nft probe with the exact FAIL signature).
- **Bounded repair** PR #101 (`cafa062`): quoted token via `nftQuoted()` (repo-wide nft comment
  idiom), same-class audit of every other argv in the file, hardened test seam (fake host models
  nft's strict parser byte-for-byte) plus a mutation check proving the OLD source fails the
  strengthened suite. Independent review 5932094993 PASS; merged as the candidate `bd4237f`.
- **VAL002** `val002-20261001T131114Z` @ `bd4237f` / tree `f0edcdb5` (branch
  `val002-20261001T131114Z`): **PASS** (#45 terminal 5932589370). Local: install/typecheck rc=0,
  full 81 files / 1018 tests, node-agent 127/127, host-provision 19/19 including the three
  VAL001-1 regression guards. Real: two FRESH Aliyun instances
  (`i-t4nbj267213ijt3myr98`, `i-t4nhnu094hopitwihyfs`) on the proven I001 image (nft 1.1.1):
  **P+C+N 29/29 ×2 through the product ProvisionedGateBoundary** — zero out-of-band
  provisioning; bare hosts converged (ip_forward persisted + exactly ONE `ecf:job-nat`
  MASQUERADE, product verify ok, inner admitted); idempotent; full gate core
  (real metadata drops with counters, default-deny, scoped-proxy byte meter, DNS policy,
  tamper detect/restore, watchdog verified cut, teardown). 27 evidence-blob rows re-bound at
  `bd4237f` (D001 D002 I001 W001 S001 D003 E002 N002 INT001). Cloud end state: 0 instances /
  0 SGs / image retained; bundle `sha256sum -c` 871/871 on both hosts. Disclosed: 9 deviations
  in the VAL002 identity, including the validator-HARNESS defect VAL002-H1 (v1→v2 tooling
  correction only; product blobs identical; v1 log retained).

**Disposition: PASS at the exact candidate.** One production defect was found by validation and
repaired through a new bounded repair + fresh review + NEW VAL identity; no unresolved product
defect remains from the VAL cycle. This FAIL→repair→re-VALIDATE path is recorded, not hidden.

## 3. Real E3 (real-environment) evidence

- **N002 E3** (at `1d21cc5`, gate-core blobs identical to candidate): two independent real-Aliyun
  runs (`e3-20261001T090601Z-aliyun-r1` i-t4n1t8qmkvgc6ip8joad, `-r2` i-t4n9ju2hnhqv5dse0wwb),
  **22/22 ×2**: compiled metadata drops (100.100.100.200 / 169.254.169.254) with packet counters,
  default-deny (direct IP dropped), scoped-proxy-only external path with byte metering,
  proxy-layer metadata refusal, approved/non-approved resolver policy, tamper re-hook detection,
  stale-heartbeat watchdog verified cut, teardown verified. Evidence:
  `verify/v0.3-n002/evidence/e3-20261001T090601Z-aliyun-r{1,2}/` (identity + findings E3-1..E3-4).
- **VAL002 E3-class re-run at the candidate**: the P+C+N 29/29 ×2 above re-proves the gate core
  end-to-end through PRODUCT code on two fresh real instances ( stronger than the E3 harness path:
  no out-of-band state at any point).
- **Findings disposition**: E3-1 (DNS readiness probe false-pass) → repaired `7064634`, repair
  bundle `c2300a3`; E3-2 (unowned host provisioning) → INT001 `host-provision.ts` convergence at
  the agent seam, validated by VAL002; E3-3 (heartbeat budget vs readiness window) → recorded
  deployment guidance in the E3 identity, not a product defect; E3-4 → informational.
- **WSL2/TEST-NET kernel runs (F3) are NOT counted as E3** — real-cloud runs above are the
  qualifying tuple, per #94 ("emulator-only proof is insufficient").
- **Honest scope note**: all v0.3-era real-environment runs are Aliyun (ap-southeast-1). Tencent
  lifecycle evidence remains v0.2-era V2 (16/16, `verify-reports/v2-lifecycle-tencent.json`) plus
  unit regression; no v0.3-era real Tencent run was performed or claimed. The accepted VAL scope
  (#45 terminal) did not include a Tencent re-run; recorded here for the Controller's verdict.

**Disposition: PASS** (repeated real E3 on real Aliyun ×2 at the mechanism level + ×2 at the
candidate through product code), with the Tencent scope note above flagged for the Controller.

## 4. Critical Journeys

- **J1 — gated job end-to-end + agent restart cycle** (INT-U3/U4/X4), **J2 — CP restart with
  active assignment** (INT-X3), **J3 — admin bootstrap fail-closed** (INT-X5): implemented as
  `packages/cli/test/critical-journeys.test.ts` (INT001), executed in the INT001 focused gates
  (19 files / 176 tests) and in every full-suite run since, including VAL002 local (81/1018).
- **Single-active / recovery journeys** (D003): second-writer refusal + restart recovery tests in
  the suite; evidence bundles `verify/v0.3-d003/evidence/d003-20260930-195714-{win,linux}`.
- **Real-host journey at the candidate**: VAL002 P-section exercises the product startup path —
  provisioning convergence → gate install/verify/admit → job execution → teardown — on bare
  real workers, i.e. the J1 path on real hardware.
- **Woodpecker real profile**: AC9 7/7 real-stack evidence is bound to the W001 head
  (`48e13ca`, Woodpecker 3.18.1). Later woodpecker-package changes (CHORE53 legacy-token removal,
  W-ENV reserved-env) are covered by unit negatives and real-deployment attestation (#86), but AC9
  was NOT re-run at `bd4237f`. Disclosed residual; the accepted VAL scope did not require it.

**Disposition: PASS** for the journeys required by the accepted VAL scope; Woodpecker re-run
disclosed as not performed at the candidate.

## 5. Full regression

- Candidate `bd4237f`: **81 test files / 1018 tests PASS** (VAL002 local; gate logs in the VAL002
  bundle). Baseline at `794e6e1` was 81/1015; +3 = the VAL001-1 regression tests.
- C001 worktree re-run at the docs-only C001 head: see §9 (expected identical — docs-only).
- `pnpm typecheck` (workspace) rc=0 at all gate points cited above.

**Disposition: PASS.**

## 6. Packaging / installability

**Proven:**
- Source install path: `pnpm install --frozen-lockfile` + `pnpm typecheck` + `pnpm test` rc=0 on
  the Windows build host (multiple committed bundles: INT001, VAL001-1 fix, VAL002, this C001 run);
  runtime requirement Node ≥ 24, native TS, no build step.
- Worker image chain (I001, review #74 / R2 record 5915994544): deterministic build at recorded
  head `055689cd` → OSS qcow2 (413611008 bytes, digest-recorded; liveness+size re-verified live
  before VAL002) → Aliyun image `m-t4ng42o9z10bduq9pptx` (Available, CreationTime matches the
  I001 record) → CP register/activation → real guest validation/seal. This is the image VAL002
  provisioned twice.
- v0.2-era production install precedent (documented, unchanged): `/opt/ecf` tar +
  `pnpm install --frozen-lockfile` on the production server (docs/INFRA.md, docs/OPERATIONS.md §7).

**NOT proven (explicit non-claims):**
- No npm/package-registry publication and no container-registry distribution of runtime images
  exists or is verified; the only distribution forms are the git repository itself and the
  I001 image chain above.
- No signed release artifact / installable tarball is produced or verified by any gate.
- The v0.3 candidate has NOT been deployed to the production server 47.79.240.83; no record of
  such a deployment exists (docs/INFRA.md annotated accordingly).
- Installability is validated on the single ap-southeast-1 image/region path; multi-region/multi-image
  generality is not proven.
- I001 residual P2 (registry-recorded): a `packet-digests` secondary entry in a CP server log was
  not committed (global `*.log` ignore), so a fresh clone cannot independently verify that one
  secondary entry. Evidence-completeness residual, not a product defect.

**Disposition: PASS for what v0.3 claims (source-form install + worker image chain); all
distribution/deployment non-claims recorded as NOT PROVEN rather than implied.**

## 7. Hidden / negative validation

- **VAL002 N-section**: probe-truthfulness negatives on the real hosts (per #45 terminal),
  including that a stale/lying probe result cannot pass the product readback.
- **W-ENV negatives** (#96/PR #97): `WOODPECKER_AGENT_SECRET`, `WOODPECKER_AGENT_TOKEN`,
  `WOODPECKER_MAX_WORKFLOWS` rejected fail-closed at `BootstrapSpecSchema` (control-plane) and
  `BootstrapSpec` (woodpecker pkg) admission, naming the offending key; all four render points
  sanitize defensively; pool `MAX=1` source-enforced; negative tests in the suite.
- **VAL001-1 recurrence guard**: the strengthened fake-host parser rejects any argv drift; the
  mutation check (`raw/03c`) proves the pre-repair source FAILS the suite (vitest exit 1 as designed).
- **Fail-closed admissions observed honestly in real runs**: `REFUSED_ENFORCER_NOT_CURRENT`
  (stale heartbeat at admission, E3 run history), unsupported `max_external_cost` refused at three
  layers (installer precondition, admission boundary, real prepare path), convergence refusal on
  unprovisionable hosts, no Running without installed+verified+admitted enforcement (F1 boundary).
- **Gate integrity negatives** (F3/production verifier): same-comment altered/reordered/injected
  rules, re-hooked chains and widened limit bursts all fail exact readback; watchdog cut is only
  trusted when veth is verified absent or a kill-switch drop is verified live.
- Pinned standard / project overrides: `PROJECT_OVERRIDES.md` requires the real-environment
  Validation Tuple for network/cloud/image/Woodpecker claims (satisfied per §3/§4 above); no
  additional hidden-validation requirement beyond the above was identified in the overrides.

**Disposition: PASS.**

## 8. Boundaries / non-goals — preserved (checked, not weakened)

Restated verbatim-in-spirit from `docs/PRD-v0.3-SCOPE-AUTHORITY.md` §4/§5 and protected in the
reconciled docs (README status; ARCHITECTURE §5; USAGE/OPERATIONS as marked):

1. **No multi-active HA.** Single-active control plane is intentional; D003 makes a second active
   writer fail at startup. No active-active/multi-writer claim anywhere in docs.
2. **No hostile multi-tenant guarantee.** Workers (incl. docker-socket Woodpecker agents) are
   trusted execution capacity; the per-job network gate confines egress, it is NOT a sandbox
   isolation claim.
3. **No persistent Workspace/Environment/Snapshot scope.** Remains future research (#24).
4. **No general exactly-once claim.** Execution is at-least-once; E001/E002 dedupe redelivery of
   one immutable assignment (redelivery ≠ retry authority) without creating an exactly-once
   guarantee; `side_effects=external` never auto-replays.
5. **No re-platforming, no new providers, TS agent retained; performance/scale not claimed.**
6. **Task/PR PASS ≠ Release PASS** — stated in the DAG, the registry, every evidence identity,
   and the reconciled README/VERIFICATION.

Docs-reconciliation audit (commit `d80e9f8`): removed/qualified stale claims that were false
before v0.3 (network hard-gate semantics now described as REAL with its actual mechanism and
evidence; pre-v0.3 falsity recorded via R001), added the E002 dedupe semantics, marked the
2026-09-20 verification tables as v0.2-era history, recorded the in-repo absence of the
referenced frozen PRD file, and added truthful v0.3 worker-host requirements. No boundary was
weakened; nothing is claimed beyond cited evidence.

## 9. C001 gates at the C001 head (docs-only after the candidate)

Executed at C001 branch head (docs + this file only; product bytes identical to `bd4237f`):

```text
pnpm install --frozen-lockfile / pnpm typecheck / pnpm test   → see verify/v0.3-c001/evidence/<run>-win/
expected: typecheck rc=0; full suite 81 files / 1018 tests PASS (identical to candidate counts)
```

Evidence bundle: `verify/v0.3-c001/evidence/` (identity, commands, raw logs, SHA256SUMS).

## 10. Support lanes / backlog dispositions

| Item | Disposition |
|---|---|
| CHORE52 #52 / PR #72 | MERGED_DONE with completed review chain (#88; §1) — closed |
| CHORE53 #53 / PR #71 | MERGED_DONE with completed review chain (#89 5916538837; §1) — closed |
| #79 Woodpecker docs consistency | MERGED (PR #95, review 5918984342) — closed |
| #80/#86 reserved-env P2 | Dispositioned by controller JIT #96 → PR #97 merged (fail-closed reserved env + pool MAX=1) — closed |
| #76 / #77 (D001 P3 follow-ups) | **DEFERRED post-v0.3** (explicit; non-blocking unless escalated) |
| #92 (D003 T02 child-liveness/test robustness under parallel load) | **DEFERRED post-v0.3** (explicit; non-blocking) |
| #93 (S001 real-child fixed-port test robustness) | **DEFERRED post-v0.3** (explicit; non-blocking) |
| I001 residual P2 (uncommitted packet-digests log entry) | Disclosed residual in §6; evidence-completeness only, not release-blocking |
| E3-3 heartbeat-budget deployment guidance | Recorded in `verify/v0.3-n002` E3 identity; operational guidance for deployments |
| Native issue dependencies not encoded (#94 note) | Recorded as capability limitation; textual DAG edges remain authoritative |

## 11. Version / tag recommendation

- The candidate `bd4237f` / tree `f0edcdb5` is the validated release candidate; all C001 commits
  after it are docs/evidence-only and do not change product bytes.
- Recommendation: tag **v0.3.0** on the candidate (or on the C001 docs head, if the Controller
  prefers the tag to carry the reconciled docs — both are product-identical).
- **The actual tag/baseline/release metadata action is DEFERRED to the Version Controller** per
  #46 ("only after Release Qualification may tag/baseline proceed"). This subagent performs no
  GitHub writes and does not declare Release PASS.

## 12. Matrix summary for the Controller

| Axis | Disposition |
|---|---|
| 1. Required reviews (full chain) | PASS |
| 2. Exact-SHA validation | PASS (run1 FAIL honestly recorded → bounded repair → VAL002 PASS) |
| 3. Real E3 | PASS (Aliyun ×2 mechanism + ×2 at candidate via product code); Tencent v0.3-era real run NOT performed — disclosed |
| 4. Critical Journeys (J1–J3 + VAL002 real path) | PASS; AC9 not re-run at candidate — disclosed |
| 5. Full regression | PASS (81/1018 at candidate; C001 re-run in §9 bundle) |
| 6. Packaging / installability | PASS for source-form + worker image chain; registry/signed-artifact distribution NOT PROVEN (non-claims recorded) |
| 7. Hidden / negative validation | PASS (VAL002 N-section, W-ENV negatives, mutation guard, fail-closed admissions) |
| 8. Boundaries / non-goals | PRESERVED (audited in reconciled docs) |
| 9. Support lanes / backlog | Dispositioned; #76/#77/#92/#93 explicitly deferred post-v0.3 |
| 10. Version/tag | Recommended (v0.3.0), action deferred to Controller |

**Open FAIL/BLOCKED axes: none.** Disclosed residuals that are NOT release blockers under the
governing authority: Tencent v0.3-era real run (§3), AC9 re-run at candidate (§4), distribution
non-claims (§6), I001 packet-digests residual (§6), deferred P3 backlog (§10).

Per C001 authority, the final Release Qualification verdict (PASS/FAIL/BLOCKED) is issued by the
Version Controller, not by this matrix.
