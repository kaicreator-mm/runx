# runx v0.5 — Resource Efficiency & Artifact Locality

**Status:** R1 REVIEW CANDIDATE / FOR FRESH INDEPENDENT PRODUCT REVIEW  
**Version target:** v0.5.0 — provisional  
**Repository:** `kaicreator-mm/runx`  
**Product controller:** Issue #137  
**R1 repair:** Issue #153  
**R0 Fresh Product Review:** Issue #139 (`PASS_R0_FOR_L1`)  
**L1 measurement:** Issue #147 (`PASS`)  
**Exact L1 evidence commit:** `233f27e3796aa18c3ec6c1d6e21614c0b94c8bcc`  
**L1 R1 artifact:** `docs/product/L1-PRODUCT-EVIDENCE-v0.5-review-candidate-r1.md`  
**Product Freeze:** NOT GRANTED  
**Implementation Authorization:** NO

## 0. Authority, provenance and R1 change

This document is the R1 Product repair of the R0 candidate previously reviewed at exact HEAD:

```text
f5a3909b29cbb5faf088d917f234ba2f2011fd54
```

R0 was accepted only for bounded L1 measurement. The completed real-host L1 measurement classified the opportunity as:

```text
L1_MEASUREMENT_RESULT=PASS
OPPORTUNITY_CLASS=PROVEN_BOUNDED_VALUE
NB_P0_SCOPE_01=EVIDENCE_SUPPORTS_NARROWING
```

R1 therefore narrows Product scope instead of preserving the breadth of the R0 hypothesis.

The measured Product value is concentrated in:

```text
cross-worker / replacement-worker / cold-cache
+ demand-driven
+ shared immutable artifact reuse
+ explicit byte/storage accounting
```

This R1 does not modify or reopen runx v0.4. It remains a successor Product candidate.

---

# 1. Product intent

## 1.1 Product promise

> For runx workloads that land on replacement capacity or another worker whose native cache is cold, safely reusable immutable artifacts should be obtainable without paying the full public-origin transfer cost again, while preserving package/build authority, integrity, tenancy, failure truth and total physical-storage discipline.

Short form:

> **Reuse immutable artifacts across cold worker boundaries without duplicating what native caches already solve.**

## 1.2 Measured problem

The R0 hypothesis was broad: repeated builds and dependency operations might waste network and storage resources even after native caches are counted.

L1 narrowed that substantially.

Measured same-worker warm runs already eliminated at least 99.9% of repeated artifact-body transfer across OCI, npm and pip lanes. Native mechanisms are therefore materially sufficient for the measured same-worker warm lane.

The measured residual waste appears when the workload executes on a replacement worker or other cold-cache worker. Fresh workers re-fetch the same immutable sets because worker-local native caches do not cross that locality boundary.

The Product problem is therefore not "add another cache." It is:

> Coordinate safe reuse across worker-local cache boundaries only where doing so produces a net external-byte/storage benefit.

---

# 2. Product boundary

v0.5 remains a cross-cutting **Resource Efficiency & Artifact Locality** capability under existing runx authorities.

It does not create a new top-level:

```text
DevHost
Dependency Platform
Maintenance Platform
Package Resolver
Runtime authority
Environment authority
```

Existing authorities remain authoritative:

- Compute owns execution capacity;
- Storage owns durable/cache storage boundaries;
- Network owns destination and egress policy;
- RuntimeRevision remains runtime identity;
- Environment remains the persistent environment Product entity;
- package managers/build backends remain dependency/build authorities.

Resource Efficiency may coordinate locality, reusable immutable identity, policy, accounting and failure truth across those authorities. It is not a parallel control plane.

---

# 3. Governing Product principles

## P1 — Native same-worker reuse is delegated, not duplicated

Where BuildKit, OCI stores, npm/pnpm/yarn stores, pip/uv caches or equivalent native mechanisms already provide correct same-worker reuse, runx SHALL NOT require a second cache/store merely to claim a cache layer.

L1 measured that same-worker warm artifact-body transfer is already effectively eliminated for OCI/npm/pip. No R1 P0 value claim is based on replacing those native stores.

## P2 — Cross-worker shared reuse is the bounded P0 value lane

