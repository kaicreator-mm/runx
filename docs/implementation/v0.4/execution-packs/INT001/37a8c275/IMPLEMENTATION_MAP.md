# INT001 IMPLEMENTATION MAP — PREPARATION DRAFT (base 970cf1e4)

Status: DRAFT_NOT_BOUND. All product anchors verified at `version/v0.4.0@970cf1e411b7f788c0a308791c70a1b4d4a59c68` (tree `619f04a4b049fa87d82d9f679612e71dffaa428b`). **Symbol-level identity is the anchor of record; line numbers are navigation aids.** At bind the Controller re-verifies every anchor against the live tree — a Q1-A successor candidate specifically changes `composition.ts`, `main.ts` and `environment-agent-registry.ts` (the G1..G5 seams); symbol mismatch => STOP TASK_PACK_DEFECT.

INT001 writes NOTHING in `packages/**`. Every anchor below is a **drive/observe point for the harness**, not an edit point.

Legend: **[D]** harness drives it (input surface) · **[O]** harness observes it (assertion surface) · **[G#]** routed composition seam reachable through this anchor (Q1).

---

## 1. Product anchor inventory (read-only)

### 1.1 Control plane / composition

| Anchor | Fact at 970cf1e4 | Harness use |
|---|---|---|
| `packages/cli/src/compose.ts:238` `buildSystem(config, opts)` | assembled composition root; `:276-282` creates the CP with providers/storage; `:288-292` surfaces the capability matrix as warnings | **[D]** CP process entry config (gate, principalChannel secret, fs storage, fixed pool, tuning); **[O]** warning inventory = tuple honesty record |
| `packages/control-plane/src/composition.ts:211-217` buildReason chain | terminal reason `manifest_verifier_unconfigured` when build+storage+registry configured | **[O]** **[G1]**: expected observation; CJ steps 2-3 BLOCKED until Q1 |
| `composition.ts:258-264` `RuntimeRevisionService` construction | backend/verifier are typed disabled surfaces | **[G1]** registerPrebuilt also verifier-gated (`runtime-revisions.ts:555-622`, verify at `:565`) |
| `composition.ts:288-296` `runtimeRegistry` lookup | READY match by exact repository+manifest_digest, projection via `projectRuntimeRevisionDescription(record, tenant)` | **[O]** K2 digest observation; **[D]** the P2 job submits `repository@digest` matching this projection |
| `composition.ts:336-350` CHK002/RES001/RES002 services | composed (durable-gated handoff to the API002 gateway `:357-381`) | **[O]** save/release/resume admission surfaces |
| `composition.ts:241-245,372-374` resumeWorker | always-throwing fail-closed resolver `resume_worker_identity_unresolved` | **[O]** **[G3]**: API002 resume refuses `unavailable` until Q1 |
| `packages/control-plane/src/application-gateway.ts:976-988` save | `checkpointSave.claim` (Tx1) → operation returned; capture dispatch is the caller-of-registry's responsibility | **[D]** `POST /api/v1/environments/:id/save`; **[G5]** capture delivery |
| `application-gateway.ts:990-1022` save_then_release | `release.release(...)` awaits the registry dispatch internally | **[D]** release route; **[G5]** |
| `application-gateway.ts:1024-1046` resume_current | resumeWorker gate at `:1027-1028`, then `resume.resume` | **[D]** resume route; **[G3]/[G5]** |
| `packages/control-plane/src/environment-agent-registry.ts:261-296` `poll()` | serves prepare/execute intents to capable agents (capability satisfied at `:271,:286`) | **[O]** the ONLY composed CP↔node command wire; environment execution rides it today |
| `registry:421-431` `registerRoutes` | exactly `/v1/agent/environment/poll` + `/v1/agent/environment/results` | **[O]** N6 replay surface (results route) |
| `registry:443-450` `registerCheckpointSaveCaptureHandler`, `:525-534` `dispatchCheckpointSaveCapture` (+ `:546+` release variant, `:656+` resume-prepare, `:781+/:886+` restore-install) | one-time process-local handler registrations; unregistered ⇒ typed `unavailable` | **[G5]**: no production bridge exists; `checkpoint-save.ts:240` (queue), `release-orchestration.ts:382-384` (await), `resume-orchestration.ts:564-565` (await) |
| `packages/control-plane/src/store/migrations.ts` | ordered additive registry (WIR001-K2) | **[O]** v0.3-DB startup fact for identity.md (db provenance) |
| `store/sqlite.ts` `insertPrebuiltReady` (via `RuntimeRevisionRecordSchema.parse` seed, WIR001-P3 precedent `p3-cp.mjs:40-58`) | trusted out-of-band seeding seam | **[D]** Q7 fixture authority for P2/negatives (with `requirements`; recorded non-claim) |

### 1.2 Node agent

| Anchor | Fact at 970cf1e4 | Harness use |
|---|---|---|
| `packages/node-agent/src/main.ts:270` `main(env, argv, ports={})` | REAL entry; direct execution runs with NO ports | **[G2]/[G4]**: `wireEnvironmentRunnerHandlers` (`:382-397`) emits `checkpoint_put_authority_unavailable` / `runtime_revision_lookup_unavailable` (constants `:163-164`) — the P3 transcript lines |
| `main.ts:299-307` host provisioning | unprovisionable host = fatal startup (E3-2: ip_forward + MASQUERADE 10.221.0.0/16) | **[D]** harness preflight converges the host BEFORE agent start |
| `main.ts:308-323` gate boundary + `dnsProbeFromConfig` | `ECF_GATE_DNS_PROBE_NAME/_EXPECT_A` compose the probe; absent ⇒ resolver topology refuses fail-closed (`gate-runtime.ts:866-875`) | **[D]** BINDING retry fix 2 |
| `main.ts:324-356` JobRunner + `revisionLane: revisionBackedJobLane()` | assignment carries `runtime` projection ⇔ revision-backed (A1 lane) | **[O]** P2 job-lane discriminator |
| `main.ts:357-397` EnvironmentRunner | constructed only when `ECF_GATED_OCI_HOLDER_IMAGE` set; polls via `EnvironmentHttpTransport` | **[D]** P2 environment leg + CJ execution steps |
| `packages/node-agent/src/oci-gated-runtime.ts:145` `DEFAULT_LABEL_PREFIX = "ecf.net001"` | lane container labels | **[O]** retry fix 5 filter |
| `packages/node-agent/test/oci-gated-runtime.real-tuple.test.ts:67-105` | recorded tuple constants + tiny DNS fixture (dedicated `/32` on `lo`, never wildcard :53 — WSL dnsTunneling collision) | **[D]** the harness DNS fixture copies this pattern (fixture IP `10.220.53.1`, probe name `probe.ecf.internal`, expectA `198.51.100.10`) |
| `packages/network/src/gate-runtime.ts:274-279,866-908` | probe semantics: dig exit 0 + ≥1 answer + expectA match | **[O]** probe PASS criteria |

### 1.3 Admin (UI + application API)

| Anchor | Fact at 970cf1e4 | Harness use |
|---|---|---|
| `packages/admin/src/application-api.ts:517-632` `registerApplicationApiRoutes` | full operator surface: environments CRUD, execute, executions, logs, save, release, resume, delete, operations poll, checkpoint(+artifact), builds/context, builds, runtime-revisions(+evidence) | **[D][O]** the API corroboration leg of every K1 triple |
| `packages/admin/src/server.ts:556-586` login/session (`ecf_session` cookie), CSRF on mutations; `users.ts:179-183` fail-closed bootstrap | `ECF_ADMIN_BOOTSTRAP_PASSWORD` required on fresh DB | **[D]** browser login + user/role provisioning (viewer/operator, tenants); value never committed |
| `packages/admin/src/ui/environment-pages.ts:542+` | `/environments` list, `/environments/new` (context upload → build → create), detail with build status; lifecycle forms `:266-268` (save/release/resume POST + CSRF + admission-disabled rendering) | **[D]** the browser journey path; **[O]** `data-*` attributes per the UX001 state-mapping note |
| `packages/admin/src/ui/execution-pages.ts:565+` | execution view + history; execute form `:334` (`/environments/:id/execute`) | **[D]** work A/B and fidelity readback legs |
| `packages/admin/test/ui-browser-p1p2.test.ts:312-333` | two-process loopback precedent (CP app + admin app listening; DIRECTLY-constructed CP services) | topology pattern only — INT001 replaces the direct construction with the assembled `buildSystem` stack (K1 same-candidate requirement) |

### 1.4 Prior harness assets to reuse (read-only inputs, copied into the INT001 harness with attribution)

| Asset | Reuse |
|---|---|
| `verify/v0.4-wir001/run-20261005-b1/harness/p2-cp-entry.mts`, `p2-agent-entry.mts`, `p2-drive.mjs`, `cp-signer.mjs`, `run-p2-smoke.sh` | Windows loopback launcher/driver/signer skeleton; port-preflight; cleanup trap |
| `.../harness/p3-cp.mjs`, `p3-drive.mjs`, `run-p3.sh` | WSL tuple launcher + seeding + agent env assembly — RETRY-FIXED copies (the five #110 6006895116 fixes; DC-RT-1) |
| `verify/v0.4-api002/run-20261005-b1/harness/p4-*.mts/mjs` | two-process loopback + assertion-channel env plumbing |
| `verify/v0.3-int001/evidence/<run>/identity.md`+`commands.tsv`+`raw/` | evidence bundle convention (Q4) |
| `verify/v0.4-ux001/run-20261006-b1/` (06-browser-p1p2.txt, screenshots/, state-mapping-note.txt) | playwright invocation shape (user-level browsers), screenshot naming, UI state-mapping evidence format |

## 2. Harness write set (Q5 default; W3-R1 allowed write set)

```
verify/v0.4-int001/
  harness/                         # PR-reviewed harness code (THE deliverable)
    lib/
      stack-wsl.mjs                # CP entry: CliConfigSchema+buildSystem, listen :0, identity JSON line
      stack-win.mjs                # loopback CP entry (P2 smoke skeleton)
      admin-entry.mjs              # createAdminServer from env (assertion secret, bootstrap pw), listen
      agent-env.sh                 # assembles agent env (token, holder, dns probe, workdir) around
                                   #   `node packages/node-agent/src/main.ts`  — the REAL entry, unmodified
      dns-fixture.mjs              # UDP A-record responder bound to a dedicated /32 on lo (NET001 pattern)
      pool.mjs                     # POST /v1/pool/nodes + signAgentToken minting (p3 pattern)
      fixtures.mjs                 # Q7/Q8 trusted fixtures: insertPrebuiltReady(+requirements),
                                   #   context tar builder, user/tenant provisioning, tamper helpers
      signer.mjs                   # admin assertion mirror (cp-signer.mjs precedent) for machine legs
      evidence.mjs                 # identity.md/commands.tsv/steps.tsv writer + SHA256SUMS + sanitizer
    ui/
      cj.spec.mjs                  # playwright: P1 browser legs (login → create → build → env → work → save → release → resume)
      negatives.spec.mjs           # N7/N8/N10 browser legs
    drivers/
      cj-drive.mjs                 # P1 orchestration: process bring-up, step sequencing, triple capture
      reuse-drive.mjs              # P2 (job lane w/ 5 retry fixes + environment leg + digest chain)
      neg-n1..n10.mjs              # negative drivers (one per oracle; isolated tmp state each)
    run-wsl-cj.sh                  # WSL launcher (host converge, registry:2, dns fixture, stack, driver, teardown)
    run-wsl-reuse.sh               # P2 launcher (retry-fix checklist echo)
    run-win-negatives.sh           # loopback family launcher
  <run-id>/                        # evidence bundles (Q4): identity.md, commands.tsv, steps.tsv,
                                   #   raw/*.txt|exit, screenshots/*.png, SHA256SUMS, host.txt
docs/implementation/v0.4/cj/INT001-critical-journey-plan.md   # CJ plan (replaces L3)
```

No vitest project is added inside `packages/*`; the harness runs as node scripts + playwright specs against REAL processes. The five house gates still run on the candidate before evidence (validation_profile).

## 3. Tuple topology per family

- **WSL family (P1, P2, N1, N2, N5, N6, N9, N10-full)**: WSL2 Ubuntu root; per-run tmp roots (`mktemp -d`) for db/storage/agent workdirs; fixed-pool node(s) registered per run; agent A stopped before Resume (replacement = agent B with a fresh incarnation — RES002 two-worker structural boundary); registry:2 throwaway on a free port; DNS fixture at `10.220.53.1/32` on `lo`; CP gate `resolverIps: [<fixture IP>]`; admin exposed on 127.0.0.1 → Windows playwright via localhost forwarding.
- **Windows loopback family (N3, N4, N7, N8, F1 legs)**: two real processes (CP + admin) on 127.0.0.1 ephemeral ports (P4 topology); no gated execution; browser optional per oracle.
- **Cross-family isolation**: FAIL-9 rule — no shared mutable tuple state; sequential journeys only.

## 4. Known drift surfaces (bind-time re-verification)

1. Any G1..G5 follow-up merge rewrites `composition.ts` / `main.ts` / `environment-agent-registry.ts` anchors and SHOULD flip the corresponding `blocked_by` rows to executable — the Controller updates Q1 status at bind, not the Builder.
2. `application-api.ts` route additions (post-UX002) extend the N7/N8 guessed-surface list — re-inventory at bind.
3. `agent-env.sh` env names are frozen by `AGENT_ENV_MAP` (`node-agent config.ts`); a new required env for the gated path (Q1 follow-up) must be added to the harness env assembly, never defaulted silently.
4. Playwright version/browser path: record per-run in host.txt; never commit browsers or passwords (DC-SAN-1).
