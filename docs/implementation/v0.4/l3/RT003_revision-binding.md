# RT003 L3 — OCI Digest / Provenance Binding

Status: IMPLEMENTATION L3 for Issue #120 / dispatch `v0.4-RT003-B1`.

## Exact authority and currentness

- Integration base: `version/v0.4.0@2189c48459ec954fcc11a1aea701fa0d8b20445d` (tree `e3f993e1cfc465ba5d4d46e217f05b2642ffa96a`).
- Builder branch start: `b9279af30ebb7b8ba1769c790b310c8ea1e6b539`.
- Task Pack: W1-R1 §RT003 at `b418ca97edda627557426fefdc7db75162f69424`.
- Execution Pack: `docs/implementation/v0.4/execution-packs/RT003/2189c484/`, pack `v0.4-RT003-2189c484-E1`.
- Pinned ADS: `88aa35a6ac6ceec859c7c1d9114828873842c0c5`.
- Dependency completion: RT001@`72c404c2964a9c2ca486caaf80948fe81a51cfa4`, RT002@`2189c48459ec954fcc11a1aea701fa0d8b20445d`.
- S1 binding: RT003 is current holder; shared files are `store/schema.ts` and `store/sqlite.ts`. The Controller restored `sqlite.ts` formatting/comments before this dispatch. RT003 edits must remain additive and line-local.

## Interface inventory

### Frozen/read-only owners

- **RT001 / contracts owner** — `@ecf/contracts` runtime-revision contract: `BuildSource`, `BuildRequest`, `BuildBackendResultPort`, `RuntimeRevisionRecord`, `RuntimeConsumerReference`, `ManifestDigest`, `ManifestMediaType`, `buildInputFingerprint`, `projectRuntimeRevision`, `projectRuntimeRevisionDescription`, `isReadyMutationAllowed`, `isRuntimeRevisionPurgeEligible`. No S0 edits.
- **RT002 / build adapter owner** — `packages/control-plane/src/build-adapter/**`; RT003 invokes the merged `BuildBackendResultPort` and consumes the adapter's result shape only at the injected boundary. No adapter edits.
- **Legacy compatibility seam / WIR001 owner** — `server.ts -> AgentGateway.runtimeRegistry -> buildAssignment()` remains read-only. RT003 adds no production composition and no durable-registry wiring there.
- **API002 owner** — no HTTP/API routes.
- **INT001/VAL001 owners** — no assembled reuse, hidden validation, closure or release claims.

### RT003-owned service interfaces

`packages/control-plane/src/runtime-revisions.ts` owns:

- `TrustedRuntimePrincipal { tenant; isAdmin }` — trusted service principal only; no auth parsing.
- `RuntimeManifestVerifier` — independent repository@manifest-digest + selected-platform verifier. External registry I/O is always outside SQLite transactions.
- `RuntimeRevisionService` orchestration:
  - `requestBuild()` — principal/source admission, immutable fingerprint, atomic request-key claim, `REQUESTED -> BUILDING`, RT002 call outside DB transaction, then `VERIFYING | FAILED | PUBLICATION_AMBIGUOUS`.
  - `verifyForReady()` — independent digest/platform verification outside DB and production of an immutable verified candidate; no READY mutation.
  - `commitVerifiedReady()` / `verifyAndCommitReady()` — one Store transaction re-checks tenant + token + input hash, inserts READY revision and marks operation READY atomically.
  - `retryVerification()` — verifier-only continuation of an existing current non-terminal operation; never redispatches RT002.
  - `registerPrebuilt()` — immutable repository@manifest digest + explicit platform/index resolution + verifier before durable READY insertion.
  - `getRevision()` / `listRevisions()` — principal-derived tenant visibility; non-admin cross-tenant is indistinguishable from absence; admin is deliberate.
  - `projectForJob()` / `projectForEnvironment()` — both call the same RT001 projection function.
  - `addConsumerReference()` / `removeConsumerReference()` / `getPurgeEligibility()` — retained or uncertain facts block purge; no registry deletion.
  - `reconstructNonTerminalOperations()` — persisted restart view only; no build side effect.

### RT003 Store boundary

Additive schema tables:

- `runtime_build_sources` — immutable tenant/source snapshot.
- `runtime_build_operations` — `(tenant, request_key)` uniqueness, immutable input hash/token, lifecycle and sanitized backend/publication facts.
- `runtime_revisions` — durable RT001 `RuntimeRevisionRecord` JSON plus query identity columns; READY identity is immutable.
- `runtime_consumer_references` — exact consumer identity plus retained/uncertain certainty fact.

Atomic operations required at the Store boundary:

