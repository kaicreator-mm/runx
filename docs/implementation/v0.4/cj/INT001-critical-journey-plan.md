# INT001 Critical Journey Plan (CJ plan — L3 replacement)

Task INT001 — Critical Journey integration harness (runx #131, dispatch v0.4-INT001-B1).
Pack: `v0.4-INT001-37a8c275-E1` (BOUND; Q1–Q8 adjudicated #110 comment 6010448139).
Candidate: `version/v0.4.0` @ `f7c6887cc95395f50cf2dce535394899600532cf` (base 37a8c275 + bound pack commit).
This document replaces the L3 (W3-R1 §INT001): journey/oracle inventory, per-step UI+API+fact bindings, tuple identities, owner-routing notes, non-claims.

## 1. The one rule that shapes everything

The harness writes ONLY under `verify/v0.4-int001/**` (+ this doc). Product source (`packages/**`, root manifests) is read-only (INT001-K4). A product defect found mid-journey is FAIL-routed with exact evidence; FAIL/BLOCKED/NOT_RUN never become PASS.

## 2. Tuple identities (per family)

| Family | Tuple | Journeys |
|---|---|---|
| `wsl_stack` | WSL2 Ubuntu root (kernel recorded per-run in host.txt); REAL assembled CP (`buildSystem`: production build group = RT002 buildx adapter over throwaway `registry:2` + docker-container builder with buildkitd http-registry config; N001 gate `resolverIps=[10.220.53.1]`; principal channel; durable fs storage; fake/fixed-pool providers) + REAL admin (`createAdminServer`, session/CSRF/Bearer, assertion secret shared) + REAL node-agent (`node packages/node-agent/src/main.ts` unmodified: `ECF_GATED_OCI_HOLDER_IMAGE` digest-pinned busybox, `ECF_GATE_DNS_PROBE_NAME/_EXPECT_A`, `ECF_CHECKPOINT_STORAGE_DIR`, `ECF_STORAGE_DIR` shared with the CP read path); host DNS fixture at `10.220.53.1/32` on `lo`; host provisioning converged by the harness (sysctl `ip_forward=1` + nft MASQUERADE `10.221.0.0/16` — E3-2); holder frozen at `sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e`; registry:2 throwaway digest captured per-run | P1, P2, N1*, N2*, N5*, N6*, N9* |
| `win_loopback` | Windows multi-process loopback (API002-P4 topology): REAL CP (`buildSystem`, no build group; Q7 fixture revision via `insertPrebuiltReady` + `requirements`, recorded non-claim) + REAL admin on 127.0.0.1; session/CSRF + machine Bearer; playwright headless chromium direct | N3*, N4, N7, N8, N9*, N10 |
| `ui_toolchain` | playwright 1.63.0 (inherited `@ecf/admin` devDependency — Q7; NO new dependency), headless chromium from the user-level browser cache (`%LOCALAPPDATA%/ms-playwright`; never the workspace) | all UI legs |

(*) see §5 — at this candidate several frozen scenarios cannot reach their required environment states; those journeys record FAIL-ROUTED with the actual typed observations.

### Browser transport note (recorded honestly)

The pack's Q6-A topology is "playwright on the Windows host drives the WSL-exposed admin via WSL2 localhost forwarding". On THIS host the WSL2 mirrored-mode Hyper-V firewall blocks BOTH Windows→WSL and WSL→Windows IP flows (verified in preflight artifacts `08-*`/`10-*`; changing it requires admin rights). The harness therefore carries the SAME HTTP bytes from the Windows browser to the WSL admin over the `wsl.exe` stdio channel (`harness/lib/relay.mjs` + `relay-inner.mjs`, multiplexed TCP over one persistent child): the browser still runs on the Windows host against a `http://127.0.0.1:<port>` URL, the admin under test is still the WSL stack's real process, and the UI under test is unmodified. The forwarding-specific claim is recorded as a non-claim; the direct-forwarding attempts are recorded as INT001-F1 evidence. The Windows-loopback family needs no relay (direct 127.0.0.1).

## 3. P1 — the 13-step CJ (PRD §5) and its K1 triple bindings

Every PASS step binds UI observation (screenshot + data-attribute assertion) + API corroboration (route, status, DTO field) + underlying fact (store row / digest / docker record) on ONE candidate; rows land in the run's `steps.tsv` (`journey, step, leg(ui|api|fact), verdict, detail`) with raw artifacts under `raw/`.

| Step | UI binding | API binding | Fact binding |
|---|---|---|---|
| 1 context upload | `/environments/new` `form[data-create-form]`, `#context-b64` submit | `POST /api/v1/builds/context` → `context_ref`,`context_hash` | content-addressed tenant-scoped storage key consumed by the s2 build source |
| 2 build | build status page `[data-build-phase]` → PUBLISHED | `POST /api/v1/builds` → `operation.result.manifest_digest` | buildx→registry:2 push; independent `GET /v2/<ns>/.../manifests/<digest>` (registry-served digest) |
| 3 revision | revision pill `[data-revision-state=READY]`,`[data-revision-digest]` | `GET /api/v1/runtime-revisions/:id` state/digest/publication | revision digest == build digest == registry digest (K2 chain start) |
| 4 create env | create form → list/detail `data-state=CREATING` | `POST /api/v1/environments` ADMITTED | ENV002 create claim + fixed-pool allocation record |
| 5 READY | detail pill `data-state=READY` | `GET environment` state | allocation on worker A + prepare result |
| 6 work A | execution view output | `POST .../execute` + executions/logs | gated-lane exec record; sentinel outside root |
| 7 Save C1 | save button → SAVING → terminal | `POST .../save` + op poll | checkpoint C1 CURRENT + archive/manifest objects + entry count |
| 8 work B | execution view | execute + logs | second exec record |
| 9 Release | RELEASING → RELEASED | `POST .../release` | C2 CURRENT; allocation closed; incarnation retired |
| 10 RELEASED visible | pill 已释放 + 未分配 | GET environment | no live allocation |
| 11 Resume | 恢复中 → READY | `POST .../resume` | generation N+1 on worker B; prepare + restore-install |
| 12 fidelity | readback execution view | execute reads files | A+B tree diff per mode/exec-bit/symlink; sentinel absent (K3) |
| 13 further work | execution view | execute terminal | exec record on generation N+1 |

### The discovered composition defect (P1 steps 5–13)

Anchor verification at the candidate found (repo-wide, symbol-level): **`EnvironmentAgentRegistry.queuePrepare` (environment-agent-registry.ts:295) and `queueExecute` (:313) have ZERO production callers** — the API002 application gateway's `handleEnvironmentCreate`/`handleExecute` admit CREATE/EXECUTE (store claim + allocation) but never queue the ENV003 intent, and no CP loop dispatches one. A REAL agent polling `/v1/agent/environment/poll` receives `null` forever and the environment never leaves `CREATING`, so steps 5–13 (and every frozen scenario needing READY/EXECUTING/RELEASED) are unreachable through production composition at this candidate. Per EXECUTION_CONTRACT §1/§7 this is recorded as a **product composition defect routed to the owner** (environment dispatch wiring; WIR001/ENV003/owners), evidenced by the triple (API state samples + agent wire probe + symbol grep) in the P1 run — never worked around (no in-process handler registration, no fabricated rows). The binding's Q1-SATISFIED premise ("the Critical Journey is reachable through production composition") is contradicted by this gap for the environment legs; the G1–G5+R2 seams themselves are live (P2 job lane proves G1/G2 live end-to-end).

## 4. P2 — §7 reuse (K2 digest chain)

Job lane = the WIR001-P3 retry under the BINDING guidance (#110 comment 6006895116); DC-RT-1 checklist row cites the comment: (1) fixture `requirements {libc: musl}` at `registerPrebuilt` (production service, real-registry verification); (2) agent env `ECF_GATE_DNS_PROBE_NAME/_EXPECT_A` matching `resolverIps` + fixture; (3) driver prints `result.message`; (4) agent logs captured POST-submit; (5) docker filter `label=ecf.net001.managed`. Terminal Completed + exit 0 + lane marker artifact sha256 match; digest chain revision→job→RepoDigests. Environment leg: same revision through `POST /api/v1/environments` + execute — FAIL-ROUTED at CREATING (the §3 defect).

## 5. N1–N10 per-oracle plan (PRD §6 numbers recorded)

| Oracle | §6 | Tuple | Plan at this candidate |
|---|---|---|---|
| N1 first-Release-without-Save | 6.10 | wsl | needs CJ steps 1–6 → FAIL-ROUTED at s5 (defect §3); recorded with the release-admission typed observation |
| N2 Release-Save-failure | 6.11 | wsl | needs s5 + capture wiring → FAIL-ROUTED (defect §3); Q8 mechanism (unwritable op prefix) implemented in fixtures authority notes but unexercisable |
| N3 Save-during-execution | 6.6 | win_loopback | frozen scenario needs EXECUTING → FAIL-ROUTED; supplementary: typed state-gate refusal observed on the CREATING env |
| N4 overlapping Save | 6.7 | win_loopback | frozen scenario needs an in-flight Save → FAIL-ROUTED; supplementary typed refusal recorded |
| N5 corrupt/missing/wrong-checkpoint Resume | 6.12+6.13 | wsl+win | variants need real checkpoint/RELEASED states → FAIL-ROUTED; supplementary: resume admission typed refusal; tamper helpers documented (fixture authority) |
| N6 stale R1 result after R2 | 6.14 | wsl+win | wire-level result fence asserted (forged result → typed stale ack, zero state regression) = PASS-partial; full R1→R2 generation story FAIL-ROUTED (defect §3) |
| N7 viewer cannot mutate | 6.15 | win_loopback | FULL: browser-session render-time omission + direct POST 403 across create/build/execute/save/release/resume/delete/context; machine Bearer viewer same |
| N8 cross-tenant guessed IDs | 6.16 | win_loopback | FULL: tenant-B session+Bearer+browser across env/operations/checkpoint(+artifact)/executions(+logs)/revision(+evidence)/mutations — 404 not_visible, never 200-with-data |
| N9 Delete truth | 6.18 | wsl+win | needs idle READY/RELEASED for admission → FAIL-ROUTED; supplementary: delete admission typed refusal; shared-revision retention recorded as fixture fact |
| N10 UI never optimistic | 6.19 | both | render-mapping assertions on REACHABLE states: build phase pills (BUILDING→PUBLISHED authoritative poll), CREATING list/detail pills == API at matched instants, login/redirect truth, viewer no-mutation render, typed error renders. Nonterminal SAVING/RELEASING/RESUMING pills need the defect resolved — recorded non-claim |

F1: per-component BLOCKED records with command/exit/log for anything unavailable (forwarding evidence included); unit/fake evidence never claimed as the real tuple.

## 6. Harness layout (the deliverable)

`verify/v0.4-int001/harness/` — `lib/` (stack-wsl, admin-entry, win-cp, dns-fixture, relay+relay-inner, api, pw, evidence), `ui/` (cj.spec, negatives.spec), `drivers/` (cj-drive, reuse-drive, neg-win-drive), `run-wsl.sh`, `run-win-negatives.sh`. No vitest project added inside `packages/*`; harness runs as node scripts + playwright specs against REAL processes.

## 7. Evidence convention (Q4)

Per-run `verify/v0.4-int001/run-<date>-b1/`: `identity.md` (candidate SHA/tree × process inventory (pids/ports/db paths) × tuple identity × journey profile), `commands.tsv`, `steps.tsv`, `raw/*.json|txt` + `.exit`, `screenshots/*.png`, `SHA256SUMS` over committed blob bytes, `host.txt` (tuple + non-claims). Sanitizer gate (DC-SAN-1) before commit: no bootstrap passwords, assertion secrets, agent tokens, session cookies or signed URLs in committed artifacts; the EOL-only rewrite of `packages/network/test/__snapshots__/gateway-config.test.ts.snap` is restored post-gate and never committed.

## 8. Non-claims

- No cloud/provider/OSS/production-registry/cold-pull claim — VAL001 scope (Q3). Runtime replacement on the local fixed-pool tuple only (and at this candidate unproven — defect §3).
- Single-instance nonce store (API002 binding carried unchanged).
- Provider legs, production registry cold pull, full repeated N001 OCI matrix: VAL001.
- The browser-leg transport is the harness relay (§2), not WSL2 IP localhost forwarding; the forwarding attempts are recorded as F1 evidence. No claim that direct forwarding worked.
- Q7 fixture seeding (`insertPrebuiltReady` + `requirements`) used ONLY for the win_loopback negatives and never as a CJ build substitute; every use recorded as a non-claim.
- G1 is proven LIVE by the P2 lane (production verifier against the real registry); the P1 build steps 1–4 prove the composed build admission + real buildx execution through the application API + UI.
