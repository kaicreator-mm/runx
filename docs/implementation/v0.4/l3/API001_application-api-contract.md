# L3 — API001 Application API Contract

## Identity and authority

- Task: `API001` / Issue #115.
- Contract: `APPLICATION_API_CONTRACT_VERSION = 0.4.0-api001-r1`.
- Bound predecessors: RT001 `72c404c2964a9c2ca486caaf80948fe81a51cfa4`; ENV001 `2e2720caeb6832b0292382dbb2b94709490afd0c`; CHK001 `855850e13cabdb495f1c6a4413bc6c6698ceb2d0`.
- Runtime/build identity and publication truth remain RT001-owned. Environment lifecycle, owner, allocation, operation and execution truth remain ENV001-owned. Workspace/checkpoint descriptor/currentness truth remain CHK001-owned. API001 embeds or delegates to those contracts instead of declaring parallel authorities.
- API002 owns Fastify routes, session/Bearer/CSRF parsing, assertion transport/signing/verification implementation and CP wiring. UX001/UX002 own presentation. This L3 describes pure shared contracts and predicates only.

## Interface and DTO inventory

`packages/contracts/src/application-api.ts` exports one client-neutral application contract surface:

| Family | API001 DTO/contract | Upstream authority consumed |
|---|---|---|
| build create/status | `ApplicationBuildCreateRequestSchema`, `ApplicationBuildStatusResponseSchema` | RT001 `BuildRequestSchema`, `BuildOperationSchema`, `RuntimeRevisionRecordSchema` |
| runtime revision detail/private evidence | `ApplicationRuntimeRevisionDetailResponseSchema`, `ApplicationPrivateEvidenceSchema` | RT001 revision truth; durable refs only |
| Environment list/detail/create | `ApplicationEnvironmentListResponseSchema`, `ApplicationEnvironmentDetailResponseSchema`, `ApplicationEnvironmentCreateRequestSchema` | ENV001 `EnvironmentSchema`, `RuntimeOwnerSchema`, allocation identity |
| execute/history/log/result | `ApplicationExecuteRequestSchema`, `ApplicationExecutionHistoryResponseSchema`, `ApplicationExecutionLogResponseSchema`, `ApplicationExecutionResultResponseSchema` | ENV001 execution/operation records |
| Save / Save-then-Release / Resume-current / Delete | strict lifecycle request union | ENV001 lifecycle authority; Resume never accepts historical checkpoint selection |
| operation polling | `ApplicationAcceptedOperationSchema`, `ApplicationOperationPollResponseSchema`, `ApplicationOperationOutcomeSchema` | durable ENV001 operation identity and phase |
| checkpoint summary | `ApplicationCheckpointSummaryResponseSchema`, `ApplicationCheckpointSummarySchema` | CHK001 descriptor/currentness |
| transient private evidence access | `ApplicationTransientEvidenceAccessSchema` | separate transient adapter result; never durable identity |

Every request/response carries `api_version = 0.4.0-api001-r1`. Schemas are strict so an adapter cannot silently add caller-controlled authority such as a client mode, tenant override or historical checkpoint selector.

The workspace projection fixes root to `/workspace` and explicitly lists excluded fidelity: UID/GID, ACL, xattr, timestamps, hard-link identity, outside-root/rootfs, memory/process and foreign mounts. It is descriptive API truth only; CHK001 remains the codec/layout authority.

## Principal and tenant boundary

`ApplicationPrincipalSchema` is independent of `packages/admin` implementation types. It carries:

- neutral subject identity: `user` or `machine`, with opaque `subject_id`;
- verified `role`: `viewer | operator | admin`;
- verified tenant.

This is semantically compatible with the current admin session/token model: a user or bearer token resolves to role+tenant before API001 is called. Plaintext bearer/session material is not part of Principal identity.

`authorizeApplicationAction` applies the frozen role/action/object policy:

