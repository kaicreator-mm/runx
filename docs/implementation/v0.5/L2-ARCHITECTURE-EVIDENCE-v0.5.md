# runx v0.5 — L2 Architecture Evidence: Cross-worker Shared Immutable Artifact Reuse

**Status:** L2 CANDIDATE / FRESH INDEPENDENT ARCHITECTURE REVIEW REQUIRED  
**Version target:** v0.5.0  
**Repository:** `kaicreator-mm/runx`  
**Authority work item:** Issue #157  
**Architecture branch:** `architecture/v0.5-resource-efficiency-l2`  
**Branch baseline:** `62c2560cf6378a2ca9af596081920ad97e4a08b3`  
**Implementation authorization:** NO  
**Task DAG:** NOT STARTED  
**L2 Freeze:** NOT REACHED  
**FastDev archival:** NOT AUTHORIZED

This document is architecture evidence and a proposed minimal architecture. It is not Product amendment, Task DAG, production implementation, Release Qualification, merge authority, or FastDev archival authority. A genuinely Fresh Independent L2 Architecture Review is required against an exact L2 HEAD before any Controller adoption/freeze. In addition, the v0.5 integration target/version branch remains a Controller checkpoint that must be materialized before L2 Freeze or Task DAG transition.

---

## 1. Frozen authority and evidence binding

The architecture is subordinate to the exact Frozen Product authority from Issue #156 and must not widen it.

| Authority | Exact identity |
| --- | --- |
| Product controller | `#137` |
| Product PR | `#138` |
| Product Freeze | `#156` → `PASS` |
| Reviewed R1 HEAD | `b4e034e03d35aed2477aa95ef4f4832692b5f2e5` |
| Reviewed R1 tree | `69ed7d6fb9ab0e4845077526622b4a80bf8a96cc` |
| Frozen PRD | `docs/product/PRD-v0.5-review-candidate-r1.md` @ blob `43e4b685799aa2f6088101ba259c23c2562f5be9` |
| Frozen L1 evidence | `docs/product/L1-PRODUCT-EVIDENCE-v0.5-review-candidate-r1.md` @ blob `4e76481d2ca7060a3310e03b3fbedf679527e50a` |
| Raw L1 evidence HEAD | `233f27e3796aa18c3ec6c1d6e21614c0b94c8bcc` |
| Freeze record | `docs/implementation/v0.5/PRODUCT-FREEZE-v0.5.md` |
| Freeze successor HEAD / L2 base | `62c2560cf6378a2ca9af596081920ad97e4a08b3` |
| Frozen opportunity | `PROVEN_BOUNDED_VALUE` |
| ADS | `kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5` |

Frozen P0 remains exactly the measured lane:

```text
cross-worker / replacement-worker / cold-cache
+ demand-driven
+ shared immutable artifact reuse
+ explicit origin-byte and physical-storage accounting
```

Evidence-admitted ecosystems remain only:

- OCI / BuildKit;
- npm-compatible artifacts;
- PyPI / pip-compatible artifacts.

Go, Cargo, Maven, Popular Index/predictive prefetch, Operations Intelligence, v0.6 Service/Ingress, and FastDev archival remain outside Frozen P0.

### 1.1 Repository evidence re-evaluated at the Freeze successor

The following source is architecture evidence, not automatically adopted authority:

| Evidence | Exact source | Architecture consequence |
| --- | --- | --- |
| v0.4 L2 | `docs/L2-ARCHITECTURE-EVIDENCE-v0.4.md` @ blob `d1d55d5aa5b06a1ff6226fa962ceab182af5d0b2` | Preserve existing Compute/Storage/Network/RuntimeRevision/Environment authorities; no second scheduler, runtime authority, durable-state system, or network authority. |
| Storage contracts | `packages/contracts/src/io.ts` @ blob `cf7bf60b5e690622602801a95767936ac39e89e9` | Existing `StorageBackend`, tenant/shared cache scopes and independent cache storage are reusable seams, but v0.5 identity requires richer protocol/source semantics. |
| Existing CacheManager | `packages/storage/src/cache.ts` @ blob `900e34a80b3451ee2b8bae771903cfb03c977fb6` | Reuse the backend/prefix concept; do not treat generic `name + sha256` as sufficient reusable-artifact authority. Existing age-only eviction is a pressure primitive, not v0.5 budget/accounting semantics. |
| Durable ArtifactManager | `packages/storage/src/artifacts.ts` @ blob `4c60622c666ef06add80e315a55df890a59e90b9` | Durable Product artifacts are a separate namespace/authority and must never be deleted as acceleration pressure relief. |
| Network contracts | `packages/contracts/src/network.ts` @ blob `6363c9cf319663c7c5293a53ee5b71801af18e66` | Existing egress classes, destination categories, byte budgets and policy compilation remain authoritative. `acr`, `oss`, `npm_proxy`, `pypi_proxy`, and registered dependency-source categories already establish the extension seam. |
| FastDev implementation | `kaicreator-mm/fastdev@bf0ac8351d3f5e42b18eca2d05eb1de426ced43b`, tree `d1bd101aa9e350e46777848ffa313789b8f31bf5` | Useful as implementation/mechanism evidence only; no code or control-plane authority is inherited automatically. |
| FastDev proxy | `fastdev/proxy.py` @ blob `04933fd4bec347a81af63a42153b525ef3aa7c68` | Read-only proxy shape and request telemetry are useful references; source fallback/routing semantics are too broad to adopt directly. |
| FastDev routing | `fastdev/routing.py` @ blob `8ea841d94dda0400c15e0606d6620f29899c9fce` | Health ordering can be an algorithm reference only after runx establishes equivalence and Network authorization; latency/success cannot define semantic source equivalence. |
| FastDev npm adapter | `fastdev/adapters/npm.py` @ blob `9b1fa8b8d11673c136eca1d03457527312888d3c` | Demonstrates metadata-vs-tarball seam and URL rewriting; it does not provide required tenancy, integrity-admission, or source-authority semantics. |
| FastDev PyPI adapter | `fastdev/adapters/pypi.py` @ blob `12e85b9d7482132a7674fe03ca131152c5b29737` | Demonstrates Simple API/file seam and hash-fragment preservation; it remains reference code, not Product authority. |
| FastDev Cache Doctor | `fastdev/cache_doctor.py` @ blob `96ae625f76b02e27b9cb87effec4b4df4784eaf5` | Confirms ecosystem-native caches/stores and safe native cleanup delegation; supports the Frozen rule not to duplicate sufficient same-worker stores. |

### 1.2 External mechanism evidence used only to close architecture UNKNOWNs

Static standards/documentation are sufficient for the architecture choices below; no executable Research Demo is needed at L2.

Retrieved 2026-10-03:

- OCI Distribution Specification: `https://github.com/opencontainers/distribution-spec/blob/main/spec.md` — blobs/manifests are digest-addressed, digest pulls are verifiable, repository/auth scope remains distinct from digest identity.
- Docker Build cache backends: `https://docs.docker.com/build/cache/backends/` — BuildKit has an internal cache and supports explicit external cache import/export; this supports delegation rather than a second runx build cache.
- npm `package-lock.json`: `https://docs.npmjs.com/files/package-lock.json/` — lock entries retain `resolved` source plus SRI `integrity`; source and integrity are distinct inputs to reusable identity.
- PyPA Simple Repository API: `https://packaging.python.org/en/latest/specifications/simple-repository-api/` — project metadata points to distribution files and may carry cryptographic hash fragments; metadata resolution and artifact bodies remain distinct.

No Product contract in this L2 depends on an unverified performance or durability claim from those mechanisms. Real-host behavior remains a later implementation/Validation obligation.

---

## 2. Architecture decision summary

### 2.1 Selected architecture

runx v0.5 SHALL implement Resource Efficiency as a **bounded coordination layer over existing authorities**, not as a universal cache platform.

The minimal topology is:

```text
                 existing workload / Environment / build flow
                                |
                                v
                 authoritative resolver/build backend
                                |
                  immutable identity becomes known
                                |
                                v
              Resource Reuse Decision + Policy (runx CP)
              /                |                    \
             /                 |                     \
        OCI/BuildKit       npm adapter            PyPI adapter
          native/             internal               internal
         registry              relay                  relay
             \                 |                     /
              \                |                    /
               +-------- Reuse Catalog -----------+
                          |             |
                          |             +--> telemetry/accounting
                          v
                   Shared Reuse Storage
             shared-public OR tenant-private
                          |
                          v
                   worker-native consume
          (OCI layer store / npm-pnpm-yarn store /
                    pip-uv HTTP/wheel cache)
```

There is one common **policy/identity/catalog/accounting model**, but not one universal wire protocol or resolver.

### 2.2 Core decision rules

