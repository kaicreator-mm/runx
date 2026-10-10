# runx v0.5.1 — Console Task DAG R0

Status: DRAFT / independent review NOT_RUN / DAG Freeze NO / Builder dispatch NOT_AUTHORIZED. Controller Issue #258. This is a planning document: node IDs are not yet implementation Issues. Task Issues, L3/Task Packs and Builder claims require independent DAG review plus separate owner Task DAG Freeze.

## 1. Frozen evidence

- Product successor: version/v0.5.1@eecb1d7229d7be6308ca165f1468ec8adebbb48c; amendment blob 59ecd1a8a995633be97148e3fb619ea87c89bd7f; original PRD blob bb7edb90a00d89c9e3302475ce16cbf1873e362b.
- Frozen L2 checkpoint: version/v0.5.1@367897e23d63489a0625132c2aceec9a8679c555; record docs/implementation/v0.5.1/L2-FREEZE-v0.5.1.md blob ddea1fcd017c69f265c3ab5df8b2e88ef138e573.
- Reviewed L2 source: PR #245 exact HEAD 2a7003367ebc6f5cfa025b13bcaa588a17f459e5, tree 4b317205ee1deea20936501c39fb0cae0bcce099; integrated R2-D blob f2e43371999d9a83a4cf2e528172a3e83e6174dd via f056e418a1ac823caef0d1fd45fa25bab09a5e19.
- Fresh review #256@6095916545: PASS_FOR_L2_FREEZE, P0=0/P1=0/P2=1. Frozen reviewer P2 disposition: final L2 §§8–9 override tentative §3; immutable API001 S0, separately typed signed successor; atomic Job+binding+retained reference; reference release disabled by default until CP-owned verified proof.
- ADS 4.0.0 revision 88aa35a6ac6ceec859c7c1d9114828873842c0c5 and .dev-standard/PROJECT_OVERRIDES.md. Production source baseline main@d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6; version integration is a separate docs baseline, not proof code exists.
- #246 H-U01 FAIL (18/18, successful falsification of unsafe A); #252 H-U02 PASS (28/28 real Admin HMAC/Fastify, fake Job effect); #253 H-U03 PASS (29/29 real SqliteStore/Job/Revision, unmerged SPIKE code, NOT actual retention-proof producer); #254 WSL Ubuntu real-host READY, NOT CJ02 E3.
- One effective tenant per deployment. #242 historical/security open, but v0.5.1 mandatory gate is ST-SEC01, not a new general two-tenant SaaS campaign. CJ02 full real Dockerfile→registry→READY Revision→signed Job→worker terminal/logs is non-waivable.

## 2. Directed graph, waves and merge admission

W0 independent: C01 successor typed contract; T01 deployment-effective tenant config; U01 six-menu SSR navigation; U02 truthful read projections.

W1 parallel after individual dependency: K01 CP Store/Job atomic binding (after C01); S01 Admin target/role/CSRF/secret security (after T01); D01 private CP deployment profile (after T01, serial CLI-file ownership).

W2: C02 CP signed successor endpoint (after C01, K01, T01); A01 Admin successor facade (after C01, C02, S01, T01); U03 SSR create-workload view (after U01, A01).

W3: W01 centralized CP/Admin/CLI composition and route wiring (after K01, C02, A01, U01, U02, U03, S01, D01).

W4 independent validators: Q01 ST-SEC01 (after W01), Q02 real SSR/mobile/no-JS browser (after W01), Q03 real Dockerfile→Job→Worker CJ02 on WSL (after W01 and D01).

W5: Q04 full/hidden/fresh Validation, packaging, release qualification (after Q01/Q02/Q03).

A dependency requires an actual authorized reviewed/merged source baseline or immutable compatible Contract checkpoint, not simply another Agent's local worktree. The graph has no cycles. Four W0 Local builders can run concurrently after DAG Freeze and Task Pack admission, then disjoint W1 work, dependent W2, W3 integration, and three parallel W4 validators. One concern, one PR. Shared central files only W01; adjust claims JIT if observed ownership differs.

## 3. Node contracts and low-cost implementation references

Every eventual implementation Issue must supply five executable slots: Tests → Contract → Implementation → Failure Handling → Reference, along with exact worktree, allowed file writes, dependencies, commands, negative oracles, raw evidence destination and PR review/merge rule. The following are minimum required task inputs, not execution permission.

### C01 — Separate JobFromRevision typed successor contract (W0)

