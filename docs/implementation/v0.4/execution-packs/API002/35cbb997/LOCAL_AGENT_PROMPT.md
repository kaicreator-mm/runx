# API002 local agent prompt — PREP DRAFT (NOT BOUND / NOT DISPATCHABLE)

> **BOUND — EXECUTABLE under dispatch `v0.4-API002-B1`.** Pack `v0.4-API002-35cbb997-E1`,
> base `version/v0.4.0@35cbb9970627f1bd2edda450aa9bd823b5241144`, Q1–Q8 adjudicated
> (CONTROLLER_ADJUDICATION #110 comment 5985651646), `RES002@35cbb9970627f1bd2edda450aa9bd823b5241144` bound.
> Execute only per that dispatch; the pre-binding draft warning below is superseded:

## Mission (one paragraph)

Implement API001's application routes in the existing admin service over the same CP domain services (RT003
revisions/builds, ENV002/ENV003 execution, CHK002 Save, RES001 Release, RES002 Resume, Delete, operation polling,
checkpoint summary), using the existing sessions+CSRF (forms) and Bearer (machines) machinery, with an
authenticated request-bound principal assertion from admin to CP that the CP verifies BEFORE domain entry
(W2-R1 §API002 Contract; L2 §9). New routes fail closed when verification is unconfigured; legacy routes are
untouched.

## Non-negotiables

1. **S0 is read-only.** `packages/contracts/src/application-api.ts` is the frozen authority — DTOs, Principal,
   action vocabulary, assertion payload/verifier port, safe errors, outcome helpers. A needed change routes as
   TASK_PACK_DEFECT; never edit locally.
2. **Domain logic stays with its owners.** Consume `EnvironmentService`, `ReleaseOrchestrationService`,
   `CheckpointSaveService`, `RuntimeRevisionService`, the merged RES002 resume entry — through their public
   surfaces only. No lifecycle state, no admission rule, no store write, no orchestration internals.
3. **Security invariants are kernels, not suggestions.** K1 assertion-bound verified domain entry (fail-closed,
   single-use nonce, exact binding); K2 tenant from principal only; K3 role+visibility+CSRF for every mutation;
   K4 per-object visibility on every kind incl. logs/evidence/signed artifacts (guessed IDs → pinned
   not-visible); K5 durable op truth, never optimistic success.
4. **No new IAM.** Session + api-token + the bound-Q1 internal-channel credential is the complete credential
   universe. Anything more is ARCHITECTURE_CONTRADICTION — stop and route.
5. **Write set only.** Admin application module(s) + additive S4 registration/config in `server.ts` +
   `index.ts` exports + CP `application-gateway` module + tests + L3 + `verify/v0.4-api002/**`. No contracts,
   pages.ts, CLI, agent-auth modules, store schema, manifests.
6. **Legacy is frozen.** Zero deleted legacy registration lines; existing admin/CP suites green (F3).

## Test discipline

- Every test names its oracle ID (`API002-P1..P4`, `N1..N8`, `F1..F3`, `DC-*`, `MN-*` from the bound TEST_MATRIX).
- §3c: invariants enforced at exported surfaces; direct-construction adversarial negatives; coverage table in the
  report; boundary forms (omitted vs null vs empty, stale vs current, before vs after invocation).
- P4 real channel: two real HTTP listeners per the bound Q7 topology; record pids/ports/secret-provenance
  (never the secret). Absent gate ⇒ record the Controller-sanctioned fallback explicitly, never a silent pass.
- Evidence: `verify/v0.4-api002/<run-id>/` raw `.txt` + `SHA256SUMS`; code commit C first; explicit non-claims.

## Stop and route (do not improvise)

Unreplaced placeholders; unresolved Q; anchor/symbol mismatch at the bind tree; any need for an S0 edit, a new
IAM/credential kind, a UI page, a CLI/composition edit, or an agent-auth change; an exact security-semantic
choice not derivable within F1; local gates failing — BLOCKED with command/exit/raw output. All routing goes to
the Controller (#110, copy on #127).