1. Resolver/build backend remains authoritative before and after reuse.
2. Same-worker native reuse remains first-class and is not duplicated.
3. Shared reuse is allowed only after an immutable/verifiable identity and sharing scope are established.
4. Protocol/source/authorization semantics are part of reusable identity; a generic SHA alone is insufficient authority.
5. OCI, npm and PyPI use separate protocol adapters because their metadata, identity and authentication semantics differ.
6. Acceleration objects are disposable; RuntimeRevision, Checkpoint, Product Artifact and other durable state are not.
7. Existing Network policy decides whether any origin/source request is permitted.
8. Shared failure may fall back only to a currently authorized authoritative source.
9. No cache layer may substitute package/version/source/content simply to preserve availability.
10. Resource Efficiency disabled/absent is a no-op for v0.4 behavior.

### 2.3 Candidate Patterns + Evidence

The architecture choice is comparative rather than a post-hoc assertion. The five candidate families below were evaluated against the Frozen Product and the repository/protocol evidence in §1.1–§1.2.

| Candidate family | Evidence and useful property | Material trade-off / failure mode | Disposition |
| --- | --- | --- | --- |
| Registry / proxy / mirror delegation | OCI Distribution provides digest-addressed manifests/blobs and repository/auth semantics; FastDev demonstrates bounded proxy/relay mechanics for package traffic. Mature protocol endpoints fit existing clients. | A single proxy abstraction can accidentally become resolver/source authority, hide tenant/auth boundaries, or make failure recovery choose a semantically different source. Availability of the proxy can also become a new correctness dependency if origin fallback is not explicit. | **SELECTED / DELEGATED BY PROTOCOL.** OCI uses registry-native delegation. npm/PyPI may use bounded relays but retain their own metadata/resolver semantics. Not selected as one universal proxy authority. |
| Generic shared object/CAS-backed artifact store | Existing `StorageBackend` and cache namespaces show a reusable byte-storage seam; immutable bodies can be deduplicated and streamed under a typed catalog. | A bare digest/CAS erases repository/index authority, authorization class, mutable-resolution evidence and protocol object kind. Exposing CAS directly to clients would require runx to reimplement protocol/auth semantics. | **RETAINED BELOW THE PROTOCOL SEAM.** Used only as disposable body storage behind typed identity/catalog/scope; **REJECTED** as Product-level resolver or universal wire protocol. |
| Protocol-specific adapters / relays | npm lock/SRI and PyPI Simple/hash semantics prove distinct metadata/body and auth behavior; FastDev adapters provide implementation-shape evidence. | More adapter code and ecosystem-specific tests than a generic HTTP cache. Adapter bugs can corrupt metadata/freshness/auth handling, so each adapter must fail closed and preserve authoritative clients. | **SELECTED for npm and PyPI**, with separate adapter contracts and shared lower-level identity/catalog/accounting primitives. |
| Native cache import/export/seed mechanisms | BuildKit explicitly supports external cache import/export; OCI/package managers already own same-worker stores/caches. | Mechanisms are ecosystem-specific and may not provide a common cross-worker policy/accounting surface. Treating native cache keys as RuntimeRevision or cross-protocol identity would be incorrect. | **DELEGATED / RETAINED AS FIRST CHOICE where sufficient.** Same-worker reuse stays native; BuildKit external cache is used rather than reimplemented. Not a complete common v0.5 topology by itself. |
| Hybrid common model + protocol-specific seams | Combines current runx Storage/Network/CP authority with protocol-native identity/auth/resolution. Common policy, typed identity/scope, catalog, accounting and failure truth can be shared while wire semantics remain delegated. | Requires explicit convergence contracts and protocol adapters; operationally more components than a single proxy/CAS. Shared-core or adapter outage must therefore degrade to the v0.4 origin-backed path rather than become correctness authority. | **SELECTED Product architecture.** It is the smallest pattern that satisfies Frozen scope while preserving protocol/resolver/build authority and anti-amplification. |

### 2.4 Decision Matrix

The matrix is intentionally qualitative. It records evidence-backed architectural fit and does not fabricate numerical scores.

| Decision dimension | Registry/proxy/mirror delegation | Generic shared CAS/object store | Protocol-specific adapters/relays | Native import/export/seed | Selected hybrid common-model + protocol seams |
| --- | --- | --- | --- | --- | --- |
| Frozen Product compatibility | **Partial-to-strong** when delegated per ecosystem; weak if universalized. | **Partial** as body storage only; weak as complete Product architecture. | **Strong** for npm/PyPI bounded lanes. | **Strong but incomplete**; excellent for same-worker/BuildKit delegation, not common cross-worker policy. | **Strong**; directly matches bounded cross-worker immutable reuse. |
| Resolver/build authority preservation | Strong for OCI when registry-native; risk for a universal package proxy. | Weak if client-facing because CAS lacks resolver semantics. | Strong when metadata/resolution is passed through unchanged. | Strong because native mechanisms remain authoritative. | Strong; explicitly delegates protocol/build authority. |
| Immutable identity correctness | Strong for digest-native OCI; protocol-dependent elsewhere. | Body digest is strong but incomplete without source/scope/auth context. | Strong when adapter binds native integrity evidence into typed identity. | Strong inside each native mechanism but non-uniform across ecosystems. | Strong; typed identity preserves ecosystem/source/integrity/scope. |
| Tenancy/private-source semantics | Protocol-dependent; can be strong when repository auth is retained. | Weak as a naked global CAS; digest equality does not prove entitlement. | Strong when per-source auth and tenant-private scope are preserved. | Native/private semantics remain mechanism-specific. | Strong; public/private/local scopes are first-class and fail closed. |
| Same-worker anti-amplification | Good if native cache remains first. | Poor if deployed as a second mandatory local store. | Good when relay is network-side and native store remains first. | Best fit; directly delegates same-worker reuse. | Strong; native path wins and shared storage is network-side only. |
| Cross-worker usefulness | Strong where shared registry/proxy is supported. | Strong for immutable bodies, subject to missing protocol semantics. | Strong for package bodies selected by resolver. | Variable; excellent for BuildKit external cache, less uniform elsewhere. | Strong across admitted OCI/npm/PyPI lanes. |
| Operational complexity | Mature commodity components but source/auth configuration can be complex. | Simple byte store, but complexity reappears in missing catalog/auth/protocol layers. | Multiple adapters increase operational surface. | Low incremental complexity where already available. | Moderate and bounded; common core plus only three admitted protocol seams. |
| Observability/accounting fit | Needs runx attribution so central proxy does not hide origin bytes/budgets. | Good for physical bytes, insufficient alone for protocol/source reasons. | Good for request-path and metadata/body split. | Native telemetry may be incomplete/not-measured. | Strong; central accounting model can combine adapter/storage/network observations without inventing missing metrics. |
| Failure behavior | Must avoid proxy outage becoming correctness outage; exact-origin fallback required. | CAS miss/outage cannot select source or resolve mutable refs. | Adapter outage can bypass to exact origin if Network permits. | Native miss falls through according to native mechanism. | Explicit deterministic state machine in §8; shared failure falls back only to authorized origin or truthful failure. |
| Migration cost | Low for OCI; moderate for package-client proxy configuration. | High if made universal because clients/protocol semantics need replacement. | Moderate, additive, protocol-bounded. | Low where existing hooks already exist. | Moderate and incremental; additive contracts/config only, no durable v0.4 migration required. |
| Rollback / disable escape hatch | Remove internal endpoint/mirror config and use authoritative origin. | Disable shared catalog/object lookup; never make CAS mandatory for existing workloads. | Disable adapter for operation/deployment and restore authoritative registry/index path. | Stop export/import/seed and use native/origin behavior. | **Explicit v0.4 escape hatch:** disable Resource Efficiency policy/config, bypass shared lookup/admission, retain native stores, and use existing resolver/build + Network-governed origin path without correctness loss. |
| Final disposition | Delegated selectively; not universal. | Internal storage primitive only. | Selected npm/PyPI seam. | Delegated native/BuildKit mechanism. | **SELECTED.** |

### 2.5 Major decision trade-offs, failure modes and escape hatch

**Why a universal CAS/proxy is not selected.** A universal CAS is attractive for byte dedupe, and a universal proxy is attractive for operational centralization, but neither can safely erase the different authority models already evidenced here. OCI repositories bind digest objects to repository/auth/media semantics; npm resolution binds registry metadata, `resolved` source and SRI; PyPI uses Simple/index metadata and selected distribution-file hashes. A generic digest is therefore a physical-storage optimization, not complete authorization or resolver authority. Making one client-facing CAS/proxy universal would either lose those semantics or force runx to become a new resolver/protocol authority, contradicting Frozen Product boundaries.

**Why OCI delegates differently from npm/PyPI.** OCI already has a mature digest-addressed distribution protocol and worker-native runtime integration, so replacing that wire path would duplicate registry behavior. BuildKit likewise exposes native external cache import/export. npm and PyPI, by contrast, need metadata/index resolution to remain package-manager authority while immutable tarball/wheel/sdist bodies can be reused after resolver-selected integrity is known. Their relays therefore terminate different protocol seams even though they converge on the same typed identity/scope/catalog/accounting model.

