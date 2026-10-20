# runx v0.6.1 — proposed durable Task Packs (R1)

Status: PLANNED / NOT FROZEN / NOT DISPATCHABLE. Planning owner: Issue #556. Candidate scope: README.md, AUDIT.md, TASKS.md, VALIDATION.md in this directory at original proposal dd61c3c. All 17 leaf packs below are planning contracts, not GitHub implementation Issues. On approval, materialize each leaf as an individual Issue referencing its pack section; retain this file as the planning checkpoint, not a mutable live status board. Changes after freeze require an explicit revision.

## Shared contract for all leaf packs

- Product/architecture authority: runx current integration baseline after controller reconciliation; v0.6.1 README/AUDIT/TASKS/VALIDATION plus the controller-adopted Product/L2 decision. No code task starts before Product/L2 and this DAG are approved.
- Integration target: proposed version/v0.6.1; short-lived task/fix branches JIT from its then-current HEAD, one concern per PR. The audit main SHA ab0ba869 is a study reference, **not** an immutable implementation base. Future JIT Execution Packs must pin current base, exact source map, test/failure matrix, staleness handling and allowed/forbidden changes.
- Scope: only the named concern and its directly related tests/docs. No dependency installs, lockfile edits, business/CI config or new provider support by default. Product runtime files are forbidden by Issue #556 **in this planning PR**; the scopes below describe future tasks only.
- Integrity: preserve existing contracts, tenant-before-Store guard, single SqliteStore connection and transaction owner, replay/idempotency, error identity and cloud capability boundaries. Distinguish known compat exceptions: CQ07 admin-only storage-wide summary; CQ08 truthful reachable; CQ09 mutation outcome unknown after timeout.
- Task validation owner: Web Builder may author code/tests and run only checks actually available; local Codex/validator owns Linux nonroot, live SQLite behavior/benchmarks and true integration/real-host closure. No result may be claimed PASS without exact tested SHA, command, exit and tuple.
- Review: stated per leaf; required independent Reviewer must use a different self-declared logical operator/session and bind PASS to exact PR HEAD. Claude cross-review is recommended for the high-risk checkpoints but not pre-claimed.
- Freedom: F0_MECHANICAL for pure movement or re-exports; F1_BOUNDED_IMPLEMENTATION for bounded internals; permission/security/architecture changes beyond the approved exception route as F3_ARCHITECTURE_REQUIRED. Default failure: stop affected task, retain truthful FAIL/BLOCKED/NOT_RUN and notify controller on Issue/PR. No silent scope growth.
- Required gates for all implementation leafs: targeted typecheck/tests applicable to changed exports/branches (concern), exact PR review as stated, and version CQ11 integrated gates (closure). This does not turn all tasks into full regression owners. Existing external qualification gates remain owned by their original authority.

## Index / dependency graph

| Leaf pack | Original CQ | blocked by | Review | risk | execution / validation |
| --- | --- | --- | --- | --- | --- |
| CQ00 | CQ00 | planning approval | recommended | medium | Web script; local baseline validator |
| CQ01 | CQ01 | CQ00 | not-required | low | Web documentation |
| CQ02 | CQ02 | CQ00 | required | high | Web build; local vectors/integration |
| CQ03A | CQ03 | CQ00 | required | medium-high | Web mechanical; local Store |
| CQ03B | CQ03 | CQ03A | required | medium-high | Web mechanical; local Store |
| CQ04 | CQ04 | CQ03B, PR #549 disposition | required | high | Web code; local SQLite/rollback |
| CQ05A | CQ05 | CQ00 | required | medium-high | Web; local Admin |
| CQ05B | CQ05 | CQ05A | required | medium-high | Web; local Admin |
| CQ05C | CQ05 | CQ05B | required | medium-high | Web; local Admin |
| CQ06A | CQ06 | CQ05C | required | high | Web; local negative observations |
| CQ06B | CQ06 | CQ06A | required | high | Web; local view integration |
| CQ07A | CQ07 | CQ06B | required | high | Web; local disk/path/permissions |
| CQ07B | CQ07 | CQ07A | required | high | Web; local reports/limits |
| CQ08 | CQ08 | CQ06B | recommended | medium | Web; local injected HTTP probes |
| CQ09 | CQ09 | CQ02, CQ05C | required | high | Web; local timeout/race |
| CQ10 | CQ10 | CQ01,CQ02,CQ04,CQ06B,CQ07B,CQ08,CQ09 | recommended | medium | Web tooling; local benchmark |
| CQ11 | CQ11 | CQ10 | required | high | local validation; Web evidence/review assistance |

