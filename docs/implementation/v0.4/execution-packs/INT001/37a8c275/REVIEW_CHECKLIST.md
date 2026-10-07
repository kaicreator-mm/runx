# INT001 REVIEW CHECKLIST — PREPARATION DRAFT

Independent Strong-capable review of the **harness PR** on the exact candidate SHA (RISK=high; REVIEW=required fresh independent exact-SHA; W3-R1 line 29). The reviewer owns the concern review; the Controller accepts completion. The Builder never passes this checklist on the reviewer's behalf.

## 0. Binding and staleness (fail closed)
- [ ] Bound pack identity verified: pack_id `v0.4-INT001-…`, base_sha/base_tree/branch (`task/v0.4-INT001-critical-journey`) filled by the Controller (not PENDING), manifest_sha recorded, readiness BOUND_DEPENDENCIES_COMPLETE.
- [ ] Q1..Q8 adjudicated on #131 (copy #110); in particular the Q1 disposition is recorded (G1..G5/OBS-1 path authorized and merged, or the honest-FAIL/BLOCKED election) and the TEST_MATRIX `blocked_by` rows match the live candidate's capability reality.
- [ ] Dependency completion identities match the bind-time DAG (WIR001@0a308b3e, UX001@fcd7eb4f, UX002@970cf1e4 + API002 family + transitives, updated for any Q1 follow-up merges).
- [ ] Pinned standard revision 88aa35a6ac6ceec859c7c1d9114828873842c0c5; W3-R1 blob 2154a5dc…; PRD blob 9daa1125…; L2 blob d1d55d5a…; DAG blob 31b2b97f….
- [ ] Every IMPLEMENTATION_MAP anchor symbol-verified at the candidate SHA (line numbers are navigation only); mismatch => STOP TASK_PACK_DEFECT.

## 1. The no-product-edit invariant (INT001-K4 — the pack's core risk)
- [ ] PR diff touches ONLY `verify/v0.4-int001/**` + `docs/implementation/v0.4/cj/INT001-critical-journey-plan.md` + pack docs; `git diff --stat` over `packages/**` and root manifests is EMPTY (DC-NP-1 in every run bundle).
- [ ] No handler registration, config default, monkey-patch or in-process bridging inside any product process; the harness drives only documented env/config inputs and wire surfaces.
- [ ] Trusted-fixture boundary (EXECUTION_CONTRACT §6): seeding limited to `insertPrebuiltReady(+requirements)`, user/tenant provisioning through real paths, fixture-owned tamper under the durable backing — every use carries an explicit recorded non-claim; NO fabricated PASS facts (CURRENT checkpoints, allocations, owner generations).

## 2. Journey coverage (W3-R1 Tests line 52 — nothing weakened)
- [ ] INT001-P1 implements all 13 CJ steps of EXECUTION_CONTRACT §3, each with the K1 triple (ui screenshot+DOM / api route+status+DTO / underlying fact) captured in steps.tsv; the digest chain (K2) and the fidelity leg with outside-root sentinel absence (K3) are present.
- [ ] INT001-P2 runs both §7 legs (Generic Job A1 lane + Environment command) with the SAME revision; all five BINDING retry fixes implemented and cited (#110 6006895116; DC-RT-1).
- [ ] INT001-N1..N10 all present, each recording its PRD §6 journey number; N7/N8 exercise BOTH browser-session and machine-Bearer channels; N10 asserts non-optimistic rendering against API state at matched instants.
- [ ] INT001-F1 BLOCKED records exist for any unavailable tuple component with command/exit/log; no unit/fake substitute claimed as real-tuple PASS.
- [ ] Coverage table maps K1..K4 to oracles (TEST_MATRIX coverage_note); no oracle deleted/weakened vs W3-R1.

## 3. Tuple honesty (W3-R1 line 22)
- [ ] Real tuple identity recorded per run: Linux/amd64 (WSL2 root, kernel), docker/buildx version, registry:2 digest, holder busybox digest (frozen), nft/ip/dig presence, DNS fixture identity, storage scheme (durable fs), fixed-pool compute (two sequential agents for replacement), playwright version + browsers path.
- [ ] Non-claims present: no cloud/provider/OSS/production-registry/cold-pull claim (VAL001 scope — Q3); no cross-machine/portability claim; single-instance nonce; out-of-band seeding non-claims where used.
- [ ] Host-provisioning convergence done by the HARNESS preflight (E3-2), never by patching `main()`.

## 4. Evidence binding (K1/DC-ID-1/DC-SAN-1)
- [ ] Every run bundle: identity.md (exact candidate SHA/tree × process inventory × tuple × journey profile), commands.tsv, steps.tsv, raw/*.txt|exit, screenshots, SHA256SUMS over committed blob bytes; `sha256sum -c` clean.
- [ ] Evidence-only commits separate from harness code (C then E; E changes only verify/v0.4-int001/**).
- [ ] Sanitizer gate PASS: no bootstrap passwords, assertion secrets, agent tokens, signed URLs; no EOL-only rewrite of `packages/network/test/__snapshots__/gateway-config.test.ts.snap`.

## 5. Failure-classification discipline (FAILURE_MATRIX)
- [ ] Product defects found are recorded FAIL + routed to owner (no harness-side workaround), and the affected journeys stop at the failing step (later steps NOT_RUN).
- [ ] Typed fail-closed reasons from {manifest_verifier_unconfigured, checkpoint_put_authority_unavailable, resume_worker_identity_unresolved, runtime_revision_lookup_unavailable, handler-unavailable} are recorded as EXPECTED routed-seam observations, with the journey BLOCKED per the Q1 disposition — never silently passed around.
- [ ] Any harness-gap classification carries the root-cause chain (WIR001-P3 review precedent), and the retry fixes were re-applied and re-run.
- [ ] One candidate identity per report; any source change mid-run invalidates and re-runs.

## 6. CJ plan + process
- [ ] `docs/implementation/v0.4/cj/INT001-critical-journey-plan.md` exists (L3 replacement): journey/oracle inventory, per-step UI+API+fact bindings, tuple identities, owner-routing notes, non-claims.
- [ ] Five house gates green on the candidate (install/focused/full typecheck/full test ≥ baseline/evidence bundle); harness adds no `packages/*` vitest project.
- [ ] DISPATCH-PROTOCOL §3b routing honored; §3c coverage table + adversarial negatives present; §3d P0/P1 bar and round cap 2 respected; VAL001 handoff surface (W3-R1 §VAL001 dependencies) intact — INT001 completion identity recorded for VAL001's bind.