Deps none. Owner packages/contracts/src/job-from-revision.ts NEW, focused tests and its scoped package export. Frozen packages/contracts/src/application-api.ts is READ_ONLY. Tests: revision_id and idempotency_key, required existing ComputeRequirement/ExecutionSpec, optional NetworkSpec/StorageRefs, canonical defaults/replay, unknown keys/tenant/runtime/image/digest/role rejected; legacy S0 byte-identical. Contract: typed dedicated versioned signed Job request/result/typed failure, immutable runtime from CP only. Implementation: schemas, canonical input helper and tests, not route. Failure: invalid/forged payload rejected before effects. Reference: frozen L2 §8 A02/§9 F255-02, #252 report, existing packages/contracts/src/job.ts.

### T01 — CLI deployment-effective tenant identity (W0)

Deps none. Owner bounded packages/cli/src configuration/bootstrap modules (exact files pinned in later Task Pack), not Admin/CP handler internals. **T01 owns initial tenant config parsing/bootstrap port only; CP config.ts, composition.ts, server.ts and final cli/src/compose.ts / commands/admin.ts cross-service handoff are explicitly W01-owned, to avoid an unbound production source seam.** Tests: explicit tenant, permitted fresh default, mismatch in persisted legacy user/token/runtime, stable reboot, deployment ID is not tenant, no foreign auto-retag. T01 validates the configured tenant at its own port; real CLI→CP propagation and verifier registration are downstream W01 tests, not claimed complete by config-only unit tests. Contract: one immutably configured tenant across CLI→Admin→CP. Implementation: config+bootstrap injection port; leave target guard wiring for S01/W01. Failure: mixed historic rows fail closed with diagnostic or block startup as needed. Reference: Product Amendment §2/§3 and L2 §4.

### U01 — Six-menu SSR navigation (W0)

Deps none. Owner packages/admin/src/pages.ts plus scoped CSS/nav tests, NO server.ts or API handler writes. Tests: six exactly 概览/负载/资源/环境/集成/设置, nested submenu under proper root, existing GET deep links and POST actions preserved, focus/keyboard and no-JS. Contract: presentation only, not persistent Workload/Environment state. Implementation: nav markup and active/menu projection. Failure: unauthorized/unknown cannot appear as successful job state. Reference: L2 R1 §10 matrix, frozen PRD, existing pages.ts.

### U02 — Truthful status/resource projections (W0)

Deps none. Owner NEW packages/admin/src/ui/console-observations.ts (or one dedicated read projector) and tests, not pages.ts/server.ts/CP store. Tests: KNOWN vs EMPTY vs UNKNOWN vs UNAVAILABLE vs DENIED vs STALE; partial local-only storage walk, unreachable gateway not healthy, absent reuse observation not 0 bytes/hits, NodeImage != RuntimeRevision; provider configured ≠ available. Contract: scoped source+time+provenance read projection; no invented persistent DTOs. Implementation: pure status/projection service. Failure: unavailable and missing observations are explicit. Reference: L2 R1 §§10/12, #250 advisory.

### K01 — CP atomic Revision→Job+binding+reference owner (W1)

Deps C01. Owner packages/control-plane/src/store/sqlite.ts, src/store/schema.ts, src/jobs.ts and dedicated real SQLite tests; CP gateway/api route forbidden. Tests: READY/platform-verified own Revision→one Queued Job+unique binding+retained ref in one BEGIN IMMEDIATE; duplicate exact intent created=false/no dispatch, changed command/compute/network/side effects/revision conflicts, legacy same-key unbound conflict; foreign, JSON/column drift, rollback after partial insert, file reopen/lost ACK and no nested transactions. Mandatory real negative: ref release default disabled even if terminal job, job.lease_id=null, caller string 'artifacts_and_diagnostics_released', or sticky uncertain — zero ref deletion/purge promotion. Contract: persisted immutable fingerprint and one Job↔Revision authority. Implementation: Store-owned transaction + compatible JobService call, NOT wholesale merge of #253 SPIKE. Failure: unknown/retry/retention conservatively retain, typed refusal, no second scheduler. Reference: L2 §§8–9 D-REF-01, #253 E2 report and #255 failing release finding.

### S01 — Admin target/role/token/CSRF/secret authorization (W1)

