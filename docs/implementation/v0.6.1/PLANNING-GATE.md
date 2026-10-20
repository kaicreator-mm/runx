# runx v0.6.1 — planning checkpoint and independent-review entry (R1)

Planning Work Item: https://github.com/kaicreator-mm/runx/issues/556
Status: PROPOSED / PLANNING REVIEW REQUIRED. This file is NOT Product Freeze, L2 Freeze, READY dispatch, merge approval, Release Qualification or tag authorization.

## 1. Exact facts and adoption decision

- Original quality audit source: main@ab0ba86941f3ecd98a129a4e78fe1f193733cc54; initial proposal: codex/v0.6.1-quality-plan@dd61c3c68224ba17de13321c6d52e9c4503fc968.
- GitHub compare on 2026-10-20: main identical to that audit base; proposal was one commit ahead, containing only README/AUDIT/TASKS/VALIDATION. Current live branch head must be re-read before reviewing/merging; these are recorded observations, not a perpetual currentness claim.
- Standard source selected by Issue #556: kaicreator-mm/ai-development-standard version 4.14.0, exact 584512e8566408bed479192753c12a036309d277. Pinned VERSION was previously 4.0.0 at 88aa35a6ac6ceec859c7c1d9114828873842c0c5. The v4.14 CHANGELOG describes its own release as a candidate; no claim of official public tag/Release is inferred. The selected source identity is verified by fetching VERSION=4.14.0 and AGENTS at that exact commit; public Release qualification is a separate fact.
- Adoption posture: A1_MANUAL_PROTOCOL, recorded once in .dev-standard/PROJECT_OVERRIDES.md, with v3 current structured GitHub interactions. We deliberately do not claim A2 machine contracts, a running scheduler, CAS authorizer, automation service or Tally. New normalized GitHub Issue/Event/Report/Intent uses a single ads/github/v3 fenced-YAML envelope. Historical records stay historical.
- Review-before-activation: the pin and overrides in this planning PR are **proposals**. Pre-merge independently check source/standards applicability, project root verifier, current adopted branch and required existing gates. No executor may treat a not-yet-merged PR pin as already active repository adoption.

## 2. Inputs, scope, outputs and failure posture

- Planning source: same-directory README.md (scope), AUDIT.md (evidence vs inference), TASKS.md (original CQ00–CQ11 seeds), VALIDATION.md (test matrix).
- New planning authority proposal: TASK-PACKS.md (17 durable leaf concerns) and TASK-DAG.md (dependency/evidence graph). Source audit line references belong to original source; re-evaluate after any main/PR drift, especially for open PR #549.
- Allowed in Issue #556: .dev-standard/VERSION and PROJECT_OVERRIDES, documentation under docs/implementation/v0.6.1, and only necessary declarations/entrypoints. This chosen PR intentionally does not change AGENTS, root README, products, pnpm lock, package.json, CI/workflows, deployment/business configuration or running services. Normal software validation has NOT been run as part of this planning task.
- Output: a docs-and-pin-only PR against main with complete #556 acceptance mapping, a review queue, source drift handling, exact stable Issue links and post-approval controller instructions. No implementation Issues, READY state, dispatch, integration branch, main merge, tag or release in this stage.
- Unknown facts: no current Linux nonroot/real-host test execution; no v0.6.1 performance PASS; controller still needs to decide Product/L2 freeze and the final Release Gate obligations. Missing/blocked evidence is never promoted to PASS or NOT_APPLICABLE without authority.

## 3. Adoption comparison / preservation

