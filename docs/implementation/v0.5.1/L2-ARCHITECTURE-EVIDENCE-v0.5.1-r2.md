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