Deps T01. Owner Admin auth/target-guard/token/audit modules **plus the existing packages/admin/src/ui/environment-pages.ts tenant selector/query surface and focused tests**. Remove/hard-disable all Console tenant-switch UI/foreign-tenant query forwarding; bind the page to the single configured deployment tenant. Explicitly reserve legacy user/token form tenant controls at packages/admin/src/server.ts:2266–2438 and affected sensitive handlers for S01's **exclusive pre-W01 security patch window**, then merge S01 before W01 may modify server.ts. No nav module or new Job facade. Tests: same-tenant viewer/operator/admin positives/negatives, CSRF, foreign historical rows, guessed ID GET/POST, Job cancel, Lease release, WebSSH, agent credentials, Woodpecker token/no-echo, opaque failure never 0. **F260-02 negative:** GET /environments shows no tenant selector; GET /environments?tenant=foreign&audit_reason=x cannot expose foreign rows or allow mutation, even for admin; authorized same-deployment read works, frozen S0 is byte-identical. Legacy user/token creation/update inputs cannot assign foreign tenant. Contract: effective deployment tenant + per-object current owner and state checks before effect. Implementation: reuse actual AdminStore session/role/CSRF, no new IAM and no CP bearer-as-user. Failure: forbidden/unavailable → zero privileged CP mutations. Reference: L2 §4, Product ST-SEC01, #249 advisory.

### D01 — Private CP service-plane deployment posture (W1)

Deps T01. Owner bounded CLI service configuration/deployment profile and new verify/v0.5.1-cp-ingress/ fixtures; T01 CLI write set must merge first. **Do not edit CP server/config/composition or central CLI compose.ts/commands/admin.ts in D01**; D01 proves the profile/measurement design and hands exact composition requirements to W01. Tests: listener/firewall external anonymous CP GET/POST denied in qualified profile, trusted Admin/worker positive, unconfigured/unsafe public profile NOT_QUALIFIED, process-local nonce restricted to one active verifier. Contract: explicit topology, not default loopback assumption. Implementation: limited wiring/config/probe, not general cluster nonce service. Failure: no public unprotected sensitive service; fail qualification with evidence. Reference: L2 §4, #254 WSL host readiness, #249.

### C02 — CP versioned HMAC successor endpoint (W2)

Deps C01,K01,T01. Owner NEW packages/control-plane/src/job-from-revision-endpoint.ts + tests, defer central packages/control-plane/src/api.ts registration to W01, frozen S0 gateway action enum/matcher unchanged. Tests: genuine signer/verifier, path/body/method/subject/role/nonce/tenant/operation-key tamper, duplicate/replay, no static CP bearer identity; positive delegates K01 exactly once. Contract: dedicated versioned typed internal invoke. Implementation: narrow CP handler reusing real HMAC and K01, no copied Job state machine. Failure: typed invalid/not_visible/forbidden/unavailable, 0 mutation. Reference: L2 §8 A02, #252 real HMAC 28/28 (research effect fake).

### A01 — Admin signed Job-from-Revision facade (W2)

Deps C01,C02,S01,T01. Owner NEW packages/admin/src/job-from-revision-api.ts + tests, defer central server.ts registration to W01. Tests: session operator+CSRF, machine Bearer, verified subject and single deployment tenant; foreign admin ?tenant=foreign rejected before signing, no unsigned query/OCI digest, no secrets echoed, legacy API002 unaffected. Contract: new POST /api/v1/jobs/from-revision forwards trusted typed assertion and reports Job accepted not terminal. Implementation: real Admin auth, real signer and CP client, NOT handmade principal. Failure: missing verifier/channel or forbidden subject fails pre-effect. Reference: L2 §8 and #252 U02 terminal.

### U03 — Create-workload SSR from verified Revision (W2)

Deps U01,A01. Owner dedicated NEW Admin UI form/view module and tests, central route registration by W01 only. Tests: authorized BuildContext→Build→poll verified READY revision→signed Job or existing Environment path; ambiguous/FAILED never fake READY, input has no tenant/OCI digest, same idempotency key safe retry, old Job/Env deep links intact. Contract: view of authoritative Job/RuntimeRevision/Environment, no new state machine. Implementation: SSR-first progressive form, backend statuses not optimistic. Failure: reject unavailable/unknown/foreign pending. Reference: Product CJ02, L2 R1 §10 and R2 §§8–9.

### W01 — Central composition and route convergence (W3)

