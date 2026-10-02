# runx v0.5 — Resource Efficiency & Artifact Locality

**Status:** DRAFT R0 / FOR FRESH INDEPENDENT PRODUCT REVIEW  
**Version target:** v0.5.0 — provisional  
**Repository:** `kaicreator-mm/runx`  
**FastDev source:** `kaicreator-mm/fastdev`  
**Predecessor:** runx v0.4 Dockerfile Runtime + Persistent Environment + Workspace Continuity  
**Product Freeze:** NOT GRANTED  
**Implementation Authorization:** NO

## 0. Authority and provenance

This document proposes the Product boundary for absorbing the useful capabilities of FastDev into runx after v0.4.

It does not modify or reopen runx v0.4.

At the time of drafting:

- FastDev `main` reference inspected for this candidate: `bf0ac8351d3f5e42b18eca2d05eb1de426ced43b`.
- FastDev v0.2 defines a local-first support layer around existing package managers: project diagnosis, safe configuration, read-only dependency proxying, source routing, cache inspection, local package knowledge and Popular Index. Package managers remain dependency-resolution authority.
- runx `version/v0.4.0` is already advancing independently and has existing Compute, Storage, Network, RuntimeRevision and Environment authorities.
- runx Storage already contains an immutable shared-public versus tenant-private cache boundary.
- runx currently pins `ai-development-standard` v4.0.0 at revision `88aa35a6ac6ceec859c7c1d9114828873842c0c5`. A future standards re-pin is a separate Controller decision and is not implied by this PRD.

This R0 is suitable for Product review, but not yet for Product Freeze because representative Resource Efficiency L1 measurements have not yet been attached.

---

# 1. Product intent

## 1.1 Product Promise

> For runx-managed builds, Jobs and Environments, repeated runtime and dependency artifacts should be reused from policy-controlled local or shared storage whenever it is safe to do so, reducing redundant external network transfer and redundant runx-managed storage without changing dependency-resolution authority or weakening artifact integrity, tenancy or existing network policy.

Short form:

> **Download less. Store less duplicate data. Reuse more. Preserve correctness.**

## 1.2 Why v0.5 exists

runx increasingly owns the complete execution lifecycle:

```text
Project
  ↓
RuntimeRevision
  ↓
Compute + Storage + Network
  ↓
Job / Environment
```

Repeated executions nevertheless require many of the same external inputs:

```text
OCI images
BuildKit layers/cache
npm packages
PyPI packages
Go modules
Cargo crates
Maven artifacts
registry metadata
```

Without coordinated reuse, multiple Environments, Jobs and Workers may repeatedly transfer or retain equivalent data.

FastDev already explored protocol-aware proxying, adaptive upstream selection, local package knowledge and cache inspection, but implemented them as a separate local developer product.

v0.5 consolidates the reusable parts of that work into runx's existing resource model.

---

# 2. Product boundary

v0.5 introduces **Resource Efficiency** as a cross-cutting capability.

It does NOT introduce a new top-level `DevHost`, `Dependency Platform` or `Maintenance Platform`.

Conceptually:

```text
                 runx

       Compute   Storage   Network
          │         │         │
          └─────────┼─────────┘
                    │
             Resource Efficiency
                    │
       ┌────────────┼────────────┐
       │            │            │
     Build         Job       Environment
```

Resource Efficiency may influence artifact location, cache reuse, upstream selection and preparation timing.

It does not become a new resource authority.

---

# 3. Governing Product principles

## P1 — Cache is acceleration, never correctness authority

A cache miss, cache eviction or unavailable cache must not change the logical meaning of a dependency or RuntimeRevision.

Where origin access remains available, the operation falls back to the authoritative source.

Where origin access is unavailable and required content is not safely cached, the operation fails truthfully.

No stale or unverifiable data may be converted into successful execution merely to preserve availability.

## P2 — Existing resolvers remain authoritative

runx SHALL NOT become an npm, pip, Go, Cargo or Maven dependency resolver.

The existing package manager or Dockerfile-compatible build backend remains responsible for dependency resolution semantics.

runx may provide:

- proxy/mirror endpoints;
- immutable artifact reuse;
- metadata caching where protocol semantics allow;
- source routing;
- cache placement;
- cache policy and storage budgets;
- telemetry.

