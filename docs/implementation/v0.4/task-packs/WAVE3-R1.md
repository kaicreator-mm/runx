# v0.4 Wave 3 Task Packs — W3-R1

Controller/operator: claude-code:runx-v04-task-pack-controller; session: runx-v04-task-pack-w123-20261002; transport: github:kaicreator-mm.
Planning authority only. Three validation/closure concerns: INT001 (integration harness + Critical Journey evidence), VAL001 (independent Validation role), C001 (Controller Version Closure). No Builder/Validator execution, Candidate Freeze, Hidden Validation, Release Qualification, merge or tag is authorized by this artifact.

## Exact shared frozen inputs (normative in every pack)

- Frozen PRD: docs/PRD-v0.4-DRAFT.md at commit 935a57334ec3781323537b7ad16432fb50d64a5a, tree 580bfb9d587d9889848fbf3c7067648875a91043, blob 9daa112560c7d93c8c8610a3823ce3bfa001c92c.
- Product Freeze: docs/implementation/v0.4/PRODUCT-FREEZE-v0.4.md at dcfc61b41d4c36f98926cf589b6fa0e47d9ad127, blob cb475f978110a0229879e13457d03face89a84d8.
- Frozen L2: docs/L2-ARCHITECTURE-EVIDENCE-v0.4.md at b099c8515af0b41c0dd4efc9d0efdf487865a017, blob d1d55d5aa5b06a1ff6226fa962ceab182af5d0b2; adoption #106 comment 5939950570.
- Frozen DAG: #108, DAG-v0.4-R1, exact body UTF-8 SHA256 2b973c116a3fad674b8738ad64cccaeaf2377898054c7642177a832826ed2a3e; freeze #108 comment 5940698815; review #109 comment 5940168987. Repository checkpoint docs/TASK-DAG-v0.4.md at 615dadd01895a325be2246f99c9f037e4dd8ed33, blob 31b2b97f969f8071b6b075804e63ba413f1800c1.
- Upstream Task Packs: W0-R1 (f23fdc95e3ce3887a10a1bc67c03beb832f1013f, blob 5d780015be4026684fd1315d759fc90caf21d82e); W1-R1 and W2-R1 in the same checkpoint commit as this file.
- v0.3 release authority: annotated v0.3.0 -> 52428a2fdfac78abd11ed4f70525b49b9f71a49e; #46 comment 5933267447 and its release non-claims.
- ADS v4.0.0: kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5 (VALIDATION_STANDARD, RELEASE_STANDARD, EXECUTION_PACK_STANDARD); runx project overrides apply within frozen authority.
- Integration/merge target: version/v0.4.0.

## Common rules for Wave 3

The W1-R1 common rules (pack vs JIT Execution Pack boundary, lifecycle/completion identities, oracle ID convention, evidence format, failure routing, global forbidden scope, revision rule) apply. Wave 3 differences:

- Validation roles never repair product source. A product defect found by INT001/VAL001 is FAIL and is routed to the owning concern as separately authorized Builder work; the run is repeated on the successor candidate.
- Real-tuple obligations: real Linux/amd64 worker, configured BuildKit + private registry, checkpoint storage backing, compute (fixed pool and/or provider where claimed), Web UI toolchain. A missing tuple is BLOCKED, never PASS; a local/unit/probe PASS never substitutes.
- Candidate discipline: exactly one candidate SHA/tree per run; visible gates PASS on one candidate before Candidate Freeze; Hidden Validation after Candidate Freeze; any successor candidate requires impact disposition and the re-runs the standard requires.
- Private Hidden validation material stays out of Builder context and out of GitHub; only identity/checksum/result and a public-safe summary are published.
- INT001: RISK=high; REVIEW=required for its harness PR; L3 replaced by a CJ plan document; FREEDOM=F1 (harness engineering), zero freedom over expected outcomes. VAL001: independent Validator profile (LOCAL_VALIDATOR / PLATFORM_VALIDATOR), no self-PASS by any Builder of v0.4 concerns. C001: Controller Release Qualification (high risk, evidence audit), not an implementation PR review substitute.

## INT001 — Critical Journey

RISK=high; REVIEW=required (harness PR); FREEDOM=F1 harness; EXECUTOR=lower-cost LOCAL_BUILDER eligible for harness/fixtures after JIT pack; execution needs the full real tuple; Strong-capable review. Branch slug `critical-journey`.