**Selected hybrid trade-off.** The hybrid requires explicit shared contracts plus separate OCI/npm/PyPI integration work, so it has more integration points than one generic cache. That cost is accepted because it prevents a second resolver/build authority, preserves private-source semantics, and permits the same-worker path to stay native. Commonality is limited to facts that are truly common: eligibility/policy, typed identity/scope, disposable body/catalog ownership, accounting and deterministic failure truth.

**Failure modes.** Shared catalog/object storage can be unavailable, an adapter can fail, a catalog/object can be corrupt, origin can be denied/unavailable, credentials can fail, or integrity can mismatch. §8 remains authoritative: shared outage/miss never changes requested content/source; exact authorized origin is used only when Network permits; auth/integrity failures fail closed; corrupt shared objects are rejected/quarantined; no stale mutable response is promoted to immutable authority.

**Rollback / disable escape hatch.** Resource Efficiency is additive and optional. Deployment/operation policy can disable shared lookup/admission and remove internal registry/relay configuration. Workers then retain their native stores/caches and existing resolver/build backends use the v0.4-compatible origin path under existing Network policy. Reuse catalog/object data is disposable and can be abandoned/evicted independently of RuntimeRevision, Environment, Checkpoint or Product Artifact state. Therefore disabling or rolling back v0.5 acceleration does not require rewriting durable v0.4 state and must not cause correctness loss.

---

## 3. Component and authority map

### 3.1 Proposed logical components

These are logical boundaries. Package names are proposed placement, not Task DAG or implementation authorization.

| Component | Proposed owner | Responsibility | Explicit non-responsibility |
| --- | --- | --- | --- |
| `ReusePolicy` | `control-plane` | Decide whether shared lookup/admission is allowed for tenant/source/scope/object class; apply budgets and Network result. | Does not resolve dependency versions, choose runtime revisions, or override Network policy. |
| `ReusableArtifactIdentity` contracts | `contracts` | Typed protocol identity, source authority, integrity, scope and object-kind model. | Does not claim one digest means one authorization domain. |
| `ReuseCatalog` | `control-plane` durable metadata | Map authorized protocol identity to disposable shared object reference; record size/state/verification/admission; support scoped eviction/accounting. | Is not artifact body storage and is not correctness authority. Missing catalog row is a miss. |
| `ReuseObjectStore` | `storage` | Store disposable immutable bodies within isolated prefixes/scopes; stream reads/writes; list/head/delete within reuse namespace. | Does not own Product Artifacts/Checkpoints/RuntimeRevision. |
| OCI adapter | protocol adapter / runtime-build seam | Delegate final image/layer distribution to OCI registry semantics; optionally delegate BuildKit external cache to supported backend. | Does not make BuildKit cache key equal RuntimeRevision identity. |
| npm relay adapter | bounded dependency proxy seam | Preserve registry metadata/resolver authority while serving or admitting verified tarball bodies. | Does not become npm resolver or rewrite private auth into shared data. |
| PyPI relay adapter | bounded dependency proxy seam | Preserve Simple/metadata/index semantics while serving or admitting verified wheel/sdist bodies. | Does not become pip/uv resolver. |
| `ReuseAccounting` | CP + network/storage observations | Emit request-path, byte, retention, eviction/refetch and rejection facts. | Does not infer savings from cache hit percentage alone. |
| worker integration | existing node-agent/runtime preparation | Pass internal registry/proxy endpoints and locality context through existing materialization/execution preparation. | Does not create a second Worker/Environment lifecycle authority. |

### 3.2 Authority preservation

- **Compute/Scheduler/Lease**: unchanged.
- **RuntimeRevision**: unchanged as final runtime identity. Build cache records cannot substitute for it.
- **Environment**: unchanged as persistent environment authority.
- **Storage**: remains storage authority; v0.5 adds an acceleration namespace/model only.
- **Network**: remains destination/egress/budget authority.
- **Package managers/build backends**: remain dependency/build authorities.
- **Resource Efficiency**: owns only reuse eligibility, immutable identity/scope binding, shared locality intent, acceleration accounting/budget, and failure truth.

---

## 4. Data, identity, key and scope model

### 4.1 Required identity shape

A shared reusable object SHALL NOT be identified only by filename, package/version, URL, or a generic digest. The typed identity must preserve protocol and authority context.

Proposed conceptual contract:

```text
ReusableArtifactIdentity {
  ecosystem: "oci" | "npm" | "pypi"
  object_kind: protocol-specific bounded enum
  source_authority: {
    authority_id: stable configured source id
    canonical_origin: sanitized canonical registry/index/repository authority
    authorization_class: "public" | "tenant_private"
  }
  protocol_identity: protocol-specific immutable identity
  integrity: {
    algorithm: protocol-supported algorithm
    value: digest/SRI/hash
    evidence_kind: digest | lock_integrity | index_hash | verified_body_hash
  }
  sharing_scope: "shared_public" | "tenant_private" | "local_ephemeral"
  tenant_id: required for tenant_private
  media_type?: string
  size_bytes?: integer
}
```

`source_authority` is intentionally separate from `integrity`. Two origins may return byte-identical content without being interchangeable authorization authorities.

### 4.2 Protocol-specific identity

#### OCI

For OCI final runtime/artifact objects:

```text
repository authority
+ manifest/blob digest (algorithm + value)
+ object kind / media type
+ platform descriptor where relevant
+ visibility/scope
```

A mutable tag is never the reusable immutable identity. A tag may first be resolved by the authoritative registry flow to a digest. Final `RuntimeRevision` remains distinct and must continue to point to the verified immutable manifest/platform identity required by v0.4.

BuildKit cache identity is separate:

```text
BuildKit backend/cache exporter namespace
+ backend-defined cache record identity
+ tenant/privacy policy
```

It must never be promoted into final RuntimeRevision authority merely because a cache import succeeds.

#### npm

For registry tarballs the reusable body identity is bound to:

```text
configured registry authority
+ resolved tarball identity/URL as resolver evidence
+ package manager supplied/lockfile SRI integrity when available
+ verified body digest
+ sharing scope
```

Package name/version alone is insufficient. Metadata remains resolver-owned and may be refreshed even when the immutable body is reusable.

For public shared admission, integrity must be verifiable independently of the cache entry. If only a mutable URL exists with no trustworthy integrity evidence, the relay may proxy the request but must not promote it to offline-safe shared immutable authority.

#### PyPI

For wheel/sdist files the reusable body identity is bound to:

```text
configured index authority
+ normalized project metadata context
+ exact distribution filename/file URL selected by resolver
+ hash from Simple/metadata/lock evidence when available
+ verified body digest
+ sharing scope
```

Project/version/filename without a trustworthy hash is insufficient for shared/offline-safe identity. Simple/index metadata remains mutable resolver input and is not treated as an immutable artifact body merely because it was cached once.

### 4.3 Sharing scopes

Required scopes:

- `shared_public`: only public, immutable/verifiable content whose source policy explicitly permits cross-tenant sharing.
- `tenant_private`: private registry/index content or content whose authorization/public status cannot be proven for public sharing.
- `local_ephemeral`: native worker-local caches/stores or transient adapter state; not a runx shared object namespace.

Rules:

1. Byte equality never promotes `tenant_private` to `shared_public`.
2. P0 performs no physical cross-scope dedupe between private and public namespaces. This avoids authorization/timing/quota leakage from content equality.
3. Within one tenant-private scope, content dedupe may use verified immutable identity.
4. Public shared admission requires both verifiable integrity and explicit public-source eligibility.
5. Credentials and authorization headers are never part of the reusable object body, key, catalog record, or telemetry payload.

### 4.4 Storage keys

The existing `cacheKey(scope, tenant, name, hash)` contract is useful as evidence of isolated prefixes but is too generic for v0.5 authority. Proposed v0.5 keys are versioned and derived from a canonical typed identity fingerprint, while catalog rows retain the full typed identity.

Conceptually:

```text
reuse/v1/public/{ecosystem}/{integrity-algorithm}/{digest}
reuse/v1/tenants/{tenant-id}/{source-authority-id}/{ecosystem}/{integrity-algorithm}/{digest}
```

The physical object key is not the authorization decision. Serving requires a valid scoped catalog/reference match for the requested identity.

---

## 5. OCI / BuildKit integration flow

### 5.1 Final runtime / OCI artifact path

Selected architecture: **delegate OCI wire/content distribution to an OCI-compatible registry/mirror/cache mechanism**, with runx owning policy and accounting around it.

Cold/replacement worker path:

1. Existing RuntimeRevision/materialization flow requests `repository@digest` or equivalent exact immutable reference.
2. Worker-native container runtime checks its native local layer/content store first.
3. On local miss, runtime uses the configured internal/private registry/reuse endpoint established by runx deployment policy.
4. Registry/reuse layer verifies/serves digest-addressed manifest/blob under the authorized repository/scope.
5. If shared object is absent, runx/registry path may reach the authoritative origin only if existing Network policy allows that destination.
6. Origin response is verified against requested digest before admission/serve.
7. Worker-native OCI store receives/materializes the content normally and performs its own same-worker layer dedupe.
8. Accounting records shared/origin body bytes without inserting a second worker-local runx store.

