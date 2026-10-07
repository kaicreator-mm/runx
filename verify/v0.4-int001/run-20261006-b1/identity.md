# INT001 evidence run run-20261006-b1 — identity binding (DC-ID-1)

- run-id: `run-20261006-b1` (dispatch `v0.4-INT001-B1`, issue #131)
- candidate under test (ONE identity for every journey): `f7c6887cc95395f50cf2dce535394899600532cf` (tree `git cat-file commit` recorded below) = `version/v0.4.0` integration base `37a8c275cb607d743f8e68732ab7c2acd8d7f3ba` + the bound INT001 pack commit; the WSL journeys executed the exact same commit in `/root/int001-run/runx` (git bundle clone; `git log --oneline -1` captured in the journey transcripts), the Windows journeys in the worktree at `C:\xDev\kAiCreator\runx\int001-builder`. Zero product-source delta proven post-run (raw/15-np-diff.txt, DC-NP-1).
- pack: `v0.4-INT001-37a8c275-E1` (BOUND; Q1–Q8 adjudicated per #110 comment 6010448139)

## Journey profile (this run)

| Journey | Tuple | Verdict |
|---|---|---|
| INT001-P1 (§5 CJ) | wsl_stack + ui_toolchain | s1 PASS (real context upload through the application API + real UI form); s2–s5 FAIL-ROUTED (two routed product composition defects — see below); s6–s13 NOT_RUN (depend on s5) |
| INT001-P2 (§7 reuse) | wsl_stack | job lane PASS (all five BINDING retry fixes live; terminal Completed exit 0; lane marker through the production artifact channel sha256-matched AND present in job logs — the #222 ingestion fix observable); environment leg FAIL-ROUTED (defect 2); K2 digest chain PASS on the job lane |
| INT001-N1 | wsl_stack | FAIL-ROUTED (needs CJ steps 1–6 → blocked at s2/s5) |
| INT001-N2 | wsl_stack + Q8 fault injection | FAIL-ROUTED (needs s5 + capture wiring; Q8 mechanism implemented in the plan, unexercisable) |
| INT001-N3 | win_loopback | FAIL-ROUTED (needs EXECUTING; supplementary typed refusal recorded) |
| INT001-N4 | win_loopback | FAIL-ROUTED (needs an in-flight Save; supplementary typed refusal recorded) |
| INT001-N5 | wsl+win | FAIL-ROUTED (needs current checkpoint / RELEASED; supplementary typed refusal recorded) |
| INT001-N6 | win_loopback | PASS-partial (wire-level result fence: forged R1-style result → typed stale ack `unknown command identity`, zero state regression); full R1→R2 generation story FAIL-ROUTED (needs Resume) |
| INT001-N7 | win_loopback + ui | PASS (8/8 mutation surfaces refused 403 through BOTH the browser session and the machine Bearer viewer; render-time affordance omission proven; read stays 200) |
| INT001-N8 | win_loopback + ui | PASS (11/11 guessed surfaces 404 not_visible through session AND Bearer; browser navigation renders the 404 page; tenant-B list excludes tenant-A ids) |
| INT001-N9 | wsl+win | FAIL-ROUTED (Delete admission needs idle READY/RELEASED; supplementary typed refusal recorded) |
| INT001-N10 | win_loopback + ui | PASS on reachable states (list+detail pill == API state at matched instants; anonymous redirect; login truth; viewer no-mutation render; build-phase authoritative poll); nonterminal SAVING/RELEASING/RESUMING pills NOT covered (recorded non-claim — needs the defects resolved) |
| INT001-F1 | n/a | forwarding attempts recorded (10-win-preflight.txt); mirrored-loopback direct forwarding then proven LIVE during the journeys (browser legs used it); no component remained unavailable |

## The two routed product composition defects (FAIL-ROUTED records)

1. **VERIFYING → READY has no production caller.** `RuntimeRevisionService.verifyAndCommitReady` (runtime-revisions.ts:513) is called only by tests; the composed application gateway's build routes (`requestBuild` → BUILDING → VERIFYING) never drive verification. A REAL build (buildx → throwaway registry:2 push, backend facts + digest present) stops at VERIFYING forever — `runtime_revisions` stays EMPTY (09-postmortem-cj.txt sqlite facts). Both the API and the real UI observe the same stuck phase (steps.tsv s2 api+ui rows). CJ steps 2–3 unreachable through production composition.
2. **ENV003 prepare/execute intents are never queued.** `EnvironmentAgentRegistry.queuePrepare` (:295) / `queueExecute` (:313) have zero production callers; the gateway's create/execute routes admit the operation but nothing dispatches the intent, so a REAL polling agent receives `{"command":null}` forever (s5 fact row, raw/p1-s5-state-samples.json) and no environment can leave CREATING (P2 env-leg samples). CJ steps 4–13 + every negative needing READY/EXECUTING/RELEASED unreachable.

Both contradict the binding's Q1-SATISFIED premise for the environment legs (the G1–G5+R2 seams themselves ARE live — proven by the P2 job lane: registerPrebuilt verified against the real registry, gated lane executed, artifacts+logs collected). Per EXECUTION_CONTRACT §1/§7 and FAILURE_MATRIX product_defect/routed classes: recorded with exact evidence, never worked around, routed to the owner via the Controller. Symbol-level grep evidence: raw/p1-s5-anchor-grep.json.

## Process inventory (per journey bring-up; pids/ports recorded in the transcripts)

- WSL cj: CP (stack-wsl.mjs, buildSystem; sqlite+fs storage under /root/int001-run/cj/cp-*/), admin (admin-entry.mjs, 127.0.0.1:48080), agent (node packages/node-agent/src/main.ts REAL entry), dns-fixture (10.220.53.1:53), registry:2 throwaway (127.0.0.1:5000), buildx builder int001-builder (docker-container, buildkitd http-registry config).
- WSL p2: same shape (admin 127.0.0.1:48081); revision registered via the PRODUCTION `registerPrebuilt` (G1 live) with `requirements {libc: musl}` (retry fix 1).
- Windows loopback (negatives): CP (win-cp.mjs, buildSystem, no build group; Q7 insertPrebuiltReady fixture with requirements — recorded non-claim, never a CJ substitute) + admin (127.0.0.1:18090), both real processes.
- Browser: playwright 1.63.0 chromium 153.0.8010.12 headless from the user-level cache on the Windows host, driving the WSL admin via DIRECT mirrored-loopback `http://127.0.0.1:<port>` (proven live during the journeys; the relay fallback machinery under harness/lib stays unused-but-committed with its rationale).

## Tuple identity

WSL2 Ubuntu root, kernel 6.18.40.1-microsoft-standard-WSL2, docker 29.1.3, buildx 0.30.1, nft/ip/dig/nsenter present, holder busybox frozen digest sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e, registry:2 throwaway (per-run digest captured in the transcripts), DNS fixture 10.220.53.1/32 on lo (probe.ecf.internal → 198.51.100.10), host provisioning converged by the harness (ip_forward=1 + nft MASQUERADE 10.221.0.0/16), durable fs storage, fixed-pool compute (single agent per journey; the frozen two-worker replacement leg is NOT_RUN with defect 2). Gates host: Windows 10.0.26200 x64, node v24.21.0, pnpm 10.15.1, playwright 1.63.0 (inherited @ecf/admin devDependency).

## Non-claims

No cloud/provider/OSS/production-registry/cold-pull claim (VAL001 scope, Q3). Single-instance nonce store. No cross-machine/portability claim. The Q7 fixture seeding (win_loopback negatives only) is recorded as a harness-authority non-claim. The frozen two-sequential-agent runtime replacement could not run (defect 2) — no replacement claim. N10 nonterminal-state coverage limited to reachable states. Two earlier aborted harness-bring-up attempts observed an intermittent admin→CP `unauthenticated` degradation under cross-run port contention; the definitive runs are clean (all N7/N8 surfaces PASS) and the observation is retained here for honesty (no artifact retained — the affected artifacts were superseded).

candidate tree: `git -C /root/int001-run/runx rev-parse f7c6887^{tree}` → recorded in raw/16-candidate-tree.txt