| Principal | Same verified tenant | Foreign tenant |
|---|---|---|
| viewer | reads only; all mutation denied | not-visible |
| operator | read + mutation allowed | not-visible |
| machine | exactly the role above; no extra privilege | not-visible |
| admin | normal access | only an explicit `requested: true` selection with non-empty audit reason; result marks `audit_required` |

Object visibility is an input from the owning domain/store. A guessed or foreign object sets `visible_to_principal=false` and API001 returns only `not_visible`; the object id/private facts are never reflected in the public error.

`deriveApplicationTenant` prevents body/query/header tenant values from becoming non-admin authority. A non-admin mismatch is rejected. Admin cross-tenant targeting is explicit and audit-marked.

## Internal admin-to-CP assertion boundary

`ApplicationAssertionPayloadSchema` binds exactly:

- HTTP method and absolute path;
- request body SHA-256;
- tenant and role;
- issuance and expiry;
- nonce;
- operation/idempotency key.

`ApplicationAssertionVerifier` is a required port, not an implementation. `admitAdminControlPlaneAssertion` fails closed when:

1. no verifier is configured;
2. method/path/body hash/tenant/role/op-key differs from the expected binding;
3. current time is outside the issuance/expiry interval;
4. verifier rejects signature/proof or nonce policy.

No `X-Tenant`, `X-Role`, global service token or caller-supplied field can replace this verified binding. API001 does not define cryptographic algorithms, signer/key management, headers, middleware or CP transport. Agent authentication and ENV001 owner/op fencing remain separate authorities.

## Safe public errors and private evidence

Public outcomes use only:

`invalid | unauthenticated | forbidden | not_visible | conflict | unsupported | unavailable | ambiguous | operation_failure`.

`ApplicationErrorSchema` accepts bounded public-safe text and rejects URL/credential-shaped material. `safeApplicationError` applies the existing shared sanitization plus URL/credential removal before producing the strict schema.

Durable private evidence uses opaque `DurablePrivateReferenceSchema` values. URLs and signed-query credential shapes cannot be durable refs. A signed URL is representable only in `ApplicationTransientEvidenceAccessSchema`, which is deliberately separate from durable errors/outcomes/records and includes an expiry.

Foreign-object denial uses a fixed `not_visible / resource not visible` shape with no object identity: the exported schema pins the `not_visible` message to the literal `resource not visible` with null-only `operation_id`, and `safeApplicationError` discards caller text and identity options for that code (`forbidden` keeps its legitimate tenant-denial text).

## Async operation and lifecycle truth

`ApplicationOperationOutcomeSchema` maps durable operation truth to:

- `accepted` — nonterminal;
- `running` — nonterminal;
- `succeeded` — terminal;
- `failed` — terminal with safe error;
- `ambiguous` — explicitly nonterminal with safe error.

`ApplicationAcceptedOperationSchema` rejects a completed/failed authoritative operation and rejects any terminal response, so POST acceptance cannot be presented as lifecycle completion.

`ApplicationOperationPollResponseSchema` requires the same durable operation id. Normal outcomes must match ENV001 phase exactly. A distinct `ambiguous` projection is permitted for uncertainty such as committed checkpoint plus uncertain release effect, and remains nonterminal.

`resolveApplicationIdempotency` delegates directly to ENV001: same key + same immutable input observes the existing operation; changed immutable input conflicts. It creates no recapture/replay authority.

`admitApplicationEnvironmentOperation` delegates lifecycle admission to ENV001, preserving one-active-operation, quiescence and tombstone rules rather than reproducing them.

A failed Save cannot imply `RELEASED` (`saveOutcomePreservesReleaseTruth`). Resume is only permitted by API projection when checkpoint summary status is `current`; `absent`, `missing`, `corrupt`, `wrong_environment`, `wrong_runtime` and `unavailable` remain distinct non-authorizing states. `resume_current` has no checkpoint-id field, preventing API001 from adding historical rollback/fork semantics.

Logical Delete is separate from artifact purge truth: `purge_pending` is exposed on Environment detail while ENV001 tombstone denies all later application actions.

## Frozen TEST_MATRIX mapping