For a mutable tag/reference:

- resolution remains registry/runtime authority;
- shared body lookup is not attempted as immutable authority until a digest is established;
- if resolution cannot be performed and no already-authoritative immutable digest is available, fail truthfully.

### 5.2 BuildKit cache path

BuildKit's own internal cache remains authoritative for same-builder reuse. Cross-worker/build-host reuse may use BuildKit-supported external cache import/export (for example registry-backed) when policy permits.

Rules:

- no runx reimplementation of BuildKit cache graph;
- external cache namespace is tenant-private by default because build cache may encode private build inputs/derived state;
- any public sharing requires an explicit separately proven immutable/public policy and is not implied by final image publication;
- cache hit/miss never decides final RuntimeRevision identity;
- final image publication and manifest digest verification remain the v0.4 runtime authority path.

### 5.3 Why no universal CAS protocol for OCI

Although OCI blobs are content-addressed, replacing registry semantics with a generic body CAS would reimplement repository scope, authentication, manifest/media-type negotiation and runtime integration. Static OCI evidence already provides a mature digest-aware protocol. Therefore the minimal v0.5 architecture delegates the OCI wire layer rather than creating a second protocol.

---

## 6. npm-compatible integration flow

Selected architecture: **resolver-preserving internal registry relay/read-through artifact service**, not direct package resolution by runx.

### 6.1 Metadata path

1. npm/pnpm/yarn-style client remains configured with the authoritative registry policy chosen for the workload.
2. Registry metadata requests go through the bounded internal adapter when enabled.
3. Adapter forwards metadata under current Network/auth policy and preserves status/auth/cache validators required by the package manager.
4. Metadata responses are not promoted to immutable shared artifact authority merely because they are cached; freshness remains resolver/protocol concern.
5. Resolved tarball URL plus integrity evidence establishes the candidate immutable body identity.

### 6.2 Tarball body path

1. Native package-manager store/cache is checked first by the package manager.
2. On network body demand, adapter constructs the typed identity from resolver evidence.
3. `ReusePolicy` evaluates tenant/source/scope eligibility.
4. Shared lookup occurs only for a verifiable immutable body identity.
5. On hit, bytes are streamed to the package manager and independently verified by expected SRI/body integrity before being considered valid.
6. Package manager writes its native store/cache normally.
7. On miss, adapter requests the exact resolved artifact from the authorized origin if Network permits.
8. Origin body is verified; only then may an eligible copy be atomically admitted to shared storage/catalog.
9. Authentication failure, integrity mismatch or semantic source failure is not bypassed by selecting a different registry merely because another source is reachable.

### 6.3 pnpm/yarn/native stores

P0 does not create a runx store inside the worker. pnpm/yarn/npm native content stores remain local authorities for same-worker reuse. Resource Efficiency supplies a cross-worker network source on native miss only.

FastDev's npm metadata rewrite is useful mechanism evidence for the separation of metadata and tarball bodies, but its broad source list is not adopted as authority.

---

## 7. PyPI / pip-compatible integration flow

Selected architecture: **Simple/index-preserving internal relay/read-through artifact service**, separate from the npm adapter.

### 7.1 Metadata/index path

1. pip/uv-compatible client retains authoritative index configuration and resolver behavior.
2. Simple API / metadata traffic may traverse the bounded internal adapter.
3. Adapter preserves project normalization, redirects/content negotiation and file links required by the resolver.
4. Metadata is treated as mutable control information; it is not the immutable artifact body.
5. File URL plus trustworthy hash evidence establishes a candidate reusable body identity.

### 7.2 Wheel/sdist body path

1. pip/uv native cache checks occur before network body demand.
2. Adapter receives exact selected file request.
3. Scope/source/integrity policy is evaluated.
4. On safe shared hit, bytes are served and verified against expected hash.
5. On miss, exact selected file is fetched from the authoritative index/file source only when Network policy permits.
6. Verified body may be admitted to shared-public or tenant-private storage according to source authorization class.
7. Package manager continues normal wheel/sdist processing and local cache behavior.

### 7.3 Why npm and PyPI are separate adapters

npm registry metadata/SRI/tarball behavior and PyPI Simple/file/hash semantics differ. A single generic HTTP cache would either ignore resolver semantics or become protocol authority. The shared layer is therefore below protocol adapters at the immutable body/catalog/accounting level, not above them as one universal resolver/proxy.

---

## 8. Deterministic request / fallback / source-routing state machine

### 8.1 State machine

```text
START
  |
  v
native-local mechanism checks according to ecosystem
  |
  | native hit
  +-----------------------> NATIVE_HIT -> record observable facts -> DONE
  |
  v
network/body demand reaches protocol adapter
  |
  v
is reference already immutable/verifiable?
  | yes                               | no
  v                                   v
build typed identity            authoritative resolution/metadata path
  |                                   |
  |                                   | policy denied/auth failure/no resolution
  |                                   +-------> TRUTHFUL_FAILURE
  |                                   |
  |                                   v
  |                              immutable identity established
  +-------------------------------+
  |
  v
ReusePolicy(scope/source/tenant/integrity)
  | bypass/not eligible
  |-------------------------------> ORIGIN_DECISION
  |
  v
shared lookup
  | hit                     | miss/unavailable
  v                         v
verify scoped identity      ORIGIN_DECISION
  |
  | mismatch/corrupt
  +-------> reject/quarantine -> ORIGIN_DECISION
  |
  v
SHARED_SERVE -> native materialization -> DONE

ORIGIN_DECISION
  |
  v
existing Network policy permits exact authoritative source?
  | yes                              | no
  v                                  v
ORIGIN_FETCH                    TRUTHFUL_FAILURE
  |
  | auth failure / wrong object / integrity mismatch
  +--------------------------------> TRUTHFUL_FAILURE
  |
  v
verify exact identity
  |
  v
serve to native consumer
  |
  +--> optional atomic shared admission if policy/budget allows
  |
  v
DONE
```

### 8.2 Required outcomes by case

| Input/event | Required result |
| --- | --- |
| Native-local hit | Native mechanism wins; no mandatory shared lookup or duplicate runx store. |
| Safe shared hit | Verify scoped identity/integrity, serve, account shared bytes. |
| Shared miss | Consider exact authoritative origin only. |
| Origin permitted | Fetch via resolver/protocol authority, verify, account origin metadata/body separately, optionally admit. |
| Origin denied by Network | Serve only if a valid authorized shared object already exists; otherwise fail with policy reason. |
| Authentication failure | Do not route around private auth to another source; fail unless the authoritative protocol itself supplies a valid authorized challenge/retry path. |
| Integrity mismatch in shared object | Never serve; reject/quarantine catalog mapping/object, emit reason, then origin fallback only if policy permits. |
| Shared service unavailable | Bypass to valid origin if Network permits; shared acceleration outage is not correctness outage. |
| Mutable reference requiring resolution | Resolve through authoritative metadata/source path first; no stale cached mutable object is elevated to immutable authority. |
| Origin unavailable and no safe shared object | Truthful failure. |

### 8.3 Equivalent-source routing rule

FastDev-style adaptive source ranking is allowed only inside an explicitly configured **equivalence set** whose members are already authorized by Product/Network/source policy to represent the same dependency authority for the request.

Latency/success statistics alone can never establish equivalence.

P0 default:

- private/authenticated registries/indexes: no cross-source fallback;
- public mirrors: only configured aliases/mirrors explicitly admitted as equivalent for that ecosystem/source policy;
- integrity verification remains mandatory for immutable body admission;
- resolver/build semantics remain authoritative.

This prevents source confusion and silent package/version substitution.

---

## 9. Storage ownership, budget, accounting and eviction

### 9.1 Existing `CacheManager` disposition

The existing CacheManager is **INSUFFICIENT AS-IS but partially reusable at the storage-primitive level**.

Reusable properties:

- isolated `caches/shared` and `caches/tenants/...` namespace concept;
- `StorageBackend` abstraction across OSS/fs/mem;
- immutable flag/hash guard as a useful lower-bound invariant;
- best-effort eviction implementation as a pressure-mechanism reference.

Insufficient properties for v0.5:

- generic `name + sha256` does not preserve protocol/source/authorization semantics;
- shared-public admission cannot rely only on `immutable=true` plus SHA shape;
- no typed origin/source authority or per-tenant authorization reference;
- no metadata-vs-body distinction;
- no physical-byte budget/quota model;
- age-only eviction cannot express value/pressure/budget policy;
- `getBytes()` is full-buffering and must not become the mandatory path for large OCI/package bodies;
- no first-class miss/bypass/rejection/eviction/refetch accounting.

Therefore v0.5 should evolve/add a dedicated reusable-artifact catalog/object boundary rather than simply widen `CacheManager.put()`.