P0 Product value is limited to demand-driven reuse across worker-local cache boundaries, especially replacement-worker/cold-cache execution.

The Product must not generalize this into broad local cache ownership.

## P3 — Cache/reuse is acceleration, never correctness authority

A cache miss, eviction or unavailable shared-reuse mechanism must not change the logical dependency/runtime result.

Where valid origin access exists, execution may fall back to the authoritative source.

Where neither safe reusable content nor a valid origin is available, execution fails truthfully.

## P4 — Existing resolvers/build backends remain authoritative

runx SHALL NOT become an npm, pip, Go, Cargo or Maven dependency resolver.

runx SHALL NOT reinterpret Dockerfile/build semantics merely to preserve cacheability.

Resource Efficiency may coordinate reusable artifact access only without changing resolver/build authority.

## P5 — Immutable/verifiable identity is required for shared/offline-safe reuse

A shared reusable artifact must have a trustworthy immutable or otherwise verifiable identity appropriate to its protocol and sharing scope.

Filename, package name, URL or a mutable upstream reference alone is insufficient proof of immutable identity.

L1 measured an OCI warm-offline failure caused by a mutable Dockerfile frontend reference requiring upstream re-resolution. R1 treats that as correctness evidence, not as an L2 implementation prescription.

## P6 — Total physical storage and external bytes are both Product metrics

A strategy is not successful merely because it has a high cache-hit rate or high logical reuse.

The Product must distinguish at least:

```text
origin metadata/control bytes
origin artifact-body bytes
native/local cache bytes
shared reuse bytes
total physical retained bytes
logical reused bytes
eviction/re-fetch bytes
```

A mechanism that reduces origin traffic by creating disproportionate duplicate storage is not automatically a Product success.

## P7 — Demand-driven is P0; predictive prefetch is not

P0 shared reuse is triggered by actual artifact demand.

Popular Index, popularity ranking, predictive warming and speculative prefetch remain outside P0.

## P8 — Commodity machinery is delegated where sufficient

runx may use mature registry, cache, object-store or build-cache mechanisms where they satisfy Product semantics.

runx owns the bounded Product concerns:

```text
policy
identity/scope
placement/locality intent
telemetry/accounting
budget
failure truth
```

The PRD does not require runx to reimplement commodity storage/proxy machinery.

## P9 — Operations Intelligence remains deferred

v0.5 does not include:

```text
DomainHarness
AI Runtime
LLM diagnosis
autonomous remediation
```

Structured facts may be exposed for future consumers, but no Operations Intelligence behavior is part of R1 P0.

---

# 4. P0 scope

## 4.1 Bounded primary lane

The primary P0 lane is exactly:

```text
cross-worker / replacement-worker / cold-cache
+ demand-driven request
+ safely shareable immutable artifact
+ shared reuse across worker-local cache boundaries
+ explicit external-byte and total-physical-storage accounting
```

P0 must preserve a no-op/delegation path when a native same-worker mechanism already provides the required reuse.

## 4.2 Evidence-admitted ecosystems

R1 admits only the ecosystems measured by L1:

1. **OCI / BuildKit artifact/runtime reuse**
   - reusable OCI/runtime/build artifacts are in scope where identity and sharing semantics are safe;
   - build-cache identity remains distinct from final RuntimeRevision identity;
   - a cache/build hit cannot substitute for final runtime identity/integrity requirements.

2. **npm ecosystem dependency artifacts**
   - npm-compatible artifacts used by npm/pnpm/yarn-style consumers are in scope for bounded shared reuse;
   - package-manager resolution semantics remain authoritative.

3. **PyPI / pip-compatible dependency artifacts**
   - PyPI/simple-compatible artifacts used by pip/uv-style consumers are in scope for bounded shared reuse;
   - package-manager resolution semantics remain authoritative.

The following are explicitly **not admitted to frozen P0 by R1**:

- Go modules;
- Cargo / crates.io-compatible artifacts;
- Maven / Gradle-compatible artifacts.

They remain provisional until a later evidence gate measures them and a successor Product decision explicitly admits them.

Accordingly:

```text
NB_P0_SCOPE_01=CLOSED_BY_NARROWING
```

## 4.3 Same-worker warm lane

Same-worker local reuse is not a new runx P0 Product surface where native mechanisms already suffice.