Deps K01,C02,A01,U01,U02,U03,S01,D01. Owner central packages/admin/src/server.ts **after S01 is reviewed/merged**, packages/control-plane/src/api.ts **and control-plane/src/server.ts, control-plane/src/config.ts, control-plane/src/composition.ts**, and final CLI packages/cli/src/compose.ts and packages/cli/src/commands/admin.ts registrations/tenant propagation **after T01/D01 are reviewed/merged**. These are explicit F260-01 single-writer reservations; no other active builder edits these central files during W01. Tests: integrated signed Admin→CP→atomic Job, exactly-one reference, role+tenant/CSRF, protected legacy routes, six-menu SSR and true unavailable/unknown fields, no S0 change/duplicate dispatch. **F260-01 executable composition oracle:** a real CLI-composed createControlPlane/server uses parsed deployment-effective tenant (distinct from deployment ID) and actual HMAC verifier to register dedicated versioned successor; missing/unconfigured assertion channel or foreign signed body/query/role/subject rejects **before any Job/binding/ref write**. A route registered only in a unit-test Fastify app, or ignored config key, is FAIL. Existing S0 matcher/envelope bytes unchanged. Contract: one config tenant + CP/Job/Env ownership, no second scheduler. Implementation: glue only around reviewed modules. Failure: failed auth/channel/tenant/backend causes typed non-success. Reference: frozen L2 §8 Integration and §4.

### Q01 — ST-SEC01 real security qualification (W4)

Deps W01. Independent Local security validator, source READ_ONLY, own verify/v0.5.1-st-sec01/ raw evidence. Tests: real role/session/token/CSRF/foreign historic rows, direct Job/Lease/WebSSH sensitive API effects, CP direct external anonymous GET/POST denied and trusted Admin/worker succeeds; 0 forbidden effects, no secret echo. Contract: Product Amendment mandatory ST-SEC01. Implementation: run real host/deployment negative/positive suite, fix failures through separate owning PR. Failure: FAIL/BLOCKED, never a waiver or inferred localhost pass. Reference: Product Amendment §3; #242 remains historical open.

### Q02 — SSR/browser/no-JS/390px truth qualification (W4)

Deps W01. Independent Local UI validator, source READ_ONLY, own verify/v0.5.1-console-ui/ raw traces. Tests: six-menu nav with owner-backed data, desktop and 390px mobile, keyboard/no JS POST/GET/CSRF, legacy deep links, missing/unavailable vs 0, network inaccessible not healthy, old admin token paths no echo. Contract: frozen CJ01, CJ03–CJ09 as applicable; screenshots alone not functional validation. Implementation: real backend/browser checks and clean evidence. Failure: actual discrepancies to source-owning concerns, not stealth rewrite. Reference: Frozen PRD, prototype, L2 R1 §10.

### Q03 — CJ02 real Dockerfile→signed Job→actual Worker (W4)

Deps W01,D01. Independent **WSL Ubuntu** real-host validator, source READ_ONLY, own verify/v0.5.1-cj02-real/ and isolated Docker registry/buildx test infrastructure. Tests: real authorized Context digest/upload → Buildx → credential-ref authenticated registry push → verified immutable READY Revision → signed CP Job claim/one ref → Worker cold digest pull → real terminal, stdout/stderr logs and exactly-once identity. Negatives: forged digest, foreign revision/subject, fail publication verifier, lost ACK, no bad purge. Contract: Product CJ02 NON_WAIVABLE real E3, not mock ProcessRuntime. Implementation: disposable bounded driver reusing existing packages/control-plane/test/build-adapter-real.test.ts and #254 readiness. Failure: exact host/tuple BLOCKED or executed FAIL, never simulated PASS. Reference: #254 WSL Docker 29.1.x/buildx 0.30.x and frozen L2 §8.

### Q04 — Full/hidden/fresh/packaging/Release Qualification (W5)

Deps Q01,Q02,Q03. Controller + independent Local validators, own docs/implementation/v0.5.1/closure/ and verify/v0.5.1-closure/ evidence. Tests: full regression, CJ01–CJ09, ST-SEC01, real CJ02, claimed crash/restart; applicable Hidden Validation, installation/package/rollback, separate release review and tag baseline. Contract: Release Qualification distinct from task CI PASS. Implementation: exact merged SHA evidence/record and deferred residuals; source fixes via their own PR. Failure: HOLD on real P0 or unknown; only explicitly allowed infrastructure CI waivers, NEVER waive CJ02/security. Reference: frozen Product/L2/ADS Version Closure.

