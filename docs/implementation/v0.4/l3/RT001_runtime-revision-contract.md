# RT001 — RuntimeRevision Contract (L3)

- Version: `RUNTIME_REVISION_CONTRACT_VERSION = 0.4.0-rt001-r1` (declared in-module; validated on every record via `contract_version` literal).
- Authority: Frozen PRD v0.4 (P1/P2/P6, §§3.3/4.1/7/10/11); Frozen L2 §§3–5/11; Task Pack W0-R1 §RT001; Execution Pack v0.4-RT001-615dadd0-E1.
- Module: `packages/contracts/src/runtime-revision.ts` (pure; no buildx/registry/fs/SQLite/network/timers/env reads; `node:crypto` hashing via `sha256Hex` only). Tests: `packages/contracts/test/runtime-revision.test.ts`, named by TEST_MATRIX id.
- Shared exports: serialized slot 1 — exactly one additive `export * from "./runtime-revision.ts"` line in `packages/contracts/src/index.ts`; no legacy line edited or reordered. Legacy `runtime.ts` names are the compatibility boundary, never edited/shadowed.

## 1. Versioned interface inventory

| Interface | Schema/type | Notes |
|---|---|---|
| Build capability | `BuildBackendCapabilitySchema` | backend_id/version/frontend, `secret_references` flag, `supported_platforms` |
| Secret reference | `BuildSecretRefSchema` (strict) | secret_id + capability_slot only; extra keys rejected; no value field exists |
| Dockerfile path | `DockerfilePathSchema` | relative, no drive/absolute prefix, no `..` segment |
| Build source | `BuildSourceSchema` | source_id, tenant, immutable context_ref + context_hash (ignore definition included as submitted), dockerfile_path, uploaded_by, source_revision? |
| Build request | `BuildRequestSchema` | request_id, source, public target/args, platform, secret refs |
| Request admission | `admitBuildRequest(capability, request)` | unsupported platform rejected; secret refs without capability fail closed |
| Input fingerprint | `buildInputFingerprint(input)` | conservative full-context identity; sorted-key stable stringify; never parses .dockerignore |
| Build operation | `BuildOperationSchema` / `BuildOperationPhaseSchema` | build_id, source_id, request_id, fingerprint, normalized target/args/platform, backend/frontend identity, operation_token, phase (`BUILDING`/`PUSHING`/`PUBLISHED`/`FAILED`/`PUBLICATION_AMBIGUOUS` — the last two are terminal failure facts), private log/evidence refs, typed result/sanitized error; phase `FAILED` ⇒ literal `result: null` (omitted/undefined rejected, R5c) + sanitized error required, phase `PUBLICATION_AMBIGUOUS` ⇒ no complete+verified result descriptor + sanitized error required (superRefine-enforced, R5b) |
| Operation result | `BuildOperationResultSchema` (strict) | success-shaped descriptor: manifest_digest + manifest_media_type + publication {complete, platform_verified}; usable on success phases only |
| Digest kinds | `ManifestDigestSchema` / `ConfigImageIdSchema` / `ManifestMediaTypeSchema` | two mutually non-assignable branded digest kinds; media type enum = OCI/Docker manifest/index types only (config media types rejected) |
| Backend port | `BuildBackendResultPort` | interface only — RT002 invokes the backend; contract owns identity/provenance/currentness |
| Revision record | `RuntimeRevisionRecordSchema` | see §2 |
| Consumer reference | `RuntimeConsumerReferenceSchema` | tenant, revision_id, consumer_kind (job/environment), consumer_id |
| Consumer projection | `projectRuntimeRevision(record, tenant)` / `projectRuntimeRevisionDescription(record, tenant)` | one consumer-neutral function; undefined for unauthorized tenant |
| Retention | `isRuntimeRevisionPurgeEligible(references)` | true only for proven empty reference list; undefined retains |

## 2. Field / invariant matrix (RuntimeRevisionRecord)

| Field | Invariant |
|---|---|
| contract_version | equals `RUNTIME_REVISION_CONTRACT_VERSION` |
| revision_id / tenant / visibility | server-generated id; tenant-scoped unless `visibility: "shared"` |
| source_kind | `dockerfile` ⇒ `source_id` AND `build_id` required, `prebuilt_index` forbidden; `prebuilt` ⇒ `build_id` forbidden, explicit `prebuilt_index` required (superRefine-enforced) |
| platform | selected platform; prebuilt resolution explicit per platform; must be in backend supported set at request time |
| repository | no mutable tag (last path segment must not contain `:`; registry host:port allowed); required for non-FAILED records |
| manifest_digest | `ManifestDigestSchema` = branded `OciDigestSchema` (sha256 form) — the only materialization identity digest kind; config image IDs, tags, short/uppercase/non-sha256 digests unrepresentable; required for non-FAILED records; forbidden on FAILED records (R5b) |
| manifest_media_type | `ManifestMediaTypeSchema` — OCI/Docker manifest or index media types only (config media types rejected); REQUIRED whenever `manifest_digest` is present (descriptor-kind boundary, R4b: a lexically identical config ID cannot be kinded as a manifest digest); forbidden on FAILED records (R5b) |
| config_image_id | `ConfigImageIdSchema` (hex, optional `sha256:` prefix) — a distinct branded kind from `ManifestDigest`, non-assignable in both directions (type level); a record-level check forbids `config_image_id === manifest_digest` |
| requirements | kernel_min/libc explicit-only (declared or measured); nothing derived from the digest; defaults null |
| publication | `{complete, platform_verified, verified_at}` — READY requires both true AND `state === "READY"` |
| build_token / input_fingerprint | currentness pair re-checked at completion; prebuilt-without-build records never satisfy build currentness |
| provenance_ref / evidence_ref | private; never appear in consumer projections; never fabricated on failure paths |
| state / error | BUILDING/READY/FAILED; FAILED ⇒ `repository`/`manifest_digest`/`manifest_media_type`/`provenance_ref` absent AND `publication.complete === false`/`platform_verified === false` (superRefine-enforced, R5b); a sanitized failure `evidence_ref` (private log reference) IS preserved — only success facts are forbidden |