## P3 — Immutable content is the primary reuse boundary

Cross-workload and cross-tenant reuse is permitted only when the data is public/shareable and has a trustworthy immutable identity.

Examples include verified content-addressed package artifacts and OCI blobs.

Private or writable data must remain appropriately tenant-scoped.

A matching filename, URL or package name alone is insufficient proof that two objects are safely shareable.

## P4 — Reduce both transfer and storage amplification

A cache implementation is not successful merely because its hit rate is high.

runx must account for:

```text
external bytes fetched
cache bytes served
physical cache bytes retained
logical bytes reused
eviction/re-fetch churn
```

A strategy that reduces network traffic by unboundedly increasing disk use is not automatically a Product success.

## P5 — Demand-driven reuse is the default

P0 caching is driven by actual artifact requests.

Popularity, historical usage and predictive signals may inform future optimization, but they must not cause uncontrolled prefetch in P0.

## P6 — Environment remains the existing runx Environment

v0.5 SHALL NOT introduce a parallel development-environment identity.

Project/toolchain/dependency inspection may provide hints to existing runx preparation paths, but:

```text
project inspection
    ↓
requirements / hints
    ↓
existing RuntimeRevision / Build / Environment flow
```

It does not create another runtime authority.

## P7 — Delegate commodity cache machinery

runx should use mature underlying cache, registry, object-store and build-cache mechanisms when they satisfy the required semantics.

runx owns:

```text
policy
identity
scope
placement/locality
telemetry
budget
failure truth
```

It does not need to reproduce every registry/storage implementation internally.

## P8 — Operations Intelligence is deferred

v0.5 does not require:

```text
DomainHarness
AI Runtime
LLM diagnosis
autonomous remediation
```

v0.5 should expose sufficiently structured operational facts so a future Maintenance Domain App can consume them without redesigning the resource layer.

---

# 4. P0 scope

## 4.1 Shared immutable artifact reuse

runx SHALL support reusable cache entries for safely shareable immutable content.

At minimum, the model must distinguish:

```text
shared immutable/public
tenant-private
ephemeral/local
```

A shared immutable object must carry sufficient identity/integrity evidence for safe reuse.

Private data must never become globally shared merely because its bytes happen to match another object.

## 4.2 Dependency protocol reuse

The FastDev v0.2 supported dependency ecosystems form the migration compatibility target:

- npm registry protocol, including npm/pnpm/yarn consumers;
- PyPI/simple package access, including pip/uv consumers;
- Go modules;
- Cargo/crates.io sparse-compatible access;
- Maven-compatible repository access for Maven/Gradle.

v0.5 SHALL preserve package-manager resolution authority.

The exact adapter/proxy implementation for each ecosystem is an L2 decision.

## 4.3 OCI and build-cache reuse

OCI/runtime reuse is a first-class consumer of Resource Efficiency.

runx SHALL be able to consume available cache/registry mechanisms for:

```text
OCI layers/blobs
immutable RuntimeRevision images
Dockerfile/BuildKit cache
```

Build cache identity must remain distinct from final immutable RuntimeRevision identity.

A build-cache hit cannot substitute for final image digest verification.

## 4.4 Source health and safe fallback

runx MAY maintain health and latency information for equivalent upstream sources.

Routing may consider:

```text
availability
observed latency
configured priority
region/locality
cost
```

but only among sources that are valid alternatives for the requested protocol/object.

Failover must preserve package-manager and artifact integrity semantics.

A faster source is not automatically an equivalent source.

## 4.5 Storage budget and eviction

All runx-managed acceleration caches SHALL have bounded storage policy.

The system must support:

```text
usage accounting
configured budget
eviction
pressure reporting
```

Cache eviction must never delete authoritative RuntimeRevision, Checkpoint, Artifact or other durable Product state merely because the cache policy wants space.

Acceleration cache and durable authoritative storage remain distinct concepts.

## 4.6 Environment integration

An existing runx Environment may benefit from Resource Efficiency during:

```text
RuntimeRevision materialization
Dockerfile build
dependency installation
command execution
resume on replacement capacity
```

No additional persistent `DevEnvironment` or `DevHost` Product entity is introduced.

If project inspection detects package ecosystems or toolchain requirements, the result is an input/hint to existing preparation mechanisms.

