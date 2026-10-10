# runx v0.5.1 Console — L2 Architecture Evidence R2 (E2 research disposition / final review candidate)

> **Status: CANDIDATE_FOR_FRESH_INDEPENDENT_L2_REVIEW / NOT_FROZEN.** This document is the successor **architecture decision candidate** over the historical R0 and R1-E source ledgers in PR #245; it is not itself an approved review, validated production implementation, Task DAG, release or authority to merge. Owner: Issue #244. All architecture assertions below are bounded to frozen Product scope and the stated evidence strength.
>
> **Product:** original Product Freeze `version/v0.5.1@9c5208f86fbd5ebc3eec80daa7377253c0c3295b` PRD blob `bb7edb90a00d89c9e3302475ce16cbf1873e362b`; normative single-tenant successor `version/v0.5.1@eecb1d7229d7be6308ca165f1468ec8adebbb48c`, amendment blob `59ecd1a8a995633be97148e3fb619ea87c89bd7f`, Freeze record blob `8e3404e20950bd4eddd11e365feb8cab5d663320`. Pinned ADS `4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`. Protected `main@d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6`; source tree `34361a9d45540412fbd4e57a5b04baa01ea3acd3`.
>
> **Architecture evidence:** R0 blob `8b82b6f72457c23bcbce84c61efc49b7566ba5f6`; R1-E blob `fddb7295b5a5c0e355dc41eacf3159f9bbe7eaa4` (six menus, owner routing, tenant/CP/security/metrics). Independent source advisory #249 terminal `6094114090` and #250 terminal `6094111347`, each CHANGES_REQUIRED, disposition in R1-E §12. **Now-complete** real-components E2 research #246 terminal `6094213094`: `H-U01=FAIL` (successful falsification), research HEAD `d8185fbd85b9a95e40837e2dcdeddbb29713593a`, tree `0de28f0f84be8be5fb0b6af48c58361dde654948`, report blob `04044afc5ffa0a3eae220276365e3cea88421f11`, test blob `14a51e98637bc3cd1ea815de6e8b62ecba7a1b27`, 18/18 E2 research fixture tests, producer-reported 579 passed /32 skipped CP regression. **Research branch must never merge**. Web independently checked source/evidence identity but did not rerun Local E2 or E3.

## 1. Decisions and non-goals

| Decision | Chosen R2 boundary | Rejected / deferred |
| --- | --- | --- |
| Product/runtime scope | Exactly six SSR-first top menus 概览/负载/资源/环境/集成/设置, one deployment-effective tenant, CLI composition and existing CP/API002 authoritative owners | No IDE, new SPA, new scheduler, general multitenant SaaS, universal artifact database, fabricated provider/cache telemetry |
| CJ02 owner | **B: narrow CP-owned authenticated RuntimeRevision→Job admission and atomic Job+reference claim**; legacy Job API remains compatibility surface, explicitly NOT CJ02 proof | **A: Admin-side series of independent Revision read → Job submit → ref add**, rejected by E2 H3/H4/H5 |
| Principal and deployment | Existing subject-bound signed application assertion channel used for verified Admin→CP principal transport; one immutable deployment tenant from CLI; CP verifier alone constructs trusted principal | CP static admin bearer ≠ end-user identity; browser-posted tenant/digest/role/READY; unchecked admin isAdmin cross-tenant override |
| Job/consumer reference | New **single SQLite IMMEDIATE** store ownership method with current Revision/Job read, consistent request fingerprint and reference write, no provider effect in transaction | Existing `JobService.submit` then `addConsumerReference` as two commits |
| Security and visibility | Admin SSR/API002 per-target role/CSRF and deployment tenant; private CP service ingress; denial before privileged action; typed absence/unknown/unavailable | Merely hide UI tenant field, falsely infer private CP from default bind, report 503 as zero |
| Compatibility | Frozen v0.3–v0.5 wire/JobSpec/RuntimeRef and historical records remain untouched; **additive v0.5.1 successor route/operation** | Rewrite historical contracts or silently retag foreign legacy rows |

This R2 supersedes only the R1 candidate choices and R1's obsolete `U01_E2_PENDING` note; R0/R1 stay as exact source and decision history. R1 §10 and §12 route/security matrices remain binding **candidates** for subsequent implementation and validation.

## 2. Evidence disposition: E2 fails A; B is a designed remedy, not a tested implementation

