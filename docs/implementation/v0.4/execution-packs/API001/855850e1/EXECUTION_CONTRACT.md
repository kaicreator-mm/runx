# API001 execution contract — Application API Contract

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@855850e13cabdb495f1c6a4413bc6c6698ceb2d0`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

**State:** DRAFT / analysis-only under dispatch `v0.4-API001-P1`. API001 remains `WAITING_DEPENDENCY` until CHK001 is accepted and merged. `MANIFEST.yaml` deliberately carries `<BIND_AT_CHK001_MERGE>` placeholders and `manifest_sha: PENDING`; this pack is not executable. A Builder MUST stop until the Controller performs the JIT bind and emits a separate Builder dispatch.

**Preparation baseline:** `version/v0.4.0@d23ae3e9b15432daf589eb778290371ea2fc8668`, tree `02f96f1b882157e06de32f810cd9a53c408a0c83`. **Normative Task Pack:** W0-R1 §API001 at `f23fdc95e3ce3887a10a1bc67c03beb832f1013f` (blob `5d780015be4026684fd1315d759fc90caf21d82e`) plus shared frozen inputs/common rules. Pinned ADS is `88aa35a6ac6ceec859c7c1d9114828873842c0c5`.

Issue `#115`; `RISK=high`; `REVIEW_POLICY=required`; `L3_REQUIRED=YES`; `AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION`.

## 1. Required end state

1. A pure, versioned application API contract in `packages/contracts` covering the frozen families: authorized build/context and RuntimeRevision selection/status/private evidence; Environment list/detail/create; bounded explicit argv/env/workdir execution plus history/log/result; Save; Save-then-Release; current-checkpoint Resume; logical Delete; operation polling; and checkpoint summary. Exact HTTP route registration belongs API002.
2. Versioned request/response DTOs expose truthful durable-domain outcomes. POST acceptance is not lifecycle completion. DTOs represent Workspace root/exclusions, exact revision/runtime/owner diagnostic identity, compute allocation fact, checkpoint/currentness summary, durable operation ID/phase/terminal outcome and truthful purge-pending state without inventing local API state.
3. A neutral authenticated Principal port represents user or machine/token subject identity plus verified role and tenant. It must be semantically compatible with existing admin session/Bearer resolution while keeping `packages/contracts` independent of `packages/admin`.
4. Authorization is a pure role/action/object-scope policy. Viewer reads only visible objects in its verified tenant and never mutates. Operator reads/mutates within its verified tenant. Admin may make a deliberate, audited cross-tenant selection. Machine credentials inherit the same role+tenant rules. For non-admin actions, tenant comes from verified Principal, never body/query/header override.
5. Per-object authorization fails closed for guessed IDs and private facts including logs/history, source/build and RuntimeRevision evidence, checkpoint/evidence and transient signed-artifact access. Not-visible results must not leak foreign-object existence.
6. A pure internal admin-to-CP assertion contract binds at least method, path, body hash, tenant, role, issuance/expiry, nonce and operation/idempotency key. Verification is a required port before domain entry; arbitrary `X-Tenant`, `X-Role`, or a global service token alone cannot establish authority. Missing/unconfigured verification fails closed. Agent auth and exact owner/op fencing remain separate.
7. Safe public error/outcome contracts distinguish invalid, unauthenticated, forbidden/not-visible, conflict, unsupported, unavailable, ambiguous and operation failure without exposing credentials, signed URLs or foreign private evidence. Same-key+same-input observes existing domain authority; same-key+changed immutable input conflicts and never authorizes recapture or command replay.
8. Pure tests cover every Positive, Negative and Failure-oracle statement in W0-R1 §API001. They prove schemas/predicates/mappings only; API002/INT001/VAL001 own deployed transport/auth/CSRF/UI proof.
9. Focused L3 `docs/implementation/v0.4/l3/API001_application-api-contract.md` records DTO inventory, Principal boundary, assertion fields/verification port, role/action+object matrix, safe errors, async/idempotency semantics and test-oracle mapping.
10. Shared export integration is serialized slot 4 only: exactly one additive export for API001 immediately after merged CHK001 in `packages/contracts/src/index.ts`; no other `index.ts` change.

## 2. Authority and dependency boundaries