It is not permission to mutate arbitrary developer-host configuration.

## 4.7 Resource Efficiency telemetry

The Product must expose enough machine-readable information to answer:

```text
What was requested?
Was it served locally/shared/remotely?
Which origin or mirror was used?
How many external bytes were transferred?
How many cached bytes were served?
How much physical cache storage is occupied?
Why was an object not reused?
Why was a cache object evicted?
```

Telemetry must not expose credentials or private package contents across tenant boundaries.

This structured information is also the future integration seam for Maintenance Domain Apps.

## 4.8 Administrative visibility

Existing runx administrative surfaces should expose Resource Efficiency state sufficient for operators to inspect:

```text
cache usage
hit/miss
external transfer
source health
storage pressure
eviction
configured resource budgets
```

A new package-search product is not required.

---

# 5. FastDev consolidation mapping

FastDev capabilities are absorbed according to their Product meaning rather than their old module names.

| FastDev capability | v0.5 disposition |
| --- | --- |
| Doctor / ecosystem detection | Adapt as project/environment preparation evidence; no new Environment authority |
| DevEnv bootstrap planning | Reuse only where compatible with existing runx RuntimeRevision/Environment preparation; no separate host-management product |
| PkgConfig | Adapt into managed runtime/build dependency configuration rather than arbitrary workstation mutation |
| Read-only package proxy | Retain as Resource Efficiency mechanism |
| Adaptive routing | Retain under runx Network policy |
| Native Cache Doctor | Replace/absorb into runx resource telemetry and cache management |
| Personal Package Knowledge | Retain only as optional optimization signal, not correctness authority |
| Popular Index | P1 Cache Intelligence input; not P0 automatic prefetch |
| Search | No standalone Product requirement; resource/admin querying only |
| FastDev Central | No required standalone product/control plane |
| FastDev Web UI | No separate UI; relevant functions integrate into runx admin/UI |
| FastDev Python v0.1 | Historical regression evidence only |
| FastDev Go v0.2 runtime | Implementation evidence/reuse candidate; language/code migration is L2 work |

FastDev itself remains available during migration.

Repository archival is a Version Closure decision after retained capabilities and explicitly dropped capabilities are reconciled.

---

# 6. Popular Index / Cache Intelligence

Popular Index is not P0 Resource Efficiency authority.

Popularity predicts possible demand; it does not prove demand.

An incorrect prediction can:

```text
download unused content
consume unnecessary disk
evict useful content
increase upstream traffic
```

Therefore v0.5 P0 does not require autonomous popularity-based prefetch.

P1 may evaluate:

```text
historical project usage
per-site demand
per-region demand
Popular Index
scheduled workload knowledge
placement information
```

as Cache Intelligence signals.

Any future prefetch policy must compare:

```text
prefetch bytes
later cache-hit bytes
unused prefetched bytes
eviction caused
external bytes actually avoided
```

before it can become a default policy.

---

# 7. Disk-efficiency semantics

The Product goal is not “cache as much as possible.”

For an identical safely shareable immutable object requested repeatedly within a cache scope:

1. runx should retain no more than one runx-managed physical shared copy for that cache identity;
2. repeated consumers should reuse that copy or a delegated equivalent mechanism;
3. temporary per-workload copies should be disposable when no longer needed;
4. the cache must remain within configured storage pressure policy.

This requirement does not claim that every third-party package manager can avoid all of its own internal metadata or filesystem materialization.

Those remain external tool semantics.

---

# 8. Network-efficiency semantics

For a successfully cached immutable artifact whose protocol/identity permits direct safe reuse, a repeated request should not transfer the artifact body again from the public origin.

Metadata revalidation, integrity checks or protocol-required control traffic may still occur.

The system must distinguish:

```text
origin metadata/control bytes
origin artifact-body bytes
local/shared cache bytes
```

so Resource Efficiency claims are measurable rather than inferred from “cache hit” labels.

---

# 9. Security and tenancy

Resource Efficiency must not weaken runx's existing tenant, network or credential boundaries.

Required Product rules:

