# INT001 Execution Contract — Critical Journey (integration harness + CJ evidence)

> **BOUND — authoritative state.** Bound by zcode-kimi-ctrl-runx-v04 (#195) as pack `v0.4-INT001-37a8c275-E1`
> to `version/v0.4.0@37a8c275cb607d743f8e68732ab7c2acd8d7f3ba`; `PACK_CURRENT` for dispatch `v0.4-INT001-B1`.
> Q1–Q8 resolved (CONTROLLER_ADJUDICATION #110 comment 6010448139); the Q1 composition precondition is
> SATISFIED (PR #221 G1–G5+R2 @615f15fd; PR #223 log ingestion @37a8c275). Any DRAFT/NOT-BOUND wording below
> describes the pre-binding state and is superseded. Journeys trace PRODUCTION composition paths only. The
> builder re-verifies every anchor at 37a8c275 before editing; symbol mismatch => STOP with TASK_PACK_DEFECT.


Status: **DRAFT_NOT_BOUND — advisory only; not a Builder authorization.**
Governing pack: W3-R1 §INT001 (`docs/implementation/v0.4/task-packs/WAVE3-R1.md`, blob `2154a5dcc161fb6e8967c8d1cd53c41975b893d4`).
Analysis base: `version/v0.4.0@970cf1e411b7f788c0a308791c70a1b4d4a59c68` (tree `619f04a4b049fa87d82d9f679612e71dffaa428b`).

INT001 is a **harness concern**: it builds the integration/CJ harness, bounded trusted fixtures and public-safe evidence for the assembled candidate. It performs **zero product-source repair** (INT001-K4). Every expected outcome is frozen (PRD §5/§6/§7/§12; W3-R1 §INT001 Contract); F1 freedom covers harness engineering only.

## 1. The rule that governs every harness line

> The harness contains no product-source change. A product defect found while journeying is **FAIL** and is routed to the owning concern as separately authorized Builder work; the run is repeated on the successor candidate (W3-R1 lines 21, 54). Wiring gaps route to WIR001/owners; INT001 is not a hidden wiring-fix task.

"Product source" = everything under `packages/**` plus root manifests (MANIFEST `read_only_imports`). The harness lives only under `verify/v0.4-int001/**` (+ the CJ plan doc). If a journey seems to require touching a product file to pass, that is Q1-class (a routed seam) or a FAIL — never a local edit.

## 2. What the harness drives (the assembled candidate, real processes)

The CJ and every journey run against the **assembled multi-process stack on the bound candidate**:

```
CP process        packages/cli compose.ts buildSystem(config) -> createControlPlane
                  (composed environment domain: RT003/ALLOC001/ENV002/CHK002/RES001/RES002
                   + ENV003 registry routes + API002 application gateway; capability matrix
                   surfaced as cp.environmentDomain.capabilityStatus)
Admin process     packages/admin createAdminServer (session `ecf_session` + CSRF + Bearer;
                  API002 adapter routes /api/v1/**; UX001 environment pages /environments*;
                  UX002 execution/history pages; ECF_APPLICATION_ASSERTION_SECRET shared
                  with the CP principal channel)
Agent process(es) packages/node-agent main() — REAL entry, env-driven:
                  ECF_GATED_OCI_HOLDER_IMAGE (digest-pinned), ECF_GATE_DNS_PROBE_NAME/_EXPECT_A,
                  fixed-pool identity via signAgentToken; runtime replacement = two sequential
                  agent processes (worker A incarnation, then worker B)
UI toolchain      playwright headless chromium (Windows user-level browsers) driving the
                  admin URL (WSL-exposed via localhost forwarding for the WSL family)
```

Per W3-R1 line 22 the tuple is REAL: Linux/amd64 worker (WSL2 Ubuntu root), configured BuildKit (docker + buildx 0.30.1) + private registry (throwaway `registry:2`), checkpoint storage backing (durable `fs`), compute (fixed pool — no provider claim; Q3), Web UI toolchain. A missing tuple component is **BLOCKED** with command/exit/log, never PASS (INT001-F1); a local/unit/probe PASS never substitutes.

## 3. The CJ step contract (PRD §5; INT001-P1) — every step triple-bound

Each step records **UI observation + API corroboration + underlying fact on the same candidate** (INT001-K1), bound in `steps.tsv` + raw transcripts + screenshots:

| # | CJ step | UI observation | API corroboration | Underlying fact |
|---|---|---|---|---|
| 1 | authorized project context with Dockerfile | `/environments/new` form with context upload | `POST /api/v1/builds/context` → context_ref | CP store build-source row; staging object under durable backing |
| 2 | Dockerfile build/materialization | build status page nonterminal → PUBLISHED | `POST /api/v1/builds` → poll `GET /api/v1/builds/:operationId` to terminal | buildx run + registry push record; RT003 revision row |
| 3 | immutable RuntimeRevision digest | environment detail revision pill | `GET /api/v1/runtime-revisions/:revisionId` | store `runtime_revisions` row: state READY, manifest_digest, publication.complete |
| 4 | Create Environment in Web UI | create form submit → list row CREATING | `POST /api/v1/environments` | ENV002 create claim row + workspace contract |
| 5 | allocate runtime capacity → READY | detail state pill 就绪 | `GET /api/v1/environments/:envId` state READY | allocation record (fixed pool, worker A incarnation) + prepare result |
| 6 | work A in /workspace (dirs, text/binary, exec bit, symlink) + outside-root sentinel | execution view command output | `POST .../execute` + executions/logs | docker exec record inside gated lane; sentinel marker file outside root |
| 7 | manual Save C1 | save button → SAVING → terminal | `POST .../save` → op poll | checkpoint row C1 CURRENT + capture archive/manifest objects + entry count |
| 8 | work B | execution view | execute + logs | second exec record |
| 9 | Release (Save C2 then compute closed) | release button → RELEASING → RELEASED | `POST .../release` | checkpoint C2 CURRENT; allocation closed/absent; worker A incarnation retired |
| 10 | RELEASED visible, compute absent | list/detail pill 已释放 + 未分配 | GET environment | no live allocation for the env; store owner row terminal |
| 11 | Resume on replacement compute | resume button → 恢复中 → READY | `POST .../resume` | allocation on worker B (generation N+1); prepare + restore-install records |
| 12 | C2 restored; A+B present with fidelity; sentinel absent | execution view proves A+B | execute reads back files | tree diff A+B per mode/exec-bit/symlink (K3); sentinel path absent outside root |
| 13 | further work succeeds | execution view | execute → terminal | exec record on generation N+1 |

Digest chain (INT001-K2): job digest executed = environment digest executed = revision manifest digest, each independently re-observed (store row → registry manifest → docker RepoDigests per the NET001-P3 precedent).

**Execution prerequisite (Q1):** steps 2-3 are unreachable at the analysis base (G1: composed `manifest_verifier_unconfigured` — no production build→READY, `registerPrebuilt` also verifier-gated), steps 7/9/11 partially unreachable (G2/G4: real `main()` leaves both checkpoint handlers unregistered with typed reasons; G5: `dispatchCheckpointSaveCapture`/`dispatchReleaseCheckpointCapture`/`dispatchCheckpointRestoreInstall` have no registered production bridge — only the env poll `/v1/agent/environment/poll|results` serves prepare/execute; G3: `resume_worker_identity_unresolved`). Observing those typed reasons during a run is CORRECT product behavior; the frozen CJ PASS requires the Controller to resolve Q1 (option A: authorize the routed owner/S5 follow-ups, bind INT001 after they land). The harness may be built and the unblocked journeys run in the meantime (W3-R1 line 40).

## 4. §7 reuse (INT001-P2) — the gated-OCI job-lane retry design

The job-lane leg is the WIR001-P3 retry under the **BINDING** guidance (#110 comment 6006895116; root cause review 6006863774):

1. **Fixture requirements** — the READY revision fixture (trusted out-of-band `store.insertPrebuiltReady`, Q7) MUST carry `requirements` matching the digest-pinned holder (`busybox`, `libc: "musl"`), else `projectRuntimeRevisionDescription` returns undefined (contracts prefault `libc == null`) → gateway attaches `runtime = null` → the resolver routes the job to the LEGACY path (the exact P3 failure chain).
2. **Gate probe env** — the agent tuple MUST set `ECF_GATE_DNS_PROBE_NAME` + `ECF_GATE_DNS_PROBE_EXPECT_A` for legacy-gate jobs, matching the CP gate intent `resolverIps` and the harness DNS fixture (host-local /32 on `lo`, NET001 real-tuple pattern; never the wildcard :53 — WSL dnsTunneling collision). No probe ⇒ resolver-reachable FAIL (fail-closed by direction).
3. **Driver truth** — drivers print `result.message` (the typed refusal surface), not only `last_error` (P3 printed `error: null` while the typed message existed).
4. **Post-submit capture** — agent logs are tailed AFTER the run reaches terminal state (never pre-submit).
5. **Artifact filter** — holder/workload container evidence filters the REAL label prefix `ecf.net001.*` (e.g. `--filter label=ecf.net001.managed`), not `ecf.owner`.

Plus the digest-chain re-observation and the WSL host-provisioning convergence preflight (sysctl `net.ipv4.ip_forward=1` + nft MASQUERADE for the 10.221.0.0/16 job prefix — main.ts E3-2 makes an unprovisioned host a fatal agent startup).

The environment leg runs the same revision as an Environment command through env-poll prepare/execute on the same tuple; K2 asserts both legs' executed digests equal the manifest digest.

## 5. Negatives (INT001-N1..N10; each records its PRD §6 journey number)

Frozen list from W3-R1 line 44 with the §6 mapping: N1 §6.10 first-Release-without-manual-Save (release-internal Save is the current checkpoint; no work lost); N2 §6.11 Release-Save-failure keeps allocation, not RELEASED; N3 §6.6 Save-during-execution rejected; N4 §6.7 overlapping Save rejected; N5 §6.12+§6.13 corrupt/missing/wrong-checkpoint and no-valid-checkpoint Resume non-READY truthful; N6 §6.14 stale R1 result after R2 rejected; N7 §6.15 viewer mutation denied through UI+API; N8 §6.16 cross-tenant guessed-ID denied through UI+API; N9 §6.18 Delete truth (deleted unusable, shared revision retained, purge pending visible); N10 §6.19 UI never optimistic. Full steps/assertions/tuples in TEST_MATRIX.yaml. Auth negatives run through BOTH the browser session and the machine Bearer channel (W3-R1: "through UI+API").

## 6. Trusted-fixture authority boundary (Q7/Q8)

The harness may, with an explicit recorded non-claim per use: seed a READY revision out-of-band (`store.insertPrebuiltReady` with `requirements`; never as the CJ's step-2/3 real-build substitute); provision fixture users/tenants through the real bootstrap/session path; tamper ONLY fixture-owned checkpoint bytes/paths under the durable fs backing to produce corrupt/missing states (N5) and unwritable op-scoped prefixes (N2). The harness may NOT: edit product code/config of the processes under test beyond documented env/config inputs, register handlers inside product processes, or fabricate store rows that assert PASS facts (checkpoint CURRENT, allocation, owner generation) — those exist only as real product outcomes.

## 7. Failure routing (W3-R1 common rules)

product defect → FAIL, routed to owner (new authorized Builder work), run repeated on the successor candidate; missing tuple component → BLOCKED with command/exit/log (INT001-F1; unit/fake evidence still produced, never claimed as the real tuple); harness under-configuration → class (a) harness gap (WIR001-P3 precedent): fix harness, re-run, cite the root-cause chain; missing dependency → WAITING_DEPENDENCY; contradiction → Controller on #131 (copy #110). FAIL/BLOCKED/NOT_RUN never become PASS. Preserve frozen inputs and original evidence.

## 8. Forbidden scope

Product source repair; weakening expected outcomes; private Hidden validation material; publishing credentials/signed URLs; claims beyond the recorded tuple (no cloud/provider/OSS/production-registry claims — VAL001 scope per W3-R1 §VAL001); reusing v0.3 evidence as v0.4 PASS; merging/self-accepting (Controller accepts; separately authorized integration).