### Context
Assembled-candidate integration evidence: the PRD §5 Critical Journey through the Web UI, corroborated by the Application API and underlying digest/owner/storage facts, plus §7 Job + Environment RuntimeRevision reuse and the lifecycle/auth negatives assigned to integration in the DAG validation mapping. Test harness and bounded trusted fixtures only.
### Frozen PRD reference
§§5, 6 (all 19 journeys as assigned), 7, 12 items 1–4 and 6.
### Frozen L2 reference
§12 (validation architecture; tuple separation; Desktop probe is not real PASS), §10 later obligations.
### Frozen DAG reference
Wave 3 INT001 row; UX001 + UX002 + WIR001 -> INT001; INT001 -> VAL001; DAG "Validation mapping / gate authority" integration-owner column.
### Dependencies
UX001, UX002, WIR001 completion identities (transitively every Wave 0–2 concern). Fixture/oracle/environment preparation may start early once frozen inputs are stable; execution requires the dependency-complete exact candidate.
### Contract
CJ steps on one candidate SHA/tree: authorized project context with Dockerfile -> Create Environment in Web UI -> build -> READY RuntimeRevision digest -> allocation -> READY -> work A in /workspace (dirs, text/binary, exec bit, symlink) and outside-root sentinel -> manual Save C1 -> work B -> Release (Save C2 then compute closed) -> RELEASED visible, compute absent -> Resume on replacement compute -> C2 restored -> A+B present with fidelity, outside-root sentinel absent -> further work succeeds -> PASS. Each UI step corroborated by API state and underlying facts (revision digest, owner generation/node, checkpoint revision/hash, allocation/provider record).
Reuse: one READY revision executed by a Generic Job and an Environment, both proven to run the identical `repository@manifest_digest`.
Negatives in INT001 scope: first Release without manual Save; Release Save failure keeps allocation; Save during execution and overlapping Save rejected; corrupt/missing/wrong checkpoint and no-valid-checkpoint Resume non-READY; stale R1 result after R2 rejected; viewer mutation and cross-tenant guessed-ID denial through UI+API; Delete truth with shared revision retained and purge pending; UI never optimistic.
Outcomes: product defect = FAIL (route to owner); missing environment = BLOCKED; each step records actual commands, process/digest/effect evidence.
### Semantic kernel
INT001-K1 every PASS step has UI observation + API corroboration + underlying fact on the same candidate.
INT001-K2 Job digest executed = Environment digest executed = revision manifest digest.
INT001-K3 restored tree after Resume ≡ tree at Release (within Workspace Root fidelity contract); outside-root state absent.
INT001-K4 harness contains no product-source change.
### Tests
INT001-P1 full CJ; INT001-P2 Job+Environment reuse; INT001-N1..N10 the negatives listed in Contract, each with its PRD §6 journey number recorded; INT001-F1 BLOCKED classification when a tuple component is unavailable, with logs.
### Failure handling
Common Wave 3 rules. Wiring gaps found here route to WIR001/owners; INT001 is not a hidden wiring fix task.
### Implementation boundary
Integration/CJ harness, browser automation, bounded trusted fixtures, public-safe evidence. No product source edits.
### Acceptance evidence
CJ plan; exact candidate SHA/tree × tuple identity (Linux/amd64, BuildKit/registry, storage, compute, UI toolchain) × CJ profile; per-step evidence; reuse proof; negative outcomes; non-claims.
### Allowed write set
Integration/CJ harness directory and fixtures chosen at JIT (outside product packages), CJ plan doc under docs/implementation/v0.4/, verify/v0.4-int001/.
### Forbidden scope
Common forbidden scope; product source repair; weakening expected outcomes; private Hidden material.
### JIT Execution Pack inputs
UX001@, UX002@, WIR001@ merge SHAs; exact candidate; tuple identities. Open planning observation OBS-1 (recorded at the W1–W3 readiness checkpoint): the concrete gated-worker execution path by which a Generic Job runs `repository@manifest_digest` for §7 reuse must be confirmed by the Controller before INT001's JIT pack; INT001 does not choose or build that path.

## VAL001 — Independent Validation

RISK=high; ROLE=fresh independent Validator (not any v0.4 Builder/Controller context); REVIEW=n/a (validation authority); EXECUTOR=Strong-capable or qualified LOCAL_VALIDATOR/PLATFORM_VALIDATOR with real tuples. Branch: none for product; reports only.