| case_key | API001 proof |
|---|---|
| `positive:dto-round-trip` | strict schemas cover build/runtime, Environment create/list/detail, execute/history/log/result, lifecycle requests, operation poll and checkpoint summary using upstream records |
| `positive:ui-machine-equivalent-outcome` | no client-mode semantic field; user/machine principals consume the same role/action and outcome contracts |
| `positive:allowed-role-action-matrix` | viewer read, operator own-tenant mutation, explicit audited admin cross-tenant, machine same role/tenant policy |
| `positive:accepted-poll-terminal-truth` | accepted schema rejects terminal phases; poll/result can expose authoritative terminal result |
| `positive:authorized-transient-evidence` | durable ref excludes URLs while separate transient response may carry expiring signed access |
| `negative:viewer-mutation-matrix` | every frozen mutation action denied for viewer |
| `negative:operator-cross-tenant` | foreign read/mutation returns generic not-visible |
| `negative:machine-cross-tenant` | machine credential receives no tenant widening |
| `negative:guessed-object-id` | `visible_to_principal=false` fails closed without echoing guessed id |
| `negative:cross-tenant-private-read` | revision evidence/history/log/checkpoint/transient evidence remain tenant/object scoped |
| `negative:request-tenant-override` | non-admin requested tenant mismatch is rejected |
| `negative:forged-tenant` | assertion expected-tenant mismatch denied |
| `negative:forged-role` | assertion expected-role mismatch denied |
| `negative:forged-method-path-body` | method/path/body-hash mismatches denied |
| `negative:expired-assertion` | validity-window failure denied before domain entry |
| `negative:replayed-nonce` | verifier nonce rejection denies admission |
| `negative:missing-verifier` | absent verifier returns fail-closed unavailable |
| `negative:unsafe-error-secret` | unsafe direct public error rejected; helper sanitizes credential-shaped input |
| `negative:unsafe-signed-url` | signed URL rejected from durable refs/errors |
| `negative:unsafe-foreign-existence` | stable not-visible error contains no foreign identity |
| `failure:same-key-different-input` | ENV001 idempotency verdict is `conflict`; same input observes existing op |
| `failure:save-running-overlap` | delegated ENV001 admission rejects Save when another operation is active |
| `failure:save-failure-not-released` | failed outcome cannot be paired with RELEASED truth |
| `failure:ambiguous-release-nonterminal` | ambiguous release is explicitly nonterminal |
| `failure:resume-absent-or-corrupt-no-ready` | all non-current checkpoint states deny Resume authority |
| `failure:tombstone-denies-future-actions` | tombstoned Environment denies all later lifecycle use |

## Failure routing and implementation boundary

API001 code returns typed safe contract outcomes only. The following are not repaired inside this concern:

- need for route/middleware/session/Bearer/CSRF/token/assertion transport code -> API002 / task-pack defect;
- need for a new role, tenant rule, lifecycle transition or API capability -> architecture contradiction above F1;
- upstream RT001/ENV001/CHK001 semantic change -> dependency/controller decision;
- local gate failure -> later Local Validator evidence and bounded repair dispatch.

No package manifest, lockfile, admin store/server, CP service, route, UI, provider, filesystem or network implementation belongs to API001.

## Export serialization

API001 owns serialized shared-contract slot 4 only:

```ts
export * from "./checkpoint.ts";
export * from "./application-api.ts";
```

The API001 change is exactly the additive second line. No prior export is reordered or edited.

## Validation and non-claims

The Web Builder writes code/tests/L3 and publishes code commit C, but does not run or claim local gates. A separately dispatched Local Validator must run the bound Execution Pack commands on exact C and may add only `verify/v0.4-api001/**` evidence.

Even later passing pure tests will not prove Fastify route registration, real session/Bearer/CSRF enforcement, cryptographic assertion/signing transport, CP-side verifier wiring, signed-artifact delivery, real tenant isolation across deployed stores, or UI behavior. API002/INT001/VAL001 own those proofs.