- **RT001 is consumed, not redeclared.** API001 projects immutable RuntimeRevision identities/status/private evidence already owned by `runtime-revision.ts`; it does not create a second runtime/build authority.
- **ENV001 is consumed, not redeclared.** API001 projects Environment/owner/operation lifecycle truth already owned by `environment.ts`; it does not define new lifecycle states, replay rules or allocation authority.
- **CHK001 is consumed only after merge.** PR #141 currently shows `checkpoint.ts` plus the slot-3 export, but its open head is reference-only. Controller must re-read the accepted merge before binding.
- **Admin compatibility is read-only.** On the preparation base, `packages/admin/src/users.ts` defines `admin|operator|viewer`, user `role+tenant`, session resolution and API-token `role+tenant`; `server.ts` normalizes session/Bearer auth into one role+tenant context, ranks viewer<operator<admin and scopes non-admin access to authenticated tenant. API001 represents that semantic boundary but must not import admin types, SQLite store, session/CSRF or Bearer parsing.
- **API002 owns adapters.** No Fastify route, middleware, token signing/checking, session auth, Bearer parsing, CSRF, header extraction, admin router or CP transport implementation is allowed here.
- **No new IAM/local API state authority.** The contract consumes verified principal/domain facts and cannot introduce a second user store, role source, tenant source, operation store or object-visibility authority.
- **No package/dependency changes.** `@ecf/contracts` already depends on `zod`; manifests/lockfile/workspace/toolchain are read-only.

## 3. Draft contract shape (F1 mapping)

Exact TypeScript names/module splitting remain F1 choices after binding. A conforming implementation exposes equivalents of:

- API001 contract version plus versioned schemas/types for frozen request/response DTO families;
- neutral Principal with authenticated subject kind/identity, role and verified tenant;
- closed role/action vocabulary plus pure authorization predicate taking Principal + action + object scope;
- internal assertion payload and signature-verification **ports** binding method/path/body-hash/tenant/role/time/nonce/op-key; no signing/transport implementation;
- safe application error/outcome types that preserve operation/ownership truth while redacting secrets;
- helpers/predicates for accepted-vs-terminal truth, idempotency conflict and object visibility;
- pure tests/fixtures for UI and machine clients observing equivalent domain outcomes.

Any change to role authority, tenant derivation, domain lifecycle semantics, API families or security boundary is above F1 and routes as `TASK_PACK_DEFECT` / `ARCHITECTURE_CONTRADICTION`.

## 4. Validation gates after Controller binding

Run on final exact code commit C in the separately dispatched Local Validator stage:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/contracts typecheck
pnpm exec vitest run --project @ecf/contracts
pnpm typecheck
pnpm test
```

Commit public-safe exact-head evidence afterwards under `verify/v0.4-api001/**`, recording target/base, code SHA/tree, host/OS/Node/pnpm/git identity, command exits/test counts, raw `.txt` output and `SHA256SUMS` (or project-recorded normalization). Pure API001 tests do not prove deployed routes, session/Bearer/CSRF behavior, network transport, signed-artifact delivery, CP enforcement or UI behavior.

## 5. Stop conditions

Stop and route to Controller without weakening an oracle or widening scope if:

- any `855850e13cabdb495f1c6a4413bc6c6698ceb2d0` or `manifest_sha: PENDING` remains at Builder claim time;
- CHK001 is not accepted/merged or bound dependency identity differs from Controller record;
- any declared `material_paths` changed after binding without explicit impact/rebind decision;
- current admin role/tenant/session/Bearer facts no longer map to frozen Principal semantics;
- frozen behavior would require route/middleware/token/session/CSRF/Bearer/CP implementation inside API001;
- an exact public/security semantic choice cannot be derived within F1;
- a required edit falls outside `allowed_write_set`;
- required local gates cannot run after execution starts: report `BLOCKED` with command/exit/raw evidence.

## 6. Review and completion

After separately authorized Builder implementation and Local Validator evidence, one focused PR targets `version/v0.4.0`. A fresh independent exact-SHA reviewer verifies the evidence-bound head, full write set, all W0-R1 Positive/Negative/Failure requirements, upstream-contract reuse, Principal/admin compatibility, fail-closed assertion boundary, safe errors and slot-4 export. Review PASS is API001 concern evidence only, not API002/INT001/VAL001/Release PASS.

### Draft-specific binding notes

W0-R1 §API001 supplies textual Positive/Negative/Failure requirements rather than frozen semantic IDs. Dispatch `v0.4-API001-P1` explicitly accepts textual P/N/F mapping with `TEST_MATRIX` case keys as used by CHK001. Those keys are traceability labels only. CHK001's open PR head and preparation-base admin implementation are reference observations only; Controller re-verifies both on exact merge base before making this pack READY.