### 9.2 Reuse storage namespaces

Acceleration storage must live only under a dedicated `reuse/` or successor cache namespace. Eviction code must be structurally unable to enumerate/delete durable Product namespaces such as:

```text
jobs/.../artifacts
jobs/.../source
evidence/...
RuntimeRevision metadata
Environment / Checkpoint state
```

### 9.3 Catalog lifecycle

Proposed disposable catalog states:

```text
ABSENT
FETCHING / STAGING
VERIFIED
AVAILABLE
REJECTED / QUARANTINED
EVICTING
EVICTED
```

Publication rule:

1. stream origin bytes to staging while hashing/verifying;
2. only after exact integrity and scope checks succeed publish immutable body/reference;
3. atomically expose catalog `AVAILABLE` mapping after object visibility is confirmed;
4. incomplete/staging objects are never served;
5. catalog loss/corruption produces a miss, not correctness authority reconstruction from filename alone.

### 9.4 Budgets and quotas

Required policy dimensions:

- global shared-public acceleration budget;
- per-tenant tenant-private acceleration budget;
- optional source/ecosystem budget partition;
- maximum admitted object size where operator policy requires;
- admission may choose bypass when expected value is negative or storage pressure is high.

Budget violation may evict or bypass acceleration data, but must never delete durable state.

### 9.5 Eviction and in-flight safety

Eviction policy may use age, recency, size, ref/access frequency and measured re-fetch cost, but P0 does not require predictive prefetch/popularity ranking.

Rules:

- object may be evicted because acceleration is disposable;
- active stream/read obtains an in-flight lease/pin so physical deletion cannot truncate a serve;
- after stream completion, object may become immediately evictable;
- eviction event records bytes freed and policy reason;
- a later origin fetch after eviction records `refetch_after_eviction` so savings are not overstated.

### 9.6 Physical-byte accounting

At minimum track:

```text
shared_public_physical_bytes
tenant_private_physical_bytes (per tenant)
native_local_physical_bytes (only where measurable)
origin_metadata_control_bytes
origin_artifact_body_bytes
shared_artifact_body_bytes
local/native_reused_bytes (only where observable)
evicted_bytes
refetched_origin_bytes_after_eviction
```

Every metric carries a measurement scope and whether it is exact/observed/estimated/not-measured. The system must not fabricate a total when a native store cannot be measured reliably.

Total physical retained bytes for an acceptance run are reported only across explicitly measured layers. Logical reuse/hit rate is never substituted for physical bytes.

---

## 10. Network authority and source-routing rules

Existing Network contracts remain authoritative. v0.5 does not add a parallel egress policy.

The current contract already contains:

- egress classes `none/internal/registries/allowlist/internet`;
- registry/dependency destination categories including `acr`, `oss`, `npm_proxy`, `pypi_proxy`, and `registered_dependency_source`;
- external/internal byte accounting;
- hard byte/cost budget evaluation;
- blocked metadata endpoints.

### 10.1 Internal shared reuse

An internal reuse/registry/proxy endpoint is classified through existing platform/provider-internal/registered dependency categories according to deployment topology. Its internal bytes are accounted but do not masquerade as public-origin bytes.

### 10.2 Origin fetch attribution

When a shared adapter fetches origin on behalf of a workload/tenant, the request retains workload/tenant accounting context. A central proxy must not hide public egress from the workload's Network budget.

Required attribution:

```text
request/operation id
tenant/workload identity
source authority id
destination category
metadata/control bytes
artifact-body bytes
external/internal classification
budget decision
```

### 10.3 Network denial

If origin is denied:

- shared hit is allowed only if consuming the shared endpoint itself is allowed and identity/scope are valid;
- shared miss is a truthful `origin_denied_no_reusable_artifact` failure;
- Resource Efficiency does not broaden egress class to preserve availability.

---

## 11. Tenancy, credentials, integrity and poisoning boundary

### 11.1 Tenant isolation

- tenant-private objects are keyed and catalogued inside a tenant namespace;
- authorization is checked before shared lookup result is revealed/served;
- public shared eligibility is an explicit source policy, not inferred from matching private bytes;
- no cross-scope physical dedupe in P0;
- metrics/logs preserve tenant visibility boundaries.

### 11.2 Credential handling

- origin credentials are held by existing authorized workload/proxy/storage mechanisms only;
- Authorization headers/tokens are never part of cache keys, shared object metadata, evidence bundles or telemetry text;
- proxy redirects must not forward credentials across host/source authority boundaries unless the authoritative protocol configuration explicitly allows it;
- private object signed URLs/credentials, if used, remain short-lived and scoped to the tenant/object; they are not durable reusable identity.

### 11.3 Poisoning prevention

A body may enter `AVAILABLE` only after verification against independent expected integrity evidence appropriate to the ecosystem.

Examples:

- OCI: requested manifest/blob digest and descriptor verification;
- npm: expected SRI/lock/registry integrity plus verified body;
- PyPI: expected Simple/metadata/lock hash where present plus verified body.

A mutable response without independent immutable evidence may be proxied as protocol traffic but is not promoted to offline-safe shared immutable authority.

Integrity mismatch actions:

1. do not serve;
2. mark mapping/object rejected/quarantined;
3. emit security/integrity rejection telemetry without secret/body leakage;
4. origin retry only under current Network/source policy;
5. repeated mismatch may trip operator policy but cannot silently choose another version/content.

### 11.4 Authorization and digest equality

Digest equality proves content equality, not entitlement. A digest discovered through private tenant A does not grant tenant B access. Public sharing requires independent public-source policy/evidence.

---

## 12. Resource Efficiency telemetry and evidence architecture

Telemetry must be machine-readable and sufficient to prove or falsify later Product acceptance.

### 12.1 Core event types

Proposed logical events:

```text
reuse.requested
reuse.native_observed
reuse.resolution_required
reuse.shared_lookup
reuse.shared_serve
reuse.shared_miss
reuse.origin_decision
reuse.origin_fetch
reuse.admission
reuse.bypass
reuse.integrity_reject
reuse.auth_reject
reuse.policy_reject
reuse.evict
reuse.refetch_after_eviction
reuse.storage_snapshot
```

### 12.2 Required safe fields

At minimum where applicable:

```text
timestamp
operation/request id
tenant-scoped workload id
ecosystem
object_kind
identity_fingerprint (non-secret canonical hash)
source_authority_id (sanitized/configured id)
sharing_scope
worker locality identity (node/agent incarnation, non-secret)
path = native | shared | origin | bypass | failure
metadata_control_bytes
artifact_body_bytes
shared_bytes_served
native/local_bytes_observed (nullable)
physical_retained_delta_bytes (nullable)
current measured physical bytes (nullable)
miss/bypass reason
eviction/refetch reason
integrity/security rejection reason
network destination category / budget verdict
measurement_quality = exact | observed | estimated | not_measured
```

Do not emit raw credentials, auth headers, private package bodies, private registry URLs containing credentials, or full mutable metadata payloads.

### 12.3 Evidence aggregation

Later Validation must be able to aggregate one critical journey into:

```text
origin metadata/control bytes
origin immutable-body bytes
shared served bytes
native-local reuse observations
total measured physical bytes before/after
eviction/refetch bytes
failure/bypass reasons
```

The aggregator must preserve raw event provenance and must not convert missing measurement into zero.

---

## 13. Worker lifecycle and locality integration

Resource Efficiency integrates into existing worker/runtime preparation; it does not own worker lifecycle.

### 13.1 Requesting component

- Runtime/build/package operation requests are initiated by existing Job/Environment/build flows.
- Control Plane attaches Resource Efficiency policy/configuration to the existing operation/materialization context.
- Node agent/runtime preparation configures internal registry/proxy endpoints when enabled.
- Package manager/runtime then performs its native local cache/store check and normal network behavior.

### 13.2 Materialization location

- OCI: materialization remains in worker-native OCI/container runtime layer store.
- npm: materialization remains npm/pnpm/yarn native store/node_modules behavior.
- PyPI: materialization remains pip/uv cache/environment/install behavior.

runx shared storage is a network-side reusable source, not a second required worker-local materialization store.

### 13.3 Locality identity

Use existing worker facts such as node/worker id and agent incarnation where available, plus deployment/provider locality metadata already owned by runx. A new persistent Worker authority is forbidden.

`cold/replacement` is an evidence classification, not correctness state. If telemetry cannot prove whether a native cache was cold, it records `not_measured`; serving semantics do not depend on guessing.

---

## 14. v0.4 compatibility, schema/API evolution and no-op model

All v0.5 contracts are additive.

### 14.1 Disabled/absent behavior

When Resource Efficiency is disabled or unconfigured:

- v0.4 Build/Job/Environment/RuntimeRevision behavior remains valid;
- existing native same-worker caches/stores behave unchanged;
- origin dependency/runtime requests follow existing resolver/build and Network rules;
- no ReuseCatalog/ReuseObjectStore availability is required for correctness;
- no new mandatory fields are imposed on existing v0.4 callers.