Dependencies refer to completed/merged task results; they are **not** native GitHub dependencies yet. The CQ04 PR #549 disposition is a source-currentness prerequisite, not an invented Issue dependency. Independent leaves after CQ00 may run in parallel if base/currentness and write sets allow, but Admin shared server.ts changes are serialized via CQ05A→B→C→CQ06→CQ07/08; CQ09 also waits for CQ05C. CQ07A/B serializes the shared disk/report inspection ownership. CQ11 aggregates all.

## Pack CQ00 — baselines and repeatable probes

Concern: produce current baseline test/benchmark harness, **not** repair runtime logic. Allow: scripts/quality/** for read-only AST, live SQLite and request-response benchmark drivers, verify/v0.6.1-baseline/** evidence, and the minimal root script command if separately authorized on its implementation Issue. No product sources, lock or CI. F1.

Acceptance: exact main/integration identity + tree, run environment and known baseline failures; repro harness generates comparable records/10k revisions (and valid OCI ambiguity) plus bounded filesystem/deadline workload, cold/warm p50/p95 and raw data without secrets; AST branchSites definition and graph documented; baseline authority and skip/blocked separated. A Web-authored harness is NOT local performance PASS.

Concern gates: source-level script checks by Web; real nonroot Linux Node24/pnpm and product baseline commands by local Validator, repeatable clean checkout. Review recommended; a toy array filter alone cannot satisfy the SQLite oracle.

## Pack CQ01 — current project documentation and support matrix

Concern: one truthful documentation entrypoint. Allow: root README.md, AGENTS.md, docs/README.md, docs/CONVENTIONS.md, docs/ARCHITECTURE.md, docs/OPERATIONS.md, project overrides and version docs; never historical frozen PRD/L2/DAG/Task Packs. F1 docs-only.

Acceptance: current vs historical references and source/qualifications separated, node/pnpm/monorepo commands derive from real manifests, v0.6.1 is labeled PLANNED until accepted, four-column config/health/qualification/support matrix, CQ07/CQ09 visible behavior documented, no deprecated claim of Native/NFS/Ingress qualification. Gate: docs links/source-command check; Review not-required.

## Pack CQ02 — canonical assertion bytes

Concern: move duplicate pure signing codec to contracts without moving verification authority. Allow: contracts/src/application-assertion-codec.ts and export, only codec imports/exports in admin/src/application-api.ts and control-plane/src/application-gateway.ts, direct fixture/tests. F1 for byte-equivalence; F0 on movement.

Acceptance: independently frozen baseline literal UTF-8/hex vectors for domain/newline/Unicode/escaping/object keys, null vs undefined optional subject, tenant/role/path/body/nonce change negatives; Admin signer and CP verifier use exactly one codec implementation; prior re-export API preserved; nonce, currentness, constant-time comparison and auth remain CP-owned. No wire drift. Gate: vectors plus direct Admin/CP tests; required independent crypto-contract review. Cross-check: Claude recommended before L2 freeze and on exact implementation HEAD.

## Pack CQ03A — Store records/types/errors extraction

Concern: separate type declarations, Store interface and singleton error definitions; avoid behavior changes. Allow: CP store/{sqlite,records,store-contract,errors}.ts, CP index, related type/Store tests. F0.

Acceptance: existing import/export surfaces still compile; one error class identity and instanceof, identical constructor/SQLite schema/BEGIN/ROLLBACK and CAS; no new DB instance or generic repository. Gate: CP Store, single-active, environment and runtime revision tests; Review required for boundary diff.

## Pack CQ03B — Store row codecs extraction

Concern: move basic row/primitive decoding functions while preserving exact error/null semantics. Allow: CP store/{sqlite,row-codecs,records,errors}.ts and direct Store tests, no SQL/transaction/migration rewrite. F0/F1 constrained.

Acceptance: row-to-record behavior and schema failures byte/shape equivalent, runtime dependency graph acyclic, no duplicated errors, one transaction owner and DB connection. Gate: direct Store and cross-domain transaction regression; Review required. CQ04 binds after this merge.

## Pack CQ04 — bounded OCI candidate lookup and schema compatibility

Concern: replace repeated whole-table revision decode with a source-of-truth candidate query **after** PR #549 merge/disposition. Allow: CP Store interface/sqlite/schema one nonunique expression index, optional runtime-revision-queries.ts, v06-oci-assignment-owner.ts and direct tests/benchmarks. F1; no reaper decision changes.

Acceptance: before ANY Store read tenant/deployment guard; candidate set spans all tenants/platforms/states; filter on json_extract(record_json, source_kind/repository/manifest_digest) and LIMIT 2; decode at most 2 matched records; record_json beats redundant columns that may drift after replaceRevision; 0/1/2+ and foreign/READY/pending/ambiguous/error cases preserve refusal; malformed candidate fails closed; disclose noncandidate corrupt-record diagnostic difference; SQLite query plan uses actual expression index on 10k dataset. Nonunique idempotent index, no schema-head bump; old-source reopen/rollback documented.

Conflict gate: open PR #549 already implements findOciRevisions using redundant columns and unbounded candidates. Controller MUST compare its merged exact semantics first; keep CQ04 as correction/delta only and do not create a duplicate competing full implementation. Required Store/authorization and schema/rollback review, Claude recommended before L2 and on changed HEAD.

## Pack CQ05A — Admin types and least-authority read context

Concern: move public types and define minimal injected read-only registrar capabilities. Allow: admin/src/server.ts, server-types.ts, routes/read-context.ts, necessary direct tests. F0/F1.

Acceptance: prior public imports re-export, no any-context, auth/tenant/CSRF remain owner-held, no new role inference or bypass, routes untouched. Gate: public import compile + admin auth/denial tests. Review required.

## Pack CQ05B — overview/workload read route extraction

Concern: move existing overview and workload read routes to registrars. Allow: admin/src/server.ts, routes/read-overview.ts, routes/read-workloads.ts, direct view/tests. F0.

Acceptance: same verb/URL/schema/status/HTML escaping/tenant requirements; no login/mutation/SSH changes; constructor wiring explicit and bounded; denied users remain denied. Gate: route and auth integration; Review required.

## Pack CQ05C — operation read route extraction

Concern: move operation/history/status read routes to minimum read registrar context. Allow: admin/src/server.ts, routes/read-operations.ts, direct page/route tests. F0.

Acceptance: same route and exports, no mutation/CSRF/CP transport behavior drift, no catch-all registrar, prior smoke/negative auth oracles preserved. Gate: Admin routes and operation projections; Review required.

## Pack CQ06A — observation redaction/freshness core

Concern: extract Admin-local pure types, masking, freshness and error classification. Allow: admin/src/ui/console-observations.ts and observations/{types,redaction,core}.ts, adjacent tests. F0/F1.

Acceptance: single redaction behavior, no secret-bearing new path, existing facade exports and JSON shape, failing observations not health; don't move CP/Node validation authority into sanitizer. Gate: fixed redaction inputs and injection/tenant negatives; required security review.

## Pack CQ06B — domain-specific observation projections

Concern: split Job/Storage/Network/Reuse/Compute/Provider/Image projections under Admin observations; old facade explicit re-export. Allow: admin/src/ui/console-observations.ts and observations/domain-*.ts, direct tests. F0/F1.

Acceptance: unchanged role/tenant joins, freshness/health/qualification separated, no hidden data escalation; import graph directed, no new runtime cycle. Gate: domain projections, leakage negatives; required independent review.

## Pack CQ07A — admin-only bounded storage inspection

Concern: replace synchronous /storage traversal with configured-root bounded async filesystem scanning and explicitly reduced viewer/operator visibility. Allow: admin inspection/local-storage.ts, admin server/read route wiring, direct storage/UI/auth tests and operations docs. F1 inside approved CQ07 exception.

Acceptance: storage-WIDE aggregate returned only to authenticated deployment admin; viewer/operator must not see it in API, JSON or rendered HTML. Never infer tenant from directory names. Root comes from trusted composition config; no symlink following, no traversal out of root, bounded entry/depth/concurrency/time/deadline, no Promise.all(all files), clear complete/truncated/errors/unknown status; no fabricated zero on EACCES or missing root; if untrusted concurrent replacement cannot be proven contained, disable scan with honest unavailable status. Reports are not covered by this permission narrowing. Local path/symlink/EACCES/race and role negatives required; independent security review, Claude recommended.

## Pack CQ07B — bounded asynchronous report inspection

Concern: replace sync report directory/files parsing without changing report authorization. Allow: admin inspection/local-reports.ts, read route/server wiring, bounded parsing/tests/docs. F1.

Acceptance: existing report role policy unchanged; per-entry and aggregate file/byte/deadline/concurrency limits, partial/error explicitly surfaced and properly redacted; traversal and symlink safety, JSON/error cases, large input and role tests; no false empty/healthy when IO fails. Validation owns local nonroot filesystem fixture; required independent review.

## Pack CQ08 — listener reachability truth

Concern: replace catch-and-time timing heuristic with configurable HTTP listener probe. Allow: Admin listener inspection/probe, config read wiring, relevant route/view and tests. F1.

Acceptance: real Response (even HTTP error) proves only listener reachability, connection refused/timeouts are unavailable, no config => unknown; response body cancelled/closed, timers cleaned; no hard-coded host and no transport/native/cloud qualification claim. Direct injected fetch tests and render negatives; Review recommended.

## Pack CQ09 — whole-request CP transport deadline

Concern: bound Admin CP fetch including headers AND body in both existing transports while preserving independent auth/error mapping. Allow: admin/src/transport/deadline.ts, cp-client.ts, application-api.ts only deadline wiring, direct tests. F1.

Acceptance: controlled default 30s, abort covers headers+body, timers cleaned, no retries, no merged clients; mutation timeout is OUTCOME_UNKNOWN to user, not deterministically failed/no-op; avoid accidental replay; prior response error/status/nonce/header semantics unchanged. Negative slow-headers, slow-body, abort, racing response/mutation, both transports required; independent review, Claude recommended.

## Pack CQ10 — lightweight quality and benchmark tooling

Concern: finalize inexpensive repeatable structural/source quality and benchmark entrypoints. Allow: scripts/quality/**, optional minimal package.json scripts, docs/implementation/v0.6.1 and harness/evidence only; no new deps/CI/source modification. F1.

Acceptance: report measures moved responsibilities/remaining hotspots/circular runtime imports; baseline-to-final numeric data from real SQLite, scan and HTTP harness, process sample variance; no flaky timing threshold on normal CI. Gate: self-contained script/docs checks and local benchmark re-run; Review recommended.

## Pack CQ11 — integrated qualification and source deployment

Concern: collect exact candidate regression, performance comparison, old-source reopen, nonroot Linux source archive/install/upgrade/rollback, issue/review/gate closure. Allow: version validation/evidence docs and scripts that are explicitly necessary, no silent product fix under Validator role. F1 evidence; any product defect routed to separate Builder fix Issue.

Acceptance: exact candidate SHA/tree, real toolchain/uid/profile, commands/exits/raw p50/p95 and schema/index bytes, full regression with honest environment skip/flake disclosure, source-only install/upgrade/rollback with no secrets/double-active, all required cross-tenant/role/deadline negatives and capability tuple evidence. Separate QUALITY_CLOSURE, CAPABILITY_QUALIFICATION, RELEASE_VERDICT; v0.6 inherited HOLD or Q02/Q03/Q06 incomplete tuples are not auto-resolved. Required independent final integrated review and controller release determination. Any unexecuted applicable gate remains NOT_RUN/BLOCKED.

## Materialization and execution boundary

The 17 leaf packs are proposal artifacts. Controller first independently reviews this PR and records Product/L2/safety decisions and source-currentness; only then create version/v0.6.1 and one native Issue per leaf, with state:planned, individual current ads/github/v3 work_item contracts, Issue Dependencies, optional milestone and PR routing. No READY before a complete contract, real native dependency readback and authorized controller dispatch. JIT Execution Pack is generated for an actually executable leaf from current integration SHA, with agent freedom and minimal test matrix. No planned Issue or JIT artifact is being fabricated by this planning checkpoint.