- shared cache is not a bypass around tenant authorization;
- private dependency artifacts remain tenant-private unless an explicit sharing policy exists;
- upstream credentials are never embedded in shared artifacts;
- cached responses do not bypass network destination policy;
- cache keys must prevent source/identity confusion;
- an attacker-controlled mutable response cannot be promoted into immutable shared content without validation;
- cache poisoning must fail closed rather than silently serving incorrect dependencies;
- Resource Efficiency does not give workloads direct access to cache administration or control-plane credentials.

---

# 10. Failure semantics

## Cache unavailable

Fallback to valid upstream access when policy permits.

Otherwise return truthful unavailable/miss behavior.

## Origin unavailable, cached immutable artifact available

Serve the validated cached artifact where protocol semantics allow.

## Origin unavailable, safe cache entry absent

Fail truthfully.

Do not substitute another package/version/source merely to continue.

## Cache full

Apply configured eviction/pressure handling.

Do not delete authoritative durable data.

## Integrity failure

Reject the cache entry and treat it as unavailable.

Do not serve content merely because it exists locally.

## Mirror/source mismatch

Reject or bypass the source according to configured integrity policy.

Do not merge inconsistent metadata from nominally equivalent registries.

---

# 11. Primary Critical Journeys

## CJ1 — Repeated dependency workload

A clean runx workload requests a representative dependency set.

First execution may fetch from upstream.

A successor execution requests the same immutable artifacts.

Evidence must demonstrate:

```text
same dependency result
correct integrity
cache reuse
lower upstream artifact-body bytes
bounded cache storage
```

## CJ2 — Shared public reuse

Tenant A requests a public immutable artifact.

Tenant B later requests the same artifact.

The safely shareable object may be reused without creating another runx-managed shared physical copy.

No tenant-private metadata or credential is leaked.

## CJ3 — Private isolation

Two tenants request private artifacts with identical or similar names.

No shared-public cache path permits cross-tenant content disclosure or credential reuse.

## CJ4 — Upstream degradation

An allowed upstream becomes unavailable or unhealthy.

A safe cached immutable artifact remains usable when protocol semantics permit.

A missing or unverifiable artifact fails truthfully.

## CJ5 — Environment consumption

A v0.4-style Environment is created/resumed and obtains its RuntimeRevision/dependencies through the Resource Efficiency layer.

The resulting Environment remains the same Product entity and follows the same lifecycle.

No second Dev Environment identity appears.

## CJ6 — Cache pressure

A bounded cache reaches its configured storage pressure threshold.

Eviction occurs without damaging authoritative runx state.

A later miss can re-fetch the evicted artifact when origin access is available.

## CJ7 — Cache disabled

The same workload executes correctly with Resource Efficiency disabled or unavailable, subject to normal origin availability.

This proves cache is acceleration rather than correctness authority.

---

# 12. P1 / future scope

The following are intentionally non-release-blocking for v0.5 P0:

- Popular Index driven prefetch;
- workload-predicted cache warming;
- peer-to-peer artifact distribution;
- generalized Internet-wide mirrors;
- Git repository mirror management;
- OS-distribution package mirrors beyond explicitly adopted adapters;
- advanced cross-region replication;
- cache-economic optimization using ML/LLM;
- Domain App based maintenance workflows;
- AI Runtime / LLM operational diagnosis;
- autonomous repair;
- generalized local desktop developer-host management;
- full FastDev package-search user experience.

These may be evaluated after P0 Resource Efficiency metrics are proven.

---

# 13. Explicit non-goals

v0.5 does not:

- replace npm/pnpm/yarn/pip/uv/Go/Cargo/Maven resolution;
- create a new dependency lockfile format;
- introduce a new runx Environment identity;
- replace Dockerfile/OCI RuntimeRevision authority;
- create a universal package repository implementation;
- require runx to reimplement Verdaccio, Harbor, BuildKit or equivalent commodity mechanisms;
- make cache availability mandatory for execution correctness;
- promise zero network requests after a cache hit;
- promise zero package-manager-local disk usage;
- make Popular Index authoritative;
- make automatic prefetch P0;
- create an LLM maintenance agent;
- adopt DomainHarness as a v0.5 runtime dependency;
- introduce arbitrary model-generated shell execution;
- require FastDev Windows/macOS desktop behavior to become a runx P0 capability;
- archive FastDev merely because this PRD is frozen or implemented.

---

