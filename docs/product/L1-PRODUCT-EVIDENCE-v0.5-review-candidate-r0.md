# runx v0.5 — L1 Product Evidence Review Candidate R0

**Status:** DRAFT / NOT MEASURED  
**Product:** Resource Efficiency & Artifact Locality  
**Controller:** runx Issue #137  
**Product Freeze:** NOT ELIGIBLE YET

## 1. Problem hypothesis

Repeated runx Builds, Jobs and Environments may repeatedly transfer and retain equivalent runtime/dependency artifacts. If the duplicated bytes are material after existing BuildKit/package-manager/native caches are counted, runx can reduce external transfer and runx-managed storage amplification by coordinating safe immutable reuse across its existing Storage and Network authorities.

This is a hypothesis until workload evidence is measured.

## 2. Existing product/repository evidence

### runx

Current runx already has:

- explicit Compute / Storage / Network ownership boundaries;
- RuntimeRevision / Environment lifecycle in the v0.4 line;
- storage cache machinery with separate shared-public and tenant scopes;
- shared-public writes guarded by an immutable declaration and SHA-256-shaped content identity;
- network policy/gateway enforcement separate from package-manager resolution semantics.

These facts show that Resource Efficiency can plausibly be expressed as a cross-cutting capability without creating a new Environment authority.

They do **not** prove that another cache/proxy layer would save meaningful resources.

### FastDev

FastDev v0.2 explored:

- project/ecosystem diagnosis;
- safe package-manager configuration;
- read-only package proxying;
- adaptive source routing;
- native cache inspection;
- local package knowledge;
- Popular Index snapshot/delta distribution;
- npm/PyPI/Go/Cargo/Maven ecosystem support.

FastDev keeps package managers authoritative for dependency resolution. This makes its proxy/routing/cache ideas compatible with a runx resource-efficiency model, but FastDev's separate local-desktop product boundary is not assumed to survive consolidation.

## 3. User / operator Job

Primary Job:

> When runx repeatedly builds or runs environments that need the same immutable inputs, avoid paying the full external-network and physical-storage cost again while preserving exact dependency/runtime correctness.

Typical trigger:

- a repeated build;
- a replacement worker;
- a resumed Environment;
- multiple workloads using the same public immutable artifact;
- upstream degradation where an already validated artifact exists locally/shared.

Desired outcome:

- fewer repeated origin artifact-body bytes;
- fewer duplicate runx-managed physical copies;
- no weakened integrity, tenancy, network policy or resolver semantics.

## 4. Current workaround / alternative mechanisms

Existing mechanisms that may already solve part of the problem include:

- BuildKit local/registry/build cache;
- OCI registry layer deduplication;
- npm/pnpm/yarn native stores/caches;
- pip/uv caches;
- Go module cache;
- Cargo cache;
- Maven/Gradle caches;
- external proxy/mirror products;
- worker-local filesystem reuse.

These are important counterfactuals. v0.5 is justified only where runx-level policy/locality/tenancy/measurement adds material value beyond them.

## 5. Counter-evidence / failure hypotheses

The Product should be narrowed or stopped if any of the following are materially true:

1. Existing native caches already eliminate most repeated artifact-body transfer.
2. Additional runx-managed caching increases total physical disk use more than it saves network cost.
3. Cache-locality benefits are too workload-specific to justify a general runx product capability.
4. Shared-public cache semantics cannot be safely proven across the targeted package protocols.
5. Delegating to mature registries/caches leaves too little runx-specific responsibility to justify a new Product version.
6. Supporting five package ecosystems at P0 makes scope disproportionate to measured benefit.
7. Popularity/prefetch signals create more unused bytes and eviction churn than avoided transfer.
8. FastDev local Windows/macOS workflows are important enough that absorbing only resource-efficiency capabilities would be a regression for actual users.

## 6. Product shape finding

Current recommendation:

```text
RECOMMENDATION=PROCEED_WITH_NARROWING
```

Candidate Product shape:

- cross-cutting Resource Efficiency capability;
- existing runx Compute / Storage / Network / RuntimeRevision / Environment remain authoritative;
- demand-driven immutable reuse is P0;
- package managers/build backends remain resolver/build authority;
- Popular Index / predictive prefetch is P1 evidence-driven optimization only;
- Operations Intelligence / DomainHarness / AI Runtime is deferred;
- FastDev archival requires an explicit capability-disposition gate.

## 7. Required measurement baseline

No numeric Product-benefit claim is currently authorized.

The following are `NOT_MEASURED` for this candidate and must be collected on representative current runx workloads before Product Freeze:

| Metric | Current state |
| --- | --- |
| External artifact bytes, cold run | NOT_MEASURED |
| External artifact bytes, repeated equivalent run | NOT_MEASURED |
| Native cache bytes served | NOT_MEASURED |
| runx-managed cache physical bytes | NOT_MEASURED |
| Duplicate artifact incidence | NOT_MEASURED |
| Cold preparation duration | NOT_MEASURED |
| Warm preparation duration | NOT_MEASURED |
| Re-fetch after eviction | NOT_MEASURED |
| Upstream-unavailability failures avoidable by safe cache | NOT_MEASURED |
| Counter-case with little/negative cache value | REQUIRED |

Measurements must distinguish at least:

```text
origin metadata/control bytes
origin artifact-body bytes
local/native cache bytes
runx shared-cache bytes
runx tenant-cache bytes
physical retained bytes
logical reused bytes
```

## 8. Minimum representative workload corpus

The L1 baseline should include, where current runx capabilities can execute them truthfully:

1. OCI/Dockerfile workload with repeated immutable layers.
2. Node workload with lockfile-pinned dependencies.
3. Python workload with pinned dependencies.
4. At least one workload whose native cache already performs well, to serve as counter-evidence.
5. Repeated execution on the same worker and on a replacement worker when supported by current v0.4 execution semantics.

Go/Cargo/Maven measurements may be added before deciding whether all five ecosystems belong in P0.

## 9. Product gate

After evidence collection, classify the opportunity as exactly one of:

```text
PROVEN_HIGH_VALUE
PROVEN_BOUNDED_VALUE
WORKLOAD_SPECIFIC
NOT_PROVEN
```

Interpretation:

- `PROVEN_HIGH_VALUE`: broad material benefit; PRD may proceed substantially as written.
- `PROVEN_BOUNDED_VALUE`: useful but narrower than R0; repair Product scope before Freeze.
- `WORKLOAD_SPECIFIC`: do not generalize into a broad Resource Efficiency layer without stronger evidence.
- `NOT_PROVEN`: do not Product Freeze; stop or reframe.

## 10. Fresh Product Review questions

A Fresh Independent Product Reviewer must explicitly test whether:

- this PRD is solving a measured runx problem rather than preserving FastDev features;
- native caches are a sufficient alternative;
- Resource Efficiency is genuinely a runx Product responsibility rather than deployment configuration;
- P0 scope is minimal;
- five dependency ecosystems are justified before measurement;
- Popular Index is correctly excluded from P0 authority;
- no second Environment/runtime authority is introduced;
- no LLM/Domain App dependency is smuggled into v0.5;
- FastDev retirement is safely gated;
- Product acceptance can be proven with actual byte/storage measurements.

## 11. Current terminal

```text
L1_RESULT=INCOMPLETE_MEASUREMENT_REQUIRED
PRODUCT_RECOMMENDATION=PROCEED_WITH_NARROWING
PRODUCT_FREEZE_ELIGIBLE=NO
```