Old project override entries for v0.3 through v0.6 remain untouched history. ADS 4.0 → 4.14 changes applicable to this plan:
1. Single immutable pinned standard + explicit v4.adoption_level, actual repository-root adoption check.
2. New structured GitHub publications use ads/github/v3; older issue/event wrapper aliases are not allowed for new events, but are retained as immutable history.
3. Existing GitHub-native Issue dependencies, exact PR SHA, self-declared distinct operator/session, optional bounded independent Review per risk, immutable Validation Tuple and full release controls remain mandatory where applicable; no Github username owner credential gate.
4. Project chooses Manual Protocol (A1); no automatic state reducer/controllers and no unapproved CI/remote-service changes.
5. Clear source-vs-product acceptance: docs/link/source checks belong to Planning; Store/Admin/runtime tests belong to implementation/integration; real Linux/rollback/cloud tuple tests are local.
6. Existing v0.6 source-only deploy/HOLD history remains nontransferable. This planning PR does not resolve Q02 two-real-host, Q03 cell host-route, Q06 external provider/domain, or any current release blocker.

Activation checks after approval:
- Verify actual main/proposed PR source and ADS commit; verify git topology and run pinned scripts/verify_project_standard.py <real-runx-project-root> (or equivalent); check pin, adoption declaration uniqueness and compatibility.
- Perform minimal docs-only links/diff/task-graph checks at exact planning PR HEAD; confirm project root checks executed, not synthetic fixture-only.
- Confirm required independent Planning Review PASS on that SHA (not builder self-review); recheck changed PR HEAD if amended.
- Approve integration mode and freeze current Product/L2/Task DAG decisions; merge/adopt per actual controller decision, then create version/v0.6.1 and materialize native Issues/blocked_by from plan.
- If required source verification unavailable: record BLOCKED/NOT_RUN; do not call the pin operationally verified. A prospective planning pin is not a waiver of full adoption checks.

## 4. Explicit hard decisions and compatibility accounting

### CQ07 — approved narrow permission exception

Deployment-wide storage aggregate reveals tenant/path-sensitive operational information with no proven tenant isolation. Only **authenticated deployment admin** may receive it; viewer/operator may not access it through API, HTML or diagnostics. No silent fallthrough to operator role. Report permissions remain as-is and must be separately tested. Querying trusted configured storage root with bounded async opendir/read, no symlink following and explicit unknown/truncated/error results is necessary; when concurrent untrusted path mutation makes containment unprovable, disable this inspection instead of claiming safety. Do not guess tenant from paths or show EACCES/timeout as 0 usage.

This is an approved behavioral/access change, not a mechanical extraction. Document existing-vs-new visibility and deny-positive matrix before CQ07A merge; independent security review required.

### CQ02 / CQ04 / CQ09

- CQ02 signs the identical canonical JSON/newline/null bytes (baseline fixed vectors), keeping signer owner and CP nonce/currentness/auth distinct.
- CQ04 reads candidate identity from authoritative record_json, 0/1/2+ via LIMIT 2 across all tenants/states/platforms, without filtering conflicts; tenant guard before any DB call. Expression index is nonunique, schema head unchanged, old-source reopen and corrupt-record differences explicit.
- CQ09 aborts both Admin CP transports after headers and body deadline; mutation timeout outcome UNKNOWN, no automatic replay; separate authentication transports and error surfaces retained.

### Drift and double-work exception — v0.6 open PRs

At planning time there were 7 open v0.6 PRs: #545, #547, #548, #549, #550, #551, #553. They are not v0.6.1 task completion or baseline acceptance. Open PR #549 specifically introduces findOciRevisions using redundancy columns and unbounded mapped results; it overlaps CQ04 but does **not** automatically meet CQ04 authoritative-JSON/LIMIT2 constraints. Before constructing CQ04 implementation issue/pack base:
(a) inspect #549 exact merged or rejected disposition; (b) compare actual SQL identity/candidate cardinality/Store guard/replaceRevision behavior with CQ04; (c) keep only outstanding delta, never rerun overlapping work blindly; (d) escalate any changed security admissibility or schema policy to architecture review. PR #553 modifies contracts import paths, relevant when binding CQ02, so refresh after its disposition. Other PRs may change the integration HEAD; no guessed rebasing.

## 5. Responsibility & Review checkpoint queue