1. `claimBuildOperation` — `BEGIN IMMEDIATE`; same `(tenant,key,input_hash)` replays the existing op; same `(tenant,key)` with different hash conflicts; source row is idempotently persisted in the same authority.
2. `transitionBuildOperation` — guarded by operation id + tenant + current token + current input hash; stale attempt updates zero rows.
3. `commitReady` — `BEGIN IMMEDIATE`; re-read guarded operation; require `VERIFYING`; insert one schema-validated READY record; mark operation READY in the same transaction; rollback on any mismatch/conflict.
4. `insertPrebuiltReady` — schema-validated READY insertion only after verifier success.
5. `replaceRuntimeRevision` — READY identity (`repository`, `manifest_digest`, `platform`, source kind/source ids/index) cannot change.
6. Consumer-reference add/remove/list — exact identities; uncertain reference facts are retained facts.

No external backend or registry call occurs while one of those SQLite transactions is open.

## Kernel ownership and direct adversarial enforcement

| Kernel | Enforcement owner | Direct adversarial test obligation |
| --- | --- | --- |
| RT003-K1 | service verifier boundary + atomic Store `commitReady` | attempt READY from non-VERIFYING / stale token / stale input / wrong tenant; each rejects with zero revision/operation mutation. |
| RT003-K2 | Store READY replacement guard | construct a changed repository/digest/platform/source identity against a READY row and expect conflict. |
| RT003-K3 | DB UNIQUE `(tenant,request_key)` + `BEGIN IMMEDIATE` claim | same key/same input returns same operation; same key/different input conflicts; racing/repeated claims never create a second operation. |
| RT003-K4 | service principal visibility gate before private record return | wrong-tenant non-admin `get/list` returns the same absent shape as missing; admin can deliberately see it. |
| RT003-K5 | one shared RT001 `projectRuntimeRevision()` call path | Job and Environment projection of same READY record equal exactly `{ image: repository, digest }`; legacy callback regression remains unchanged. |
| RT003-K6 | Store reference facts + RT001 purge predicate | retained reference => false; uncertain reference => false; unknown reference state => false; only proven zero => true. |

## Oracle mapping

- **RT003-P1**: requestBuild trace persists REQUESTED/BUILDING before backend, backend success -> VERIFYING, verifier -> atomic READY; assert no revision before final transaction.
- **RT003-P2**: prebuilt registration with immutable digest, explicit platform/index, verifier success, no build id and no NodeImage promotion.
- **RT003-P3**: Job/Environment projections are identical and contain no private refs.
- **RT003-P4**: existing `makeHarness(..., { runtimeRegistry })` + AgentGateway assignment proves old prebuilt RuntimeRef still resolves without revision id; production seam files stay unchanged.
- **RT003-P5**: intentionally NOT RUN by Web Builder; separate exact-SHA local/zcode cold retrieval validator only.
- **RT003-N1**: verifier failure/unavailability leaves non-READY ambiguous state and no revision.
- **RT003-N2**: stale token/input/tenant Store completion rejects with zero mutation.
- **RT003-N3**: cross-tenant not-visible semantics including private provenance/evidence.
- **RT003-N4**: mutable tag, config descriptor/media type substitution, incomplete digest and platform mismatch rejected before READY persistence.
- **RT003-N5**: request key replay/conflict including repeated concurrent-equivalent claims.
- **RT003-N6**: READY identity replacement rejected.
- **RT003-F1**: verify candidate then simulate process loss before commit; reopen => VERIFYING and no orphan READY.
- **RT003-F2**: file-backed reopen preserves READY and PUBLICATION_AMBIGUOUS facts; reconstruct is read-only and backend call count remains unchanged.
- **RT003-F3**: retained/uncertain/unknown references block purge eligibility.
- **RT003-F4**: file-backed DB created with pre-existing v0.3 tables/rows is opened through additive SCHEMA_SQL; old rows survive and RT003 tables exist; legacy runtime callback still resolves.

## Failure handling

- Backend `FAILED` => guarded terminal `FAILED`, sanitized error, no revision row.
- Backend publication ambiguity => guarded `PUBLICATION_AMBIGUOUS`, no revision row.
- Verifier unavailable, digest mismatch, media-type mismatch or selected-platform mismatch => `PUBLICATION_AMBIGUOUS`, no READY row.
- Stale currentness => typed conflict/result; Store transaction rolls back and performs zero mutation.
- Request-key/input conflict => typed conflict; no backend invocation.
- Wrong tenant => absent/not-visible; no private evidence disclosure.
- Restart => reconstruction only; never an automatic build redispatch.
- Purge => eligibility only; no registry deletion in RT003.

## Validation ownership

The Web Builder writes code/tests/L3 and opens the candidate PR but does **not** claim local gate results. A successor `other:local-validator-01` must run the five pack gates on exact code SHA C and may add only `verify/v0.4-rt003/**` evidence. RT003-P5 remains a separate real-tuple validator dispatch. Fresh independent Strong-capable review follows validation evidence.