runx MAY expose accounting or diagnostics needed to determine that native reuse is working, but SHALL NOT make Product value depend on inserting a second duplicate store.

## 4.4 Sharing and tenancy classes

The Product must distinguish at least:

```text
shared immutable/public
tenant-private
ephemeral/local
```

Shared reuse must not convert private content into public/shared content merely because bytes happen to match.

Credentials, private metadata and tenant-specific authorization must not leak through a shared cache/reuse path.

## 4.5 Storage budget and pressure

Any runx-managed shared-reuse storage must have bounded physical-storage accounting and pressure handling.

Acceleration data must remain distinct from authoritative durable Product state.

Eviction or pressure handling must not delete authoritative RuntimeRevision, Checkpoint, Artifact or other durable state merely to free cache space.

## 4.6 Resource Efficiency telemetry

The Product must provide enough machine-readable truth to answer:

```text
What immutable object was requested?
Was the request satisfied by native-local reuse, shared reuse, or origin?
How many origin metadata/control bytes were transferred?
How many origin artifact-body bytes were transferred?
How many bytes were served/reused from shared/local mechanisms?
How many total physical bytes are retained across relevant cache layers?
Why was shared reuse not allowed or not available?
Why was an object evicted or re-fetched?
```

Telemetry must not expose credentials or private package contents across tenant boundaries.

---

# 5. Measured anti-amplification constraints

R1 turns L1 counter-evidence into Product constraints.

## 5.1 pnpm store counter-case

L1 measured a second identical project reusing approximately 12.19 MB logical content while adding 0 physical bytes to the shared pnpm store.

Product constraint:

> Do not duplicate a native store that already achieves zero incremental physical artifact storage for the measured same-worker case.

## 5.2 OCI native layer sharing

L1 measured sibling OCI workloads sharing one physical layer set within a worker.

Product constraint:

> Do not create redundant same-worker physical copies merely to insert a runx-owned cache layer.

## 5.3 Tiny-package counter-case

L1 measured roughly 162–166 KB retained by cache to avoid only about 4 KB of artifact bodies for a tiny workload.

Product constraint:

> Product value must be determined from total-byte/storage economics, not cache-hit percentage or logical reuse alone.

---

# 6. FastDev consolidation mapping after L1

FastDev capabilities are dispositioned by measured Product value, not by preservation of the old module set.

| FastDev capability | R1 v0.5 disposition |
| --- | --- |
| Doctor / ecosystem detection | Retain only as bounded preparation/evidence input where useful; no new Environment authority |
| DevEnv bootstrap planning | Not a separate v0.5 Product authority; reuse only through existing RuntimeRevision/Environment flow if separately justified |
| PkgConfig | No arbitrary workstation-management Product surface; only bounded runtime/build preparation concerns may survive |
| Read-only package proxy/cache concepts | Survive only where they serve cross-worker demand-driven shared immutable reuse |
| Adaptive routing | Survives only where it preserves existing Network and resolver/build semantics for the bounded shared-reuse lane |
| Native Cache Doctor | Reduce to telemetry/accounting/delegation evidence; do not replace sufficient native same-worker stores |
| Personal Package Knowledge | Outside P0 unless independently justified by later evidence |
| Popular Index | Outside P0; no predictive prefetch requirement |
| Search | No standalone v0.5 Product requirement |
| FastDev Central | No required standalone Product/control plane |
| FastDev Web/Desktop UI | No separate v0.5 Product surface; any necessary administration integrates with runx surfaces |
| npm support | Evidence-admitted P0 lane |
| PyPI support | Evidence-admitted P0 lane |
| Go support | Provisional/unmeasured; outside frozen P0 |
| Cargo support | Provisional/unmeasured; outside frozen P0 |
| Maven support | Provisional/unmeasured; outside frozen P0 |

FastDev archival remains prohibited until the existing capability-disposition gate is satisfied. R1 does not authorize archival.

---

# 7. Popular Index / predictive prefetch

Popular Index and predictive prefetch remain outside P0.

The measured opportunity is demand-driven. L1 also demonstrated that cache retention can exceed saved artifact-body bytes for small workloads.

Therefore speculative prefetch would require its own later evidence showing that:

```text
prefetch bytes
+ retained physical bytes
+ eviction/refetch cost
< external bytes and latency materially avoided
```