### Context
Independently reconstruct the exact candidate and run the required visible validation matrix, then after Candidate Freeze run Hidden Validation. Never fixes product.
### Frozen PRD reference
§§6, 7, 10, 11, 12.
### Frozen L2 reference
§12, §10 remaining obligations (production build/registry cold pull, full N001 OCI gate, real provider/OSS where claimed, process-death/currentness, authenticated UI/API, reuse, v0.3 regression).
### Frozen DAG reference
Wave 3 VAL001 row; INT001 -> VAL001 -> C001; validation-mapping VAL001 column.
### Dependencies
INT001 completion identity on the candidate. Hidden pack preparation may proceed independently earlier.
### Contract
Visible matrix on one candidate: full affected regression (`pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, builds); real build/registry with cold replacement pull; complete N001 OCI gate on repeated supported-worker runs; currentness/crash (process-death) negatives; auth negatives (viewer, guessed ID, cross-tenant, machine scope, forged principal); workspace fidelity/exclusion; provider/storage effects where claimed; inherited v0.3 side-effect/lease/network/retry behavior. All required visible gates PASS on one candidate -> request Candidate Freeze -> independent Hidden Validation on the frozen candidate. FAIL/BLOCKED/NOT_RUN never become PASS.
### Semantic kernel
VAL001-K1 one candidate identity per report; any source change = new candidate.
VAL001-K2 PASS requires every mandatory tuple executed; unexecuted = NOT_RUN.
VAL001-K3 validator writes no product source.
### Tests
VAL001-P1 visible matrix; VAL001-P2 Hidden Validation; VAL001-N* each negative family above; VAL001-F1 BLOCKED reporting with logs.
### Failure handling
Product defect -> FAIL + routed repair Issue; environment missing -> BLOCKED; contradictions -> Controller.
### Implementation boundary
Validation execution and reports only.
### Acceptance evidence
Independent exact-SHA visible report; frozen candidate identity; Hidden pack identity/checksum/result + public-safe summary; commands/exits, clean source proof, tuple identities.
### Allowed write set
verify/v0.4-val001/ public-safe reports; validation report comment on the VAL001 Issue; private Hidden storage outside GitHub.
### Forbidden scope
Product source edits; self-PASS by Builders; publishing Hidden material; reusing v0.3 evidence as v0.4 PASS.
### JIT Execution Pack inputs
INT001@ and candidate SHA/tree; validator identity/independence record; tuple identities.

## C001 — Version Closure

RISK=high; ROLE=Controller Release Qualification with evidence audit; EXECUTOR=Strong-capable Controller. Branch slug `version-closure` (docs only).

### Context
Docs/architecture/API/known-limitations reconciliation and Release Qualification of the validated candidate. No new feature.
### Frozen PRD reference
§§10, 12 (items 7–8), 9 (non-claims).
### Frozen L2 reference
§13 non-goals; §12.
### Frozen DAG reference
Wave 3 C001 row; VAL001 -> C001.
### Dependencies
VAL001 completion (visible + Hidden results) on the frozen candidate.
### Contract
Re-read frozen candidate ref SHA/tree and all required gates; verify CJ/Hidden/real-platform/production build and packaging/install where authority requires; reconcile documentation (Workspace Root coverage, excluded state, trust boundary, safe Release semantics, API surface, known limitations, preserved non-claims); compare final-main/integration identity and content under release policy. Any docs/config change creates a successor candidate requiring impact disposition, revalidation/refreeze/Hidden as applicable. Output: Release Qualification PASS/FAIL/BLOCKED with exact candidate/final baseline, terminal tasks, deferred scope, evidence links.
### Semantic kernel
C001-K1 Release PASS ⇒ every required gate PASS on the same final identity.
C001-K2 planning approval or task PASS is never Release PASS.
### Tests
C001-P1 gate inventory complete; C001-N1 any NOT_RUN/BLOCKED mandatory gate -> not PASS; C001-N2 successor docs change triggers impact disposition.
### Failure handling
Missing evidence -> BLOCKED; contradictions -> Product/L2 amendment route.
### Implementation boundary
Documentation reconciliation and qualification record only; no merge/tag without separate release authorization.
### Acceptance evidence
Release Qualification record with exact identities and evidence links; preserved non-claims.
### Allowed write set
docs/ reconciliation (README/ARCHITECTURE/known limitations), docs/implementation/v0.4/RELEASE-QUALIFICATION-v0.4.md, C001 Issue terminal.
### Forbidden scope
New features; source changes; claims of excluded capability; merge/tag without release authorization.
### JIT Execution Pack inputs
VAL001 results and candidate identity; release policy at pinned ADS.

TASK_PACK_REVISION=W3-R1
READINESS=REVIEW_CHECKPOINT_PENDING
IMPLEMENTATION_AUTHORIZATION=NO