### 14.2 Shared subsystem outage

Shared catalog/store/proxy failure degrades to:

```text
origin path when authoritative source is valid + Network permits
OR
truthful failure when origin is unavailable/denied
```

It never changes dependency version/source/content or RuntimeRevision to hide the outage.

### 14.3 Additive contracts

Likely additive schema families, subject to Task DAG after L2 Freeze:

- reusable artifact identity/scope/integrity/source authority;
- reuse request/verdict/reason enums;
- telemetry/accounting event shape;
- acceleration budget/snapshot shape;
- optional operation/materialization reuse policy/config reference.

No migration of existing durable v0.4 RuntimeRevision/Environment/Checkpoint data is required merely to run with Resource Efficiency disabled.

---

## 15. FastDev architecture disposition matrix

This classifies implementation concepts only. It does not authorize code copy or archival.

| FastDev component/capability | Classification | v0.5 rationale |
| --- | --- | --- |
| Read-only proxy core (`proxy.py`) | `ALGORITHM_REFERENCE_ONLY` | Useful request/stream/telemetry shape, but lacks runx tenancy, Network authority binding, immutable admission and failure semantics. Reimplement only the bounded seam inside runx architecture if Task DAG later authorizes it. |
| Adaptive routing (`routing.py`) | `ALGORITHM_REFERENCE_ONLY` | Health scoring may order already-approved equivalent endpoints; it cannot define equivalence or bypass auth/Network/source authority. |
| Cache Doctor (`cache_doctor.py`) | `ALGORITHM_REFERENCE_ONLY` | Useful for observing native cache locations and delegating safe native maintenance; v0.5 must not own another same-worker cache. |
| PkgConfig / config autopilot | `DEFERRED` | Broad workstation/package configuration is outside Frozen P0. Only operation-scoped proxy/registry configuration may be implemented through existing runx runtime/environment preparation. |
| npm adapter | `ALGORITHM_REFERENCE_ONLY` | Metadata/tarball split is useful; actual source lists/rewrite/auth semantics are insufficient as Product authority. |
| PyPI adapter | `ALGORITHM_REFERENCE_ONLY` | Simple/file split and hash-fragment preservation are useful; actual implementation lacks required scope/catalog/security semantics. |
| Go adapter | `DEFERRED` | Ecosystem outside Frozen P0. |
| Cargo adapter | `DEFERRED` | Ecosystem outside Frozen P0. |
| Maven adapter | `DEFERRED` | Ecosystem outside Frozen P0. |
| Dragonfly/P2P hook | `DEFERRED` | Commodity transport may be reconsidered later only if it satisfies the frozen identity/scope/accounting model; P0 does not require P2P. |
| Popular Index | `DROP_CANDIDATE` for v0.5 P0 | Predictive popularity/prefetch explicitly excluded by Frozen Product. This classification is not archival authority. |
| FastDev Central | `DROP_CANDIDATE` for v0.5 P0 | A standalone FastDev control plane would duplicate runx authority. No standalone Product surface is required. |
| FastDev Web/Desktop UI | `DROP_CANDIDATE` for v0.5 P0 | No separate v0.5 Product surface; required administration belongs in runx surfaces if later needed. |
| DevEnv bootstrap | `REPLACED_BY_RUNX_EXISTING_MECHANISM` | Environment/RuntimeRevision already own persistent environment/runtime preparation in runx v0.4. |

No FastDev component is classified as direct code `REUSE_CANDIDATE` at L2 because the useful parts are mechanism patterns whose current implementation boundaries are weaker than the Frozen v0.5 authority model. A later Task may still reuse small code only after contract fit, licensing/provenance and write-set review; this document does not authorize that.

---

## 16. Delegated vs runx-owned responsibility matrix

| Concern | runx owns | Delegated mechanism owns |
| --- | --- | --- |
| Dependency version resolution | policy boundary only | npm/pnpm/yarn, pip/uv, configured registries/indexes |
| Dockerfile/build graph semantics | operation policy/evidence | BuildKit/build backend |
| Final RuntimeRevision identity | existing runx RuntimeRevision authority | OCI registry supplies/serves verified manifests/blobs |
| Same-worker OCI/package cache | observation/accounting where available | container runtime, BuildKit internal cache, npm/pnpm/yarn stores, pip/uv caches |
| Cross-worker reuse eligibility | **yes** | no |
| Sharing scope/public-vs-private decision | **yes** | source/auth facts are inputs |
| Protocol immutable identity | typed binding/policy | protocol supplies digest/SRI/hash semantics |
| Shared acceleration body storage | storage boundary/policy/budget | OSS/object storage/registry commodity mechanism may implement bytes |
| Network destination/egress budget | existing runx Network authority | proxy/registry transport executes permitted request |
| Equivalent-source admission | **yes**, configured policy | adaptive health ordering may rank only admitted equivalents |
| Credentials | existing secret/credential authorities and scoped adapter use | registry/index auth protocol |
| Telemetry/accounting/failure truth | **yes** | native/provider metrics may supply observations |
| Cache eviction policy | **yes** for runx-managed acceleration namespace | native caches retain their own GC semantics |
| Durable Product state retention | existing Storage/CP Product authorities | acceleration subsystem has no authority to delete it |

---

## 17. Validation architecture for Critical Journeys and negative journeys

L2 defines proof architecture only. It does not claim any real-host/cross-host PASS.

### 17.1 Common validation harness requirements

Each later scenario must bind:

- exact repository/Assembly SHA/tree under test;
- exact provider/build/package tool versions;
- exact source endpoints and Network policy;
- exact tenant/scope policy;
- clean/cold worker preparation proof;
- immutable identities requested;
- machine-readable reuse events;
- origin metadata/control bytes;
- origin artifact-body bytes;
- shared bytes served;
- measured physical-retained bytes across declared layers;
- negative/failure evidence;
- `What was proven / What was NOT proven`.

### 17.2 CJ-V05-OCI-REPLACEMENT

Positive:

1. Worker A consumes exact OCI RuntimeRevision/digest.
2. Shared reusable content becomes available under valid public/private scope.
3. Worker A is replaced by Worker B with proven cold native OCI store.
4. Worker B materializes exact same digest.
5. Origin artifact-body bytes on Worker B are lower than cold-origin baseline; shared bytes are explicit.
6. Final RuntimeRevision/digest equality is proven.

Negative:

- mutable tag resolution unavailable with no authoritative pinned digest → truthful failure;
- shared corrupt blob → rejected; no wrong runtime starts.

### 17.3 CJ-V05-NPM-COLD

Positive:

- cold Worker B executes lock-respecting npm-compatible install;
- exact tarball integrity identities match baseline;
- shared body reuse reduces public-origin body bytes;
- package manager remains resolver/store authority.

Negative:

- shared object SRI mismatch → reject;
- private registry 401/403 is not bypassed by public mirror fallback.

### 17.4 CJ-V05-PYPI-COLD

Positive:

- cold Worker B executes pip/uv-compatible resolution/install;
- exact selected wheel/sdist hashes match baseline;
- shared body reuse reduces public-origin body bytes.

Negative:

- file without trustworthy immutable hash is not promoted to offline-safe shared authority;
- mismatched wheel/sdist body is rejected.

### 17.5 CJ-V05-NATIVE-DELEGATION

- repeat workload on same worker with warm native store/cache;
- demonstrate no mandatory second runx local copy;
- runx shared layer either receives no request or records native/bypass evidence;
- physical retained bytes do not show duplicate same-worker runx storage caused solely by Resource Efficiency.

### 17.6 CJ-V05-PRIVATE-ISOLATION

- tenant A private package/body admitted tenant-private;
- tenant B requests same name and even byte-identical candidate;
- B cannot observe/use A's private reference/object;
- no credential or private metadata leakage;
- public promotion requires independent public-source eligibility.

### 17.7 CJ-V05-SHARED-UNAVAILABLE

- shared catalog/store/proxy unavailable;
- valid origin + Network permitted → exact logical result succeeds through origin with truthful path telemetry;
- no alternate package/version/source chosen merely to recover.

### 17.8 CJ-V05-NO-SAFE-SOURCE

- shared miss/invalid + origin unavailable/denied;
- operation fails with stable reason; no stale/mutable content substitution.

### 17.9 CJ-V05-PRESSURE

- fill acceleration namespace to budget;
- trigger eviction;
- verify only reuse namespace objects are deleted;
- RuntimeRevision/Checkpoint/Product Artifact durable state remains byte-identical/present;
- later request records refetch-after-eviction if origin is used.

### 17.10 CJ-V05-NEGATIVE-VALUE-BYPASS

Use tiny/low-value workload or constrained storage budget:

- policy chooses no admission/bypass/delegation;
- correctness remains unchanged;
- no false savings claim is emitted.

### 17.11 CJ-V05-DISABLED

- Resource Efficiency disabled/no configuration;
- v0.4-compatible origin/native behavior passes unchanged;
- shared subsystem absence is not a correctness dependency.

