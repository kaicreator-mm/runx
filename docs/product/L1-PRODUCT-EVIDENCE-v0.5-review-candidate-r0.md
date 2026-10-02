# runx v0.5 — L1 Product Evidence Review Candidate R0

**Status:** DRAFT / MEASURED (Issue #147; OCI+npm+PyPI; Go/Cargo/Maven provisional)  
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

Measured 2026-10-02 under Issue #147 on the reviewed R0 contract. Full ledger, raw
per-step JSON/logs, fixtures and reproduction scripts:
`verify/v0.5-l1-resource-efficiency/` (EVIDENCE.md). No numeric Product-benefit claim
beyond that evidence is authorized.

| Metric | Current state |
| --- | --- |
| External artifact bytes, cold run | MEASURED — OCI 94,070,065 body bytes (base 79,792,241 + frontend 14,277,824; ~11.9 MB metadata/TLS on top); npm 2,638,147 body bytes (3.04 MB total rx); pip 5,845,655 body bytes (6.67 MB total rx) |
| External artifact bytes, repeated equivalent run | MEASURED — warm rx 621–6,255 B (OCI), 720–1,708 B (npm), 720–978 B (pip); i.e. ≥99.9% of body bytes already eliminated by native caches on the same worker |
| Native cache bytes served | MEASURED — npm cacache content-v2 2,638,147 B; pip http-v2 5,845,655 B; BuildKit cache 419.5 MB (376.4 MB shared with image, 43.13 MB private); pnpm store serves 12.19 MB logical per additional project at 0 added physical bytes |
| runx-managed cache physical bytes | MEASURED — 0 on all measured paths: `packages/storage` CacheManager (shared/tenant scopes) is not wired into Dockerfile builds or dependency installs at measured HEAD |
| Duplicate artifact incidence | MEASURED — same immutable sets transferred 3× across cold lanes (worker A / replacement worker B / post-eviction) for npm (3.0 MB each) and pip (6.6 MB each), 2× for OCI (~106–110 MB each); zero duplicate physical bytes within a worker (OCI layer sharing, cacache, pnpm store all dedupe) |
| Cold preparation duration | MEASURED — OCI build 62.6 s (worker A) / 53.7 s (worker B); npm ci 4.3 s / 5.2 s; pip install 12.6 s / 13.7 s |
| Warm preparation duration | MEASURED — OCI build 2.8–3.9 s; npm ci 3.2–3.5 s; pip install 6.4–7.1 s |
| Re-fetch after eviction | MEASURED — OCI 16.3 MB after BuildKit-cache-only eviction (base retained), 109.6 MB after full eviction; npm 3.00 MB; pip 6.59 MB |
| Upstream-unavailability failures avoidable by safe cache | MEASURED — npm and pip warm lanes fully succeed offline from native caches (no new runx machinery needed); OCI warm build succeeds offline only when the Dockerfile frontend is not a mutable `# syntax=` tag (measured failure with `docker/dockerfile:1`, success without it); cold lanes fail truthfully everywhere |
| Counter-case with little/negative cache value | MEASURED — pnpm store: second identical project adds 0 physical bytes (12.19 MB logical reused); tiny-package install: ~166 KB cache retained to save ~4 KB bodies (metadata, not bodies, dominates); OCI sibling: two workloads share one physical layer set |

Go/Cargo/Maven remain NOT_MEASURED (optional candidates per §8; not measured under #147).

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

Measured classification (#147, evidence in `verify/v0.5-l1-resource-efficiency/EVIDENCE.md` §6–§7):

```text
OPPORTUNITY_CLASS=PROVEN_BOUNDED_VALUE
```

Measured value is concentrated in the replacement-worker / cold-cache lane
(demand-driven shared reuse of immutable artifacts). The same-worker lane implied
by R0 is already covered by native caches (≥99.9% of warm body bytes eliminated
natively), and an additional runx cache layer there would risk disk amplification
(measured counter-cases). NB-P0-SCOPE-01: EVIDENCE_SUPPORTS_NARROWING — npm/PyPI/OCI
measured; Go/Cargo/Maven remain provisional and unmeasured.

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
L1_RESULT=MEASURED(verify/v0.5-l1-resource-efficiency, Issue #147, 2026-10-02)
PRODUCT_RECOMMENDATION=PROCEED_WITH_NARROWING
PRODUCT_FREEZE_ELIGIBLE=NO
```

Measurement is complete for OCI/npm/PyPI with native-cache counterfactual and
negative counter-cases; Product scope repair (R1) and re-review by the Controller
are required before any Product Freeze consideration.