| Checkpoint | Required evidence / question | Decision owner | When |
| --- | --- | --- | --- |
| R-PLAN | #556 acceptance, ADS v4.14 actual adoption level, 17-pack DAG, role/diff/negative matrix, no runtime edits | independent local Reviewer; Claude optional | before planning PR accepted |
| R-ARCH-SIGN | CQ02 proof bytes, subject/null/Unicode, signer-vs-verifier and immutable fixture oracle | independent security/crypto Reviewer, Claude recommended | before CQ02 contract freeze; exact HEAD after code |
| R-ARCH-STORE | CQ03 transaction/class/codec owner, CQ04 record_json/index/CAS/ambiguity, #549 collision, schema old-source reopen, corrupt row diagnostics | independent Store Reviewer, Claude recommended | before affected L2 finalization; code exact HEAD |
| R-ARCH-ADMIN | CQ05 registrar minimal rights, CQ06 redaction and tenant joins, CQ07 admin-only diagnostics and filesystem races, CQ08 reachability vs qualification | independent security Reviewer, Claude recommended | before affected L2 finalization; exact implementation HEAD |
| R-ARCH-DEADLINE | CQ09 both transports, slow header/body and unknown-outcome mutation, zero-replay | independent transport Reviewer, Claude recommended | before CQ09 implementation; exact HEAD |
| R-INTEGRATION | CQ11 exact integrated regression/perf/nonroot source install, rollback, security and capability matrix, inherited HOLD | independent integrated Reviewer and release Controller | after integration evidence |

Review Policy for R-PLAN is REQUIRED by Issue #556. Leaf Review Policy is exactly in TASK-PACKS.md; not every docs/tool leaf needs mandatory review. A Claude pass may count only if truly independent logical context and covering the current exact subject; no future PASS is predeclared here. Web session for this planning change self-identifies as chatgpt-web:runx-v061-plan556, session_ref=runx-556-plan-r1; GitHub account is only a transport identity. The local Codex controller/validator independently self-declares its own operator/session when acting.

Builder/Validator allocation:
- ChatGPT Web: planning, Task Packs, high-context implementation, test fixtures, bounded repair, source-only CQ00 probe/bench scripts, exact source reviews when acting in a separate reviewer context.
- Local Codex controller: architecture/change adjudication, dispatch, dependency and integration control, native Issue materialization after approval; local nonroot SQL/performance/live host validation and release decisions.
- Claude: optional independent critical cross-review, started by user through controller-provided pointer-only trigger; not implicitly involved now.
- User: may trigger defined pointer-only GitHub Issue execution, not transport large specs or credentials.

## 6. Planning acceptance crosswalk (#556)

| #556 requirement | proposed source/evidence | status |
| --- | --- | --- |
| Standard adoption + planning PR, product/lock zero edits | .dev-standard/VERSION, overrides, this plan, PR diff | authored; live verifier/review NOT_RUN |
| CQ07 least privilege and Web/local split | section 4, TASK-PACKS CQ07A/B | documented / implementation PLANNED |
| Traceable DAG/Packs/deps/Review/validation | TASK-DAG.md, TASK-PACKS.md, same-directory VALIDATION.md | authored / review pending |
| Cross-review queue | section 5 | planned, no invented PASS |
| All implementation planned, first READY only after approval | TASK-DAG.md, section 7 | enforced by planning contract |
| No main merge, tag, release, public cloud effects | PR process and diff | no such effects authorized |

## 7. Exact next entry after independent review

Controller reads Issue #556 + current Planning PR + its exact HEAD; runs repo-root verifier and docs structural gates; handles all P0/P1 findings with minimal planning PR amendment and delta-review; decides approved planning baseline and Product/L2 authority. Only after that: create version/v0.6.1 from approved current integration SHA, materialize native planned Issues and dependencies, set individual contract/Review Policy/milestone where available; JIT first READY and Execution Pack once predecessor/authority gates actually hold. If GitHub dependency APIs cannot be used, record native-dependency readback BLOCKED and avoid inventing a canonical live DAG from prose. Close Issue #556 only after required planning Review/verification and actual acceptance, not simply because a PR exists.