No such evidence is part of R1.

---

# 8. Network and storage efficiency semantics

## 8.1 Network

For an immutable artifact safely reusable across worker-local cache boundaries, a later cold worker should not need to transfer the same artifact body from the public origin if a valid shared reuse path is available.

Metadata/control traffic may still occur where protocol semantics require it.

The Product must distinguish metadata/control from artifact-body bytes.

## 8.2 Storage

The Product goal is not "retain as much cache as possible."

Shared reuse must be evaluated against total physical retained bytes across relevant layers, including native stores and any runx-managed shared layer.

The existence of a shared copy does not justify redundant local copies beyond what the underlying runtime/package manager necessarily materializes.

## 8.3 No blanket savings claim

R1 makes no universal percentage-savings claim and no claim that all workloads benefit materially.

Measured value is bounded and workload-size dependent. The existence of a measurable replacement-worker gap authorizes Product review of the bounded lane, not a broad Resource Efficiency marketing claim.

---

# 9. Security, integrity and failure truth

Required Product rules:

- shared reuse is not a bypass around tenant authorization;
- private dependency artifacts remain tenant-private unless an explicit sharing policy exists;
- upstream credentials are never embedded in shared reusable artifacts;
- reusable identities must prevent source/object confusion;
- attacker-controlled mutable responses must not be promoted as immutable shared content without validation;
- corrupt or unverifiable shared content fails closed;
- cache/reuse unavailability falls back only to a valid authoritative source when policy permits;
- missing safe reusable content plus unavailable/blocked origin fails truthfully;
- no alternate package/version/source may be silently substituted merely to continue;
- cache pressure must not delete authoritative durable state.

Mutable references must not be misrepresented as offline-safe immutable reuse.

---

# 10. Environment and v0.4 non-interference

v0.5 SHALL NOT introduce a second persistent `DevEnvironment`, `DevHost` or Runtime authority.

A v0.4-style Environment may benefit from shared immutable reuse during existing preparation/materialization flows, but its identity and lifecycle remain unchanged.

This Product candidate is a successor to v0.4. It does not reopen v0.4 Product scope, redefine existing v0.4 authorities or retroactively change v0.4 acceptance.

---

# 11. Primary Critical Journeys

## CJ1 — Replacement-worker immutable reuse

A workload that previously consumed an immutable OCI/npm/PyPI artifact is scheduled onto replacement capacity whose native cache is cold.

A valid shared reusable object exists.

Expected Product outcome:

```text
same logical dependency/runtime result
identity/integrity preserved
public-origin artifact-body transfer reduced or avoided
total physical storage accounted
native resolver/build authority preserved
```

## CJ2 — Same-worker native delegation

A workload repeats on the same worker and the native mechanism already holds the required data.

Expected Product outcome:

```text
native reuse remains authoritative
no mandatory second runx cache copy
Resource Efficiency accounting may observe the result
no false Product savings claim
```

## CJ3 — Shared public vs private isolation

Two tenants request similarly named artifacts.

Expected Product outcome:

- safely shareable immutable public content may reuse a shared object;
- tenant-private content and credentials remain isolated;
- byte equality alone does not authorize public sharing.

## CJ4 — Mutable reference during upstream loss

A required upstream reference is mutable/unverifiable and upstream access is unavailable.

Expected Product outcome:

- the system does not misclassify that reference as immutable offline-safe content;
- it either resolves through an already valid immutable/verifiable identity or fails truthfully;
- no stale/mutable object is promoted merely to preserve availability.

## CJ5 — Cold worker without shared object

A cold worker requires an artifact, no valid shared object exists, and origin access is available.

Expected Product outcome:

- fetch through the authoritative protocol/build path;
- preserve integrity and policy;
- account external bytes truthfully.

If origin access is unavailable, fail truthfully.

## CJ6 — Storage amplification guard

A candidate shared-reuse mechanism avoids some origin transfer but adds physical storage.

Expected Product outcome:

- total physical retained bytes are visible;
- the Product decision can reject a mechanism whose storage amplification is disproportionate to bytes avoided;
- cache-hit percentage alone cannot declare success.

## CJ7 — Resource Efficiency unavailable

The shared-reuse mechanism is disabled or unavailable.