---

## 18. Material Architecture UNKNOWN dispositions U1–U13

Every required UNKNOWN has exactly one disposition.

| UNKNOWN | Disposition | Architecture resolution / evidence |
| --- | --- | --- |
| U1 — Shared-reuse topology / mechanism boundary | `STATIC_EVIDENCE_SUFFICIENT` | §2.3–§2.5 now comparatively evaluate registry/proxy/mirror delegation, generic CAS/object storage, protocol adapters, native import/export/seed and the selected hybrid against Frozen scope, authority preservation, identity, tenancy, anti-amplification, cross-worker value, operations, observability, failure, migration and rollback. The selected topology remains protocol-specific OCI/npm/PyPI seams over one shared identity/catalog/storage/accounting model. |
| U2 — Artifact identity / canonical key model | `STATIC_EVIDENCE_SUFFICIENT` | Typed identity includes ecosystem/object kind/source authority/integrity/scope/tenant; generic SHA is physical lookup input, not complete authority. npm lock SRI, PyPI hash semantics and OCI digest semantics provide static identity evidence. |
| U3 — OCI / BuildKit integration and delegation | `STATIC_EVIDENCE_SUFFICIENT` | Final OCI content uses digest-aware registry/runtime path; BuildKit external cache remains separate from RuntimeRevision and delegates to native exporter/importer. No redundant same-worker runx store. |
| U4 — npm-compatible integration seam | `STATIC_EVIDENCE_SUFFICIENT` | Internal metadata-preserving relay + immutable tarball body reuse after SRI/integrity is known; resolver/native store remain authoritative. FastDev adapter and npm docs establish the seam. |
| U5 — PyPI / pip-compatible integration seam | `STATIC_EVIDENCE_SUFFICIENT` | Separate Simple/index relay + wheel/sdist body reuse after hash evidence; resolver/native cache remain authoritative. FastDev PyPI adapter and PyPA Simple spec establish the seam. |
| U6 — Request / fallback / source-routing state machine | `STATIC_EVIDENCE_SUFFICIENT` | Deterministic state machine defined in §8. Existing Network authority gates origin; adaptive routing only inside configured equivalent-source sets; auth/integrity failures cannot be routed around. |
| U7 — Storage ownership, accounting, budget and eviction | `STATIC_EVIDENCE_SUFFICIENT` | Existing `StorageBackend` is reusable; current CacheManager is insufficient as v0.5 authority. Dedicated reuse namespace/catalog/budget/streaming boundary is selected; durable namespaces are excluded from eviction. |
| U8 — Tenancy, credentials, integrity and poisoning boundary | `STATIC_EVIDENCE_SUFFICIENT` | Explicit public/private/local scopes; no cross-scope dedupe; independent integrity before publication; credentials excluded; digest equality does not imply authorization. Existing secret/storage/network patterns plus protocol standards suffice. |
| U9 — Resource Efficiency telemetry / evidence architecture | `STATIC_EVIDENCE_SUFFICIENT` | Required event types/fields and byte/storage dimensions are defined in §12; missing native measurement is represented as not-measured, not zero. |
| U10 — Worker lifecycle / locality integration | `STATIC_EVIDENCE_SUFFICIENT` | Existing operation/materialization/node-agent path requests/configures reuse; native stores materialize; locality uses existing node/agent identities. No second Worker/Environment authority. |
| U11 — FastDev implementation reuse / migration disposition | `STATIC_EVIDENCE_SUFFICIENT` | Exact FastDev main implementation inspected; matrix in §15 classifies proxy/routing/cache doctor/pkg config/Popular Index/Central/ecosystem adapters. No archival/code-copy authorization. |
| U12 — v0.4 compatibility / schema / API evolution | `STATIC_EVIDENCE_SUFFICIENT` | Additive optional contracts; disabled/outage path preserves v0.4 origin/native semantics. No mandatory migration of existing durable Product state. |
| U13 — Validation architecture / Critical Journey proof | `STATIC_EVIDENCE_SUFFICIENT` | Positive/negative journey proof matrix in §17 defines later exact-SHA/cold-worker/byte/storage/security/failure evidence; explicitly makes no current real-host PASS claim. |

Result:

```text
U1_U13=ALL_DISPOSED
RESEARCH_ISSUES=NONE
```

---

## 19. Research Demo decision

No L2 Research Demo is required.

Reasoning against the pinned ADS rule:

- the material public/security/failure semantics are resolved from Frozen Product, current runx source and protocol standards;
- FastDev source is used as bounded mechanism evidence, not assumed production behavior;
- no unresolved vendor/mechanism behavior is being used to define a public contract;
- performance, exact deployment behavior, native-cache observability and real cross-host byte savings remain later implementation/Validation obligations rather than hidden L2 assumptions.

If Fresh L2 review identifies a material assumption whose truth would change public contract/durability/failure/security semantics and static evidence is insufficient, L2 must revert to `RESEARCH_REQUIRED` and create a separate bounded demo. This candidate does not pre-authorize such code.

---

## 20. Architecture non-goals preserving Frozen Product scope

v0.5 L2 does **not** authorize or design P0 for:

- Go modules;
- Cargo/crates;
- Maven/Gradle;
- Popular Index, popularity ranking, speculative/predictive prefetch;
- generic workstation/package-manager configuration management;
- a standalone FastDev Central/control plane;
- FastDev archival;
- general P2P distribution;
- Operations Intelligence, DomainHarness, AI Runtime or LLM diagnosis/remediation;
- v0.6 Service/Ingress;
- replacing npm/pip/OCI resolvers;
- replacing BuildKit's cache graph;
- a new Worker/Environment/RuntimeRevision authority;
- a new Network policy authority;
- a second mandatory same-worker artifact store;
- a blanket percentage-savings claim.

---

## 21. Controller checkpoint: v0.5 integration target

The repository currently has no authoritative `version/v0.5.0` integration branch override. This L2 branch was correctly based on the exact Product Freeze successor `62c2560cf6378a2ca9af596081920ad97e4a08b3`.

This candidate intentionally does **not** invent merge authority.

Before L2 Freeze/adoption or Task DAG transition, the Product/Version Controller must explicitly materialize one bounded integration decision, for example an authoritative `version/v0.5.0` branch or another exact target/baseline allowed by repository authority. The eventual L2 adoption must be rebound to that exact current target without changing Frozen Product semantics.

This checkpoint does not block Fresh Independent L2 review of this exact candidate HEAD; it blocks L2 Freeze/Task DAG transition until resolved.

---

## 22. Task DAG Lane Hints

This section is **architecture guidance only** for later Task DAG derivation. It does not create Tasks, Task Packs, Execution Packs or implementation authorization. The purpose is to expose maximum safe parallelism after L2 Freeze while keeping real shared mutable contracts and integration points serial.

### 22.1 Stable lane inputs and candidate boundaries

All candidate lanes are subordinate to the Frozen Product authority in §1, the selected decision in §2, the typed identity/scope model in §4, the deterministic failure semantics in §8, Storage/Network authority in §9–§10, security in §11, telemetry in §12, v0.4 no-op behavior in §14, and validation architecture in §17.