## 3. Semantic predicates

| Predicate | Semantics (frozen) |
|---|---|
| `isPlatformSupported` / `admitBuildRequest` | platform in supported set; secrets ⇒ capability required (fail closed) |
| `buildInputFingerprint` | identity over submitted snapshot: context_hash, dockerfile_path, target, args, platform, backend_id, frontend; key-order independent; any material change distinguishes |
| `isAmbiguousPublication` | non-FAILED with incomplete/unverified publication = ambiguous-publication fact |
| `isPublicationReady` | `state === "READY"` ∧ complete ∧ platform_verified (BUILDING + complete + verified + current ⇒ NOT ready) |
| `isBuildCurrentnessValid` | attempt token/fingerprint/tenant all equal the record's current values |
| `isRuntimeRevisionReady` | publication ready ∧ currentness valid |
| `isReadyMutationAllowed` | READY records: repository/manifest_digest/platform immutable; other states updatable |
| `canConsumeRuntimeRevision` | same tenant ∨ shared visibility |
| `projectRuntimeRevision` / `…Description` | RuntimeRef / RuntimeRevision parse under legacy schemas unchanged; undefined for unauthorized tenant or absent identity digest; the description projection additionally fails closed on unknown platform arch or undeclared libc (never fabricates x86_64/glibc); same function for Job and Environment (no Environment-private type; old prebuilt callers need no revision id) |
| `isRuntimeRevisionPurgeEligible` | only proven-zero references; unknown ⇒ retain (no destructive GC) |

## 4. P/N/F oracles (TEST_MATRIX)

| id | Oracle |
|---|---|
| P01 | dockerfile record parses with full identity + provenance + contract version |
| P02 | prebuilt record parses with explicit index/platform, no build identity required; source_kind identity violations rejected (R2) |
| P03 | identical inputs ⇒ identical fingerprint regardless of key order |
| P04 | projection parses under `RuntimeRefSchema`/`RuntimeRevisionSchema` unchanged; legacy JobSpec without revision id still valid |
| P05 | one consumer-neutral projection; equal repository@digest for job and environment consumers; compile-time signature assertion (`expectTypeOf`, R6) |
| P06 | retained consumer reference parses (tenant/revision/kind/id) |
| N01 | change of context hash, ignore definition, dockerfile path, target, any arg, platform, backend or frontend changes fingerprint |
| N02 | repository:tag cannot be a materialization identity; tag not representable as digest |
| N03 | bare/uppercase config-style IDs rejected by digest schema; `ConfigImageId` and `ManifestDigest` mutually non-assignable branded kinds (type level, both directions); record rejects `config_image_id === manifest_digest`; dispatched counterexample: config ID value as manifest digest with a config media type or with media type missing ⇒ rejected even when `config_image_id` absent; legacy projection shape unchanged (R4/R4b) |
| N04 | short/missing-algorithm/non-sha256/uppercase digests rejected |
| N05 | unsupported platform rejected before any READY predicate |
| N06 | cross-tenant projection refused; private refs absent from projection |
| N07 | secret refs fail closed without capability; strict schema has no value field |
| N08 | absolute/traversal/empty dockerfile path rejected; contained relative path accepted |
| N09 | requirements null unless declared; identical digests with different platforms share nothing; description projection fails closed on unknown arch/undeclared libc (R3) |
| F01 | build success + push timeout / unverified platform ⇒ not READY (ambiguous-publication fact); BUILDING + complete + verified + current ⇒ NOT ready (R1/F01b) |
| F02 | stale token / changed fingerprint / wrong tenant cannot publish |
| F03 | READY record's repository/digest/platform immutable |
| F04 | existing or unknown references forbid purge |
| F05 | failed/ambiguous facts preserved without fabrication, schema-enforced (R5/R5b): FAILED record with repository/digest/media type/provenance or complete/verified publication ⇒ rejected; sanitized failure `evidence_ref` allowed; BuildOperation `FAILED` with a result descriptor, an omitted/undefined `result` (R5c), or without error ⇒ rejected; `PUBLICATION_AMBIGUOUS` with complete+verified result descriptor or without error ⇒ rejected (omitted `result` unchanged/allowed); truthful failure fixtures (sanitized error, `result: null`) remain valid |

## 5. Owner attribution

| Concern | Owner | RT001 provides |
|---|---|---|
| RuntimeRevision contract (this) | RT001 | schemas, fingerprint, READY/currentness/immutability/retention predicates, legacy projection |
| Backend invocation (buildx/BuildKit execution, cache, push) | RT002 | `BuildBackendResultPort` request/result shapes only |
| Persistence / registry publication / GC behavior | RT003 | record identity + purge-eligibility predicate |
| Assembled Job+Environment reuse CJ | INT001 | consumer-neutral projection signatures |
| Real build / registry / cold-pull validation | VAL001 | contract + evidence; no behavior claim here |

Non-goals: no Dockerfile parser/DSL, no registry client, no Store/migrations, no NodeImage redefinition, no existing-Job-wire change, no ENV/CHK/API contract types, no secret value transport, no root manifest/lockfile/dotfile edits.