Expected Product outcome:

- execution remains logically correct when authoritative origin access is valid;
- otherwise failure is truthful;
- cache/reuse never becomes correctness authority.

---

# 12. P0 acceptance evidence

Before implementation can later be considered complete, evidence derived from this Product must be capable of proving all of the following for the supported P0 lanes:

1. **Correctness parity** — dependency/runtime identity is unchanged by shared reuse.
2. **Cross-worker value** — replacement/cold workers avoid measurable public-origin artifact-body transfer when a valid shared reusable object exists.
3. **Same-worker non-amplification** — native warm mechanisms remain usable without a mandatory duplicate runx store.
4. **Physical-storage accounting** — total physical retained bytes across relevant layers are measured, not inferred.
5. **Integrity/tenancy** — invalid/mutable/private content is not incorrectly promoted into shared immutable scope.
6. **Failure truth** — absence/corruption/unavailability produces truthful fallback or failure.
7. **Bounded storage** — any runx-managed acceleration storage has enforceable budget/pressure semantics without deleting authoritative durable state.
8. **No hidden ecosystem admission** — Go/Cargo/Maven remain outside P0 until separately measured and admitted.

The exact numerical thresholds and architecture are not set here unless they are directly established by Product evidence. L2 must not invent a broader Product promise than R1.

---

# 13. Explicitly out of scope for v0.5 R1

- same-worker cache replacement where native mechanisms already suffice;
- Go module support as frozen P0;
- Cargo/crates support as frozen P0;
- Maven/Gradle support as frozen P0;
- Popular Index driven prefetch;
- predictive cache warming;
- peer-to-peer artifact distribution;
- generalized Internet mirror product;
- generalized desktop developer-host management;
- standalone package search product;
- DomainHarness operations;
- AI Runtime operations;
- LLM diagnosis;
- autonomous remediation;
- v0.6 Service/Ingress content;
- FastDev archival;
- L2/Task DAG/implementation authorization.

---

# 14. FastDev archival gate

FastDev remains available during migration.

Archival is not authorized by R1, Product Freeze, or the existence of a runx replacement mechanism alone.

Before archival, the existing capability-disposition gate must explicitly reconcile at least:

```text
Doctor
DevEnv
PkgConfig
Proxy
Routing
Cache Doctor
Personal Package Knowledge
Popular Index
Search
Central
Desktop UI
Windows support
macOS support
Linux local mode
```

Each must be retained, replaced, superseded, intentionally dropped with rationale, or deferred under an explicit authority decision.

---

# 15. Product-stage state and next gate

R1 is intentionally not Product Freeze.

The next authorized gate is a genuinely Fresh Independent Product Review of the exact R1 HEAD after this document and the R1 L1 evidence artifact are materialized on PR #138.

The Fresh Reviewer must independently verify at least:

- exact R1 HEAD/currentness;
- evidence provenance to `233f27e3796aa18c3ec6c1d6e21614c0b94c8bcc`;
- `PROVEN_BOUNDED_VALUE` interpretation;
- closure of `NB-P0-SCOPE-01` by narrowing;
- same-worker delegation/non-amplification;
- evidence-admitted OCI/npm/PyPI boundary;
- Go/Cargo/Maven exclusion from frozen P0;
- immutable/offline correctness requirement without L2 leakage;
- FastDev archival gate preservation;
- Operations Intelligence deferral;
- v0.4 non-interference.

No L2 or Task DAG may start from this R1 document until the required Product review/freeze path explicitly authorizes it.

---

# 16. R1 terminal state

```text
PRODUCT_STAGE=R1_REVIEW_CANDIDATE
L1_MEASUREMENT_RESULT=PASS
OPPORTUNITY_CLASS=PROVEN_BOUNDED_VALUE
NB_P0_SCOPE_01=CLOSED_BY_NARROWING
PRODUCT_FREEZE=NOT_GRANTED
FRESH_R1_PRODUCT_REVIEW=REQUIRED
L2=NOT_STARTED
TASK_DAG=NOT_STARTED
IMPLEMENTATION_AUTHORIZATION=NO
FASTDEV_ARCHIVAL=NOT_AUTHORIZED
OPERATIONS_INTELLIGENCE=DEFERRED
```