E2 at [#246@6094213094](https://github.com/kaicreator-mm/runx/issues/246#issuecomment-6094213094) imported real `RuntimeRevisionService + SqliteStore + JobService.submit` (build transport/verifier/time faked deterministically). It confirms READY/verified projection and same-intent replay positives, then disproves five safety assumptions:

- **H3-X1** identical tenant+idempotency key but changed intent (Revision/digest/command) returns the old Job without conflict. Consumer refs may be attached to a second Revision for the original Job.
- **H3-X2/X3** Job-first permits a moment when a live Job's Revision is purge-eligible; reference-first can strand a retained reference if Job insert fails. Neither ordering is atomic.
- **H4-X1** raw legacy `JobSpec` accepts a caller-selected image/digest without authentic Revision check.
- **H5-X1** Job submission has no tenant↔runtime provenance binding; an otherwise valid JobSpec can reference another tenant's published runtime.
- **H2-X1/X2** `runtime_revisions.state` SQLite CHECK does not guard `record_json` when `replaceRevision` overwrites JSON. The pure projection also does not assert READY/publication. No production caller of replaceRevision was proven; do not portray this as a deployed exploit.

**Consequence:** `H-U01=FAIL` is E2 evidence to **DROP A and design B**, not to call v0.5.1 L2/security/CJ02 PASS. Separate independent Review must decide whether the following bounded B interface and failure handling are sufficiently specified to freeze without another architecture spike.

## 3. B — signed principal → validated Revision → atomic Job+reference

### 3.1 Caller contract and compatible integration seam

```text
Browser / API consumer
  → Admin session or bearer token (operator+, CSRF for session POST)
  → stable deployment-effective tenant / per-principal role gate
  → v0.5.1 additive POST /api/v1/jobs/from-revision
      body = {
        revision_id, idempotency_key, command,
        compute, network, timeout, storage?, side_effects?
      }
      not accepted: tenant, repository, image, digest,
        publication, state, isAdmin, privilege flags
  → existing Admin→CP subject-bound HMAC assertion invoke channel
  → CP verified assertion, tenant/role/subject + nonce/path/body bound
  → CP narrow submitJobForRevision (one owner)
  → SqliteStore transactional claim of actual Job + Revision reference
  → existing CP Job state/placement/poll/log/artifact/evidence
```

The new route is an **additive v0.5.1 public operation**, not a silent rewrite of frozen API001 S0 or old `POST /v1/jobs`. Existing `packages/admin/src/application-api.ts` signs method, path, body hash, effective tenant, role, nonce and subject; `packages/control-plane/src/application-gateway.ts` verifies before any domain call and maps `isAdmin=false` for tenant-scoped domain use. Extend this *existing* typed action/route dispatch with a successor-only `job:submit-from-revision` action and specifically typed request/response, preserving strict frozen S0 schema/version and current route behavior. **No bearer-token bypass path**. If a new action cannot be isolated from frozen S0 without changing existing schema identities or wire compatibility, the independent reviewer MUST return CHANGES_REQUIRED with a concrete minimal successor interface; the Controller must correct L2 before Freeze.

Subject is verified by the established assertion proof; for H5 it must be carried to CP with original role and effective tenant and never substituted with Admin's CP service token. CP trusts signed, current, non-replayed assertion only; role/operator authorization and deployment-tenant equality occur before Revision/Job reads, plus owner-side target checks. Fail-closed typed `unauthenticated/forbidden/not_visible/conflict/unavailable` preserve existing API002 error semantics as far as applicable. Any additive response reports `{job_id, created, accepted_state, revision_id, runtime:image+digest}` from **persisted CP authority**, not browser optimistic completion or mutable tag. Do not claim Job terminal on submit HTTP success.

**Contract compatibility:** retain old `JobSpecSchema`, `RuntimeRefSchema` and CP raw legacy Job API for historical trusted clients (but never route CJ02 form through it). Do not label raw accepted arbitrary OCI JobSpec as verified Revision. No hidden cross-tenant shared revision consumption in single-deployment mode.

### 3.2 Transactional owner method and idempotency

Candidate CP service: `submitJobForRevision(trustedPrincipal, input)`. Candidate Store primitive: `claimJobWithReference(...)` (names informative, no preapproved API).

**Exact single-owner algorithm:**

1. On the trusted caller path require operator+, effective tenant and presence of current signed principal; normalize schema-enforced allowed compute/execution/storage/network/side-effect inputs and caller's stable idempotency key. Normalize canonical equality before computing immutable request fingerprint; exclude transient timestamp/network retry headers. **Never accept OCI identity from client**.
2. Acquire a SQLite **BEGIN IMMEDIATE** transaction on the authoritative `SqliteStore` handle. Re-read Revision row and full `record_json` **within the same transaction**, verifying `state=READY` in the parsed record, `publication.complete=true`, `platform_verified=true`, source_kind allowed, platform/media type compatible, tenant equals the deployment-effective tenant, and immutable repository+manifest digest matches stored columns. Reject state/JSON drift, missing/foreign/stale/invalid Revision before any Job/ref mutation. `isPublicationReady` plus the actual runtime projection is reused; neither function alone is a complete check.
3. Build the standard JobSpec from **trusted** stored repository/digest and the normalized requested execution fields; enforce current JobSpec schema. Compute fingerprint of `revision_id + canonical JobSpec` (including stored digest, command, compute, timeout, network/storage and side-effect policy).
4. Under the *same transaction*, select existing Job by `(effective tenant,idempotency_key)` and its bound consumer-reference provenance. **Same fingerprint and same persisted Revision/Job/ref** → return stored Job, `created=false`; mismatched spec/revision/reference → typed `conflict` with **zero new ref and zero new Job**. For new key: insert Job and one `(tenant,revision_id,job,job_id)` consumer reference, committing together. UNIQUE race uses the same reread/fingerprint path, not the old raw JobService replay shortcut. No externally observable provider/worker mutation inside transaction.
5. For a crash/response loss **after commit**, replay with original key to authoritative stored Job/link and return it without double submission. For a rollback **before commit**, neither Job nor ref may remain. Persistent reference certainty must be conservatively `uncertain` until a proven safe reconciliation (may choose initial `uncertain` as conservative default; existing upsert makes it sticky); never downgrade uncertainty to `retained` merely by blind upsert. A second, explicitly checked owner operation is required for any certainty transition or safe ref removal.
6. Side effects (scheduler dispatch) begin only **after** a committed Job+ref. Reference release requires proof Job will not need runtime for retry/replay/diagnostics. `Cancelled`/terminal state alone is not a blanket purge authorization. Reconciliation enumerates existing Job↔Revision link and expected state, repairs only from authoritative rows, never creates an unrelated second reference. Purge checks stay conservative while certainty is unknown.

**Required implementation detail:** the existing Store has `insertJob` and `addConsumerReference` as separate operations, and `JobService.submit` currently owns old Job record creation. A new **owner-coordinated store claim** must preserve JobService scheduling semantics without nested independent SQLite transactions, double enqueue, or separate reference write after commit. If transaction API cannot support the real JobService lifecycle, the implementation must surface a bounded failed contract with tests rather than silently split writes.

### 3.3 Rejection and recovery matrix (owner outcome, not UI success)

| Scenario | Required outcome and observable guard |
| --- | --- |
| READY+verified own Revision | One Job, exact persisted repository/digest, one correct ref, one scheduler admission; Job still nonterminal |
| BUILDING/FAILED/ambiguous, incomplete verification, media/platform mismatch | Typed denied/invalid/not-visible, **0 Job / 0 ref / 0 scheduler effects** |
| Foreign/legacy mismatch, guessed Revision, altered principal/nonce | Deny before Revision private fields or any CP mutation, **0 effects**, no existence oracle |
| Same idempotency key + same fingerprint (including lost ACK) | Return exactly same persisted Job and matching link, no duplicate dispatch |
| Same key + changed revision/command/digest/network/limits | Typed conflict, no new ref; never associate old Job to requested new Revision |
| Commit failure between would-be Job and reference | Atomic rollback; no purge gap/leaked ref. Real crash durability requires separate release E3 tuple if needed |
| Async CP transport loss/late result | Request remains ambiguous to UI until CP key-status reread succeeds; no new key or automatically repeated side effect |
| `replaceRevision` JSON/state mismatch | Owner-side READY/immutable checks refuse admission; future repair may also restrict writer to keep row-consistency |
| Safe release/purge and reconciliation | No purge for active/uncertain Job; terminal alone not enough without known retention policy and proof |

**Evidence:** E2 #246 *falsifies old code*, not this new algorithm. Future production tests must import actual Store/Revision/Job implementations, first reuse the research fixture as a **reference only** (no research branch merge), then add real API002 signed route, role/tenant, transaction, replay/crash-injection and scheduler-effect spies. Preserve 579+ CP suite outcomes where applicable. Real cross-process fault / registry / worker validation remains release-grade separate.

## 4. Security and Deployment: ST-SEC01 successor only

**Tenant bootstrap:** one explicit effective deployment tenant in CLI operator config, propagated to Admin and CP composition (existing `deployment` ID is not tenant). Fresh empty install can pick historical `default`; already populated mixed tenant records trigger fail-closed **at affected sensitive reads/mutations** (or startup when safe admission cannot be proven), with diagnosis/backup/operator-approved migration. Never auto-upgrade arbitrary first historical tenant, never retag/fuse old records, never write a second runtime identity. Stored tenant fields retained as lineage.

**Admin:** cookie / API token resolution must match immutable configured tenant before SSR/JSON/API002 signing; create user/token pinned; operator cannot revoke admin-class credential by ID; no plaintext one-time token in redirect query; Woodpecker `apiToken` / agent secrets cannot echo in HTML/JSON. Session POST and role/CSRF including logout(no-JS) handled consistently.

**Target side-effect authorization:** before CP Job cancel, Lease release, WebSSH/SSH open/close, instance probe and guessed-ID detail/log lookup, Admin must resolve authoritative same-deployment current object and allowed state. CP read timeout/unknown owner/mismatched historical row ⇒ explicit unavailable/denied and zero privileged effects. Same-owner authenticated positive controls must remain. API002 `?tenant=foreign` for admin even with `audit_reason` is rejected **before signing**, while same-value tenant self-selection remains allowed. Do not broaden frozen old API002 wire shape.

**CP private service-plane deployment profile:** v0.5.1 approved installation must affirm listener, external gateway/firewall/routes and service credentials, and demonstrate actual **external anonymous direct GET/POST denial** while trusted Admin/worker access succeeds. Optional `adminToken` is not evidence of read protection; legacy GET Job/Lease/log routes are sensitive and some lack guards even if token set. When a CP external/public profile cannot prove isolation, mark deployment nonqualifying or reopen narrow compatible CP auth hardening; do not assume default loopback applies to all hosts. This requirement is about current installation topology and does not retroactively break historical tags.

**Resource/UI truth:** Six-menu route map in R1 §10 is normative *candidate* for SSR organization; old GET deep links and POST CSRF semantics remain. `/api/v1/summary` and Woodpecker CP errors never turn into `0`, Network failed proxy cannot mean healthy, Storage walk is local-only and partial errors `UNKNOWN`, unsupported OCI/npm/PyPI reuse telemetry remains optional and unmeasured, RuntimeRevision list by known ID only, NodeImage != RuntimeRevision. No client UI masquerading as new state owner.

## 5. Validation stages and minimal post-Freeze dependency graph hints

This is **not the Task DAG** and creates no implementation authority. Once a fresh reviewer approves and the Controller records separate L2 Freeze, draft Task Issues with full Tests→Contract→Implementation→Failure Handling→Reference, minimal owner write sets and One Concern/PR. Candidate ordering:

```text
  Contract successor (additive job-from-revision route and scoped principal)
       └→ CP Store atomic claim + JobService coordination
              └→ API002 verified principal/Revision route integration
                     └→ Console CJ02 create workload (SSR)
  Effective-deployment-tenant config + ingress identity (CLI/Admin/CP)
       ├→ Admin target/role/token/secret hardening
       └→ API002 single-tenant override policy / CP private ingress profile
  Six-menu SSR nav + deep-link compatibility ─────────┐
  Truthful read/unknown/unavailable/NodeImage/Reuse ──┤→ UI/Browser gates
  Security ST-SEC01 negative/positive fixtures ───────┘
              └→ Version Closure: CJ01–CJ09, CJ02 real Dockerfile→
                   registry→verified RuntimeRevision→Job→real worker,
                   external CP ingress denial, hidden/fresh validation,
                   packaging, Release Qualification
```

After Freeze, separate non-conflicting builders may own Contract (API schema/tests), Admin security guards, SSR navigation and resource status projections concurrently **only where imports/write sets are disjoint**. CP atomic Store + service owner precedes Job binding integration; Admin route identity precedes unsafe legacy mutation/UI admission. PR local CI/Review != Release PASS.

**Required later evidence:** exact-SHA source and tests, Dockerfile real backend/registry verification, actual worker OCI pull and terminal logs, full role/session/token/legacy-row forbidden effect spies, CP externally unreachable from untrusted clients, no secrets in rendered UI, SSR deep links/no-JS/browser at 390px, failure/empty/status correctness, regression/hidden validation and final packaging. All are `NOT_RUN` at this architecture stage.

## 6. Review, Freeze and completion conditions

1. **Fresh independent L2 reviewer** must inspect exact PR HEAD/tree and R2 blob against frozen Product successor, original R0/R1 evidence, E2 report/fixture HEAD, #249/#250 independent advisories. Reviewer must be genuinely distinct from R2 author/Controller and must not count source advisory as formal final L2 Review.
2. Reviewer must decide **P0/P1/P2**, whether the additive signed operation can preserve frozen API001 S0 and authenticated API002 behavior, exactly which store transaction boundary preserves JobService state/scheduling and retry semantics, whether initial `uncertain` reference handling has a coherent recovery/safe-release contract, and whether private CP + single-tenant ingress is adequately specified without unsupported deployment claims.
3. If any public contract/durability/authentication issue is materially UNKNOWN after E2 and cannot be resolved by grounded source/test design, return CHANGES_REQUIRED/BLOCKED with falsifiable follow-up **instead of a fictitious architecture PASS**.
4. Only a reviewer terminal `PASS_FOR_L2_FREEZE` on the **current exact head/blob**, owner disposition of findings, and a separate L2 Freeze file on `version/v0.5.1` authorize beginning Task DAG. No Draft PR merge by worker, no research PR merge, no early version branch mutation.
5. Full product security, CP ingress reachability, CJ02 real-host and Release Qualification remain unproven regardless of L2 reviewer outcome.

```ini
H_U01=FAIL_FALSIFIED_COMPOSITION_A_E2_REAL_COMPONENTS
H_U01_EXECUTION=COMPLETE_18_OF_18
ARCH_CJ02_B=CHOSEN_DESIGN_CANDIDATE_NOT_EXECUTED
SECURITY_ST_SEC01=NOT_RUN
CP_PRIVATE_SERVICE_PLANE=DEPLOYMENT_PROOF_NOT_RUN
INDEPENDENT_L2_FINAL_REVIEW=NOT_RUN
L2_FREEZE=NO
TASK_DAG=NOT_AUTHORIZED
IMPLEMENTATION=NOT_AUTHORIZED
RELEASE_QUALIFICATION=NO
```


## 7. R2-B — #251 independent-review P1 disposition (E2 verification still required)

**Review provenance:** Fresh independent [#251 terminal 6094440023](https://github.com/kaicreator-mm/runx/issues/251#issuecomment-6094440023) at subject HEAD `76c3d1ecfe18e71e24cd45de1a3c61ffcbdb0e61`, R2 blob `c8150106dfb725a5c166d45e10b4feb0b527b26d`, verdict **CHANGES_REQUIRED / P0=0 / P1=3 / P2=3**. The independent reviewer did NOT approve L2 Freeze. The Controller's response is limited to design elaboration below; **#252/#253 actual E2 will override unsupported hypotheses**, and any updated HEAD requires a new independent formal exact-HEAD review.

### F251-01 P1 — successor signed route without changing frozen S0: bounded design selection

- **Contract boundary:** keep the frozen `APPLICATION_API_CONTRACT_VERSION`, `ApplicationActionSchema`, old `ApplicationInvokeEnvelopeSchema`, `matchApplicationRoute` behavior and every registered old API002 path unchanged for historical requests. New v0.5.1 successor operation is a **separately typed request/response and route/admission dispatcher** `JobFromRevision`, not an additional member of the frozen S0 `ApplicationActionSchema` union and not a synthetic value passed to frozen `isApplicationMutation`.
- **Transport reuse:** source presently signs the exact method, path, body hash, effective tenant, role, operation key, nonce and canonical subject (Admin `application-api.ts`; CP `application-gateway.ts`). A narrowly separate successor dispatcher MAY reuse this signature/verifier as a stable cryptographic primitive **only after it verifies successor route identity, current principal, strict body schema, operator+ role, session CSRF before sign, effective deployment tenant, nonce/currentness and dedicated successor operation key before calling any Job owner**. The CP static service admin bearer is never end-user principal proof. The new route is neither dispatched through unmodified legacy S0 action lookup nor given unsigned raw principal fields.
- **Wire fallback:** if the real strict S0 envelope/route matching cannot safely admit the successor route as-is, use a **dedicated versioned CP internal successor invocation endpoint and successor-only typed envelope** reusing the exact HMAC proof primitives, while leaving legacy `/v1/application/invoke` entirely unchanged. The new public Console `POST /api/v1/jobs/from-revision` remains a thin authenticated facade for this call. **#252 must decide feasibility and exact interface**, not R2 prose alone.
- **Query/nonce:** the successor signed mutation accepts no query-controlled tenant/idempotency/spec overrides; reject unsigned query before handler. Distinguish in-process nonce replay proof from multi-process or after-restart behavior. The supported single-active CP topology/private listener must be explicit; if multiple CP verifier processes are supported then durable/shared anti-replay is a separate, bounded compatibility review item. No untested distributed uniqueness claim.

### F251-02 P1 — one Job / one Revision durable authority, not just a mutable ref table

- **Chosen candidate:** an **additive owner binding record** `job_revision_bindings` (or equivalent single-owner persisted typed row, final name/schema to be proven #253) with *one* `(tenant,job_id)` binding, `revision_id`, canonical accepted-input fingerprint and original `(tenant,idempotency_key)`; uniqueness across both authoritative Job and original intent. Existing `runtime_consumer_references` remains the purge-protection layer; it is **not** itself the unique Job→Revision authority. Existing frozen `jobs` and `runtime_revisions` schemas/records are not rewritten.
- **Legacy collision:** if a legacy Job exists with the same idempotency key but **no proven binding/fingerprint**, the successor operation returns typed **conflict/unbound-existing** with zero new references; never silently bind an untrusted legacy Job or migrate foreign history. Any explicit future repair requires source-verified provenance, not a best-effort guessed digest match.
- **Single transaction:** SQLite owner checks persisted revision/JSON READY/currentness and request identity, writes standard `Queued` Job, durable binding row and exactly one corresponding consumer ref in one `BEGIN IMMEDIATE`. An insert or uniqueness failure rolls back all three. The internal Store method must **not nest** `addConsumerReference`'s own IMMEDIATE inside it, and must **not call the pre-existing `JobService.submit` replay shortcut** to determine successor identity. Preserve Job lifecycle constructor fields, JobService transition invariants and Job runner polling. Exactly one committed `created=true` Job is eligible for scheduler work. The existing raw legacy Job API and replay semantics remain unchanged.
- **Replay/identity:** committed successor replay compares persisted fingerprint, Revision ID and actual JobSpec runtime, plus one matching binding+ref. Any missing/multiple/contradictory rows **fail closed**, with no new side effects. A second intent with the same key must return typed conflict and cannot claim a foreign ref. Store schema, migrations and file-backed behavior are **implementation decisions requiring #253 proof**, not a request to freeze a DDL design without tests.

### F251-03 P1 — bounded conservative reference release and recovery

- **Owner:** CP Job/Revision lifecycle coordinator is the *only* authorized ref-reconcile/release writer for successor Job references. Exposing raw `removeConsumerReference` as a user-facing action is forbidden. Its owner-scoped preconditions and state freshness must be transaction-fenced on the authoritative Job/binding/lease/ref rows; no separate Admin/Console lifecycle authority.
- **Retention state:** a newly committed Job carries one durable matching ref. If the outcome/replay/recovery has **unproven certainty**, mark `uncertain` and never silently downgrade through the existing sticky upsert; the binding persists. If Job remains Queued, Preparing, Running, retryable, leased, in an ambiguous ack or has unknown owner/state, **do not release or purge**. If identity is missing/corrupt/foreign, preserve reference certainty and report a typed reconciliation blocker.
- **Safe release decision (no invented time window):** only after the CP owner can **prove** (a) the *same* Job and Revision binding, (b) a final terminal Job state under existing `JobService` policy, (c) no pending/retry-eligible attempt, no live Lease/placement/worker that may pull the image, and (d) any configured artifact/diagnostic retention dependency has completed. Confirm the read set and write the release decision **in one fenced Store operation**; repeat must be idempotent. If existing data cannot prove the retention dependency completion, **remain retained/uncertain, with explicit admin diagnostic** rather than inventing a numeric retention duration. No manual unlink by guessed Job ID.
- **Outcome caveat:** preserving an uncertain reference indefinitely is intentionally fail-safe but may leak storage. #253 must test whether a practical **bounded evidence-based** release/reconcile path exists with real current rows; if it cannot, return FAIL/BLOCKED for this P1 and L2 does not freeze. Recovering a missed ACK is a same-idempotency-key *read* of committed binding/Job, never new admission/dispatch.

### #251 P2 disposition

- Unsigned/strict forwarded `query` and S0 compatibility are explicit #252 positive/negative cases, not presumed exploits.
- Nonce Map single-process scope is documented; externally reachable or multi-process CP needs independently proven ingress and stronger nonce architecture if supported; ST-SEC01 remains unrun.
- UI/browser 390px, no-JS logout, Woodpecker secret no-echo, resource truth, CI/Release and real Dockerfile→worker CJ02 remain unrun and belong to post-Freeze tasks/release gates.

```ini
FRESH_REVIEW_251=CHANGES_REQUIRED_P1_3_P2_3_ACCEPTED
F251_01=DESIGN_CANDIDATE_PENDING_U02_E2
F251_02=DESIGN_CANDIDATE_PENDING_U03_E2
F251_03=DESIGN_CANDIDATE_PENDING_U03_E2
U02=#252_UNCLAIMED_AT_REVIEW_ISSUE_CHECK
U03=#253_UNCLAIMED_AT_REVIEW_ISSUE_CHECK
L2_FREEZE=NO
TASK_DAG=NOT_AUTHORIZED
CODE=NOT_AUTHORIZED
```


## 8. R2-C — Local E2 #252/#253 terminals and CJ02 #254 readiness (final L2 review candidate)

**Chronology and evidence strength.** #251 first independently reviewed original R2 and returned `CHANGES_REQUIRED` (P1×3/P2×3); R2-B §7 disposed those P1 as proposals, **not** as tested implementations. Three *separate Local workers* then reported actual terminals, with research branches kept disjoint/unmerged:

| Task / authority | Exact research identity / original artifact | Evidence / accepted conclusion | Not proven |
| --- | --- | --- | --- |
| [#252@6094747171](https://github.com/kaicreator-mm/runx/issues/252#issuecomment-6094747171), signed Admin→CP successor research | `research/v0.5.1-signed-job-admission-compat@1ed3638ccc6c90fd165372f75dd4f046c7449a08`, tree `65d827d92cf3a66c3bc77fe0fb70a7e15c686fe1`, REPORT blob `31c81b8c918f583e662d087db1976bf19f8ad108`, fixture adapter `3c8ac47c4b20ae187698e71a0d22c15fa125bd39` | `H-U02=PASS`, **28/28 E2** signer+verifier+real Fastify two-process route/subject test; legacy Admin 18/18 and CP gateway 49/49 green; frozen strict S0 blob unchanged | Actual Job/Revision authority, production addition, after-restart/distributed nonce, real CP exposure/ST-SEC01 |
| [#253@6094745579](https://github.com/kaicreator-mm/runx/issues/253#issuecomment-6094745579), transactional CP owner research | `research/v0.5.1-atomic-job-revision-claim@9cae57bfdd3c51c15ba56a20284321ce5cd1332b`, tree `17ef0a80aa1caf6f4712f33cbaabef50c2bb4243`, REPORT blob `ddb8cafa2555937cba1f3a438b6501dd09720a53`, test blob `008406eb853c8ebad40de567af9645668a1d9a6d` | `H-U03=PASS`, **29/29 E2** real `RuntimeRevisionService + SqliteStore + JobService`, one IMMEDIATE Job/binding/ref claim, conflict/rollback/reopen/certainty/release; CP regression 590 passed /32 skipped and typechecks reported green | Real kill -9, multiwriter (explicitly unsupported by single-active lock), production addition, real signed HTTP integration, scheduler/worker/registry, ST-SEC01 |
| [#254@6094737382](https://github.com/kaicreator-mm/runx/issues/254#issuecomment-6094737382), Build Host readiness | Read-only Local Windows/WSL host inventory, existing real `build-adapter-real.test.ts` suite and WSL Docker 29.1.3/buildx 0.30.1, local `registry:2` image present | `HOST_READY=YES` on **WSL Ubuntu only**: future E3 infrastructure can use disposable authenticated local registry, real Buildx/CP/worker; test suite/oracles enumerated | `CJ02_REAL_HOST=NOT_RUN`, not a build→worker/pass claim or security evidence |

The two real E2 cases are **separate halves**, not a tested end-to-end successor admission chain. The independent R2 Reviewer must assess the composed interface assumptions. **Neither research branch may be merged**, including #253's experimental edits to `src/store/sqlite.ts` and `src/jobs.ts`; use tests/algorithms as reference for post-Freeze ordinary contract/core implementation PRs. #254 must not be interpreted as CJ02 E3 execution.

### Final architecture decision A02 — versioned successor authentication, S0 intact

`H-U02=PASS` confirms the actual unchanged legacy S0 gateway **rejects** a validly signed new Job action: extending the strict frozen `ApplicationActionSchema` or forcing it through `matchApplicationRoute` is **REJECTED**. Select a **separate v0.5.1 typed Admin facade endpoint + versioned CP internal invocation endpoint** using the existing subject-bound HMAC canonical signer/verifier and nonce/currentness scope as *shared security primitives*, without modifying frozen S0 enum, version, old matcher/dispatcher, or legacy route wire. Research prototype internal path `/v1/application/v0.5.1-jobs-from-revision:invoke` and Admin surface `POST /api/v1/jobs/from-revision` are candidate names; source of authority is the typed dedicated signed versioned contract, not the spelling.

- Existing Admin sessions and machine bearer credentials remain sources of authenticated role, same-deployment effective tenant and canonical subject. Session POST CSRF and operator+ checks apply **before signing**. CP verifies the exact original subject, request body digest, path, method, nonce and dedicated operation identity before any CP Job/Revision read/effect; the static CP service bearer does not authorize the user path. The only browser/consumer inputs are `revision_id`, key and allowed Job workload fields, not role, effective tenant, image, OCI digest, published state, platform-authenticated facts or `isAdmin`.
- The successor endpoint accepts **no unsigned query** including tenant overrides. The existing legacy query handling is unchanged, including the research-confirmed strict S0 `?limit=5` invalid outcome; do not misreport this existing behavior as successor regression. Preserve exact old API001 payloads and published API002 route shapes.
- **Nonce limit:** existing real verifier uses **process-local** nonce map; `H-U02` proves duplicate rejection only within one live verifier instance. Supported v0.5.1 successor profile pins **one active CP admission/verifier instance** and private service ingress; the research shows no durable/multi-process anti-replay guarantee. If supported runtime deployment later requires multiple verifier processes or kill/restart same-token replay certainty, reopen narrowly bounded nonce durability design before enabling such a profile. No multi-active cluster introduced in v0.5.1.
- The dedicated signed endpoint is an additive, explicit v0.5.1 versioned operation, not silent mutation of S0 or new identity plane. Verified identity is passed in as trusted CP principal to the transactional owner from A03, never reconstructed from service credentials or caller body. Production facade must use the actual existing role/CSRF/auth machinery (the prototype replicated guard shape and checked parity, not production wiring).

### Final architecture decision A03 — CP Store transaction, binding identity and bounded release

`H-U03=PASS` validates the R2-B owner approach with **real** sqlite/Job/Revision components including durable file close/reopen. Select an **additive one-owner persisted `job_revision_bindings` record** keyed by unique `(tenant,job_id)` and `(tenant,idempotency_key)`, storing `revision_id`, canonical immutable fingerprint and created timestamp with FK to authoritative Job and Revision rows. Existing Job, Revision and consumer-reference tables/wire schemas remain unchanged; historical Jobs do not gain a fabricated binding.

- `Store.claimJobWithReference` (representative experimental name) owns an actual **single `BEGIN IMMEDIATE`** operation on the same `SqliteStore` handle: re-read tenant-scoped Revision from row+record JSON and verify READY, complete verified publication, correct repository/digest/platform; construct ordinary Queued Job with runtime from stored immutable digest and full accepted fingerprint; perform Job+unique binding+one consumer-reference writes atomically. The store recomputes/compares fingerprint from authoritative persisted JobSpec and binding; a caller-provided fingerprint alone is never authority. No nested `addConsumerReference` transaction and no `JobService.submit` legacy replay shortcut.
- First commit has one new `created=true` Job and one ref; only this committed identity is eligible for downstream scheduler work; exact same fingerprint replay `created=false` does **not** re-dispatch. Changed key intent/Revision/compute/network/command/side-effects → typed conflict with **0 new refs**. An old same-key Job with no trusted binding → typed `unbound_existing` with zero mutation. Rollback leaves **none** of the three records, even for injected failure between inserts. Lost ACK after commit recovers by the **same key**. READY column vs `record_json` drift is rejected inside store transaction, including `replaceRevision` failure class.
- **Certainty corrected from earlier R2 hypotheses:** on atomic creation, initial `retained` is valid because one transaction proves Job and protective reference coexist; **`uncertain` only when certainty about external facts is unknown**. Existing sticky `uncertain` upsert semantics keep purge blocked; an arbitrary `retained` replay cannot clear `uncertain`. Don't presume 'after every ambiguous API ACK mark uncertain' when committed Job+binding+ref are authoritatively readable; fail-closed uncertainty specifically where cannot prove state.
- `Store.safeReleaseJobReference` (representative research name) is an owner-only **transaction-fenced** read/write over binding, Job state, Lease/placement, Revision identity, ref certainty and retention evidence. The request's `retentionProof` is **trusted, CP owner-produced/verified evidence**, never a browser-authored boolean. Release (idempotent, binding history retained) only if terminal, no live Lease/placement or retry, explicit retention completion, and reference certainty is known. Any `uncertain`, nonterminal, leased, wrong tenant/revision, missing binding or unverified retention blocks and preserves ref; typed diagnostics remain visible. No guessed Job ID release via Admin. Recovery of uncertain reference must be separately authorized from blind upsert. Exact retention-proof producer and integration with cleanup/attempt lifecycle belongs to a bounded post-Freeze Contract/Core task and must be independently tested before release.
- **Topology:** SQLite's file-backed **single-active lock** refuses a second writer. E2 covered in-memory + file-backed reopen, injected pre/postcommit failures and serialized contenders, but **not real process kill/restart** or multiwriter. Current release scope is one active CP writer, not distributed write linearizability. Future E3 process crash and real Job worker/OCI behavior remain explicit Release Validation requirements.

### Integration and release boundary

1. Route A02 verifies trusted effective tenant, subject, action and input; delegates one normalized request to **A03** CP service. CP Store atomically revalidates current Revision+Job identity, creates binding+reference and reports persisted Job identity. UI shows *accepted, not terminal*, then existing CP Job/log/status owners provide real completion. No cross-component new persistent state outside CP; no separate controller.
2. Original `POST /v1/jobs` remains compatibility surface, **not verified CJ02**. There must be no silent routing of the new Console workload creation through caller-authored image/digest. Existing private CP ingress and effective deployment tenant/legacy-row filtering apply to all relevant old SSR routes as R1 §12 specifies.
3. Future post-Freeze implementation can split concern/PR as `successor contract + signed facade` / `CP atomic Store+JobService` / `admitted integration` / `UI`, alongside separate `deployment tenant + security` and `six-menu truthful SSR` lanes. Concurrent builders must not share production files/worktrees. ST-SEC01 real role/CSRF/direct CP denial, CJ02 real Dockerfile→authenticated registry→worker, independent Review, hidden validation and Release Qualification remain **NOT_RUN**. The #254 WSL host is ready for later E3, not a release gate PASS.

```ini
H_U01=FAIL_E2_COMPOSITION_A_REJECTED
H_U02=PASS_E2_REAL_AUTHENTICATED_SUCCESSOR_ROUTE_28_OF_28
H_U03=PASS_E2_REAL_SQLITE_ATOMIC_OWNER_29_OF_29
CJ02_HOST_READY=YES_WSL_UBUNTU_ONLY
CJ02_REAL_HOST_E3=NOT_RUN
SECURITY_ST_SEC01=NOT_RUN
EXACT_NEW_L2_INDEPENDENT_REVIEW=REQUIRED_NOT_YET_RUN
L2_FREEZE=NO
TASK_DAG=NOT_AUTHORIZED
PRODUCTION_IMPLEMENTATION=NOT_AUTHORIZED
RESEARCH_BRANCH_MERGE=FORBIDDEN
```

## 9. R2-D — #255 independent P1 disposition: no unproven ref-release authority

**Fresh independent exact-head #255 terminal:** [#255@6094891159](https://github.com/kaicreator-mm/runx/issues/255#issuecomment-6094891159), reviewed PR #245 HEAD `4bb3edbef3183c3819d38976a5e9f34e1d7dc4ea`, tree `cdf907441fa9453288e0155a75a697487f35d569`, R2-C blob `c147ddfab9b58000b6228192804007822a423195`; verdict `CHANGES_REQUIRED, P0=0, P1=1, P2=2`. It correctly identifies **F255-01 P1**: U03 SPIKE `safeReleaseJobReference` trusts a *caller-provided string* `retentionProof='artifacts_and_diagnostics_released'` and only checks Job terminal and `job.lease_id`, omitting authoritative current `assignments`, independent `leases`, `agents`, placement, retry/attempt and artifact/diagnostic state. Research positive tests with the literal prove a *local conditional transaction guard*, **not** proof that a runtime cannot still be consumed. No deployed exploit is asserted.

### D-REF-01 — v0.5.1 release policy (binding, conservative choice)

**Selected architecture: reference acquisition is enabled; automatic or user-triggered successor Job RuntimeRevision consumer-reference release is DISABLED until an independently tested CP-owned, durable evidence producer is installed and admitted.**

- At successor Job admission, atomically create Job, durable `job_revision_bindings` row and **one protective retained consumer reference** in the Store-owned IMMEDIATE transaction proven feasible by U03. Legacy reference behavior remains unchanged; this rule only governs successor Job-owned refs.
- **No evidence producer currently authorizes deletion**, and neither `Job.state` terminal nor `job.lease_id=null`, a caller-supplied `retentionProof` enum/string/boolean, elapsed wall time or a UI/admin assertion is sufficient. The experimental `safeReleaseJobReference` from #253 is **not** a production-authorized release API; do not copy its string-acceptance semantics. CP must never expose `removeConsumerReference` for successor refs through public Admin/API002/legacy routes.
- **Fail-closed default:** any attempt to release a successor reference without an owner-minted, transaction-verifiable durable proof must return typed `reference_release_not_qualified` (or existing compatible `blocked/unavailable` category), **zero ref deletion, zero purge eligibility change**, retained binding/ref and actionable diagnostic. Unknown/unavailable Lease, assignment, worker, retry, artifact or retention evidence **does not authorize release**. This is an explicit, acceptable interim retention cost, not a claim of GC completeness; operators must see real retained/unknown capacity exposure rather than synthetic `0B` or `healthy`.
- **Bounded post-Freeze implementation responsibility, mandatory before Release Qualification if physical reference release is enabled:** the CP Job/Revision owner must create the only release-proof producer and verifier, reading *authoritative Store rows* (`jobs` job+attempt/state/result/not_before/lease/placement, `job_revision_bindings`, `runtime_consumer_references`, `assignments`, `leases`, `agents`, and any actual scheduler/worker ownership or retry intent source) and artifact/diagnostic retention completion from the **real domain owner**. The proof must be bound to tenant, Job ID, Revision ID, binding fingerprint, relevant Lease/assignment/attempt epoch or generation, and monotonically current terminal/retry-exhausted status. A read-side snapshot without a fence is not proof: the same exclusive Store transaction (or equivalent proof-preserving guarded CAS with epoch) must recheck the dependency set and mutate only the matching reference. If some external owner cannot provide a reliable completion signal or share the fence, **keep release disabled**, not 'best effort'.
- **Audit and recovery:** any CP-produced proof must be durable or derivable under repeat/restart, not accepted from browser, admin, signed API002 payload, raw HTTP or worker self-claim. A successful release must record who/what authority adjudicated it and the input state identifiers (not secrets). If mismatched/foreign/binding missing, retained/uncertain, live or unknown Lease/assignment/worker/retry, artifact/diagnostic still required, or ambiguous ACK, deny with no mutation. Replays idempotent; replay must never downgrade sticky `uncertain` to `retained` or silently erase it.
- **Required executable negative oracle (release gate, not pre-Freeze imaginary evidence):** a terminal Job with `job.lease_id=null` but (i) a still-live assignment/Lease/agent/worker/placement, (ii) retry/attempt pending, (iii) incomplete or unknown artifact/diagnostic retention, (iv) a forged completion enum/string or stale owner epoch, (v) foreign/missing binding or `uncertain` ref → exactly **zero reference removals**, no new purge eligibility, typed blocked outcome. Run authorized same-owner terminal+fully released+retention-complete positive only *after* the real producer exists. Every case must exercise real Store/Job/Lease/assignment authority; a mere literal string fixture cannot count.
- **Release-gate disposition:** a bounded Contract/Core task must implement and verify this fail-closed admission/disabled-by-default mode regardless of whether safe cleanup is enabled. If physical reference release is required in v0.5.1 packaging/operations, it is **mandatory** to implement/validate a real owner producer and its negatives before Release PASS. Otherwise ship v0.5.1 with automatic Job RuntimeRevision reference release explicitly **disabled**, with retention/capacity disclosure and no claim of complete reclamation. No invented retention period, no waiver of actual security/CJ02/hidden gates.

**This closes the authority ambiguity by choosing a safe, executable default**, not by asserting U03 proves real release. Future optimizing GC does not alter job admission or frozen S0 and can be separately authorized only on exact evidence. Existing R2 §7/§8 positive safe-release prose must be read as *conditional target behavior after this gate*, not implemented or presently authorized. The chosen release default wins whenever wording conflicts.

### #255 P2 disposition (no new L2 material unknown)

- **F255-02 typed workload:** v0.5.1 successor typed request must enumerate the **frozen JobSpec building blocks** (required `revision_id`, `idempotency_key`, `compute`, `execution`, optional `network`, `storage`), with `compute` per existing ComputeRequirement, `execution` per existing ExecutionSpec (command, timeout, side_effects and allowed env/workdir), and existing StorageRefs/NetworkSpec. Reject `tenant`, `runtime`, `image`, `digest`, `publication`, `role`, `isAdmin` and unknown top-level keys with a strict schema; derive OCI runtime and effective tenant in CP. Canonicalize parsed/default-filled JobSpec via one owner function to compute persisted fingerprint and signed-body integrity; same key + any changed parsed execution command, env, compute/network/storage or side effects → typed conflict/no new refs; semantically equivalent defaults → same replay. #252's minimal signed envelope proved auth only; full workload semantics are future Contract/Core tests and NOT_RUN.
- **F255-03 audit binding vs physical purge:** the chosen `job_revision_bindings` FK and historical provenance remain durable. v0.5.1 does **not** introduce a physical `runtime_revisions` row deletion API and does not assert that `getPurgeEligibility` is a physical delete operation. If physical deletion is introduced later, it must preserve or explicitly archive binding lineage before FK-safe cleanup in a separate reviewed contract, and must never delete a revision while any ref, uncertain dependency or incomplete binding history makes eligibility unknown. Future physical delete is outside v0.5.1 Console scope.

### Re-review and currentness gates

```ini
REVIEW_255=CHANGES_REQUIRED_P0_0_P1_1_P2_2
F255_01=AUTHORITY_RESOLVED_BY_FAIL_CLOSED_DEFAULT_D_REF_01
REAL_SAFE_RELEASE_PRODUCER=NOT_IMPLEMENTED
PRODUCTION_SUCCESSOR_REFERENCE_RELEASE=DISABLED_UNTIL_VALIDATED
F255_02=STRICT_SUCCESSOR_REQUEST_CONTRACT_BOUNDED
F255_03=PHYSICAL_REVISION_ROW_PURGE_OUT_OF_SCOPE
H_U02=PASS_E2_AUTH_ONLY
H_U03=PASS_E2_ATOMIC_BINDING_ONLY
CROSS_COMPONENT_A02_A03_PRODUCTION=NOT_RUN
ST_SEC01=NOT_RUN
CJ02_REAL_HOST=NOT_RUN
NEW_EXACT_HEAD_INDEPENDENT_L2_REVIEW=REQUIRED
L2_FREEZE=NO
TASK_DAG=NOT_AUTHORIZED
IMPLEMENTATION=NOT_AUTHORIZED
```

A genuinely independent new reviewer must inspect the **new PR HEAD and R2 blob** and this explicit conservative policy. The Controller cannot self-declare #255 PASS; record a separate L2 Freeze only after a valid later reviewer terminal PASS. No research merge or early Builder dispatch.