## 3A. F260 first-review blockers — exact-owner disposition

Fresh independent [#260 terminal](https://github.com/kaicreator-mm/runx/issues/260#issuecomment-6096279362) rejected the original DAG candidate PR #259 at HEAD `bb6bd3c84f72da7f6e598c2108a44f652a7d7456` / blob `cac05a1daba38bb05ddf6f4252f9002a7ab50c5d`: `CHANGES_REQUIRED (P0=0,P1=2,P2=0)`. That negative review is preserved; this is a successor candidate **not approved** until a new independent exact-HEAD review.

- **F260-01 P1: CP composition currentness.** W01 explicitly owns `packages/control-plane/src/server.ts`, `config.ts`, `composition.ts`, `api.ts` and `packages/cli/src/compose.ts` + `commands/admin.ts` to propagate one stable effective tenant and inject the actual subject-HMAC verifier into the production CP server. T01 owns only the initial CLI tenant config/bootstrap port; D01 owns deployment profile + evidence and neither may claim central CP registration. This is serial: T01 → D01 → W01; C02's dedicated endpoint module is integrated by W01. Real CLI-composed `createControlPlane` negative tests must verify absent verifier and tenant mismatch cause **zero** Job/binding/ref mutations before signing/dispatch. Existing S0 frozen matcher and schema unchanged. Any config accepted but not applied or unregistered endpoint is a regression FAIL.
- **F260-02 P1: existing tenant selector.** S01 explicitly owns `packages/admin/src/ui/environment-pages.ts` narrow UI/query change and negative tests for `GET /environments?tenant=foreign&audit_reason=x`, no tenant switch even for admin, and tenant-safe legacy user/token form/server handlers in its **exclusive pre-W01** security window. The page cannot forward caller-selected tenant as an authorization premise; same deployment reader remains functional. Controller must ensure S01 PR is integrated before W01 edits shared `admin/src/server.ts`; U01's `pages.ts` workstream is disjoint.
- These are **two bounded DAG ownership fixes**, not evidence that code changed or the underlying security was already fixed. Existing graph nodes/edges unchanged, 15 nodes remain, no new gate. A new truly independent reviewer must check this exact updated candidate, including actual source paths, negative tests and nonoverlapping JIT admission.

## 4. Safe parallel ownership and merge gates

One issue claim/one worktree/one bounded write set/one PR per concern. Controller single-writer admission reserves shared files. Initial independent W0 C01/T01/U01/U02 can be dispatched concurrently **after DAG Freeze+Task Pack admission**, not before. K01 touches CP sqlite/jobs only; S01 touches Admin security; D01 touches CLI only after T01; C02 and A01 use new modules; final server.ts/CP api.ts/CLI registration owned W01 exclusively. If S01 requires a server.ts security handler change, serialize and merge S01 before W01, never co-edit. Independent validators Q01/Q02/Q03 can run concurrently on distinct evidence sets after W01. JIT rereread source exact SHA and changed-file overlaps before each claim/merge. Local CI and PR Review → merge promptly with Controller authority; neither proves ST-SEC01, CJ02, Hidden or Release PASS.

The branch is single effective tenant; no multitenant SaaS expansion, alternate package resolver, speculative new telemetry, general cloud ingress, multi-active nonce cluster, physical RuntimeRevision DB deletion, or unconditional ref garbage collection. Experimental U01/U02/U03 research branches must never merge. Missing authority/changed L2 seam requires L2 amendment, not opportunistic implementation.

## 5. Independent DAG Review and separate Freeze

Reviewer (different session/agent from DAG author/Controller) re-fetches exact candidate HEAD/tree/blob, source Product/L2 Freeze and checks DAG acyclicity, gaps CJ01–CJ09, ST-SEC01, real CJ02, post-Freeze only Task Issue admission, disjoint file ownership/serial merging, no early Builder dispatch, and actual five slots for low-cost models. Verdict PASS_FOR_DAG_FREEZE | CHANGES_REQUIRED | BLOCKED, P0/P1/P2 with concrete source and smallest remedy. Controller must disposition review and merge exact DAG blob into version/v0.5.1, add separate TASK-DAG-FREEZE record; only then generate executable Task Issues/Task Packs with exact Tests→Contract→Implementation→Failure Handling→Reference and allow Builder claims. Until then DAG_FREEZE=NO / TASK_PACKS=NO / IMPLEMENTATION=NO / SECURITY_AND_CJ02_NOT_RUN.