| Candidate lane / concern | Stable architecture inputs/contracts | Ownership boundary | Expected repository/package write-set boundary | Must be complete before lane starts | Safe parallelism | Mandatory serial dependency / shared mutable contract | Convergence / integration point | Validation / evidence responsibility |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **L0 Shared typed contracts / identity / scope** | §4 identity/source/scope/integrity; §8 verdict/reason semantics; §11 security; §12 telemetry shape; §14 additive/no-op rule | Public/internal typed contracts only; no Storage implementation or protocol transport | Primarily `packages/contracts/**` plus contract tests/schema fixtures | L2 Freeze/adoption and integration-target checkpoint; no implementation lane should invent these types independently | **Serial foundation.** Not safely parallel with consumers while contract shape is still mutable | This is the central shared mutable contract. Identity, scope, verdict/reason and telemetry envelopes must stabilize first | Contract-review/freeze point consumed by Storage, Network, adapters, node-agent/admin and validation | Positive/negative contract tests: source+scope preserved, private/public fail closed, v0.4 callers remain valid, event fields do not leak credentials |
| **L1 Storage reuse object/catalog/accounting core** | L0 contracts; §9 catalog states/namespaces/budgets/eviction; §12 accounting; durable-state separation | Disposable acceleration object/catalog/storage mechanics and accounting, not durable Product artifacts | Primarily `packages/storage/**`; catalog/policy persistence wiring may require bounded `packages/control-plane/**` touch only if Task DAG assigns it here | L0 stable | **Yes** with L2 Network and protocol lanes after L0, provided they consume contracts rather than editing them | Any catalog schema/storage migration is serial within this lane; shared schema changes require returning to L0 owner | Storage/catalog API integrated with CP policy and protocol adapters; migration applied once before multi-protocol integration | Unit/integration evidence for atomic admission, scoped lookup, streaming, quotas, in-flight eviction safety, physical-byte accounting and inability to delete durable namespaces |
| **L2 Network / policy integration** | L0 contracts; §8 origin decision; §10 existing Network authority; §11 source/auth constraints | Existing egress/destination/budget authority and request attribution; no new resolver/source authority | Primarily `packages/network/**` and bounded `packages/control-plane/**` policy wiring | L0 stable | **Yes** with L1 and protocol adapters if Network public contracts are consumed, not concurrently rewritten | Existing Network authority is shared. Destination-category or public contract changes must be serialized with L0/Network owner | Reuse policy/origin decision wired to existing Network verdicts before adapters are enabled end-to-end | Policy tests for origin permitted/denied, equivalent-source admission, budget attribution, central-proxy egress attribution and no auth bypass |
| **L3 OCI / BuildKit integration** | L0 contracts; §5; §8; §10; RuntimeRevision distinction; worker-local native-first rule | OCI registry/native runtime/BuildKit delegation seam only | Primarily `packages/node-agent/**`, existing provider/runtime/build integration surfaces, and narrowly scoped `packages/control-plane/**` config wiring identified by Task DAG | L0 stable; commodity endpoint/deployment choice must be bounded by L2, not redesigned | **Yes** with npm and PyPI lanes and with L1/L2 when consuming stable interfaces | Cannot redefine RuntimeRevision, BuildKit cache identity, shared contracts or Network policy; final wiring waits for L1+L2 | Multi-protocol integration boundary where OCI adapter uses actual catalog/accounting/policy and operation config | OCI replacement/cold-worker evidence, digest equality, BuildKit/native anti-amplification, shared outage/origin fallback, accounting correctness |
| **L4 npm adapter / integration** | L0 contracts; §6 metadata/tarball seam; §8; §10–§11 | npm-compatible relay and operation-scoped client configuration; npm/pnpm/yarn remain resolver/store authority | Prefer a bounded adapter module/package selected by Task DAG plus minimal `packages/node-agent/**` / `packages/control-plane/**` configuration; must not spread into PyPI code | L0 stable | **Yes** with OCI and PyPI lanes; yes with L1/L2 behind stable interfaces | Shared protocol-neutral types remain L0-owned; no cross-lane edits to common catalog/Network contracts | Adapter + L1 storage/catalog + L2 Network/policy integrated under real operation config | Lock/SRI identity, metadata freshness pass-through, private-registry auth isolation, cold-worker body reuse, mismatch rejection, native-store anti-amplification |
| **L5 PyPI adapter / integration** | L0 contracts; §7 Simple/file seam; §8; §10–§11 | pip/uv-compatible Simple/index relay and operation-scoped client config; resolver/cache remain native authority | Prefer a bounded adapter module/package selected by Task DAG plus minimal `packages/node-agent/**` / `packages/control-plane/**` configuration; separate from npm implementation | L0 stable | **Yes** with OCI and npm lanes; yes with L1/L2 behind stable interfaces | Shared protocol-neutral types remain L0-owned; do not force npm metadata assumptions into PyPI | Adapter + L1 storage/catalog + L2 Network/policy integrated under real operation config | Simple/index behavior, exact wheel/sdist hash, private-index isolation, cold-worker reuse, untrusted/missing-hash non-promotion, mismatch rejection |
| **L6 Telemetry / admin visibility** | L0 event contracts; §9 physical-byte model; §12 event/aggregation fields; Frozen Product acceptance dimensions | Machine-readable aggregation and operator visibility; no new Operations Intelligence/autonomous remediation | Primarily `packages/control-plane/**` telemetry/aggregation and `packages/admin/**` visibility if the later Task DAG proves a bounded UI need | L0 event shape stable; enough L1/L2/adapters exist to provide real event producers before final integration | **Partly.** Aggregator/schema tests can proceed after L0; final UI/producer wiring waits on emitting lanes | Event schema is shared; UI must not drive contract churn. Missing native measurements remain `not_measured`, never fabricated | One evidence stream combines Storage, Network and protocol events at integration; admin view consumes, never defines, those events | Prove origin metadata/body bytes, shared bytes, physical retained bytes, bypass/evict/refetch/security reasons and tenant-safe redaction |
| **L7 Validation / real-host evidence preparation** | §17 journeys and L0 stable contracts; exact eventual implementation SHAs/env bindings | Test harness, fixtures, scenario orchestration and evidence capture only; does not change Product/architecture to make tests pass | Test/evidence directories and bounded harness/config files chosen by Task DAG; avoid production write-sets except testability hooks separately owned | Scenario design can begin after L0; **execution evidence waits for integrated implementation** and exact version baseline | **Preparation yes** in parallel; **final Validation serial** after convergence | Cannot claim real-host/cross-worker PASS before all relevant implementation lanes converge; exact SHA/environment is mandatory | Final multi-protocol integration/validation boundary after L1–L6 wiring and schema migrations | Own CJ-V05-OCI/NPM/PYPI/NATIVE/PRIVATE/UNAVAILABLE/NO-SAFE-SOURCE/PRESSURE/NEGATIVE-VALUE/DISABLED evidence with `What was proven / NOT proven` |

### 22.2 Maximum safe parallelism and serial points

The architecture supports this high-level shape after L2 Freeze and a later Task DAG materializes concrete tasks:

```text
L2 Freeze + integration-target checkpoint
                 |
                 v
        L0 shared contract freeze
                 |
       +---------+---------+------------------+
       |         |         |                  |
       v         v         v                  v
   L1 Storage  L2 Network  L3 OCI      L4 npm / L5 PyPI
       |         |          \             /      /
       |         |           \-----------/------/
       |         |                    |
       +---------+--------------------+
                 |
                 v
     control-plane / node-agent wiring
       + schema migration if required
                 |
                 +----> L6 telemetry/admin producer integration
                 |
                 v
       final multi-protocol integration
                 |
                 v
       L7 real-host Validation evidence
```

Mandatory serial/convergence points are:

1. **L2 Freeze/adoption and integration-target checkpoint first.** `V0_5_INTEGRATION_BRANCH_AUTHORITY=NOT_YET_MATERIALIZED` remains true in this L2 candidate; no lane is authorized until Controller resolves that checkpoint and L2 is frozen.
2. **Shared contract freeze before consumers.** Identity/source/scope, verdict/reason and event envelopes are shared mutable contracts. Storage, Network, adapters, node-agent/admin and validation must consume one stabilized version rather than race edits.
3. **Catalog/storage schema migration is single-owner and serial.** If implementation requires a durable catalog schema or migration, exactly one lane owns it; other lanes integrate only after the migration contract is stable/applied. Acceleration schema must remain separable from durable v0.4 Product state.
4. **Control-plane + node-agent wiring is a convergence point.** Independently developed Storage, Network and protocol seams meet in operation/materialization configuration; this wiring must not create a second Worker/Environment lifecycle authority.
5. **Final multi-protocol integration is serial against a single exact baseline.** OCI/npm/PyPI adapters, Storage, Network and accounting must be tested together for cross-lane contract drift before Validation.
6. **Final real-host/cross-worker Validation is downstream evidence, not an implementation lane shortcut.** Preparation may run in parallel, but PASS can only bind the fully integrated exact SHA/environment.

No separate UI lane is required merely to create parallelism. `packages/admin` work exists only if the later Task DAG can derive a bounded visibility concern from §12 without widening Product scope. Likewise no Go/Cargo/Maven, Popular Index, v0.6 Service/Ingress, DomainHarness/AI Runtime, FastDev archival or autonomous-operations lane may be created from this L2.

---

## 23. Review-readiness statement

This successor candidate is ready for a genuinely Fresh Independent L2 Architecture Review because:

- Frozen Product semantics are preserved without widening;
- all U1–U13 are explicitly disposed;
- U1 now includes explicit Candidate Patterns + Evidence, a qualitative Decision Matrix, alternatives/trade-offs/failure modes, and a v0.4-compatible rollback/disable escape hatch;
- the architecture explains why a universal CAS/proxy is not selected and why OCI delegation differs from npm/PyPI;
- Task DAG Lane Hints now expose stable inputs, ownership/write-set boundaries, safe parallelism, serial dependencies, convergence points and validation responsibilities without creating a Task DAG;
- no Research Demo is required by the current evidence set;
- OCI/npm/PyPI flows are separately defined;
- identity/source/scope/security boundaries are explicit;
- request/fallback failure truth is deterministic;
- Storage/Network/worker ownership is preserved;
- existing CacheManager limitations are not hidden;
- FastDev components are dispositioned without archival/code-copy authority;
- v0.4 disabled/outage compatibility is explicit;
- validation architecture includes positive and negative journeys;
- the unresolved v0.5 integration-target decision is truthfully recorded as a Controller checkpoint rather than invented here.

Fresh review must bind the exact successor L2 HEAD and this path. This repair does not authorize L2 Freeze, Task DAG, implementation, merge, Release Qualification, or FastDev archival.