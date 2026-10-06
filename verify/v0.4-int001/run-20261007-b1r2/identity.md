# INT001 evidence run run-20261007-b1r2 — identity binding (DC-ID-1)

- run-id: `run-20261007-b1r2` (dispatch `v0.4-INT001-B1-R2`, issue #131 — the R2 rerun; round-1 history: `run-20261006-b1`)
- candidate under test (ONE identity for every journey): `092ba4b061290f8c1356435903657fd17346548f` (the rebased branch head) = integration base `11c58e0c2f97d11bcdcc9aad13eb2294e9218a56` (version/v0.4.0 + PR #226 composition callers, merge of #225) + the INT001 harness commits (verify/v0.4-int001/** + docs only; ZERO product-source delta vs 11c58e0c — raw/15-np-diff.txt, DC-NP-1). The journeys executed commit `b405a0c253b2cf1fc6c4378183b3eda09cbabda1` — the IDENTICAL tree `4fce893733a4c1cd32fb4ba5d2f54963a477e765` (the later head `092ba4b0` differs only by commit-author metadata; both tree ids in raw/16-candidate-tree.txt): the WSL journeys in `/root/int001-run/runx` (git bundle clone), the Windows journeys in the worktree at `C:\xDev\kAiCreator\runx\int001-builder`.
- pack: `v0.4-INT001-37a8c275-E1` (BOUND; Q1–Q8 adjudicated per #110 comment 6010448139)
- gates: five Windows gates PASS at this SHA (raw/01..05: install, cp typecheck, cp vitest 477/32, full typecheck, full test 1776/85)

## Journey profile (this run)

| Journey | Tuple | Verdict |
|---|---|---|
| INT001-P1 (§5 CJ) | wsl_stack + ui_toolchain | **s1 PASS** (real context upload, API + UI form) · **s2 PASS** (REAL buildx→registry:2 PUBLISHED, #226 build-commit caller live; registry-served digest re-observed) · **s3 PASS** (revision READY, digest chain, UI pill) · **s4 PASS** (create ADMITTED, truthful CREATING render) · **s5 FAIL-ROUTED** (routed defect #3 — see below; supplementary: the CREATE op terminalized `succeeded` with environment_state READY through the REAL polling agent's dockerfile-revision prepare — R1 defect 2's chain is FIXED and re-proven on 8 environments) · **s6–s13 NOT_RUN** (the lifecycle admissions' CAS fence source is the owned-environment view = defect #3) |
| INT001-P2 (§7 reuse) | wsl_stack | **job lane PASS** (all five BINDING retry fixes live; terminal Completed exit 0; lane marker through the artifact channel sha256-matched AND in job logs; K2 job-lane digest chain PASS) · environment leg **PARTIAL** (create→READY commit live via the authoritative op-poll; the frozen view binding + the execute/digest-equality legs FAIL-ROUTE on defect #3) |
| INT001-N1 (§6.10) | wsl_stack | **FAIL-ROUTED** (setup READY-commit PASS-ROUTED(#3-view); the Release/Resume admissions need the CAS fence — #3) |
| INT001-N2 (§6.11) | wsl_stack | **FAIL-ROUTED** (same #3 admission blocker; the FIFO typed-capture injection stays planned) |
| INT001-N3 (§6.6) | wsl_stack + win | **FAIL-ROUTED** (the execute-under-test + Save admissions are CAS-fenced — #3; win_loopback supplementary typed refusal recorded) |
| INT001-N4 (§6.7) | wsl_stack + win | **FAIL-ROUTED** (both Save claims CAS-fenced — #3; win supplementary recorded) |
| INT001-N5 (§6.12+6.13) | wsl_stack + win | **FAIL-ROUTED** (checkpoint-producing admissions CAS-fenced — #3; wrong-environment variant NOT_EXERCISABLE per the tamper authority) |
| INT001-N6 (§6.14) | wsl_stack + win | **PASS-partial** (wire-level result fence: forged R1-identity result → typed stale ack, zero regression; the full R1→R2 story NOT_RUN with s11/#3) |
| INT001-N7 (§6.15) | win_loopback + ui | **PASS** (8/8 mutation surfaces 403 through session AND Bearer; render-time affordance omission; read stays 200) |
| INT001-N8 (§6.16) | win_loopback + ui | **PASS** (11/11 guessed surfaces 404 not_visible through session AND Bearer; browser 404 render; tenant-B list excludes tenant-A ids) |
| INT001-N9 (§6.18) | wsl_stack + win | **FAIL-ROUTED** (Delete admission CAS-fenced — #3; shared-revision retention fact PASS; win supplementary recorded) |
| INT001-N10 (§6.19) | wsl_stack + win_loopback + ui | PASS on reachable states (CREATING-window pill==API bracket PASS; list/detail pill==API + anon redirect + login truth + viewer no-mutation PASS); owned-state pills (READY/SAVING/RELEASING/RESUMING/RELEASED) FAIL-ROUTED — the view renders defect #3's typed error (the truthful render, never a fake pill) |
| INT001-F1 | n/a | all tuple components available (preflights 08/10); direct mirrored-loopback forwarding used live by the browser legs; no BLOCKED records |

## The R2 routed product composition defect (#3) — FAIL-ROUTED, never worked around

**`ApplicationGatewayDeps.ownerProjection` is never composed.** `packages/control-plane/src/application-gateway.ts:515-518` declares the optional live-owner projection seam (doc: "views for owned environments return the typed unavailable outcome (fail-closed; never a fabricated owner)"); `:718-725` throws the typed `unavailable` ("environment owner projection is not configured") on every environment LIST/DETAIL view of an environment with `current_owner_id != null`; `packages/control-plane/src/composition.ts` (`composeEnvironmentDomainServices` → `createApplicationGateway(...)`) supplies no `ownerProjection` key — there is no composition caller anywhere in the repo (grep: the only references are the gateway's own declaration/throw/plumbing). From the FIRST READY commit on (the moment the #226 prepare dispatch lands the owner), the application API/UI cannot read ANY owned environment, and — decisively for the journey — the view is the ONLY application surface exposing `generation`/`state_version`, so every post-READY lifecycle admission (execute/save/release/resume/delete, whose CAS fences need those values) is unreachable through the production surface. Observed evidence: `GET /api/v1/environments/:id → 503 {"code":"unavailable","message":"environment owner projection is not configured"}` (raw/p1-s5-state-samples.json); the UI detail page renders the typed error (screenshots/p1-07-env-detail-typed-error.png). The store-backed routes remain healthy (the authoritative op-poll, checkpoint summary, executions, logs) — that is how the supplementary facts were observed.

Verification that the R1 defects ARE fixed at this head (per the dispatch's rerun focus): (1) real build→READY revision row: s2/s3 PASS (API + UI + registry re-observation + the sqlite runtime_revisions rows); (2) real environment→prepare→terminal: the CREATE op terminalizes `succeeded` with environment_state READY through the REAL agent — proven on the CJ env, the UI env, six negatives setups and the P2 env (8 environments READY with live allocations + runtime owners; owner.materialization_id == the build manifest digest — raw/17-postmortem-sqlite.txt). What replaces the old blocker is defect #3 one step later in the same chain.

## Process inventory (per journey bring-up; pids/ports in the transcripts)

- WSL cj: CP (stack-wsl.mjs, buildSystem with the PRODUCTION build group: RT002 buildx adapter over throwaway registry:2; N001 gate resolverIps=[10.220.53.1]; principal channel; durable fs storage at the shared deployment root; fixed-pool 16cpu/16GiB node), admin (127.0.0.1:48080), agent (node packages/node-agent/src/main.ts REAL entry; ECF_LEASE_ID = the pool node id), dns-fixture (10.220.53.1:53), registry:2 throwaway, buildx builder int001-builder.
- WSL p2: same shape (admin 48081); revision registered through the PRODUCTION `registerPrebuilt` (G1 live) with `requirements {libc: musl}` (retry fix 1).
- Windows loopback (negatives): CP (win-cp.mjs, buildSystem, no build group; Q7 insertPrebuiltReady fixture with requirements — recorded non-claim) + admin (127.0.0.1:18090), both real processes.
- Browser: playwright 1.63.0 chromium headless from the user-level cache on the Windows host, driving the WSL admin via direct mirrored-loopback `http://127.0.0.1:48080`.

## Tuple identity

WSL2 Ubuntu root, kernel 6.18.40.1-microsoft-standard-WSL2, docker 29.1.3, buildx 0.30.1, nft/ip/dig/nsenter present, holder busybox frozen digest sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e, registry:2 throwaway (per-run digest in the transcripts), DNS fixture 10.220.53.1/32 on lo, host provisioning converged by the harness (ip_forward=1 + nft MASQUERADE 10.221.0.0/16), durable fs storage, fixed