# 14. FastDev retirement gate

FastDev may be archived only after Version Closure records a capability disposition matrix.

Every externally meaningful FastDev capability must be classified as:

```text
MIGRATED
REPLACED_BY_RUNX
INTENTIONALLY_DROPPED
DEFERRED_WITH_OWNER
```

At minimum this includes:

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

“FastDev merged into runx” is not itself sufficient archival evidence.

---

# 15. Product evidence gate before Freeze

A Fresh Independent Product Reviewer should not grant Product Freeze solely from architectural plausibility.

Before Freeze, L1 evidence should include representative current runx workloads and measure at least:

```text
external artifact bytes
repeated external artifact bytes
existing local/native cache usage
runx cache physical bytes
duplicate artifact incidence
cold/warm preparation duration
failure caused by upstream availability
```

The evidence must also include a counter-case where caching/prefetch would provide little or negative benefit.

The Product claim may then be:

```text
PROVEN_HIGH_VALUE
PROVEN_BOUNDED_VALUE
WORKLOAD_SPECIFIC
NOT_PROVEN
```

If actual duplication is low because BuildKit/package-manager/native caches already remove most waste, Product scope must be narrowed rather than inventing extra cache layers.

---

# 16. Product acceptance

v0.5 may become Release-qualified only if:

1. Resource Efficiency reduces repeated upstream artifact-body transfer in the representative Critical Journey.
2. Reused artifacts preserve exact dependency/runtime correctness.
3. Shared-public and tenant-private cache boundaries are proven.
4. Cache storage remains bounded and eviction cannot delete authoritative state.
5. Existing runx Network policy remains authoritative.
6. Existing Build/Job/Environment lifecycle remains compatible.
7. Cache outage does not become silent correctness failure.
8. Supported dependency ecosystems pass protocol-specific positive, negative and corruption scenarios.
9. OCI/build-cache reuse does not weaken immutable RuntimeRevision verification.
10. telemetry proves where bytes and storage were saved rather than inferring savings.
11. FastDev capability migration/disposition is complete and truthful.
12. required visible validation, Critical Journeys, Hidden Validation and Version Closure pass on one exact candidate.

Individual cache-hit tests or FastDev migration completion do not constitute Release PASS.

---

# 17. Product-review challenge questions

The Fresh Independent Reviewer should explicitly attack:

- Is the actual problem large enough after existing BuildKit/package-manager caches are considered?
- Does v0.5 add another cache layer that consumes more disk than it saves?
- Is Resource Efficiency a real runx responsibility or merely deployment configuration?
- Are all shared-cache objects provably safe to share?
- Can a malicious/mutable upstream poison shared cache?
- Are protocol failover semantics sufficiently bounded?
- Does project inspection accidentally create a second runtime/environment authority?
- Does FastDev migration unnecessarily expand runx into local workstation management?
- Is support for five dependency ecosystems P0-minimal or should the migration be staged?
- Is Popular Index truly valuable after on-demand cache metrics exist?
- Does any P0 feature secretly depend on the deferred Popular Index?
- Is FastDev archival possible without silently losing important Windows/macOS workflows?
- Can storage/network savings be demonstrated with actual bytes rather than proxy/cache status?
- Can runx delegate commodity cache mechanics without losing the policy/identity semantics it needs?

---

# 18. Current decision state

```text
PRODUCT_STAGE=DRAFT_R0
ADVERSARIAL_SELF_REVIEW=PROCEED_WITH_NARROWING
FRESH_INDEPENDENT_PRODUCT_REVIEW=NOT_RUN
L1_RESOURCE_EFFICIENCY_BASELINE=REQUIRED_BEFORE_FREEZE
PRODUCT_FREEZE=NOT_GRANTED
L2=NOT_STARTED
TASK_DAG=NOT_STARTED
IMPLEMENTATION_AUTHORIZATION=NO
FASTDEV_ARCHIVAL=NOT_AUTHORIZED
OPERATIONS_INTELLIGENCE=DEFERRED
```

Recommended next gate:

```text
1. materialize bounded L1 Resource Efficiency evidence
2. bind this PRD to an exact repository commit/blob
3. create a genuinely Fresh Independent Product Review
4. repair R1 findings if any
5. only then consider Product Freeze and L2
```
